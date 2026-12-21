package plugins

import (
	"archive/zip"
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/nebula-console/nebula/internal/plugins/builtin"
	"github.com/nebula-console/nebula/internal/store"
)

func zipBytes(t *testing.T, files map[string]string) []byte {
	t.Helper()
	var buf bytes.Buffer
	zw := zip.NewWriter(&buf)
	for name, content := range files {
		w, err := zw.Create(name)
		if err != nil {
			t.Fatalf("zip create %s: %v", name, err)
		}
		if _, err := w.Write([]byte(content)); err != nil {
			t.Fatalf("zip write %s: %v", name, err)
		}
	}
	if err := zw.Close(); err != nil {
		t.Fatalf("zip close: %v", err)
	}
	return buf.Bytes()
}

const validManifest = `{
  "id": "demo-plugin",
  "name": "Demo 插件",
  "version": "1.0.0",
  "description": "测试插件",
  "icon": "Puzzle",
  "color": "#22d3ee",
  "category": "utility",
  "permissions": ["hosts:read", "api:proxy"],
  "contributes": {
    "panels": [{"id": "demo", "title": "Demo", "type": "iframe", "entry": "ui/index.html", "order": 50}],
    "tools": [{"id": "demo-tree", "name": "Demo tree", "tagline": "t", "description": "d", "category": "utility", "icon": "FolderTree", "color": "#4ade80", "bin": "tree", "versionCmd": "tree --version", "method": "apt", "pkg": "tree", "needsSudo": true, "eta": "约 15 秒"}],
    "snippets": [{"name": "Demo 命令", "command": "echo demo", "description": "d", "category": "插件", "tags": ["demo"]}],
    "themes": [{"id": "demo-theme", "label": "Demo Theme", "palette": {"background": "#000000", "foreground": "#ffffff", "cursor": "#00ffff", "cursorAccent": "#000000", "selectionBackground": "rgba(0,255,255,0.3)", "black": "#111111", "red": "#ff0000", "green": "#00ff00", "yellow": "#ffff00", "blue": "#0000ff", "magenta": "#ff00ff", "cyan": "#00ffff", "white": "#eeeeee", "brightBlack": "#333333", "brightRed": "#ff5555", "brightGreen": "#55ff55", "brightYellow": "#ffff55", "brightBlue": "#5555ff", "brightMagenta": "#ff55ff", "brightCyan": "#55ffff", "brightWhite": "#ffffff"}}],
    "terminalMenu": [{"id": "demo-menu", "label": "Demo 菜单", "command": "echo demo", "description": "d"}]
  },
  "backend": {"mode": "none"}
}`

