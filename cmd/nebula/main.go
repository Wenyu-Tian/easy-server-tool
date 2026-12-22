// Command nebula is the NEBULA Console server: a single Go binary embedding the
// static web UI and storing all data in SQLite.
package main

import (
	"context"
	"embed"
	"flag"
	"fmt"
	"io/fs"
	"log"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"runtime"
	"syscall"
	"time"

	"github.com/nebula-console/nebula/internal/api"
	"github.com/nebula-console/nebula/internal/auth"
	"github.com/nebula-console/nebula/internal/config"
	"github.com/nebula-console/nebula/internal/nebulaedeploy/cli"
	"github.com/nebula-console/nebula/internal/obs"
	"github.com/nebula-console/nebula/internal/store"
)

//go:embed all:webui_dist
var embeddedWeb embed.FS

func webFS() fs.FS {
	// Prefer an explicit / on-disk directory (dev, or desktop app unpacked resources).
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

// checkDataDirWritable verifies DATA_DIR can be created and written to, with a
// Chinese error message suitable for terminal output.
func checkDataDirWritable(dir string) error {
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return fmt.Errorf("数据目录不可写：无法创建 %s（%v）。请检查目录权限或磁盘空间", dir, err)
	}
	probe := filepath.Join(dir, fmt.Sprintf(".write-test-%d", os.Getpid()))
	f, err := os.OpenFile(probe, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o600)
	if err != nil {
		return fmt.Errorf("数据目录不可写：%s 无法写入（%v）。请检查目录权限或磁盘空间是否已满", dir, err)
	}
	_, werr := f.WriteString("ok")
	cerr := f.Close()
	_ = os.Remove(probe)
	if werr != nil || cerr != nil {
		return fmt.Errorf("数据目录不可写：写入测试文件失败（磁盘可能已满）。请清理磁盘空间后重试")
	}
	return nil
}

// deployCLISubcommands are `nebula <subcommand>` entries handled by the local
// NEBULA Deploy CLI instead of starting the server. Server flags (-port, ...)
// never collide with these names.
var deployCLISubcommands = map[string]bool{
	"doctor": true, "pack": true, "deploy": true, "status": true, "logs": true,
	"rollback": true, "recover": true, "list_apps": true, "bind_domain": true,
	"check_domain": true, "unbind_domain": true, "db_overview": true, "db_query": true,
	"db_backup": true, "db_list_backups": true, "db_restore": true, "login": true,
	"link": true, "install-ai": true, "project": true, "deployments": true, "confirm": true,
	"apps": true,
	// v1 additions (kept in sync with internal/nebulaedeploy/cli)
	"migrate": true, "versions": true, "preheat": true, "dev-db": true, "snapshots": true, "domain": true,
	"domains": true, "db": true, "token": true, "webhook": true, "batch": true,
	"mcp": true, "images": true, "maintenance": true, "audit": true, "usage": true,
	"quota": true, "alerts": true, "deploy-admin-init": true, "admin-init": true,
	"help": true,
}

