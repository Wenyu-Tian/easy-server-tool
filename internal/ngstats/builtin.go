package ngstats

import (
	"net/http"
	"sync"

	"github.com/nebula-console/nebula/internal/plugins/builtin"
)

var (
	handlerOnce sync.Once
	handlerInst http.Handler
)

// Built-in plugin manifest + native handler registration.
func init() {
	builtin.Register(builtin.Definition{
		ID:          "nginx-stats",
		Name:        "Nginx 访问统计",
		Version:     "1.0.0",
		Description: "Nginx 访问日志分析：PV/UV、状态码分布、Top 路径/来源/User-Agent/IP、流量趋势与错误日志摘要；自动发现 nginx 配置中的 access_log / error_log，只读分析。",
		Author:      "Nebula Console",
		Homepage:    "https://nginx.org/",
		Icon:        "BarChart3",
		Color:       "#22d3ee",
		Category:    "ops",
		Permissions: []string{"hosts:read", "api:proxy"},
		Backend:     &builtin.Backend{Mode: "native"},
		Contributes: builtin.Contributes{
			Panels: []builtin.Panel{
				{ID: "nginx-stats", Title: "访问统计", Icon: "BarChart3", Type: "native", Entry: "NginxStatsPanel", Order: 64, Description: "PV/UV · 状态码 · Top 路径 · 趋势图", Category: "web"},
			},
		},
	})
	builtin.RegisterNative("nginx-stats", http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		handlerOnce.Do(func() {
			// NewHandler reads builtin.GetDeps() lazily per request, so the
			// singleton keeps the in-memory parse cache across requests.
			handlerInst = NewHandler(builtin.GetDeps())
		})
		handlerInst.ServeHTTP(w, r)
	}))
}