func TestManifestValidation(t *testing.T) {
	m, err := ParseManifest([]byte(validManifest), false)
	if err != nil {
		t.Fatalf("合法清单应通过校验: %v", err)
	}
	if m.ID != "demo-plugin" || len(m.Permissions) != 2 || len(m.Contributes.Tools) != 1 {
		t.Fatalf("解析结果异常: %+v", m)
	}
	if m.Backend.Mode != "none" {
		t.Fatalf("backend.mode = %q", m.Backend.Mode)
	}

	cases := []struct {
		name string
		mut  func(map[string]any)
		want string
	}{
		{"缺少名称", func(d map[string]any) { delete(d, "name") }, "名称"},
		{"非法 id 大写", func(d map[string]any) { d["id"] = "Bad_ID" }, "id"},
		{"非法 id 过短", func(d map[string]any) { d["id"] = "a" }, "id"},
		{"缺少版本", func(d map[string]any) { delete(d, "version") }, "version"},
		{"非法版本", func(d map[string]any) { d["version"] = "v1" }, "版本号"},
		{"未知权限", func(d map[string]any) { d["permissions"] = []string{"root:all"} }, "不支持的权限"},
		{"重复权限", func(d map[string]any) { d["permissions"] = []string{"hosts:read", "hosts:read"} }, "重复"},
		{"非法颜色", func(d map[string]any) { d["color"] = "red; drop" }, "颜色"},
		{"第三方 native 面板", func(d map[string]any) {
			d["contributes"].(map[string]any)["panels"] = []any{map[string]any{"id": "p", "title": "P", "type": "native", "entry": "X"}}
		}, "native"},
		{"iframe 入口越界", func(d map[string]any) {
			d["contributes"].(map[string]any)["panels"] = []any{map[string]any{"id": "p", "title": "P", "type": "iframe", "entry": "../x.html"}}
		}, "相对"},
		{"工具 method 非法", func(d map[string]any) {
			tools := d["contributes"].(map[string]any)["tools"].([]any)
			tools[0].(map[string]any)["method"] = "curl"
		}, "method"},
		{"工具包名注入", func(d map[string]any) {
			tools := d["contributes"].(map[string]any)["tools"].([]any)
			tools[0].(map[string]any)["pkg"] = "tree; rm -rf /"
		}, "apt 包名"},
		{"工具 versionCmd 注入", func(d map[string]any) {
			tools := d["contributes"].(map[string]any)["tools"].([]any)
			tools[0].(map[string]any)["versionCmd"] = "tree --version && id"
		}, "versionCmd"},
		{"主题缺少颜色", func(d map[string]any) {
			themes := d["contributes"].(map[string]any)["themes"].([]any)
			delete(themes[0].(map[string]any)["palette"].(map[string]any), "brightWhite")
		}, "brightWhite"},
		{"主题非法键", func(d map[string]any) {
			themes := d["contributes"].(map[string]any)["themes"].([]any)
			themes[0].(map[string]any)["palette"].(map[string]any)["evil"] = "#000000"
		}, "不支持的调色板键"},
		{"sidecar 绝对路径", func(d map[string]any) {
			d["backend"] = map[string]any{"mode": "sidecar", "command": []string{"/bin/sh", "-c", "id"}}
		}, "绝对路径"},
		{"sidecar 环境变量 NEBULA_ 前缀", func(d map[string]any) {
			d["backend"] = map[string]any{"mode": "sidecar", "command": []string{"node", "server.js"}, "env": map[string]string{"NEBULA_PLUGIN_TOKEN": "x"}}
		}, "NEBULA_"},
		{"sidecar healthPath 非法", func(d map[string]any) {
			d["backend"] = map[string]any{"mode": "sidecar", "command": []string{"node", "server.js"}, "healthPath": "health"}
		}, "healthPath"},
		{"第三方 native 后端", func(d map[string]any) {
			d["backend"] = map[string]any{"mode": "native"}
		}, "native"},
		{"未知 backend mode", func(d map[string]any) {
			d["backend"] = map[string]any{"mode": "daemon"}
		}, "backend.mode"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			var doc map[string]any
			if err := json.Unmarshal([]byte(validManifest), &doc); err != nil {
				t.Fatal(err)
			}
			tc.mut(doc)
			raw, _ := json.Marshal(doc)
			_, err := ParseManifest(raw, false)
			if err == nil {
				t.Fatalf("应校验失败")
			}
			if !strings.Contains(err.Error(), tc.want) {
				t.Fatalf("错误信息应包含 %q，实际：%v", tc.want, err)
			}
			if StatusOf(err) != 400 {
				t.Fatalf("状态码应为 400，实际 %d", StatusOf(err))
			}
		})
	}

	// 未知字段应被拒绝（防止拼写错误静默忽略）
	if _, err := ParseManifest([]byte(`{"id":"demo-plugin","name":"X","version":"1.0.0","unknownField":1}`), false); err == nil {
		t.Fatalf("未知字段应被拒绝")
	}
}

