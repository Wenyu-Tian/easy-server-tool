package nebulaedeploy

import (
	"context"
	"errors"
	"net/http"
	"strings"
	"sync"

	"github.com/nebula-console/nebula/internal/plugins/builtin"
)

var (
	instanceMu sync.RWMutex
	instance   *App
)

func currentInstance() *App {
	instanceMu.RLock()
	defer instanceMu.RUnlock()
	return instance
}

func setInstance(a *App) {
	instanceMu.Lock()
	instance = a
	instanceMu.Unlock()
}

var errPluginNotReady = errors.New("NEBULA Deploy 插件尚未初始化")

func init() {
	builtin.Register(builtin.Definition{
		ID:          PluginID,
		Name:        "NEBULA Deploy",
		Version:     PluginVersion,
		Description: "给 AI 用的服务器发布层：本地验证产物发布、版本化与蓝绿切换、健康检查与自动回滚、托管数据库、域名与 HTTPS。",
		Author:      "Nebula Console",
		Icon:        "Rocket",
		Color:       "#f97316",
		Category:    "dev",
		Permissions: []string{"hosts:read", "api:proxy", "notifications", "deploy:apps", "deploy:databases", "deploy:domains", "deploy:tokens"},
		Backend:     &builtin.Backend{Mode: "native"},
		Contributes: builtin.Contributes{
			Panels: []builtin.Panel{{
				ID:          "nebula-deploy",
				Title:       "NEBULA Deploy",
				Icon:        "Rocket",
				Type:        "native",
				Entry:       "DeployPanel",
				Order:       76,
				Category:    "extension",
				Description: "应用发布 · 蓝绿切换 · 自动回滚 · 托管数据库 · HTTPS 域名",
				FullBleed:   false,
			}},
		},
	})
	builtin.RegisterNative(PluginID, func(deps builtin.Deps) http.Handler {
		a := NewApp(deps)
		setInstance(a)
		return a
	})
	builtin.RegisterLifecycle(PluginID, builtin.Lifecycle{
		Start: func(ctx context.Context, d builtin.Deps) error {
			a := currentInstance()
			if a == nil {
				return errPluginNotReady
			}
			a.bindDeps(d)
			return a.Start(ctx)
		},
		Stop: func(ctx context.Context) error {
			a := currentInstance()
			if a == nil {
				return errPluginNotReady
			}
			return a.Stop(ctx)
		},
		Refresh: func(ctx context.Context) error {
			a := currentInstance()
			if a == nil {
				return errPluginNotReady
			}
			return a.Refresh(ctx)
		},
		Health: func() map[string]any {
			a := currentInstance()
			if a == nil {
				return map[string]any{"ok": false, "plugin": PluginID, "error": errPluginNotReady.Error()}
			}
			return a.Health()
		},
	})
	builtin.RegisterPublicAPI(PluginID, "/api/plugins/nebula-deploy/api/agent/", func(r *http.Request) bool {
		h := strings.TrimSpace(r.Header.Get("Authorization"))
		if strings.HasPrefix(strings.ToLower(h), "bearer ") && strings.HasPrefix(strings.TrimSpace(h[7:]), TokenPrefix) {
			return true
		}
		if strings.HasPrefix(strings.TrimSpace(r.Header.Get("X-Deploy-Token")), TokenPrefix) {
			return true
		}
		return false
	})
}

// mux builds the plugin HTTP router (stateless; cheap).
func (a *App) muxRouter() *http.ServeMux {
	mux := http.NewServeMux()
	a.registerAgent(mux)
	a.registerConsole(mux)
	a.registerMigrateRoutes(mux)
	a.registerRealtime(mux)
	mux.HandleFunc("GET /{$}", func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, 200, map[string]any{"plugin": PluginID, "version": PluginVersion, "serverId": a.ServerID()})
	})
	mux.HandleFunc("GET /health", func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, 200, a.Health())
	})
	mux.HandleFunc("/agent/", func(w http.ResponseWriter, r *http.Request) {
		writeAPIError(w, newAPIError(404, "ND_E_NOT_FOUND", "Agent 接口不存在："+r.URL.Path, nil))
	})
	mux.HandleFunc("/console/", func(w http.ResponseWriter, r *http.Request) {
		writeAPIError(w, newAPIError(404, "ND_E_NOT_FOUND", "接口不存在："+r.URL.Path, nil))
	})
	mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		writeAPIError(w, newAPIError(404, "ND_E_NOT_FOUND", "接口不存在", nil))
	})
	return mux
}

// ServeHTTP is the native plugin handler entry (paths relative to
// /api/plugins/nebula-deploy/api).
func (a *App) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if a.currentDB() == nil {
		writeAPIError(w, newAPIError(503, "ND_E_DB_UNAVAILABLE", errDBNotReady.Error(), nil))
		return
	}
	if err := a.ensureSchemaIfStale(r.Context()); err != nil {
		writeAPIError(w, newAPIError(503, "ND_E_DB_UNAVAILABLE", "初始化部署数据失败："+err.Error(), nil))
		return
	}
	// Lazy-start for requests handled before lifecycle Start (unit tests / early requests).
	a.mu.Lock()
	started := a.started
	a.mu.Unlock()
	if !started {
		_ = a.lazyStart(r.Context())
	}
	defer func() {
		if rec := recover(); rec != nil {
			writeAPIError(w, newAPIError(500, "ND_E_INTERNAL", "服务器内部错误", nil))
		}
	}()
	a.muxOnce.Do(func() { a.mux = a.muxRouter() })
	a.mux.ServeHTTP(w, r)
}

func (a *App) ensureSchemaIfStale(ctx context.Context) error {
	db := a.currentDB()
	if db == nil {
		return errDBNotReady
	}
	gen := db.Generation()
	a.mu.Lock()
	fresh := a.schemaGen == gen && a.schemaVersion > 0
	a.mu.Unlock()
	if fresh {
		return nil
	}
	return a.ensureSchema(ctx)
}

// lazyStart initializes serverId/settings/adapters without background loops
// when a request arrives before the lifecycle hook ran.
func (a *App) lazyStart(ctx context.Context) error {
	if err := a.ensureSchema(ctx); err != nil {
		return err
	}
	_, _ = a.serverIdentity(ctx)
	_, _ = a.loadSettings(ctx)
	a.mu.Lock()
	if a.rt == nil {
		a.rt = chooseRuntime(a, ctx)
	}
	if a.px == nil {
		a.px = newProxy(a)
	}
	if a.cert == nil {
		a.cert = newCertProvider(a)
	}
	if a.dns == nil {
		a.dns = newDNSResolver(a)
	}
	if a.dbdrv == nil {
		a.dbdrv = newDBDriver(a)
	}
	a.mu.Unlock()
	a.ensureReconciled(ctx)
	return nil
}
