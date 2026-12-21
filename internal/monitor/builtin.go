package monitor

import (
	"github.com/nebula-console/nebula/internal/plugins/builtin"
)

// Built-in plugin manifest + native handler registration.
func init() {
	builtin.Register(builtin.Definition{
		ID:          PluginID,
		Name:        "监控告警",
		Version:     "1.0.0",
		Description: "主机指标采集与趋势、阈值告警规则（CPU/内存/磁盘/负载/Swap/站点/主机/Nginx/进程）、Webhook 与站内浏览器通知、告警历史，以及 fail2ban 可视化管理（jail 状态、封禁/解封、重载配置）。",
		Author:      "Nebula Console",
		Homepage:    "https://github.com/fail2ban/fail2ban",
		Icon:        "Activity",
		Color:       "#f43f5e",
		Category:    "ops",
		Permissions: []string{"hosts:read", "api:proxy", "notifications"},
		Backend:     &builtin.Backend{Mode: "native"},
		Contributes: builtin.Contributes{
			Panels: []builtin.Panel{
				{ID: PluginID, Title: "监控告警", Icon: "Activity", Type: "native", Entry: "MonitorCenterPanel", Order: 68, Description: "指标趋势 · 阈值规则 · Webhook 通知", Category: "monitor"},
			},
			Tools: []builtin.Tool{
				{
					ID:          "fail2ban",
					Name:        "Fail2ban",
					Tagline:     "防暴力破解守护进程",
					Description: "通过 apt 安装 fail2ban 并启用 systemd 服务；也可在「监控告警 → 安全防护」面板中可视化管理 jail、封禁/解封 IP 与重载配置。",
					Category:    "ops",
					Icon:        "Shield",
					Color:       "#f43f5e",
					Bin:         "fail2ban-client",
					VersionCmd:  "fail2ban-client --version",
					Method:      "apt",
					Pkg:         "fail2ban",
					NeedsSudo:   true,
					Eta:         "约 20–60 秒",
					Note:        "安装后可在监控告警面板的「安全防护」标签页管理。",
				},
			},
		},
	})
	// A single long-lived handler instance keeps the in-memory engine (store,
	// series ring, fail counters, cooldowns and background collector) shared
	// across all requests. Host deps are resolved lazily from builtin.GetDeps().
	builtin.RegisterNative(PluginID, NewHandlerWithDeps(Deps{}))
}