func TestZipSafety(t *testing.T) {
	goodFiles := map[string]string{"plugin.json": validManifest, "ui/index.html": "<html></html>"}

	t.Run("合法 zip（根目录清单）", func(t *testing.T) {
		data := zipBytes(t, goodFiles)
		m, entries, err := inspectZip(data, false)
		if err != nil {
			t.Fatalf("应通过: %v", err)
		}
		if m.ID != "demo-plugin" || len(entries) != 2 {
			t.Fatalf("解析异常: id=%s entries=%d", m.ID, len(entries))
		}
	})

	t.Run("单一顶层目录包裹", func(t *testing.T) {
		data := zipBytes(t, map[string]string{
			"demo-plugin/plugin.json":   validManifest,
			"demo-plugin/ui/index.html": "<html></html>",
			"__MACOSX/._plugin.json":    "junk",
		})
		m, entries, err := inspectZip(data, false)
		if err != nil {
			t.Fatalf("应通过: %v", err)
		}
		if m.ID != "demo-plugin" {
			t.Fatalf("id=%s", m.ID)
		}
		for _, e := range entries {
			if strings.HasPrefix(e.rel, "__MACOSX") {
				t.Fatalf("顶层目录外的文件应被忽略: %s", e.rel)
			}
		}
	})

	t.Run("路径穿越拒绝", func(t *testing.T) {
		data := zipBytes(t, map[string]string{"plugin.json": validManifest, "ui/index.html": "<html></html>", "../evil.txt": "x"})
		_, _, err := inspectZip(data, false)
		if err == nil || !strings.Contains(err.Error(), "越界") {
			t.Fatalf("应拒绝越界路径，实际: %v", err)
		}
	})

	t.Run("嵌套穿越拒绝", func(t *testing.T) {
		data := zipBytes(t, map[string]string{"plugin.json": validManifest, "ui/index.html": "<html></html>", "ui/../../evil.txt": "x"})
		_, _, err := inspectZip(data, false)
		if err == nil {
			t.Fatalf("应拒绝")
		}
	})

	t.Run("绝对路径拒绝", func(t *testing.T) {
		data := zipBytes(t, map[string]string{"plugin.json": validManifest, "ui/index.html": "<html></html>", "/etc/evil": "x"})
		_, _, err := inspectZip(data, false)
		if err == nil || !strings.Contains(err.Error(), "绝对路径") {
			t.Fatalf("应拒绝绝对路径，实际: %v", err)
		}
	})

	t.Run("无 plugin.json 拒绝", func(t *testing.T) {
		data := zipBytes(t, map[string]string{"ui/index.html": "<html></html>"})
		_, _, err := inspectZip(data, false)
		if err == nil || !strings.Contains(err.Error(), "plugin.json") {
			t.Fatalf("应提示缺少 plugin.json，实际: %v", err)
		}
	})

	t.Run("多个 plugin.json 拒绝", func(t *testing.T) {
		data := zipBytes(t, map[string]string{"plugin.json": validManifest, "other/plugin.json": validManifest, "ui/index.html": "<html></html>"})
		_, _, err := inspectZip(data, false)
		if err == nil || !strings.Contains(err.Error(), "多个") {
			t.Fatalf("应拒绝多个清单，实际: %v", err)
		}
	})

	t.Run("入口文件缺失拒绝", func(t *testing.T) {
		data := zipBytes(t, map[string]string{"plugin.json": validManifest})
		_, _, err := inspectZip(data, false)
		if err == nil || !strings.Contains(err.Error(), "入口文件") {
			t.Fatalf("应提示缺少入口文件，实际: %v", err)
		}
	})

	t.Run("sidecar 相对可执行文件未在包内拒绝", func(t *testing.T) {
		man := strings.Replace(validManifest, `"backend": {"mode": "none"}`, `"backend": {"mode": "sidecar", "command": ["./bin/not-exist.sh"]}`, 1)
		data := zipBytes(t, map[string]string{"plugin.json": man, "ui/index.html": "<html></html>"})
		_, _, err := inspectZip(data, false)
		if err == nil || !strings.Contains(err.Error(), "未包含") {
			t.Fatalf("应提示 sidecar 可执行文件未包含，实际: %v", err)
		}
	})

	t.Run("sidecar 相对可执行文件在包内通过", func(t *testing.T) {
		man := strings.Replace(validManifest, `"backend": {"mode": "none"}`, `"backend": {"mode": "sidecar", "command": ["./bin/run.sh"]}`, 1)
		data := zipBytes(t, map[string]string{"plugin.json": man, "ui/index.html": "<html></html>", "bin/run.sh": "#!/bin/sh\n"})
		if _, _, err := inspectZip(data, false); err != nil {
			t.Fatalf("应通过: %v", err)
		}
	})

	t.Run("非 zip 拒绝", func(t *testing.T) {
		_, _, err := inspectZip([]byte("not a zip"), false)
		if err == nil || !strings.Contains(err.Error(), "zip") {
			t.Fatalf("应拒绝非 zip，实际: %v", err)
		}
	})

	t.Run("过大 zip 拒绝", func(t *testing.T) {
		big := make([]byte, MaxZipBytes+1)
		_, _, err := inspectZip(big, false)
		if err == nil || !strings.Contains(err.Error(), "过大") {
			t.Fatalf("应拒绝过大包，实际: %v", err)
		}
	})

	t.Run("符号链接拒绝", func(t *testing.T) {
		var buf bytes.Buffer
		zw := zip.NewWriter(&buf)
		hdr := &zip.FileHeader{Name: "link", Method: zip.Store}
		hdr.SetMode(os.ModeSymlink | 0o777)
		w, _ := zw.CreateHeader(hdr)
		_, _ = w.Write([]byte("/etc/passwd"))
		w2, _ := zw.Create("plugin.json")
		_, _ = w2.Write([]byte(validManifest))
		w3, _ := zw.Create("ui/index.html")
		_, _ = w3.Write([]byte("<html></html>"))
		_ = zw.Close()
		_, _, err := inspectZip(buf.Bytes(), false)
		if err == nil || !strings.Contains(err.Error(), "符号链接") {
			t.Fatalf("应拒绝符号链接，实际: %v", err)
		}
	})

	t.Run("声明解压过大拒绝", func(t *testing.T) {
		// Header claims > 100MB uncompressed: craft a zip with a huge zero file is expensive;
		// instead use a payload that compresses to tiny but is 101MB.
		big := make([]byte, MaxUnzipBytes+1024)
		data := zipBytes(t, map[string]string{"plugin.json": validManifest, "ui/index.html": "<html></html>", "ui/big.bin": string(big)})
		_, _, err := inspectZip(data, false)
		if err == nil || !strings.Contains(err.Error(), "过大") {
			t.Fatalf("应拒绝解压过大包，实际: %v", err)
		}
	})
}

func newTestManager(t *testing.T) (*Manager, string) {
	t.Helper()
	t.Setenv("CONSOLE_ENCRYPTION_KEY", "00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff")
	dir := t.TempDir()
	db, err := store.Open(dir)
	if err != nil {
		t.Fatalf("store.Open: %v", err)
	}
	t.Cleanup(func() { _ = db.Close() })
	m := New(dir, db)
	m.SetExamplesDir(filepath.Join("..", "..", "examples", "plugins"))
	return m, dir
}

