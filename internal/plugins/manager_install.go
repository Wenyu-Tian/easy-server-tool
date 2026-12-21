package plugins

import (
	"archive/zip"
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"time"

	"github.com/nebula-console/nebula/internal/store"
)

/* ---------------- contributions ---------------- */

// PanelContribution is a panel contributed by an enabled plugin.
type PanelContribution struct {
	PanelSpec
	PluginID   string `json:"pluginId"`
	PluginName string `json:"pluginName"`
	Color      string `json:"color,omitempty"`
	Builtin    bool   `json:"builtin"`
}

// ToolContribution is a Software Center tool contributed by an enabled plugin.
type ToolContribution struct {
	ToolSpec
	PluginID string `json:"pluginId"`
}

// SnippetContribution is a read-only quick command contributed by an enabled plugin.
type SnippetContribution struct {
	ID          string   `json:"id"`
	Name        string   `json:"name"`
	Command     string   `json:"command"`
	Description string   `json:"description"`
	Category    string   `json:"category"`
	Tags        []string `json:"tags"`
	FromPlugin  string   `json:"fromPlugin"`
	PluginName  string   `json:"pluginName"`
	ReadOnly    bool     `json:"readOnly"`
}

// ThemeContribution is a terminal theme contributed by an enabled plugin.
type ThemeContribution struct {
	ID       string            `json:"id"`
	Label    string            `json:"label"`
	Light    bool              `json:"light,omitempty"`
	Palette  map[string]string `json:"palette"`
	PluginID string            `json:"pluginId"`
}

// TerminalMenuContribution is a terminal context-menu item from an enabled plugin.
type TerminalMenuContribution struct {
	ID          string `json:"id"`
	Label       string `json:"label"`
	Command     string `json:"command"`
	Description string `json:"description,omitempty"`
	PluginID    string `json:"pluginId"`
	PluginName  string `json:"pluginName"`
}

// Contributions is the aggregated view of all enabled plugins' contribution points.
type Contributions struct {
	Tools        []ToolContribution         `json:"tools"`
	Themes       []ThemeContribution        `json:"themes"`
	Snippets     []SnippetContribution      `json:"snippets"`
	Panels       []PanelContribution        `json:"panels"`
	TerminalMenu []TerminalMenuContribution `json:"terminalMenu"`
}

// enabledEntries returns a snapshot of enabled plugin entries sorted by id.
func (m *Manager) enabledEntries() []*entry {
	m.mu.Lock()
	defer m.mu.Unlock()
	out := make([]*entry, 0, len(m.entries))
	for _, e := range m.entries {
		if e.enabled {
			out = append(out, e)
		}
	}
	sort.Slice(out, func(i, j int) bool { return out[i].manifest.ID < out[j].manifest.ID })
	return out
}

// Contributions aggregates the contribution points of all enabled plugins.
func (m *Manager) Contributions() Contributions {
	c := Contributions{
		Tools:        []ToolContribution{},
		Themes:       []ThemeContribution{},
		Snippets:     []SnippetContribution{},
		Panels:       []PanelContribution{},
		TerminalMenu: []TerminalMenuContribution{},
	}
	for _, e := range m.enabledEntries() {
		man := e.manifest
		for _, p := range man.Contributes.Panels {
			// External iframe panels fall back to the plugin's frontend entry.
			if p.Type == "iframe" && p.Entry == "" {
				p.Entry = man.DefaultFrontendEntry()
			}
			c.Panels = append(c.Panels, PanelContribution{
				PanelSpec:  p,
				PluginID:   man.ID,
				PluginName: man.Name,
				Color:      man.Color,
				Builtin:    e.builtin,
			})
		}
		for _, t := range man.Contributes.Tools {
			c.Tools = append(c.Tools, ToolContribution{ToolSpec: t, PluginID: man.ID})
		}
		for i, s := range man.Contributes.Snippets {
			tags := s.Tags
			if tags == nil {
				tags = []string{}
			}
			cat := s.Category
			if cat == "" {
				cat = "插件"
			}
			c.Snippets = append(c.Snippets, SnippetContribution{
				ID:          "plugin:" + man.ID + ":" + fmt.Sprintf("%d", i),
				Name:        s.Name,
				Command:     s.Command,
				Description: s.Description,
				Category:    cat,
				Tags:        append([]string{}, tags...),
				FromPlugin:  man.ID,
				PluginName:  man.Name,
				ReadOnly:    true,
			})
		}
		for _, th := range man.Contributes.Themes {
			pal := map[string]string{}
			for k, v := range th.Palette {
				pal[k] = v
			}
			c.Themes = append(c.Themes, ThemeContribution{
				ID:       th.ID,
				Label:    th.Label,
				Light:    th.Light,
				Palette:  pal,
				PluginID: man.ID,
			})
		}
		for _, tm := range man.Contributes.TerminalMenu {
			c.TerminalMenu = append(c.TerminalMenu, TerminalMenuContribution{
				ID:          tm.ID,
				Label:       tm.Label,
				Command:     tm.Command,
				Description: tm.Description,
				PluginID:    man.ID,
				PluginName:  man.Name,
			})
		}
	}
	return c
}

