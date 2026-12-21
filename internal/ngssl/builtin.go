package ngssl

import (
	"net/http"

	"github.com/nebula-console/nebula/internal/plugins/builtin"
)

// Built-in plugin manifest + native handler registration (id: nginx-ssl).
func init() {
	builtin.Register(builtin.Definition{
		ID:          "nginx-ssl",
		Name:        "SSL 证书管理",
		Version:     "1.0.0",
		Description: "Nginx SSL 证书管理：Let's Encrypt 申请/续期、上传自定义证书、自签证书、强制 HTTPS 跳转与证书到期提醒；所有改动均经 nginx -t 校验并自动备份回滚。",
		Author:      "Nebula Console",
		Homepage:    "https://letsencrypt.org/",
		Icon:        "ShieldCheck",
		Color:       "#22d3ee",
		Category:    "ops",
		Permissions: []string{"hosts:read", "api:proxy", "notifications"},
		Backend:     &builtin.Backend{Mode: "native"},
		Contributes: builtin.Contributes{
			Panels: []builtin.Panel{
				{ID: "nginx-ssl", Title: "SSL 证书", Icon: "ShieldCheck", Type: "native", Entry: "NginxSslPanel", Order: 63, Description: "Let's Encrypt / 自签 / 上传 · 到期提醒", Category: "web"},
			},
		},
	})
	builtin.RegisterNative("nginx-ssl", func(deps builtin.Deps) http.Handler {
		return NewHandler(deps)
	})
}