func TestInstallLifecycle(t *testing.T) {
	m, dir := newTestManager(t)
	data := zipBytes(t, map[string]string{"plugin.json": validManifest, "ui/index.html": "<html>demo</html>"})

	view, status, err := m.InstallZip(data, "upload", true, false)
	if err != nil {
		t.Fatalf("安装失败: %v", err)
	}
	if status != 201 {
		t.Fatalf("安装状态码 = %d", status)
	}
	if view.ID != "demo-plugin" || !view.Enabled || view.Builtin || !view.Removable || view.Status != StatusRunning {
		t.Fatalf("安装后视图异常: %+v", view)
	}
	// 目录已写入
	if _, err := os.Stat(filepath.Join(dir, "plugins", "demo-plugin", "plugin.json")); err != nil {
		t.Fatalf("插件目录未创建: %v", err)
	}
	// 重复安装 → 409
	if _, status, err := m.InstallZip(data, "upload", true, false); err == nil || status != 409 {
		t.Fatalf("重复安装应返回 409，实际 status=%d err=%v", status, err)
	}
	// 与内置工具冲突（claude-code）→ 拒绝
	m.SetReservedToolIDs([]string{"claude-code"})
	conflict := strings.Replace(validManifest, `"id": "demo-tree"`, `"id": "claude-code"`, 1)
	conflict = strings.Replace(conflict, `"id": "demo-plugin"`, `"id": "conflict-plugin"`, 1)
	cdata := zipBytes(t, map[string]string{"plugin.json": conflict, "ui/index.html": "<html></html>"})
	if _, status, err := m.InstallZip(cdata, "upload", true, false); err == nil || status != 409 || !strings.Contains(err.Error(), "冲突") {
		t.Fatalf("工具冲突应返回 409，实际 status=%d err=%v", status, err)
	}

	// 贡献点
	cs := m.Contributions()
	if len(cs.Panels) != 1 || cs.Panels[0].PluginID != "demo-plugin" || cs.Panels[0].Title != "Demo" {
		t.Fatalf("panels 贡献异常: %+v", cs.Panels)
	}
	if len(cs.Tools) != 1 || cs.Tools[0].PluginID != "demo-plugin" {
		t.Fatalf("tools 贡献异常: %+v", cs.Tools)
	}
	if len(cs.Snippets) != 1 || cs.Snippets[0].FromPlugin != "demo-plugin" || !cs.Snippets[0].ReadOnly {
		t.Fatalf("snippets 贡献异常: %+v", cs.Snippets)
	}
	if len(cs.Themes) != 1 || cs.Themes[0].ID != "demo-theme" || cs.Themes[0].PluginID != "demo-plugin" {
		t.Fatalf("themes 贡献异常: %+v", cs.Themes)
	}
	if len(cs.TerminalMenu) != 1 || cs.TerminalMenu[0].PluginID != "demo-plugin" {
		t.Fatalf("terminalMenu 贡献异常: %+v", cs.TerminalMenu)
	}

	// 静态资源解析
	p, err := m.AssetPath("demo-plugin", "ui/index.html")
	if err != nil || !strings.HasSuffix(p, "ui/index.html") {
		t.Fatalf("AssetPath: %v %s", err, p)
	}
	if _, err := m.AssetPath("demo-plugin", "../plugin.json"); err == nil {
		t.Fatalf("AssetPath 应拒绝穿越")
	}

	// 禁用 → 贡献点消失、资源不可访问
	v, err := m.Disable("demo-plugin")
	if err != nil || v.Enabled || v.Status != StatusStopped {
		t.Fatalf("禁用失败: %+v %v", v, err)
	}
	if len(m.Contributions().Tools) != 0 {
		t.Fatalf("禁用后贡献点应消失")
	}
	if _, err := m.AssetPath("demo-plugin", "ui/index.html"); err == nil || StatusOf(err) != 409 {
		t.Fatalf("禁用后资源应返回 409，实际: %v", err)
	}
	// 启用恢复
	v, err = m.Enable("demo-plugin")
	if err != nil || !v.Enabled || v.Status != StatusRunning {
		t.Fatalf("启用失败: %+v %v", v, err)
	}
	if len(m.Contributions().Tools) != 1 {
		t.Fatalf("启用后贡献点应恢复")
	}

	// 持久化：重启 manager 后状态保持
	m2 := New(dir, m.db)
	v2, err := m2.Get("demo-plugin")
	if err != nil || !v2.Enabled || v2.Version != "1.0.0" {
		t.Fatalf("重启后状态未保持: %+v %v", v2, err)
	}

	// 卸载
	if err := m.Uninstall("demo-plugin"); err != nil {
		t.Fatalf("卸载失败: %v", err)
	}
	if _, err := m.Get("demo-plugin"); err == nil || StatusOf(err) != 404 {
		t.Fatalf("卸载后仍可查询: %v", err)
	}
	if _, err := os.Stat(filepath.Join(dir, "plugins", "demo-plugin")); !os.IsNotExist(err) {
		t.Fatalf("卸载后目录未删除")
	}
	// 重启后不再列出
	m3 := New(dir, m.db)
	if _, err := m3.Get("demo-plugin"); err == nil {
		t.Fatalf("重启后仍列出已卸载插件")
	}
}