// ToolContributions returns the Software Center tools of enabled plugins, in
// plugin-id order. Tool IDs are unique across plugins (enforced at install).
func (m *Manager) ToolContributions() []ToolContribution {
	return m.Contributions().Tools
}

// EnabledPanels returns the panels contributed by enabled plugins (sorted by order).
func (m *Manager) EnabledPanels() []PanelContribution {
	ps := m.Contributions().Panels
	sort.SliceStable(ps, func(i, j int) bool { return ps[i].Order < ps[j].Order })
	return ps
}

// SnippetContributions returns the quick commands contributed by enabled plugins.
func (m *Manager) SnippetContributions() []SnippetContribution {
	return m.Contributions().Snippets
}

/* ---------------- installation ---------------- */

// InstallResult carries the installed plugin view plus any non-fatal startup warning.
type InstallResult struct {
	Plugin PluginView `json:"plugin"`
}

// toolConflictLocked checks that the manifest's tool ids do not collide with
// built-in Software Center tools or other installed/enabled plugins' tools.
func (m *Manager) toolConflictLocked(man *Manifest, selfID string) error {
	for _, t := range man.Contributes.Tools {
		if m.reservedTools[t.ID] {
			return errf(409, "工具 id「%s」与软件中心内置工具冲突，无法安装该插件", t.ID)
		}
		for id, e := range m.entries {
			if id == selfID {
				continue
			}
			for _, ot := range e.manifest.Contributes.Tools {
				if ot.ID == t.ID {
					return errf(409, "工具 id「%s」已被插件「%s」（%s）占用，无法安装该插件", t.ID, e.manifest.Name, e.manifest.ID)
				}
			}
		}
	}
	return nil
}

