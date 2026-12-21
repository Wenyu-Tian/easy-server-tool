package cronmgr

import (
	"net/http"

	"github.com/nebula-console/nebula/internal/plugins/builtin"
)

// Built-in plugin manifest + native handler registration.
func init() {
	builtin.Register(builtin.Definition{
		ID:          "cron-manager",
		Name:        "计划任务",
		Version:     "1.0.0",
		Description: "远程主机定时任务可视化管理：基于 systemd timer 创建/编辑/启停/立即执行/查看日志，支持 Cron 表达式与 systemd OnCalendar，并只读展示系统现有 crontab。",
		Author:      "Nebula Console",
		Icon:        "CalendarClock",
		Color:       "#f59e0b",
		Category:    "ops",
		Permissions: []string{"hosts:read", "api:proxy", "notifications"},
		Backend:     &builtin.Backend{Mode: "native"},
		Contributes: builtin.Contributes{
			Panels: []builtin.Panel{
				{ID: "cron-manager", Title: "计划任务", Icon: "CalendarClock", Type: "native", Entry: "CronManagerPanel", Order: 66, Description: "systemd timer · Cron 表达式 · 立即执行", Category: "web"},
			},
		},
	})
	builtin.RegisterNative("cron-manager", func(deps builtin.Deps) http.Handler {
		return NewHandler(deps)
	})
}