func TestUpgrade(t *testing.T) {
	m, _ := newTestManager(t)
	data := zipBytes(t, map[string]string{"plugin.json": validManifest, "ui/index.html": "<html>v1</html>"})
	if _, _, err := m.InstallZip(data, "upload", true, false); err != nil {
		t.Fatalf("安装失败: %v", err)
	}
	v2Manifest := strings.Replace(validManifest, `"version": "1.0.0"`, `"version": "1.1.0"`, 1)
	data2 := zipBytes(t, map[string]string{"plugin.json": v2Manifest, "ui/index.html": "<html>v2</html>"})
	v, status, err := m.InstallZip(data2, "upload", true, true)
	if err != nil || status != 200 || v.Version != "1.1.0" {
		t.Fatalf("升级失败: status=%d v=%+v err=%v", status, v, err)
	}
	body, _ := os.ReadFile(filepath.Join(m.PluginsDir(), "demo-plugin", "ui", "index.html"))
	if string(body) != "<html>v2</html>" {
		t.Fatalf("升级后文件未替换: %q", string(body))
	}
}

func TestBuiltinNotRemovable(t *testing.T) {
	builtin.Register(builtin.Definition{
		ID:      "test-builtin",
		Name:    "测试内置插件",
		Version: "1.0.0",
		Contributes: builtin.Contributes{
			Panels: []builtin.Panel{{ID: "test-builtin", Title: "测试", Icon: "Globe", Type: "native", Entry: "TestPanel", Order: 60}},
			Tools:  []builtin.Tool{{ID: "test-builtin-tool", Name: "Test Tool", Tagline: "t", Description: "d", Category: "ops", Icon: "Globe", Color: "#34d399", Bin: "tree", VersionCmd: "tree --version", Method: "apt", Pkg: "tree", NeedsSudo: true, Eta: "约 15 秒"}},
		},
	})
	m, _ := newTestManager(t)
	v, err := m.Get("test-builtin")
	if err != nil {
		t.Fatalf("内置插件未列出: %v", err)
	}
	if !v.Builtin || v.Removable || !v.Enabled || v.Status != StatusRunning {
		t.Fatalf("内置插件视图异常: %+v", v)
	}
	if err := m.Uninstall("test-builtin"); err == nil || StatusOf(err) != 400 {
		t.Fatalf("内置插件卸载应返回 400，实际: %v", err)
	}
	// 与内置插件 id 冲突的 zip → 409
	data := zipBytes(t, map[string]string{"plugin.json": strings.Replace(validManifest, `"id": "demo-plugin"`, `"id": "test-builtin"`, 1), "ui/index.html": "<html></html>"})
	if _, status, err := m.InstallZip(data, "upload", true, false); err == nil || status != 409 {
		t.Fatalf("与内置 id 冲突应返回 409，实际 status=%d err=%v", status, err)
	}
	// 内置插件禁用/启用
	if v, err := m.Disable("test-builtin"); err != nil || v.Enabled || v.Status != StatusStopped {
		t.Fatalf("内置插件禁用失败: %+v %v", v, err)
	}
	if len(m.Contributions().Panels) != 0 {
		t.Fatalf("内置插件禁用后贡献点应消失")
	}
	if v, err := m.Enable("test-builtin"); err != nil || !v.Enabled || v.Status != StatusRunning {
		t.Fatalf("内置插件启用失败: %+v %v", v, err)
	}
	if err := m.Uninstall("test-builtin"); err == nil {
		t.Fatalf("内置插件再次卸载仍应失败")
	}
}

func TestToolConflictBetweenPlugins(t *testing.T) {
	m, _ := newTestManager(t)
	data := zipBytes(t, map[string]string{"plugin.json": validManifest, "ui/index.html": "<html></html>"})
	if _, _, err := m.InstallZip(data, "upload", false, false); err != nil {
		t.Fatalf("安装第一个插件失败: %v", err)
	}
	other := strings.Replace(validManifest, `"id": "demo-plugin"`, `"id": "other-plugin"`, 1)
	odata := zipBytes(t, map[string]string{"plugin.json": other, "ui/index.html": "<html></html>"})
	if _, status, err := m.InstallZip(odata, "upload", true, false); err == nil || status != 409 || !strings.Contains(err.Error(), "demo-plugin") {
		t.Fatalf("跨插件工具 id 冲突应返回 409，实际 status=%d err=%v", status, err)
	}
	// 禁用的插件已安装时其工具不应出现在贡献中，但冲突仍应拒绝（避免启用时冲突）
	if _, err := m.Disable("demo-plugin"); err != nil {
		t.Fatal(err)
	}
	if _, status, err := m.InstallZip(odata, "upload", true, false); err == nil || status != 409 {
		t.Fatalf("即使占用插件已禁用，工具 id 冲突仍应拒绝: status=%d err=%v", status, err)
	}
}