// InstallZip installs (or upgrades, when upgrade=true) a plugin from zip bytes.
// enable controls whether the plugin is enabled after installation.
func (m *Manager) InstallZip(data []byte, source string, enable bool, upgrade bool) (PluginView, int, error) {
	man, entries, err := inspectZip(data, false)
	if err != nil {
		return PluginView{}, StatusOf(err), err
	}
	m.mu.Lock()
	existing := m.getLocked(man.ID)
	if existing != nil {
		if existing.builtin {
			m.mu.Unlock()
			return PluginView{}, 409, errf(409, "插件 id「%s」与内置插件冲突，无法安装", man.ID)
		}
		if !upgrade {
			m.mu.Unlock()
			return PluginView{}, 409, errf(409, "插件「%s」已安装（版本 %s），如需更新请使用升级接口或先卸载", man.ID, existing.manifest.Version)
		}
	}
	if err := m.toolConflictLocked(man, man.ID); err != nil {
		m.mu.Unlock()
		return PluginView{}, StatusOf(err), err
	}
	m.mu.Unlock()

	// Extract into a temporary directory then atomically rename into place.
	if err := os.MkdirAll(m.pluginsDir, 0o700); err != nil {
		return PluginView{}, 500, errf(500, "创建插件目录失败：%s", err.Error())
	}
	tmpBase := filepath.Join(m.pluginsDir, ".tmp-"+man.ID+"-"+fmt.Sprintf("%d", time.Now().UnixNano()))
	if err := os.MkdirAll(tmpBase, 0o700); err != nil {
		return PluginView{}, 500, errf(500, "创建临时安装目录失败：%s", err.Error())
	}
	cleanupTmp := func() { _ = os.RemoveAll(tmpBase) }
	if err := extractZip(entries, tmpBase); err != nil {
		cleanupTmp()
		return PluginView{}, StatusOf(err), err
	}

	// Stop existing sidecar before swapping directories.
	var oldSC *sidecar
	if existing != nil {
		oldSC = existing.sc
		if oldSC != nil {
			oldSC.Stop()
		}
	}
	finalDir := filepath.Join(m.pluginsDir, man.ID)
	backupDir := ""
	if existing != nil && existing.installDir != "" {
		backupDir = filepath.Join(m.pluginsDir, ".old-"+man.ID+"-"+fmt.Sprintf("%d", time.Now().UnixNano()))
		if err := os.Rename(finalDir, backupDir); err != nil && !os.IsNotExist(err) {
			// Restore sidecar and fail.
			if oldSC != nil {
				_ = oldSC.Start()
			}
			cleanupTmp()
			return PluginView{}, 500, errf(500, "替换旧插件目录失败：%s", err.Error())
		}
	} else {
		_ = os.RemoveAll(finalDir)
	}
	if err := os.Rename(tmpBase, finalDir); err != nil {
		// Roll back.
		if backupDir != "" {
			_ = os.Rename(backupDir, finalDir)
		}
		if oldSC != nil {
			_ = oldSC.Start()
		}
		cleanupTmp()
		return PluginView{}, 500, errf(500, "安装插件失败：无法写入插件目录（%s）", err.Error())
	}
	if backupDir != "" {
		_ = os.RemoveAll(backupDir)
	}

	// Persist manifest hash.
	sum := sha256.Sum256(data)
	hash := hex.EncodeToString(sum[:])
	now := store.NowISO()
	installedAt := now
	if existing != nil && existing.installedAt != "" {
		installedAt = existing.installedAt
	}
	e := &entry{
		manifest:     man,
		installDir:   finalDir,
		source:       source,
		manifestHash: hash,
		installedAt:  installedAt,
		updatedAt:    now,
		enabled:      enable,
	}
	if man.Backend != nil && man.Backend.Mode == "sidecar" {
		e.sc = newSidecar(man.ID, finalDir, m.dataDir, m.apiBase, man.Backend)
	}

	m.mu.Lock()
	if m.stopped {
		m.mu.Unlock()
		_ = os.RemoveAll(finalDir)
		return PluginView{}, 503, errf(503, "服务正在关闭，无法安装插件")
	}
	m.entries[man.ID] = e
	if err := m.saveStateLocked(); err != nil {
		log.Printf("[plugins] 保存插件状态失败: %v", err)
	}
	m.mu.Unlock()

	status := 201
	if upgrade && existing != nil {
		status = 200
	}
	if enable && e.sc != nil {
		if err := e.sc.Start(); err != nil {
			// Installation succeeded; startup failure is reflected in the view.
			log.Printf("[plugins] 插件 %s sidecar 启动失败: %v", man.ID, err)
		}
	}
	return m.viewOf(e), status, nil
}

// InstallBase64 installs a plugin from a base64-encoded zip archive.
func (m *Manager) InstallBase64(b64 string, enable bool) (PluginView, int, error) {
	b64 = strings.TrimSpace(b64)
	if b64 == "" {
		return PluginView{}, 400, errf(400, "zipBase64 不能为空")
	}
	if idx := strings.Index(b64, ","); strings.HasPrefix(b64, "data:") && idx > 0 {
		b64 = b64[idx+1:]
	}
	if base64.StdEncoding.DecodedLen(len(b64)) > MaxZipBytes+1024 {
		return PluginView{}, 400, errf(400, "插件包过大：最大允许 20MB")
	}
	data, err := base64.StdEncoding.DecodeString(b64)
	if err != nil {
		if data2, err2 := base64.RawStdEncoding.DecodeString(b64); err2 == nil {
			data = data2
		} else {
			return PluginView{}, 400, errf(400, "zipBase64 不是合法的 Base64 数据")
		}
	}
	return m.InstallZip(data, "upload", enable, false)
}

