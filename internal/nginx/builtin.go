package nginx

import (
	"net/http"

	"github.com/nebula-console/nebula/internal/plugins/builtin"
)

// Built-in plugin manifest + native handler registration.
func init() {
	builtin.Register(builtin.Definition{
		ID:          "nginx",
		Name:        "Nginx",
		Version:     "1.0.0",
		Description: "Nginx 一键安装与可视化运维：服务启停/重载、站点管理、主配置编辑、日志查看与上游负载均衡解析，所有改动均经 nginx -t 校验并自动备份回滚。",
		Author:      "Nebula Console",
		Homepage:    "https://nginx.org/",
		Icon:        "Globe",
		Color:       "#34d399",
		Category:    "ops",
		Permissions: []string{"hosts:read", "api:proxy", "notifications"},
		Backend:     &builtin.Backend{Mode: "native"},
		Contributes: builtin.Contributes{
			Panels: []builtin.Panel{
				{ID: "nginx", Title: "Nginx", Icon: "Globe", Type: "native", Entry: "NginxPanel", Order: 60, Description: "站点 / 主配置 / 日志 / 上游负载均衡", Category: "hosts"},
			},
			Tools: []builtin.Tool{
				{
					ID:          "nginx",
					Name:        "Nginx",
					Tagline:     "高性能 Web 服务器与反向代理",
					Description: "通过 apt 安装 nginx 并启用 systemd 服务；也可在「Nginx」运维面板中一键安装与可视化管理站点/配置/日志。",
					Category:    "ops",
					Icon:        "Globe",
					Color:       "#34d399",
					Bin:         "nginx",
					VersionCmd:  "nginx -v",
					Method:      "apt",
					Pkg:         "nginx",
					NeedsSudo:   true,
					Eta:         "约 30–90 秒",
					Note:        "安装后可通过 Nginx 面板管理站点与配置。",
				},
			},
		},
	})
	builtin.RegisterNative("nginx", http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		NewHandler(builtin.GetDeps()).ServeHTTP(w, r)
	}))
}
