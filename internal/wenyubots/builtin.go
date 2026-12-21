// Package wenyubots implements the built-in native plugin "wenyu-bots"
// (Bots / chats / projects & workspaces / orchestration / Needs-you).
package wenyubots

import (
	"context"
	"errors"
	"net/http"
	"sync"

	"github.com/nebula-console/nebula/internal/plugins/builtin"
)

const (
	// PluginID is the built-in plugin id.
	PluginID = "wenyu-bots"
	// WorkerTokenHeader carries the per-dispatch capability token on worker callbacks.
	WorkerTokenHeader = "X-Wenyu-Worker-Token"
	// WorkerTokenPrefix prefixes worker capability tokens.
	WorkerTokenPrefix = "wy_"
	// PluginVersion is advertised on the plugin manifest and GET /.
	PluginVersion = "1.0.0"
	// WorkerAPIPrefix is the public (cookie-less) worker callback API prefix.
	WorkerAPIPrefix = "/api/plugins/wenyu-bots/api/worker/"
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

var errPluginNotReady = errors.New("Bots 插件尚未初始化")

func init() {
	builtin.Register(builtin.Definition{
		ID:          PluginID,
		Name:        "Bots",
		Version:     PluginVersion,
		Description: "仿 Orca 的 Bots / 主聊天 / 项目与工作区面板：多 bot 会话、任务编排、Needs you 待办与运行状态。",
		Author:      "Nebula Console",
		Icon:        "Bot",
		Color:       "#22d3ee",
		Category:    "ai",
		Permissions: []string{"hosts:read", "api:proxy", "notifications", "ssh:exec", "bots:admin"},
		Backend:     &builtin.Backend{Mode: "native"},
		Contributes: builtin.Contributes{
			Panels: []builtin.Panel{{
				ID:          "wenyu-bots",
				Title:       "Bots",
				Icon:        "Bot",
				Type:        "native",
				Entry:       "WenyuBotsPanel",
				Order:       72,
				Category:    "extension",
				Description: "多 bot 会话 · 项目工作区 · 任务编排 · Needs you",
				FullBleed:   true,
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
	builtin.RegisterPublicAPI(PluginID, WorkerAPIPrefix, func(r *http.Request) bool {
		return r != nil && r.Header.Get(WorkerTokenHeader) != ""
	})
}
