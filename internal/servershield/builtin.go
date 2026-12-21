package servershield

import (
	"context"
	"errors"
	"net/http"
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

// errPluginNotReady is returned by lifecycle hooks before the handler has
// been constructed by the host.
var errPluginNotReady = errors.New("安全卫士插件尚未初始化")

func init() {
	builtin.Register(builtin.Definition{
		ID:          PluginID,
		Name:        "安全卫士",
		Version:     PluginVersion,
		Description: "宿主机安全防护中心：系统防火墙、SSH 管理、服务器安全评分、网站安全、安全检测、违规词检测、PHP 网站安全、入侵防御、系统加固、扫描感知。",
		Author:      "Nebula Console",
		Icon:        "ShieldAlert",
		Color:       "#f43f5e",
		Category:    "security",
		Permissions: []string{"hosts:read", "api:proxy", "notifications", "bots:admin"},
		Backend:     &builtin.Backend{Mode: "native"},
		Contributes: builtin.Contributes{
			Panels: []builtin.Panel{{
				ID:          "server-shield",
				Title:       "安全卫士",
				Icon:        "ShieldAlert",
				Type:        "native",
				Entry:       "ShieldPanel",
				Order:       74,
				Category:    "monitor",
				Description: "防火墙 · SSH · 安全评分 · 网站/PHP 安全 · 入侵防御 · 系统加固 · 扫描感知",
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
				return map[string]any{"ok": false, "error": errPluginNotReady.Error()}
			}
			return a.Health()
		},
	})
}