// allowPrivateDownloadURL reports whether URL-based plugin installation may
// target loopback/private/link-local addresses (explicit opt-in for local
// development and tests).
func allowPrivateDownloadURL() bool {
	return strings.TrimSpace(os.Getenv("NEBULA_PLUGIN_ALLOW_PRIVATE_URL")) == "1"
}

// errBlockedDownloadHost is returned when a plugin download URL resolves to an
// internal address and NEBULA_PLUGIN_ALLOW_PRIVATE_URL is not set.
func errBlockedDownloadHost() error {
	return errf(400, "插件下载地址不允许访问内网/本机地址（如需允许请设置 NEBULA_PLUGIN_ALLOW_PRIVATE_URL=1）")
}

var (
	cgnatNet        = &net.IPNet{IP: net.IPv4(100, 64, 0, 0), Mask: net.CIDRMask(10, 32)}
	ipv6UniqueLocal = &net.IPNet{IP: net.ParseIP("fc00::"), Mask: net.CIDRMask(7, 128)}
	ipv6LinkLocal   = &net.IPNet{IP: net.ParseIP("fe80::"), Mask: net.CIDRMask(10, 128)}
	ipv6SiteLocal   = &net.IPNet{IP: net.ParseIP("fec0::"), Mask: net.CIDRMask(10, 128)}
)

// isBlockedIP reports whether ip is a loopback, private, link-local,
// unspecified, multicast or CGNAT address that a plugin download URL must not
// reach. IPv4-mapped IPv6 addresses (::ffff:a.b.c.d) are classified as IPv4.
func isBlockedIP(ip net.IP) bool {
	if len(ip) == 0 {
		return true
	}
	if ip4 := ip.To4(); ip4 != nil {
		if ip4.IsLoopback() || ip4.IsUnspecified() || ip4.IsMulticast() ||
			ip4.IsLinkLocalUnicast() || ip4.IsLinkLocalMulticast() {
			return true
		}
		if ip4[0] == 0 { // 0.0.0.0/8 "this network"
			return true
		}
		if ip4.Equal(net.IPv4bcast) {
			return true
		}
		if ip4[0] == 10 || (ip4[0] == 172 && ip4[1] >= 16 && ip4[1] <= 31) ||
			(ip4[0] == 192 && ip4[1] == 168) || (ip4[0] == 169 && ip4[1] == 254) {
			return true
		}
		if cgnatNet.Contains(ip4) {
			return true
		}
		return false
	}
	ip16 := ip.To16()
	if ip16 == nil {
		return true
	}
	if ip16.IsLoopback() || ip16.IsUnspecified() || ip16.IsMulticast() ||
		ip16.IsLinkLocalUnicast() || ip16.IsLinkLocalMulticast() {
		return true
	}
	if ipv6UniqueLocal.Contains(ip16) || ipv6LinkLocal.Contains(ip16) || ipv6SiteLocal.Contains(ip16) {
		return true
	}
	return false
}

// splitDownloadHost strips an optional port (and IPv6 brackets/zone) from a
// URL host or host:port value and returns the bare host.
func splitDownloadHost(host string) string {
	host = strings.TrimSpace(host)
	if host == "" {
		return ""
	}
	if h, _, err := net.SplitHostPort(host); err == nil {
		host = h
	} else if strings.HasPrefix(host, "[") && strings.HasSuffix(host, "]") {
		host = strings.TrimSuffix(strings.TrimPrefix(host, "["), "]")
	}
	if i := strings.IndexByte(host, '%'); i >= 0 {
		host = host[:i]
	}
	return strings.TrimSuffix(host, ".")
}

