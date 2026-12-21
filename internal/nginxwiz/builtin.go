package nginxwiz

import (
	"net/http"

	"github.com/nebula-console/nebula/internal/plugins/builtin"
)

// Built-in plugin manifest + native handler registration.
func init() {
	builtin.Register(builtin.Definition{
		ID:          "nginx-wizard",
		Name:        "Nginx 建站向导",
		Version:     "1.0.0",
		Description: "宝塔式建站向导：静态/PHP/Node/Java/Go/Python 应用与反向代理一键建站（自动生成 Nginx 配置与 systemd 服务），支持站点批量启停/删除与站点配置备份还原，所有改动经 nginx -t 校验并自动回滚。",
		Author:      "Nebula Console",
		Homepage:    "https://nginx.org/",
		Icon:        "Wand2",
		Color:       "#a78bfa",
		Category:    "ops",
		Permissions: []string{"hosts:read", "api:proxy", "notifications"},
		Backend:     &builtin.Backend{Mode: "native"},
		Contributes: builtin.Contributes{
			Panels: []builtin.Panel{
				{ID: "nginx-wizard", Title: "建站向导", Icon: "Wand2", Type: "native", Entry: "NginxWizardPanel", Order: 62, Description: "静态 / PHP / Node / Java / Go 一键建站", Category: "web"},
			},
		},
	})
	builtin.RegisterNative("nginx-wizard", http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		NewHandler(builtin.GetDeps()).ServeHTTP(w, r)
	}))
}