func TestSidecarLifecycle(t *testing.T) {
	m, dir := newTestManager(t)
	// 使用示例 sysinfo-sidecar（需要 node）
	if _, err := os.Stat(filepath.Join("..", "..", "examples", "plugins", "sysinfo-sidecar", "server.js")); err != nil {
		t.Skip("examples/plugins/sysinfo-sidecar 不存在")
	}
	v, status, err := m.InstallSample("sysinfo-sidecar", true)
	if err != nil {
		t.Fatalf("安装 sysinfo-sidecar 失败: %v (status %d)", err, status)
	}
	if v.Status != StatusRunning || v.Port <= 0 || !v.HasBackend {
		t.Fatalf("sidecar 未运行: %+v", v)
	}
	port := v.Port
	exists, enabled, isBuiltin, mode, rport, token := m.Runtime("sysinfo-sidecar")
	if !exists || !enabled || isBuiltin || mode != "sidecar" || rport != port || token == "" {
		t.Fatalf("Runtime 异常: %v %v %v %v %d %q", exists, enabled, isBuiltin, mode, rport, token)
	}
	// 无 token 直连被拒
	resp, err := http.Get("http://127.0.0.1:" + itoa(port) + "/api/info")
	if err != nil {
		t.Fatalf("直连 sidecar 失败: %v", err)
	}
	resp.Body.Close()
	if resp.StatusCode != 401 {
		t.Fatalf("无 token 直连应返回 401，实际 %d", resp.StatusCode)
	}
	// 带 token 直连成功
	req, _ := http.NewRequest(http.MethodGet, "http://127.0.0.1:"+itoa(port)+"/api/info", nil)
	req.Header.Set("X-Nebula-Plugin-Token", token)
	resp, err = http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("带 token 直连失败: %v", err)
	}
	var info map[string]any
	_ = json.NewDecoder(resp.Body).Decode(&info)
	resp.Body.Close()
	if info["pluginId"] != "sysinfo-sidecar" || info["hostname"] == "" || info["pid"] == nil {
		t.Fatalf("sidecar 响应异常: %+v", info)
	}
	// 日志
	lr, err := m.Logs("sysinfo-sidecar", 50)
	if err != nil || !lr.Running || len(lr.Lines) == 0 {
		t.Fatalf("日志异常: %+v %v", lr, err)
	}
	// 健康探测
	h, err := m.Health("sysinfo-sidecar")
	if err != nil || h["ok"] != true {
		t.Fatalf("健康检查异常: %+v %v", h, err)
	}

	// 重启
	v2, err := m.Restart("sysinfo-sidecar")
	if err != nil || v2.Status != StatusRunning || v2.Port <= 0 {
		t.Fatalf("重启失败: %+v %v", v2, err)
	}

	// 禁用 → 停止
	v3, err := m.Disable("sysinfo-sidecar")
	if err != nil || v3.Status != StatusStopped || v3.Enabled {
		t.Fatalf("禁用后状态异常: %+v %v", v3, err)
	}
	if _, err := m.Restart("sysinfo-sidecar"); err == nil {
		t.Fatalf("禁用状态下重启应失败")
	}
	// 启用恢复
	v4, err := m.Enable("sysinfo-sidecar")
	if err != nil || v4.Status != StatusRunning {
		t.Fatalf("重新启用失败: %+v %v", v4, err)
	}
	// 卸载
	if err := m.Uninstall("sysinfo-sidecar"); err != nil {
		t.Fatalf("卸载失败: %v", err)
	}
	if _, err := os.Stat(filepath.Join(dir, "plugins", "sysinfo-sidecar")); !os.IsNotExist(err) {
		t.Fatalf("卸载后目录未清理")
	}
	m.StopAll()
}