// resolveDownloadHost resolves host and validates every resulting IP. Literal
// IP hosts are validated without touching DNS.
func resolveDownloadHost(ctx context.Context, host string) ([]net.IP, error) {
	h := splitDownloadHost(host)
	if h == "" {
		return nil, errf(400, "插件下载地址不合法")
	}
	if allowPrivateDownloadURL() {
		if ip := net.ParseIP(h); ip != nil {
			return []net.IP{ip}, nil
		}
		return nil, nil
	}
	if strings.EqualFold(h, "localhost") || strings.HasSuffix(strings.ToLower(h), ".localhost") {
		return nil, errBlockedDownloadHost()
	}
	if ip := net.ParseIP(h); ip != nil {
		if isBlockedIP(ip) {
			return nil, errBlockedDownloadHost()
		}
		return []net.IP{ip}, nil
	}
	lookupCtx, cancel := context.WithTimeout(ctx, 3*time.Second)
	defer cancel()
	addrs, err := net.DefaultResolver.LookupIPAddr(lookupCtx, h)
	if err != nil {
		return nil, errf(400, "无法解析插件下载地址的主机名 %s：%s", h, err.Error())
	}
	if len(addrs) == 0 {
		return nil, errf(400, "无法解析插件下载地址的主机名 %s", h)
	}
	ips := make([]net.IP, 0, len(addrs))
	for _, a := range addrs {
		if isBlockedIP(a.IP) {
			return nil, errBlockedDownloadHost()
		}
		ips = append(ips, a.IP)
	}
	return ips, nil
}

// validateDownloadHost rejects hosts that resolve to internal/loopback
// addresses unless NEBULA_PLUGIN_ALLOW_PRIVATE_URL=1.
func validateDownloadHost(ctx context.Context, host string) error {
	_, err := resolveDownloadHost(ctx, host)
	return err
}

// newURLTransport builds the HTTP transport used for plugin downloads. The
// dialer resolves the host itself, validates every address and connects to a
// validated IP directly, preventing DNS-rebinding bypasses of the URL check.
func newURLTransport() *http.Transport {
	dialer := &net.Dialer{Timeout: 10 * time.Second, KeepAlive: 30 * time.Second}
	return &http.Transport{
		Proxy: nil,
		DialContext: func(ctx context.Context, network, addr string) (net.Conn, error) {
			host, port, err := net.SplitHostPort(addr)
			if err != nil {
				return nil, err
			}
			if allowPrivateDownloadURL() {
				return dialer.DialContext(ctx, network, addr)
			}
			ips, err := resolveDownloadHost(ctx, host)
			if err != nil {
				return nil, err
			}
			if len(ips) == 0 || net.ParseIP(splitDownloadHost(host)) != nil {
				return dialer.DialContext(ctx, network, addr)
			}
			var lastErr error
			for _, ip := range ips {
				conn, derr := dialer.DialContext(ctx, network, net.JoinHostPort(ip.String(), port))
				if derr == nil {
					return conn, nil
				}
				lastErr = derr
			}
			if lastErr == nil {
				lastErr = fmt.Errorf("无可用地址")
			}
			return nil, lastErr
		},
		TLSHandshakeTimeout:   10 * time.Second,
		ResponseHeaderTimeout: 20 * time.Second,
		IdleConnTimeout:       30 * time.Second,
		MaxIdleConns:          4,
	}
}

var urlClient = &http.Client{
	Timeout:   20 * time.Second,
	Transport: newURLTransport(),
	CheckRedirect: func(req *http.Request, via []*http.Request) error {
		if len(via) >= 5 {
			return fmt.Errorf("重定向次数过多")
		}
		if req.URL.Scheme != "http" && req.URL.Scheme != "https" {
			return fmt.Errorf("仅支持 http/https 重定向")
		}
		if err := validateDownloadHost(req.Context(), req.URL.Host); err != nil {
			return err
		}
		return nil
	},
}

