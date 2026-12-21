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
	"syscall"
	"time"

	"github.com/nebula-console/nebula/internal/api"
	"github.com/nebula-console/nebula/internal/auth"
	"github.com/nebula-console/nebula/internal/config"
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

func main() {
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
	db, err := store.Open(cfg.DataDir)
	if err != nil {
		log.Fatalf("打开数据库失败: %v", err)
	}
	defer db.Close()

	if *resetPassword {
		pwd, err := auth.ResetPassword(db, cfg.DataDir, cfg.AuthUser)
		if err != nil {
			log.Fatalf("重置密码失败: %v", err)
		}
		auth.PrintInitialPassword(cfg.AuthUser, pwd, auth.PasswordFilePath(cfg.DataDir))
		fmt.Printf("  密码已重置，所有活跃会话已失效。密码文件: %s\n", auth.PasswordFilePath(cfg.DataDir))
		return
	}

	srv := api.New(cfg, db, webFS())
	httpSrv := &http.Server{
		Addr:              fmt.Sprintf("%s:%d", cfg.Host, cfg.Port),
		Handler:           srv.Handler(),
		ReadHeaderTimeout: 15 * time.Second,
	}

	go func() {
		shown := cfg.Host
		if shown == "0.0.0.0" || shown == "::" {
			shown = "localhost"
		}
		url := fmt.Sprintf("http://%s:%d", shown, cfg.Port)
		authState := "已启用（用户名 " + cfg.AuthUser + "）"
		if !cfg.AuthEnabled {
			authState = "已禁用 (NEBULA_AUTH_DISABLED)"
		}
		fmt.Printf("\n  NEBULA Console (Go) 已启动\n  ➜  本地访问: %s\n  ➜  数据目录: %s\n  ➜  SQLite:   %s\n  ➜  登录鉴权: %s\n\n", url, cfg.DataDir, db.Path, authState)
		if *openBrowser {
			openURL(url)
		}
		if err := httpSrv.ListenAndServe(); err != nil && err != http.ErrServerClosed {
			log.Fatalf("服务启动失败: %v", err)
		}
	}()

	stop := make(chan os.Signal, 1)
	signal.Notify(stop, syscall.SIGINT, syscall.SIGTERM)
	<-stop
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	_ = httpSrv.Shutdown(ctx)
	srv.Shutdown()
}
