package apphost

import (
	"net/http"

	"github.com/nebula-console/nebula/internal/plugins/builtin"
)

// Built-in plugin manifest + native handler registration.
func init() {
	builtin.Register(builtin.Definition{
		ID:          pluginID,
		Name:        "应用管理",
		Version:     "1.0.0",
		Description: "在远程主机上托管 Node / Java / Go / Python / PHP-FPM 应用（systemd / pm2），支持创建、启停、开机自启、日志、环境变量、在线更新与回滚、端口占用检测一站式管理。",
		Author:      "Nebula Console",
		Homepage:    "https://www.freedesktop.org/software/systemd/man/systemd.service.html",
		Icon:        "Boxes",
		Color:       "#38bdf8",
		Category:    "ops",
		Permissions: []string{"hosts:read", "api:proxy", "notifications"},
		Backend:     &builtin.Backend{Mode: "native"},
		Contributes: builtin.Contributes{
			Panels: []builtin.Panel{
				{ID: "apps-manager", Title: "应用管理", Icon: "Boxes", Type: "native", Entry: "AppManagerPanel", Order: 65, Description: "Node / Java / Go / Python 应用托管", Category: "web"},
			},
		},
	})
	builtin.RegisterNative(pluginID, func(deps builtin.Deps) http.Handler {
		return NewHandler(deps)
	})
}