func TestSidecarCrashRestartAndBadSidecar(t *testing.T) {
	m, _ := newTestManager(t)
	// 坏 sidecar：启动即退出
	badManifest := `{
	  "id": "bad-sidecar", "name": "坏 Sidecar", "version": "1.0.0",
	  "contributes": {},
	  "backend": {"mode": "sidecar", "command": ["node", "-e", "console.error('boom: 故意失败'); process.exit(1)"], "startTimeoutMs": 3000}
	}`
	badZip := zipBytes(t, map[string]string{"plugin.json": badManifest})
	v, status, err := m.InstallZip(badZip, "upload", true, false)
	if err != nil {
		t.Fatalf("坏 sidecar 安装本身应成功（状态记录 error）: status=%d err=%v", status, err)
	}
	if v.Status != StatusError || v.LastError == "" {
		t.Fatalf("坏 sidecar 应标记 error + lastError: %+v", v)
	}
	lr, _ := m.Logs("bad-sidecar", 50)
	foundErr := false
	for _, l := range lr.Lines {
		if strings.Contains(l.Line, "boom") {
			foundErr = true
		}
	}
	if !foundErr {
		t.Fatalf("日志应包含 stderr 输出 boom，实际: %+v", lr.Lines)
	}
	// 卸载清理
	if err := m.Uninstall("bad-sidecar"); err != nil {
		t.Fatalf("卸载坏 sidecar 失败: %v", err)
	}

	// 启动超时 sidecar
	slowManifest := `{
	  "id": "slow-sidecar", "name": "慢 Sidecar", "version": "1.0.0",
	  "contributes": {},
	  "backend": {"mode": "sidecar", "command": ["node", "-e", "console.log('starting slowly'); setInterval(()=>{}, 1000);"], "healthPath": "/health", "startTimeoutMs": 600}
	}`
	slowZip := zipBytes(t, map[string]string{"plugin.json": slowManifest})
	v2, _, err := m.InstallZip(slowZip, "upload", true, false)
	if err != nil {
		t.Fatalf("慢 sidecar 安装失败: %v", err)
	}
	if v2.Status != StatusError || !strings.Contains(v2.LastError, "超时") {
		t.Fatalf("超时 sidecar 应标记 error（超时）: %+v", v2)
	}
	if err := m.Uninstall("slow-sidecar"); err != nil {
		t.Fatalf("卸载慢 sidecar 失败: %v", err)
	}

	// 崩溃自动重启：使用示例 sysinfo-sidecar 的 POST /api/crash
	if _, err := os.Stat(filepath.Join("..", "..", "examples", "plugins", "sysinfo-sidecar", "server.js")); err != nil {
		t.Skip("examples/plugins/sysinfo-sidecar 不存在")
	}
	vs, _, err := m.InstallSample("sysinfo-sidecar", true)
	if err != nil || vs.Status != StatusRunning {
		t.Fatalf("安装 sysinfo-sidecar 失败: %+v %v", vs, err)
	}
	_, _, _, _, port, token := m.Runtime("sysinfo-sidecar")
	req, _ := http.NewRequest(http.MethodPost, "http://127.0.0.1:"+itoa(port)+"/api/crash", nil)
	req.Header.Set("X-Nebula-Plugin-Token", token)
	resp, err := http.DefaultClient.Do(req)
	if err == nil {
		resp.Body.Close()
	}
	// 等待自动重启（0.5s 退避 + 启动时间）
	deadline := time.Now().Add(8 * time.Second)
	var recovered PluginView
	for time.Now().Before(deadline) {
		cur, _ := m.Get("sysinfo-sidecar")
		if cur.Status == StatusRunning && cur.Port != 0 && cur.Port != port {
			recovered = cur
			break
		}
		time.Sleep(150 * time.Millisecond)
	}
	if recovered.Status != StatusRunning || recovered.Port == port {
		cur, _ := m.Get("sysinfo-sidecar")
		t.Fatalf("崩溃后应自动重启并分配新端口: %+v", cur)
	}
	_ = m.Uninstall("sysinfo-sidecar")
}

func TestSamplesAndURLInstall(t *testing.T) {
	m, _ := newTestManager(t)
	samples := m.Samples()
	if len(samples) < 3 {
		t.Fatalf("应发现 3 个示例插件，实际 %d: %+v", len(samples), samples)
	}
	kinds := map[string]string{}
	for _, s := range samples {
		kinds[s.ID] = s.Kind
	}
	if kinds["theme-neon"] != "data" || kinds["hello-panel"] != "iframe" || kinds["sysinfo-sidecar"] != "sidecar" {
		t.Fatalf("示例插件类型异常: %+v", kinds)
	}
	// 从示例安装 theme-neon
	v, status, err := m.InstallSample("theme-neon", true)
	if err != nil || status != 201 || v.ID != "theme-neon" {
		t.Fatalf("安装示例失败: %d %+v %v", status, v, err)
	}
	// 未知示例 → 404
	if _, status, _ := m.InstallSample("nope", true); status != 404 {
		t.Fatalf("未知示例应 404，实际 %d", status)
	}

	// 从 URL 安装：本地临时 HTTP 服务器提供 zip
	zipData := zipBytes(t, map[string]string{"plugin.json": validManifest, "ui/index.html": "<html>url</html>"})
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/demo.zip":
			w.Header().Set("Content-Type", "application/zip")
			_, _ = w.Write(zipData)
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()
	v2, status, err := m.InstallURL(srv.URL+"/demo.zip", true)
	if err != nil || status != 201 || v2.ID != "demo-plugin" || !strings.HasPrefix(v2.Source, "url:127.0.0.1") {
		t.Fatalf("URL 安装失败: %d %+v %v", status, v2, err)
	}
	// 404 URL → 400 中文错误
	if _, status, err := m.InstallURL(srv.URL+"/missing.zip", true); err == nil || status != 400 || !strings.Contains(err.Error(), "HTTP 404") {
		t.Fatalf("404 URL 应返回中文 400，实际 status=%d err=%v", status, err)
	}
	// 非 http 协议 → 400
	if _, status, err := m.InstallURL("file:///etc/passwd", true); err == nil || status != 400 {
		t.Fatalf("file:// 应被拒绝，实际 status=%d err=%v", status, err)
	}
}