// DownloadZip fetches a plugin archive from an http(s) URL (≤ 20MB, 20s timeout).
func DownloadZip(rawURL string) ([]byte, error) {
	rawURL = strings.TrimSpace(rawURL)
	if rawURL == "" {
		return nil, errf(400, "url 不能为空")
	}
	u, err := url.Parse(rawURL)
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" {
		return nil, errf(400, "插件下载地址不合法：仅支持 http:// 或 https:// 链接")
	}
	if err := validateDownloadHost(context.Background(), u.Host); err != nil {
		return nil, err
	}
	req, err := http.NewRequest(http.MethodGet, rawURL, nil)
	if err != nil {
		return nil, errf(400, "插件下载地址不合法")
	}
	req.Header.Set("User-Agent", "NebulaConsole-PluginInstaller/1.0")
	resp, err := urlClient.Do(req)
	if err != nil {
		var pe *Error
		if errors.As(err, &pe) {
			return nil, pe
		}
		return nil, errf(400, "下载插件失败：无法连接 %s（%s）", u.Host, err.Error())
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return nil, errf(400, "下载插件失败：远端返回 HTTP %d", resp.StatusCode)
	}
	if resp.ContentLength > MaxZipBytes {
		return nil, errf(400, "插件包过大：最大允许 20MB")
	}
	data, err := io.ReadAll(io.LimitReader(resp.Body, MaxZipBytes+1))
	if err != nil {
		return nil, errf(400, "下载插件失败：读取响应中断")
	}
	if len(data) > MaxZipBytes {
		return nil, errf(400, "插件包过大：最大允许 20MB")
	}
	return data, nil
}

// InstallURL downloads and installs a plugin from an http(s) URL.
func (m *Manager) InstallURL(rawURL string, enable bool) (PluginView, int, error) {
	data, err := DownloadZip(rawURL)
	if err != nil {
		return PluginView{}, StatusOf(err), err
	}
	u, _ := url.Parse(strings.TrimSpace(rawURL))
	source := "url"
	if u != nil && u.Host != "" {
		source = "url:" + u.Host
	}
	return m.InstallZip(data, source, enable, false)
}

/* ---------------- samples ---------------- */

// SamplePlugin describes a bundled example plugin in examples/plugins.
type SamplePlugin struct {
	ID          string `json:"id"`
	Name        string `json:"name"`
	Version     string `json:"version"`
	Description string `json:"description"`
	Icon        string `json:"icon"`
	Color       string `json:"color"`
	Category    string `json:"category"`
	Kind        string `json:"kind"` // data | iframe | sidecar
	Installed   bool   `json:"installed"`
	Enabled     bool   `json:"enabled"`
	HasZip      bool   `json:"hasZip"`
}

