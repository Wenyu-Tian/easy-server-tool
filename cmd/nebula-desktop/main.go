// Command nebula-desktop is the optional desktop launcher for NEBULA Console.
//
// It starts the same Go API server (internal/api + internal/store) in-process on
// a loopback listener and opens the embedded web UI either in a native webview
// window (when built with `-tags desktop` and CGO + platform webview deps) or in
// the system/default browser app mode (`--browser`, the always-available fallback).
//
// The default build is pure Go (CGO_ENABLED=0) and cross-compiles to linux,
// windows and darwin. Native webview support is isolated behind the
// `desktop && cgo` build tag in desktop_webview.go.
package main

import (
	"context"
	"embed"
	"errors"
	"flag"
	"fmt"
	"io/fs"
	"log"
	"net"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"runtime"
	"strings"
	"syscall"
	"time"

	"github.com/nebula-console/nebula/internal/api"
	"github.com/nebula-console/nebula/internal/auth"
	"github.com/nebula-console/nebula/internal/config"
	"github.com/nebula-console/nebula/internal/obs"
	"github.com/nebula-console/nebula/internal/store"
)

// version is overridden at build time with -ldflags "-X main.version=<ver>".
var version = "0.0.1"

//go:embed all:webui_dist
var embeddedWeb embed.FS

// webFS resolves the UI assets: on-disk override (NEBULA_WEB_DIR / dist/web next
// to cwd or executable / .app Resources/web) first, then the embedded build.
func webFS() fs.FS {
	if dir := api.ResolveWebDir(); dir != "" {
		if st, err := os.Stat(filepath.Join(dir, "index.html")); err == nil && !st.IsDir() {
			return os.DirFS(dir)
		}
	}
	sub, err := fs.Sub(embeddedWeb, "webui_dist")
	if err == nil {
		if _, err := fs.Stat(sub, "index.html"); err == nil {
			return sub
		}
	}
	return nil
}

// defaultDataDir returns the per-user configuration data directory:
//
//	Linux:   ~/.config/nebula-console/data   ($XDG_CONFIG_HOME honoured)
//	macOS:   ~/Library/Application Support/nebula-console/data
//	Windows: %AppData%\nebula-console\data
//
// DATA_DIR / NEBULA_DATA_DIR (and the -data-dir flag) override it.
func defaultDataDir() string {
	if dir := strings.TrimSpace(os.Getenv("NEBULA_DATA_DIR")); dir != "" {
		return dir
	}
	if dir := strings.TrimSpace(os.Getenv("DATA_DIR")); dir != "" {
		return dir
	}
	base, err := os.UserConfigDir()
	if err != nil || base == "" {
		base = filepath.Join(os.TempDir(), "nebula-console")
	}
	return filepath.Join(base, "nebula-console", "data")
}

