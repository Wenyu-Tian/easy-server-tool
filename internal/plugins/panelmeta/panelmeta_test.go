package panelmeta_test

import (
	"path/filepath"
	"testing"

	"github.com/nebula-console/nebula/internal/plugins"
	"github.com/nebula-console/nebula/internal/plugins/builtin"
	"github.com/nebula-console/nebula/internal/store"

	_ "github.com/nebula-console/nebula/internal/apphost"
	_ "github.com/nebula-console/nebula/internal/cronmgr"
	_ "github.com/nebula-console/nebula/internal/dbmgr"
	_ "github.com/nebula-console/nebula/internal/dockermgr"
	_ "github.com/nebula-console/nebula/internal/monitor"
	_ "github.com/nebula-console/nebula/internal/nebulaedeploy"
	_ "github.com/nebula-console/nebula/internal/nginx"
	_ "github.com/nebula-console/nebula/internal/nginxwiz"
	_ "github.com/nebula-console/nebula/internal/ngssl"
	_ "github.com/nebula-console/nebula/internal/ngstats"
	_ "github.com/nebula-console/nebula/internal/servershield"
	_ "github.com/nebula-console/nebula/internal/wenyubots"
)

// This package is a separate test binary so blank-importing the built-in
// plugin packages (and registering them in the global builtin registry) does
// not leak into the isolated internal/plugins tests.
func newTestManager(t *testing.T) *plugins.Manager {
	t.Helper()
	t.Setenv("CONSOLE_ENCRYPTION_KEY", "00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff")
	dir := t.TempDir()
	db, err := store.Open(dir)
	if err != nil {
		t.Fatalf("store.Open: %v", err)
	}
	t.Cleanup(func() { _ = db.Close() })
	m := plugins.New(dir, db)
	m.SetExamplesDir(filepath.Join("..", "..", "..", "examples", "plugins"))
	return m
}

// TestBuiltinPanelsMetadata verifies built-in plugin panels carry description
// and category through Contributions(), and that the 12 built-in panels match
// the documented category mapping (order/icon/color/title included).
func TestBuiltinPanelsMetadata(t *testing.T) {
	// 自定义内置插件须在 manager 初始化前注册（New 时枚举 builtin.All）。
	builtin.Register(builtin.Definition{
		ID:      "meta-builtin",
		Name:    "元数据内置插件",
		Version: "1.0.0",
		Contributes: builtin.Contributes{
			Panels: []builtin.Panel{{ID: "meta-builtin", Title: "元数据面板", Description: "带说明的内置面板", Category: "extension", Icon: "Puzzle", Type: "native", Entry: "MetaPanel", Order: 80}},
		},
	})
	builtin.Register(builtin.Definition{
		ID:      "meta-default",
		Name:    "默认分类内置插件",
		Version: "1.0.0",
		Contributes: builtin.Contributes{
			Panels: []builtin.Panel{{ID: "meta-default", Title: "默认分类面板", Type: "native", Entry: "DefaultPanel", Order: 90}},
		},
	})
	m := newTestManager(t)
	want := map[string]struct {
		category string
		desc     string
		order    int
		icon     string
		color    string
		title    string
	}{
		"nginx":            {"hosts", "站点 / 主配置 / 日志 / 上游负载均衡", 60, "Globe", "#34d399", "Nginx"},
		"nginx-wizard":     {"web", "静态 / PHP / Node / Java / Go 一键建站", 62, "Wand2", "#a78bfa", "建站向导"},
		"nginx-ssl":        {"web", "Let's Encrypt / 自签 / 上传 · 到期提醒", 63, "ShieldCheck", "#22d3ee", "SSL 证书"},
		"nginx-stats":      {"web", "PV/UV · 状态码 · Top 路径 · 趋势图", 64, "BarChart3", "#22d3ee", "访问统计"},
		"apps-manager":     {"web", "Node / Java / Go / Python 应用托管", 65, "Boxes", "#38bdf8", "应用管理"},
		"cron-manager":     {"web", "systemd timer · Cron 表达式 · 立即执行", 66, "CalendarClock", "#f59e0b", "计划任务"},
		"docker-manager":   {"web", "容器 / 镜像 / 网络 / 卷 可视化管理", 67, "Container", "#2496ed", "Docker"},
		"monitor-center":   {"monitor", "指标趋势 · 阈值规则 · Webhook 通知", 68, "Activity", "#f43f5e", "监控告警"},
		"database-manager": {"data", "PostgreSQL / MySQL · SQL 控制台 · 备份", 70, "Database", "#22d3ee", "数据库"},
		"wenyu-bots":       {"extension", "多 bot 会话 · 项目工作区 · 任务编排 · Needs you", 72, "Bot", "#22d3ee", "Bots"},
		"server-shield":    {"monitor", "防火墙 · SSH · 安全评分 · 网站/PHP 安全 · 入侵防御 · 系统加固 · 扫描感知", 74, "ShieldAlert", "#f43f5e", "安全卫士"},
		"nebula-deploy":    {"extension", "应用发布 · 蓝绿切换 · 自动回滚 · 托管数据库 · HTTPS 域名", 76, "Rocket", "#f97316", "NEBULA Deploy"},
	}
	got := map[string]plugins.PanelContribution{}
	panels := m.EnabledPanels()
	for _, p := range panels {
		got[p.ID] = p
	}
	for id, w := range want {
		p, ok := got[id]
		if !ok {
			t.Errorf("缺少内置面板贡献 %s（实际：%v）", id, keysOfPanels(got))
			continue
		}
		if p.Description != w.desc {
			t.Errorf("%s description = %q，期望 %q", id, p.Description, w.desc)
		}
		if p.Category != w.category {
			t.Errorf("%s category = %q，期望 %q", id, p.Category, w.category)
		}
		if p.Order != w.order || p.Icon != w.icon || p.Color != w.color || p.Title != w.title || !p.Builtin {
			t.Errorf("%s 元数据异常: %+v", id, p)
		}
		if len([]rune(p.Description)) > plugins.PanelDescriptionMaxRunes {
			t.Errorf("%s description 超出 %d 字符", id, plugins.PanelDescriptionMaxRunes)
		}
	}
	// 面板顺序：EnabledPanels 应按 order 升序
	for i := 1; i < len(panels); i++ {
		if panels[i-1].Order > panels[i].Order {
			t.Errorf("EnabledPanels 未按 order 升序: %d > %d", panels[i-1].Order, panels[i].Order)
		}
	}

	// 自定义内置插件的 description/category 同样透传到 Contributions()
	cs2 := m.Contributions()
	found := false
	for _, p := range cs2.Panels {
		if p.ID == "meta-builtin" {
			found = true
			if p.Description != "带说明的内置面板" || p.Category != "extension" || !p.Builtin {
				t.Fatalf("内置面板 description/category 未透传: %+v", p)
			}
		}
	}
	if !found {
		t.Fatalf("未找到 meta-builtin 面板贡献")
	}
	// 缺省 category 的内置面板应归一化为 extension
	for _, p := range m.Contributions().Panels {
		if p.ID == "meta-default" && p.Category != "extension" {
			t.Fatalf("缺省 category 应归一化为 extension，实际 %q", p.Category)
		}
	}
}

func keysOfPanels(m map[string]plugins.PanelContribution) []string {
	out := make([]string, 0, len(m))
	for k := range m {
		out = append(out, k)
	}
	return out
}