// Samples lists the example plugins found in the examples directory.
func (m *Manager) Samples() []SamplePlugin {
	m.mu.Lock()
	dir := m.examples
	manual := m.examplesManual
	m.mu.Unlock()
	if manual && dir == "" {
		return []SamplePlugin{}
	}
	if dir == "" {
		return []SamplePlugin{}
	}
	des, err := os.ReadDir(dir)
	if err != nil {
		return []SamplePlugin{}
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	out := []SamplePlugin{}
	for _, de := range des {
		if !de.IsDir() || strings.HasPrefix(de.Name(), ".") || de.Name() == "dist" {
			continue
		}
		srcDir := filepath.Join(dir, de.Name())
		data, err := os.ReadFile(filepath.Join(srcDir, "plugin.json"))
		if err != nil {
			continue
		}
		man, err := ParseManifest(data, false)
		if err != nil || man.ID != de.Name() {
			continue
		}
		kind := "data"
		if man.Backend != nil && man.Backend.Mode == "sidecar" {
			kind = "sidecar"
		} else if man.DefaultFrontendEntry() != "" {
			kind = "iframe"
		}
		installed := false
		enabled := false
		if e, ok := m.entries[man.ID]; ok && !e.builtin {
			installed = true
			enabled = e.enabled
		}
		out = append(out, SamplePlugin{
			ID:          man.ID,
			Name:        man.Name,
			Version:     man.Version,
			Description: man.Description,
			Icon:        man.Icon,
			Color:       man.Color,
			Category:    man.Category,
			Kind:        kind,
			Installed:   installed,
			Enabled:     enabled,
			HasZip:      fileExists(filepath.Join(dir, "dist", man.ID+".zip")),
		})
	}
	sort.SliceStable(out, func(i, j int) bool { return out[i].ID < out[j].ID })
	return out
}

func fileExists(p string) bool {
	st, err := os.Stat(p)
	return err == nil && !st.IsDir()
}

// sampleZipData loads the zip bytes for a sample plugin: prefers the prebuilt
// examples/plugins/dist/<id>.zip, otherwise zips the sample directory on the fly.
func (m *Manager) sampleZipData(id string) ([]byte, error) {
	if !rePluginID.MatchString(id) {
		return nil, errf(400, "示例插件 id「%s」不合法", id)
	}
	m.mu.Lock()
	dir := m.examples
	m.mu.Unlock()
	if dir == "" {
		return nil, errf(404, "未找到示例插件目录（examples/plugins）")
	}
	distZip := filepath.Join(dir, "dist", id+".zip")
	if data, err := os.ReadFile(distZip); err == nil {
		return data, nil
	}
	srcDir := filepath.Join(dir, id)
	if st, err := os.Stat(filepath.Join(srcDir, "plugin.json")); err != nil || st.IsDir() {
		return nil, errf(404, "示例插件「%s」不存在", id)
	}
	return zipDirectory(srcDir)
}

// InstallSample installs a bundled example plugin.
func (m *Manager) InstallSample(id string, enable bool) (PluginView, int, error) {
	data, err := m.sampleZipData(id)
	if err != nil {
		return PluginView{}, StatusOf(err), err
	}
	return m.InstallZip(data, "sample", enable, false)
}

// zipDirectory creates an in-memory zip archive of dir (files at archive root).
func zipDirectory(dir string) ([]byte, error) {
	var buf bytes.Buffer
	zw := zip.NewWriter(&buf)
	base, err := filepath.Abs(dir)
	if err != nil {
		return nil, errf(500, "解析示例插件目录失败")
	}
	err = filepath.Walk(base, func(p string, info os.FileInfo, walkErr error) error {
		if walkErr != nil {
			return walkErr
		}
		if info.IsDir() {
			return nil
		}
		if !info.Mode().IsRegular() {
			return nil
		}
		if strings.HasPrefix(info.Name(), ".") {
			return nil
		}
		rel, err := filepath.Rel(base, p)
		if err != nil {
			return err
		}
		hdr, err := zip.FileInfoHeader(info)
		if err != nil {
			return err
		}
		hdr.Name = filepath.ToSlash(rel)
		hdr.Method = zip.Deflate
		w, err := zw.CreateHeader(hdr)
		if err != nil {
			return err
		}
		f, err := os.Open(p)
		if err != nil {
			return err
		}
		_, copyErr := io.Copy(w, f)
		f.Close()
		return copyErr
	})
	if err != nil {
		_ = zw.Close()
		return nil, errf(500, "打包示例插件失败：%s", err.Error())
	}
	if err := zw.Close(); err != nil {
		return nil, errf(500, "打包示例插件失败：%s", err.Error())
	}
	return buf.Bytes(), nil
}

// Manifest returns a copy of a plugin's manifest (used by the API for proxy).
func (m *Manager) Manifest(id string) (*Manifest, bool) {
	m.mu.Lock()
	defer m.mu.Unlock()
	e := m.entries[id]
	if e == nil {
		return nil, false
	}
	return e.manifest, true
}

// Runtime returns the sidecar token/port and enabled/builtin flags for proxying.
func (m *Manager) Runtime(id string) (exists bool, enabled bool, builtin bool, backendMode string, port int, token string) {
	m.mu.Lock()
	defer m.mu.Unlock()
	e := m.entries[id]
	if e == nil {
		return false, false, false, "", 0, ""
	}
	mode := "none"
	if e.manifest.Backend != nil {
		mode = e.manifest.Backend.Mode
	}
	if e.sc != nil {
		st, p, _ := e.sc.Status()
		if st == StatusRunning {
			port = p
			token = e.sc.Token()
		}
	}
	return true, e.enabled, e.builtin, mode, port, token
}

// jsonUnmarshal helper kept for future extension points.
var _ = json.Unmarshal
