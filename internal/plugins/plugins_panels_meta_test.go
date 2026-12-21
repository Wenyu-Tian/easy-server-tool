package plugins

import (
	"strings"
	"testing"
)

// TestInstalledPanelMetadataPassthrough verifies an external iframe plugin's
// description/category survive installation and appear in contributions.
func TestInstalledPanelMetadataPassthrough(t *testing.T) {
	m, _ := newTestManager(t)
	man := strings.Replace(validManifest,
		`"panels": [{"id": "demo", "title": "Demo", "type": "iframe", "entry": "ui/index.html", "order": 50}]`,
		`"panels": [{"id": "demo", "title": "Demo", "description": "外部示例面板", "category": "monitor", "icon": "Activity", "type": "iframe", "entry": "ui/index.html", "order": 50}]`, 1)
	if man == validManifest {
		t.Fatalf("测试夹具替换失败")
	}
	data := zipBytes(t, map[string]string{"plugin.json": man, "ui/index.html": "<html></html>"})
	if _, _, err := m.InstallZip(data, "upload", true, false); err != nil {
		t.Fatalf("安装失败: %v", err)
	}
	found := false
	for _, p := range m.Contributions().Panels {
		if p.PluginID == "demo-plugin" && p.ID == "demo" {
			found = true
			if p.Description != "外部示例面板" || p.Category != "monitor" || p.Icon != "Activity" {
				t.Fatalf("外部插件面板元数据未透传: %+v", p)
			}
			if p.Color != "#22d3ee" || p.Builtin {
				t.Fatalf("外部插件面板 color/builtin 异常: %+v", p)
			}
		}
	}
	if !found {
		t.Fatalf("未找到 demo 面板贡献")
	}

	// 非法 category 的 manifest 安装应被拒绝（400 中文）
	bad := strings.Replace(validManifest, `"id": "demo-plugin"`, `"id": "bad-cat-plugin"`, 1)
	bad = strings.Replace(bad, `"title": "Demo", "type": "iframe"`, `"title": "Demo", "category": "bogus", "type": "iframe"`, 1)
	badData := zipBytes(t, map[string]string{"plugin.json": bad, "ui/index.html": "<html></html>"})
	_, status, err := m.InstallZip(badData, "upload", true, false)
	if err == nil || status != 400 {
		t.Fatalf("非法 category 应返回 400，实际 status=%d err=%v", status, err)
	}
	if !strings.Contains(err.Error(), "不受支持") || !strings.Contains(err.Error(), "category") {
		t.Fatalf("错误信息应为中文并含 category: %v", err)
	}
}