func main() {
	if len(os.Args) > 1 && deployCLISubcommands[os.Args[1]] {
		os.Exit(cli.Run(os.Args[1:]))
	}
	if len(os.Args) > 1 && (os.Args[1] == "--version" || os.Args[1] == "-version") {
		fmt.Println(config.Load("").Version)
		return
	}
	defaultPort := 3000
	if p := os.Getenv("PORT"); p != "" {
		fmt.Sscanf(p, "%d", &defaultPort)
	}
	port := flag.Int("port", defaultPort, "HTTP listen port")
	host := flag.String("host", "", "listen host (default $HOST or 127.0.0.1)")
	dataDir := flag.String("data-dir", "", "data directory (default $DATA_DIR or ./data)")
	openBrowser := flag.Bool("open", false, "open the UI in the default browser after start")
	noAuth := flag.Bool("no-auth", false, "disable authentication (same as NEBULA_AUTH_DISABLED=1)")
	resetPassword := flag.Bool("reset-password", false, "generate a new random admin password, print it and exit")
	flag.Parse()

	cfg := config.Load(*dataDir)
	cfg.Port = *port
	if *host != "" {
		cfg.Host = *host
	} else if os.Getenv("HOST") == "" {
		cfg.Host = "127.0.0.1"
	}
	if *noAuth {
		cfg.AuthEnabled = false
	}

	// Structured logging first, so every later startup step is captured.
	if err := checkDataDirWritable(cfg.DataDir); err != nil {
		fmt.Fprintln(os.Stderr, err.Error())
		os.Exit(1)
	}
	if lerr := obs.InitLogger(cfg.DataDir); lerr != nil {
		fmt.Fprintln(os.Stderr, "警告："+lerr.Error()+"（仅输出到标准输出）")
	}
	obs.L().Info("starting NEBULA Console",
		"version", cfg.Version,
		"go", runtime.Version(),
		"pid", os.Getpid(),
		"dataDir", cfg.DataDir,
		"host", cfg.Host,
		"port", cfg.Port,
	)

	db, err := store.Open(cfg.DataDir)
	if err != nil {
		msg := "打开数据库失败: " + err.Error()
		if os.IsPermission(err) {
			msg = "打开数据库失败：数据目录权限不足，请检查 " + cfg.DataDir + " 的写权限"
		}
		obs.L().Error("open database failed", "error", err.Error())
		fmt.Fprintln(os.Stderr, msg)
		_ = obs.Close()
		os.Exit(1)
	}

	if *resetPassword {
		pwd, err := auth.ResetPassword(db, cfg.DataDir, cfg.AuthUser)
		if err != nil {
			log.Fatalf("重置密码失败: %v", err)
		}
		auth.PrintInitialPassword(cfg.AuthUser, pwd, auth.PasswordFilePath(cfg.DataDir))
		fmt.Printf("  密码已重置，所有活跃会话已失效。密码文件: %s\n", auth.PasswordFilePath(cfg.DataDir))
		return
	}

	// Persisted 面板端口 (systemSettings.general.port) applies unless -port or PORT env is explicit.
	portExplicit := false
	flag.Visit(func(f *flag.Flag) {
		if f.Name == "port" {
			portExplicit = true
		}
	})
	if !portExplicit && os.Getenv("PORT") == "" {
		if doc := db.GetSystemSettingsRaw(); doc != nil {
			if g, ok := doc["general"].(map[string]any); ok {
				if pf, ok := g["port"].(float64); ok && int(pf) >= 1024 && int(pf) <= 65535 {
					cfg.Port = int(pf)
				}
			}
		}
	}

	srv := api.New(cfg, db, webFS())
	// Database health check + automatic backup policy.
	srv.StartupChecks()

	curHost := cfg.Host
	curPort := cfg.Port
	listenAddr := func() string { return fmt.Sprintf("%s:%d", curHost, curPort) }
	httpSrv := &http.Server{
		Addr:              listenAddr(),
		Handler:           srv.Handler(),
		ReadHeaderTimeout: 15 * time.Second,
	}

	serveErr := make(chan error, 1)
	startListen := func(port int) {
		if port > 0 {
			curPort = port
		}
		hs := &http.Server{
			Addr:              listenAddr(),
			Handler:           srv.Handler(),
			ReadHeaderTimeout: 15 * time.Second,
		}
		httpSrv = hs
		go func() {
			shown := curHost
			if shown == "0.0.0.0" || shown == "::" {
				shown = "localhost"
			}
			url := fmt.Sprintf("http://%s:%d", shown, curPort)
			authState := "已启用（用户名 " + cfg.AuthUser + "）"
			if !cfg.AuthEnabled {
				authState = "已禁用 (NEBULA_AUTH_DISABLED)"
			}
			fmt.Printf("\n  NEBULA Console (Go) 已启动\n  ➜  本地访问: %s\n  ➜  数据目录: %s\n  ➜  SQLite:   %s\n  ➜  登录鉴权: %s\n\n", url, cfg.DataDir, db.Path, authState)
			obs.L().Info("server listening", "url", url, "dataDir", cfg.DataDir, "dbPath", db.Path)
			if *openBrowser {
				openURL(url)
			}
			if err := hs.ListenAndServe(); err != nil && err != http.ErrServerClosed {
				select {
				case serveErr <- err:
				default:
				}
			}
		}()
	}
	startListen(curPort)
	restartCh := srv.RestartCh()

	stop := make(chan os.Signal, 2)
	signal.Notify(stop, syscall.SIGINT, syscall.SIGTERM)

	for {
		select {
		case err := <-serveErr:
			obs.L().Error("server failed", "error", err.Error())
			fmt.Fprintf(os.Stderr, "服务启动失败: %v\n", err)
			srv.Shutdown()
			_ = db.Close()
			_ = obs.Close()
			os.Exit(1)
		case newPort := <-restartCh:
			obs.L().Info("restart requested", "port", newPort)
			ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			if err := httpSrv.Shutdown(ctx); err != nil {
				obs.L().Warn("http shutdown incomplete", "error", err.Error())
			}
			cancel()
			_ = db.Checkpoint()
			startListen(newPort)
			continue
		case sig := <-stop:
			obs.L().Info("shutdown signal received", "signal", sig.String())
			// A second signal forces immediate exit.
			go func() {
				sig2 := <-stop
				obs.L().Warn("second signal received, forcing exit", "signal", sig2.String())
				fmt.Fprintln(os.Stderr, "收到二次终止信号，强制退出")
				_ = obs.Close()
				os.Exit(130)
			}()

			ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			if err := httpSrv.Shutdown(ctx); err != nil {
				obs.L().Warn("http shutdown incomplete", "error", err.Error())
			}
			cancel()
			srv.Shutdown()
			if cerr := db.Close(); cerr != nil {
				obs.L().Warn("database close failed", "error", cerr.Error())
			}
			_ = obs.Close()
			return
		}
	}
}