func itoa(n int) string {
	return strings.TrimSpace(strings.Join([]string{intToStr(n)}, ""))
}

func intToStr(n int) string {
	if n == 0 {
		return "0"
	}
	var b [20]byte
	i := len(b)
	neg := n < 0
	if neg {
		n = -n
	}
	for n > 0 {
		i--
		b[i] = byte('0' + n%10)
		n /= 10
	}
	if neg {
		i--
		b[i] = '-'
	}
	return string(b[i:])
}

// TestPanelMetadataValidation verifies the description/category panel fields:
// old manifests stay compatible, valid new fields pass, invalid category and
// over-long descriptions are rejected with 400 Chinese errors.
func TestPanelMetadataValidation(t *testing.T) {
	withPanel := func(extra map[string]any) string {
		var doc map[string]any
		if err := json.Unmarshal([]byte(validManifest), &doc); err != nil {
			t.Fatal(err)
		}
		panel := doc["contributes"].(map[string]any)["panels"].([]any)[0].(map[string]any)
		for k, v := range extra {
			panel[k] = v
		}
		raw, _ := json.Marshal(doc)
		return string(raw)
	}

	t.Run("旧 manifest 无新字段仍兼容", func(t *testing.T) {
		m, err := ParseManifest([]byte(validManifest), false)
		if err != nil {
			t.Fatalf("旧清单应通过: %v", err)
		}
		p := m.Contributes.Panels[0]
		if p.Category != "extension" {
			t.Fatalf("缺省 category 应为 extension，实际 %q", p.Category)
		}
		if p.Description != "" {
			t.Fatalf("缺省 description 应为空，实际 %q", p.Description)
		}
	})

	t.Run("合法 description/category 通过", func(t *testing.T) {
		desc := "自定义面板说明"
		m, err := ParseManifest([]byte(withPanel(map[string]any{"description": desc, "category": "web"})), false)
		if err != nil {
			t.Fatalf("合法新字段应通过: %v", err)
		}
		p := m.Contributes.Panels[0]
		if p.Description != desc || p.Category != "web" {
			t.Fatalf("字段未保留: %+v", p)
		}
	})

	t.Run("全部合法 category 枚举通过", func(t *testing.T) {
		for _, c := range []string{"core", "hosts", "web", "data", "monitor", "extension"} {
			if _, err := ParseManifest([]byte(withPanel(map[string]any{"category": c})), false); err != nil {
				t.Fatalf("category %q 应合法: %v", c, err)
			}
		}
	})

	t.Run("非法 category → 400 中文错误", func(t *testing.T) {
		_, err := ParseManifest([]byte(withPanel(map[string]any{"category": "evil"})), false)
		if err == nil {
			t.Fatalf("非法 category 应被拒绝")
		}
		if StatusOf(err) != 400 {
			t.Fatalf("状态码应为 400，实际 %d", StatusOf(err))
		}
		if !strings.Contains(err.Error(), "category") || !strings.Contains(err.Error(), "不受支持") {
			t.Fatalf("错误信息应为中文并提示 category，实际：%v", err)
		}
	})

	t.Run("description 超长 → 400 中文错误", func(t *testing.T) {
		long := strings.Repeat("长", PanelDescriptionMaxRunes+1)
		_, err := ParseManifest([]byte(withPanel(map[string]any{"description": long})), false)
		if err == nil {
			t.Fatalf("超长 description 应被拒绝")
		}
		if StatusOf(err) != 400 {
			t.Fatalf("状态码应为 400，实际 %d", StatusOf(err))
		}
		if !strings.Contains(err.Error(), "description") || !strings.Contains(err.Error(), "120") {
			t.Fatalf("错误信息应提示 description 长度上限，实际：%v", err)
		}
		// 恰好 120 字符（含首尾空白去除后）应通过
		ok := strings.Repeat("长", PanelDescriptionMaxRunes)
		if _, err := ParseManifest([]byte(withPanel(map[string]any{"description": "  " + ok + "  "})), false); err != nil {
			t.Fatalf("120 字符应通过: %v", err)
		}
	})

	t.Run("description 去除首尾空白", func(t *testing.T) {
		m, err := ParseManifest([]byte(withPanel(map[string]any{"description": "  说明  "})), false)
		if err != nil {
			t.Fatal(err)
		}
		if m.Contributes.Panels[0].Description != "说明" {
			t.Fatalf("应去除首尾空白，实际 %q", m.Contributes.Panels[0].Description)
		}
	})
}