func main() {
	defaultPort := 0
	if p := strings.TrimSpace(os.Getenv("PORT")); p != "" {
		fmt.Sscanf(p, "%d", &defaultPort)
	}
	defaultHost := "127.0.0.1"
	if h := strings.TrimSpace(os.Getenv("HOST")); h != "" {
		defaultHost = h
	}

	port := flag.Int("port", defaultPort, "HTTP listen port (0 = random free loopback port, default $PORT or 0)")
	host := flag.String("host", defaultHost, "HTTP listen host (default $HOST or 127.0.0.1)")
	dataDir := flag.String("data-dir", "", "data directory (default $DATA_DIR or <user config dir>/nebula-console/data)")
	browser := flag.Bool("browser", false, "open the UI in the system browser (or Chrome/Edge --app window) instead of a native webview")
	showVersion := flag.Bool("version", false, "print version and exit")
	noOpen := flag.Bool("no-open", false, "do not open any window/browser (headless server mode; useful for tests)")
	noAuth := flag.Bool("no-auth", false, "disable authentication (same as NEBULA_AUTH_DISABLED=1)")
	resetPassword := flag.Bool("reset-password", false, "generate a new random admin password, print it and exit")
	flag.Parse()

	if *showVersion {
		fmt.Printf("nebula-desktop %s (%s/%s, %s)\n", version, runtime.GOOS, runtime.GOARCH, runtime.Version())
		return
	}

	dd := *dataDir
	if dd == "" {
		dd = defaultDataDir()
	}
	if abs, err := filepath.Abs(dd); err == nil {
		dd = abs
	}

	cfg := config.Load(dd)
	cfg.Host = *host
	cfg.Port = *port
	if *noAuth {
		cfg.AuthEnabled = false
	}
	if strings.TrimSpace(cfg.Version) == "" || version != "" {
		cfg.Version = version
	}
	// Desktop launcher: keep noise down by default (HTTP access log off unless set).
	if strings.TrimSpace(os.Getenv(obs.EnvLogHTTP)) == "" {
		_ = os.Setenv(obs.EnvLogHTTP, "off")
	}
	if lerr := obs.InitLogger(cfg.DataDir); lerr != nil {
		// Non-fatal: file logging unavailable, continue with stdout logging.
		obs.L().Warn("初始化日志文件失败", "error", lerr.Error())
	}
	defer func() { _ = obs.Close() }()
	obs.L().Info("starting NEBULA Console Desktop", "version", version, "os", runtime.GOOS, "arch", runtime.GOARCH, "dataDir", cfg.DataDir)
	startupErrLog = filepath.Join(cfg.DataDir, "logs", "startup-error.log")
	// First run (auth enabled): write the generated admin password into the log
	// file as well, since windowless builds have no console to print it to.
	if cfg.AuthEnabled && !*noAuth {
		pwPath := auth.PasswordFilePath(cfg.DataDir)
		if data, rerr := os.ReadFile(pwPath); rerr == nil {
			obs.L().Info("首次启动：已生成管理员初始密码（请登录后在 账户→修改密码 中修改，文件会自动删除）", "user", cfg.AuthUser, "passwordFile", pwPath, "content", string(data))
		}
	}
	// Desktop builds are windowless on Windows (windowsgui subsystem): report
	// fatal startup errors in a message box as well as in the log file.
	fatal := func(msg string) {
		obs.L().Error("fatal", "message", msg)
		_ = obs.Close()
		showFatal(msg)
	}

	db, err := store.Open(cfg.DataDir)
	if err != nil {
		fatal("打开数据库失败: " + err.Error())
	}
	defer db.Close()
	if *resetPassword {
		pwd, err := auth.ResetPassword(db, cfg.DataDir, cfg.AuthUser)
		if err != nil {
			fatal("重置密码失败: " + err.Error())
		}
		auth.PrintInitialPassword(cfg.AuthUser, pwd, auth.PasswordFilePath(cfg.DataDir))
		return
	}

	ui := webFS()
	if ui == nil {
		obs.L().Warn("未嵌入前端产物且未找到 dist/web，Web UI 将不可用（仅 API 可访问）")
	}

	srv := api.New(cfg, db, ui)
	addr := net.JoinHostPort(cfg.Host, fmt.Sprintf("%d", cfg.Port))
	ln, err := net.Listen("tcp", addr)
	if err != nil {
		fatal(fmt.Sprintf("监听 %s 失败: %v", addr, err))
	}
	actualPort := ln.Addr().(*net.TCPAddr).Port
	cfg.Port = actualPort

	shownHost := cfg.Host
	if shownHost == "0.0.0.0" || shownHost == "::" || shownHost == "" {
		shownHost = "127.0.0.1"
	}
	url := fmt.Sprintf("http://%s:%d", shownHost, actualPort)

	httpSrv := &http.Server{
		Handler:           srv.Handler(),
		ReadHeaderTimeout: 15 * time.Second,
	}
	serveErr := make(chan error, 1)
	go func() {
		if err := httpSrv.Serve(ln); err != nil && !errors.Is(err, http.ErrServerClosed) {
			serveErr <- err
		}
		close(serveErr)
	}()

	webviewTag := webviewSupported()
	webviewOK := canUseWebview()
	mode := "browser"
	if *noOpen {
		mode = "headless"
	} else if !*browser && webviewOK {
		mode = "webview"
	} else if !*browser && !webviewOK {
		if webviewTag {
			mode = "browser (无图形显示 DISPLAY/WAYLAND_DISPLAY，自动回退)"
		} else {
			mode = "browser (webview 未编入，自动回退)"
		}
	}

	fmt.Printf("\n  NEBULA Console Desktop %s\n", version)
	fmt.Printf("  ➜  本地访问: %s\n", url)
	fmt.Printf("  ➜  运行模式: %s\n", mode)
	fmt.Printf("  ➜  数据目录: %s\n", cfg.DataDir)
	fmt.Printf("  ➜  SQLite:   %s\n", db.Path)
	fmt.Printf("  ➜  退出提示: 关闭窗口或按 Ctrl+C 退出\n\n")

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	cleanup := func() {
		sctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		defer cancel()
		_ = httpSrv.Shutdown(sctx)
		srv.Shutdown()
		<-serveErr
		if err := db.Close(); err != nil {
			log.Printf("关闭数据库: %v", err)
		}
	}

	// Headless or explicit -browser: open browser (best effort) and wait for signal.
	if *noOpen || *browser || !webviewOK {
		if *browser && !*noOpen {
			if err := openAppURL(url); err != nil {
				log.Printf("无法自动打开浏览器 (%v)；请手动访问 %s", err, url)
			}
		} else if !webviewOK && !*noOpen && !*browser {
			if webviewTag {
				fmt.Printf("  提示: 未检测到图形显示（DISPLAY / WAYLAND_DISPLAY 为空），已回退到浏览器模式。\n\n")
			} else {
				fmt.Printf("  提示: 当前二进制未启用原生 webview（需 -tags desktop 且 CGO 及 WebKitGTK/WebView2 可用），已回退到浏览器模式。\n\n")
			}
			if err := openAppURL(url); err != nil {
				log.Printf("无法自动打开浏览器 (%v)；请手动访问 %s", err, url)
			}
		}
		select {
		case <-ctx.Done():
		case err := <-serveErr:
			if err != nil {
				log.Printf("服务异常退出: %v", err)
			}
		}
		cleanup()
		fmt.Println("  NEBULA Console Desktop 已退出。")
		return
	}

	// Native webview mode: run the UI loop on the main thread (webview_go locks it).
	done := make(chan struct{})
	go func() {
		select {
		case <-ctx.Done():
			terminateWebview()
		case err, ok := <-serveErr:
			if ok && err != nil {
				log.Printf("服务异常退出: %v", err)
			}
			terminateWebview()
		case <-done:
		}
	}()
	if err := runWebview(url, "NEBULA Console"); err != nil {
		log.Printf("webview 启动失败 (%v)，回退到浏览器模式", err)
		if webviewTag {
			notifyWebviewStartFailed(err.Error())
		}
		close(done)
		if oerr := openAppURL(url); oerr != nil {
			log.Printf("无法自动打开浏览器 (%v)；请手动访问 %s", oerr, url)
		}
		select {
		case <-ctx.Done():
		case <-serveErr:
		}
	} else {
		close(done)
	}
	cleanup()
	fmt.Println("  NEBULA Console Desktop 已退出。")
}
