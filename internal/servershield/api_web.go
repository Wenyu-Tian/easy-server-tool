package servershield

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path"
	"path/filepath"
	"strings"
	"time"
)

/* ------------------------------ shared request helpers ------------------------------ */

// decodeOptionalJSON decodes a JSON body into dst but treats an empty body as
// an empty request (no error). Body size is capped at 1MB.
func decodeOptionalJSON(r *http.Request, dst any) error {
	if r == nil || r.Body == nil {
		return nil
	}
	defer r.Body.Close()
	data, err := io.ReadAll(io.LimitReader(r.Body, maxJSONBodyBytes+1))
	if err != nil {
		return errors.New("读取请求体失败")
	}
	if len(data) > maxJSONBodyBytes {
		return errBodyTooLarge
	}
	if len(strings.TrimSpace(string(data))) == 0 {
		return nil
	}
	if err := json.Unmarshal(data, dst); err != nil {
		return errors.New("请求体不是合法的 JSON")
	}
	return nil
}

// siteToMap converts the site struct into a camelCase map (for detail views
// that merge extra fields).
func siteToMap(s WebSite) map[string]any {
	m := map[string]any{}
	b, err := json.Marshal(s)
	if err == nil {
		_ = json.Unmarshal(b, &m)
	}
	return m
}

// combinedSnippet builds the full preview of the main + server snippets.
func combinedSnippet(site WebSite, cfg SiteShieldCfg) (mainSnippet, serverSnippet, combined string) {
	mainSnippet = BuildWAFSnippet(site, cfg)
	serverSnippet = BuildServerSnippet(site, cfg)
	mainPath, incPath := SiteSnippetPaths(site.ID)
	combined = fmt.Sprintf("# ===== %s (http 上下文) =====\n%s\n# ===== %s (server{} 上下文，include 到站点 server 块) =====\n%s",
		mainPath, strings.TrimRight(mainSnippet, "\n"), incPath, strings.TrimRight(serverSnippet, "\n"))
	return
}

/* ------------------------------ routes ------------------------------ */

// registerWeb registers the 网站安全 / PHP 网站安全 endpoints.
func (a *App) registerWeb(mux *http.ServeMux) {
	mux.HandleFunc("GET /web/sites", a.handleWebSites)
	mux.HandleFunc("GET /web/sites/{id}", a.handleWebSiteDetail)
	mux.HandleFunc("POST /web/sites/{id}/waf", a.handleWebSiteWAF)
	mux.HandleFunc("POST /web/sites/{id}/ratelimit", a.handleWebSiteRateLimit)
	mux.HandleFunc("POST /web/sites/{id}/ip-rules", a.handleWebSiteIPRules)

	mux.HandleFunc("GET /web/sites/{id}/integrity", a.handleWebIntegrityGet)
	mux.HandleFunc("POST /web/sites/{id}/integrity/baseline", a.handleWebIntegrityBaseline)
	mux.HandleFunc("POST /web/sites/{id}/integrity/scan", a.handleWebIntegrityScan)
	mux.HandleFunc("POST /web/sites/{id}/integrity/restore", a.handleWebIntegrityRestore)

	mux.HandleFunc("POST /web/webshell/scan", a.handleWebshellScan)
	mux.HandleFunc("GET /web/webshell/latest", a.handleWebshellLatest)
	mux.HandleFunc("POST /web/webshell/quarantine", a.handleWebshellQuarantine)
	mux.HandleFunc("POST /web/webshell/delete", a.handleWebshellDelete)

	// PHP 网站安全
	mux.HandleFunc("GET /php/status", a.handlePHPStatus)
	mux.HandleFunc("GET /php/findings", a.handlePHPFindings)
	mux.HandleFunc("POST /php/fix", a.handlePHPFix)
	mux.HandleFunc("POST /php/pool", a.handlePHPPool)
	mux.HandleFunc("GET /php/sites", a.handlePHPSites)
	mux.HandleFunc("POST /php/scan", a.handlePHPScan)
	mux.HandleFunc("GET /php/scan/latest", a.handlePHPScanLatest)
}

/* ------------------------------ sites ------------------------------ */

func (a *App) webSitesCached(ctx context.Context, refresh bool) ([]WebSite, error) {
	if refresh {
		return a.DiscoverSites(ctx)
	}
	v, err := a.cached("web-sites", 15*time.Second, func() (any, error) {
		return a.DiscoverSites(ctx)
	})
	if err != nil {
		return nil, err
	}
	if sites, ok := v.([]WebSite); ok {
		return sites, nil
	}
	return a.DiscoverSites(ctx)
}

func (a *App) handleWebSites(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	refresh := r.URL.Query().Get("refresh") == "1"
	sites, err := a.webSitesCached(ctx, refresh)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "发现站点失败："+err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"sites":          sites,
		"items":          sites,
		"total":          len(sites),
		"nginxAvailable": a.NginxAvailable(ctx),
	})
}

func (a *App) handleWebSiteDetail(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	id := r.PathValue("id")
	site, ok, err := a.FindSite(ctx, id)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "读取站点失败："+err.Error())
		return
	}
	if !ok {
		writeErr(w, http.StatusNotFound, "站点不存在")
		return
	}
	cfg := a.getSiteCfg(ctx, id)
	mainSnippet, serverSnippet, combined := combinedSnippet(site, cfg)
	mainPath, incPath := SiteSnippetPaths(site.ID)
	m := siteToMap(site)
	m["site"] = site
	m["snippet"] = combined
	m["mainSnippet"] = mainSnippet
	m["serverSnippet"] = serverSnippet
	m["snippetPath"] = incPath
	m["mainPath"] = mainPath
	m["mainSnippetPath"] = mainPath
	m["includePath"] = incPath
	m["nginxAvailable"] = a.NginxAvailable(ctx)
	m["config"] = cfg
	warning := ""
	if site.ConfigFile == "" {
		warning = "未找到站点 Nginx 配置文件，仅保存配置"
	}
	m["warning"] = warning
	writeJSON(w, http.StatusOK, m)
}

// respondSiteApply writes the common response for WAF/rate-limit/IP-rule updates.
func respondSiteApply(w http.ResponseWriter, out siteApplyOutcome, err error, dryRun bool, message string) {
	if err != nil {
		var nerr *nginxConfigError
		if errors.As(err, &nerr) {
			writeErr(w, http.StatusBadRequest, nerr.Error())
			return
		}
		writeErr(w, http.StatusInternalServerError, err.Error())
		return
	}
	combined := fmt.Sprintf("# ===== %s (http 上下文) =====\n%s\n# ===== %s (server{} 上下文，include 到站点 server 块) =====\n%s",
		out.MainPath, strings.TrimRight(out.MainSnippet, "\n"), out.IncludePath, strings.TrimRight(out.ServerSnippet, "\n"))
	resp := map[string]any{
		"ok":            true,
		"site":          out.Site,
		"snapshot":      siteToMap(out.Site),
		"snippet":       combined,
		"mainSnippet":   out.MainSnippet,
		"serverSnippet": out.ServerSnippet,
		"snippetPath":   out.IncludePath,
		"mainPath":      out.MainPath,
		"diff":          out.Diff,
		"dryRun":        dryRun,
		"written":       out.Written,
	}
	if out.Warning != "" {
		resp["warning"] = out.Warning
	}
	if message != "" {
		resp["message"] = message
	}
	writeJSON(w, http.StatusOK, resp)
}

func (a *App) loadSiteForWrite(w http.ResponseWriter, r *http.Request) (WebSite, bool) {
	id := r.PathValue("id")
	// Always bypass the discovery cache before mutating config.
	site, ok, err := a.FindSite(r.Context(), id)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "读取站点失败："+err.Error())
		return WebSite{}, false
	}
	if !ok {
		writeErr(w, http.StatusNotFound, "站点不存在")
		return WebSite{}, false
	}
	return site, true
}

func (a *App) handleWebSiteWAF(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	site, ok := a.loadSiteForWrite(w, r)
	if !ok {
		return
	}
	var req struct {
		Enabled bool      `json:"enabled"`
		Mode    string    `json:"mode"`
		Rules   *WAFRules `json:"rules"`
		DryRun  bool      `json:"dryRun"`
	}
	if err := decodeOptionalJSON(r, &req); err != nil {
		writeDecodeErr(w, err)
		return
	}
	mode := strings.ToLower(strings.TrimSpace(req.Mode))
	switch mode {
	case "":
		if req.Enabled {
			mode = "observe"
		} else {
			mode = "off"
		}
	case "off":
		req.Enabled = false
	case "observe", "block":
		if strings.TrimSpace(req.Mode) != "" {
			req.Enabled = true
		}
	default:
		writeErr(w, http.StatusBadRequest, "无效的 WAF 模式（仅支持 observe 或 block）")
		return
	}
	if !req.Enabled && mode != "off" {
		mode = "off"
	}
	cfg := a.getSiteCfg(ctx, site.ID)
	rules := cfg.WAF.Rules
	if req.Rules != nil {
		rules = *req.Rules
	} else if rules == (WAFRules{}) {
		rules = AllWAFRules()
	}
	cfg.WAF = WAFConfig{Enabled: req.Enabled, Mode: mode, Rules: rules}
	out, err := a.applySiteConfig(ctx, site, cfg, req.DryRun)
	if err == nil && !req.DryRun {
		a.audit("shield-web", fmt.Sprintf("更新站点 WAF 配置：%s（%s，%s）", site.Name, map[bool]string{true: "启用", false: "关闭"}[req.Enabled], mode), "", "", map[string]any{
			"action": "waf", "siteId": site.ID, "enabled": req.Enabled, "mode": mode, "rules": rules,
		})
	}
	respondSiteApply(w, out, err, req.DryRun, "WAF 配置已保存，请执行 nginx -t 校验并 reload 生效")
}

func (a *App) handleWebSiteRateLimit(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	site, ok := a.loadSiteForWrite(w, r)
	if !ok {
		return
	}
	var req struct {
		Enabled       bool   `json:"enabled"`
		RatePerMinute int    `json:"ratePerMinute"`
		Burst         int    `json:"burst"`
		ZoneKey       string `json:"zoneKey"`
		DryRun        bool   `json:"dryRun"`
	}
	if err := decodeOptionalJSON(r, &req); err != nil {
		writeDecodeErr(w, err)
		return
	}
	zoneKey := strings.ToLower(strings.TrimSpace(req.ZoneKey))
	if zoneKey == "" {
		zoneKey = "ip"
	}
	if zoneKey != "ip" && zoneKey != "uri" {
		writeErr(w, http.StatusBadRequest, "zoneKey 仅支持 ip 或 uri")
		return
	}
	rate := req.RatePerMinute
	if req.Enabled && (rate < 1 || rate > 6000) {
		writeErr(w, http.StatusBadRequest, "ratePerMinute 取值范围为 1-6000")
		return
	}
	if rate < 0 || rate > 6000 {
		writeErr(w, http.StatusBadRequest, "ratePerMinute 取值范围为 1-6000")
		return
	}
	if req.Burst < 0 || req.Burst > 10000 {
		writeErr(w, http.StatusBadRequest, "burst 取值范围为 0-10000")
		return
	}
	if rate == 0 && !req.Enabled {
		rate = 60
	}
	if req.Burst == 0 && req.Enabled {
		req.Burst = 20
	}
	cfg := a.getSiteCfg(ctx, site.ID)
	cfg.RateLimit = RateLimitConfig{Enabled: req.Enabled, RatePerMinute: rate, Burst: req.Burst, ZoneKey: zoneKey}
	out, err := a.applySiteConfig(ctx, site, cfg, req.DryRun)
	if err == nil && !req.DryRun {
		a.audit("shield-web", fmt.Sprintf("更新站点限速配置：%s（%s，%d 次/分钟，burst %d）", site.Name, map[bool]string{true: "启用", false: "关闭"}[req.Enabled], rate, req.Burst), "", "", map[string]any{
			"action": "ratelimit", "siteId": site.ID, "enabled": req.Enabled, "ratePerMinute": rate, "burst": req.Burst, "zoneKey": zoneKey,
		})
	}
	respondSiteApply(w, out, err, req.DryRun, "限速配置已保存，请执行 nginx -t 校验并 reload 生效")
}

func (a *App) handleWebSiteIPRules(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	site, ok := a.loadSiteForWrite(w, r)
	if !ok {
		return
	}
	var req struct {
		Allow  []string `json:"allow"`
		Deny   []string `json:"deny"`
		DryRun bool     `json:"dryRun"`
	}
	if err := decodeOptionalJSON(r, &req); err != nil {
		writeDecodeErr(w, err)
		return
	}
	rules, err := ValidateIPRules(req.Allow, req.Deny)
	if err != nil {
		writeErr(w, http.StatusBadRequest, err.Error())
		return
	}
	cfg := a.getSiteCfg(ctx, site.ID)
	cfg.IPRules = rules
	out, err := a.applySiteConfig(ctx, site, cfg, req.DryRun)
	if err == nil && !req.DryRun {
		a.audit("shield-web", fmt.Sprintf("更新站点 IP 规则：%s（放行 %d 条，拒绝 %d 条）", site.Name, len(rules.Allow), len(rules.Deny)), "", "", map[string]any{
			"action": "ip-rules", "siteId": site.ID, "allow": len(rules.Allow), "deny": len(rules.Deny),
		})
	}
	respondSiteApply(w, out, err, req.DryRun, "IP 规则已保存，请执行 nginx -t 校验并 reload 生效")
}

/* ------------------------------ 防篡改 ------------------------------ */

func (a *App) handleWebIntegrityGet(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	site, ok, err := a.FindSite(ctx, r.PathValue("id"))
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "读取站点失败："+err.Error())
		return
	}
	if !ok {
		writeErr(w, http.StatusNotFound, "站点不存在")
		return
	}
	cfg := a.getSiteCfg(ctx, site.ID)
	baseline, err := a.loadWebBaseline(ctx, site.ID)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "读取基线失败："+err.Error())
		return
	}
	changes := []IntegrityChange{}
	warning := ""
	if len(baseline) > 0 {
		if rootReal, rerr := a.siteRootReal(site); rerr == nil {
			if current, werr := WalkSiteFiles(rootReal, webMaxFiles); werr == nil {
				changes = DiffIntegrity(baseline, current)
			} else {
				warning = "读取站点文件失败：" + werr.Error()
			}
		} else {
			warning = rerrText(rerr)
		}
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"siteId":     site.ID,
		"baselineAt": cfg.BaselineAt,
		"files":      len(baseline),
		"changes":    changes,
		"total":      len(changes),
		"protected":  cfg.Protected,
		"lastScanAt": cfg.LastScanAt,
		"backedUp":   cfg.BaselineBackups,
		"warning":    warning,
	})
}

func rerrText(err error) string {
	if err == nil {
		return ""
	}
	return err.Error()
}

func (a *App) handleWebIntegrityBaseline(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	site, ok := a.loadSiteForWrite(w, r)
	if !ok {
		return
	}
	var req struct {
		DryRun bool `json:"dryRun"`
	}
	if err := decodeOptionalJSON(r, &req); err != nil {
		writeDecodeErr(w, err)
		return
	}
	rootReal, err := a.siteRootReal(site)
	if err != nil {
		writeErr(w, http.StatusBadRequest, err.Error())
		return
	}
	files, err := WalkSiteFiles(rootReal, webMaxFiles)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "遍历站点文件失败："+err.Error())
		return
	}
	ts := nowISO()
	if req.DryRun {
		writeJSON(w, http.StatusOK, map[string]any{"ok": true, "dryRun": true, "siteId": site.ID, "baselineAt": ts, "files": len(files)})
		return
	}
	db := a.ssDB()
	if db == nil {
		writeErr(w, http.StatusServiceUnavailable, errDBNotReady.Error())
		return
	}
	tx, err := db.BeginTx(ctx, nil)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "写入基线失败："+err.Error())
		return
	}
	if _, err := tx.ExecContext(ctx, `DELETE FROM ss_web_files WHERE site_id=?`, site.ID); err != nil {
		_ = tx.Rollback()
		writeErr(w, http.StatusInternalServerError, "写入基线失败："+err.Error())
		return
	}
	paths := make([]string, 0, len(files))
	for p := range files {
		paths = append(paths, p)
	}
	sortStrings(paths)
	for _, p := range paths {
		f := files[p]
		if _, err := tx.ExecContext(ctx,
			`INSERT INTO ss_web_files(site_id,path,sha256,size,mtime,updated_at) VALUES(?,?,?,?,?,?)`,
			site.ID, f.Path, f.Sha256, f.Size, f.Mtime, ts); err != nil {
			_ = tx.Rollback()
			writeErr(w, http.StatusInternalServerError, "写入基线失败："+err.Error())
			return
		}
	}
	if err := tx.Commit(); err != nil {
		writeErr(w, http.StatusInternalServerError, "写入基线失败："+err.Error())
		return
	}
	backedUp, _ := a.backupWebBaseline(site, rootReal, files)
	cfg := a.getSiteCfg(ctx, site.ID)
	cfg.Protected = true
	cfg.BaselineAt = ts
	cfg.BaselineCount = len(files)
	cfg.BaselineBackups = backedUp
	cfg.LastChanges = 0
	cfg.LastScanAt = ts
	if err := a.kvSetJSON(ctx, "web_site_cfg:"+site.ID, cfg); err != nil {
		writeErr(w, http.StatusInternalServerError, "保存站点配置失败："+err.Error())
		return
	}
	a.audit("shield-web", fmt.Sprintf("建立站点防篡改基线：%s（%d 个文件，备份 %d 个）", site.Name, len(files), backedUp), "", "", map[string]any{
		"action": "integrity-baseline", "siteId": site.ID, "files": len(files), "backedUp": backedUp,
	})
	writeJSON(w, http.StatusOK, map[string]any{
		"ok": true, "siteId": site.ID, "baselineAt": ts, "files": len(files), "backedUp": backedUp,
	})
}

func sortStrings(s []string) {
	for i := 1; i < len(s); i++ {
		for j := i; j > 0 && s[j] < s[j-1]; j-- {
			s[j], s[j-1] = s[j-1], s[j]
		}
	}
}

func (a *App) handleWebIntegrityScan(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	site, ok := a.loadSiteForWrite(w, r)
	if !ok {
		return
	}
	var req struct {
		DryRun bool `json:"dryRun"`
	}
	if err := decodeOptionalJSON(r, &req); err != nil {
		writeDecodeErr(w, err)
		return
	}
	cfg := a.getSiteCfg(ctx, site.ID)
	baseline, err := a.loadWebBaseline(ctx, site.ID)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "读取基线失败："+err.Error())
		return
	}
	if len(baseline) == 0 {
		writeErr(w, http.StatusConflict, "尚未建立防篡改基线，请先建立基线")
		return
	}
	rootReal, err := a.siteRootReal(site)
	if err != nil {
		writeErr(w, http.StatusBadRequest, err.Error())
		return
	}
	current, err := WalkSiteFiles(rootReal, webMaxFiles)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "遍历站点文件失败："+err.Error())
		return
	}
	changes := DiffIntegrity(baseline, current)
	counts := map[string]int{"high": 0, "medium": 0, "low": 0}
	for _, ch := range changes {
		counts[ch.Risk]++
	}
	ts := nowISO()
	if !req.DryRun {
		cfg.LastChanges = len(changes)
		cfg.LastScanAt = ts
		if err := a.kvSetJSON(ctx, "web_site_cfg:"+site.ID, cfg); err != nil {
			writeErr(w, http.StatusInternalServerError, "保存扫描结果失败："+err.Error())
			return
		}
		a.audit("shield-web", fmt.Sprintf("防篡改扫描：%s（发现 %d 个变更）", site.Name, len(changes)), "", "", map[string]any{
			"action": "integrity-scan", "siteId": site.ID, "changes": len(changes), "counts": counts,
		})
	}
	resp := map[string]any{
		"ok": true, "siteId": site.ID, "baselineAt": cfg.BaselineAt, "files": len(baseline),
		"changes": changes, "total": len(changes), "counts": counts, "scannedAt": ts,
	}
	if req.DryRun {
		resp["dryRun"] = true
	}
	writeJSON(w, http.StatusOK, resp)
}

func (a *App) handleWebIntegrityRestore(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	site, ok := a.loadSiteForWrite(w, r)
	if !ok {
		return
	}
	var req struct {
		Path   string `json:"path"`
		DryRun bool   `json:"dryRun"`
	}
	if err := decodeOptionalJSON(r, &req); err != nil {
		writeDecodeErr(w, err)
		return
	}
	rel, err := toSiteRel(site.Root, req.Path)
	if err != nil {
		writeErr(w, http.StatusBadRequest, err.Error())
		return
	}
	rootReal, err := a.siteRootReal(site)
	if err != nil {
		writeErr(w, http.StatusBadRequest, err.Error())
		return
	}
	target, err := ResolveSitePath(rootReal, rel)
	if err != nil {
		writeErr(w, http.StatusBadRequest, err.Error())
		return
	}
	dd := a.dataDir()
	if dd == "" {
		writeErr(w, http.StatusInternalServerError, "数据目录未配置，无法读取基线备份")
		return
	}
	backupBase := filepath.Join(dd, "shield", "webbak", site.ID)
	backupPath := filepath.Join(backupBase, filepath.FromSlash(rel))
	if !pathInside(backupBase, backupPath) {
		writeErr(w, http.StatusBadRequest, "路径不合法")
		return
	}
	data, err := os.ReadFile(backupPath)
	if err != nil {
		writeErr(w, http.StatusNotFound, "没有该文件的基线备份")
		return
	}
	sha := sha256HexString(data)
	ts := nowISO()
	if req.DryRun {
		writeJSON(w, http.StatusOK, map[string]any{"ok": true, "dryRun": true, "siteId": site.ID, "path": rel, "size": len(data), "sha256": sha})
		return
	}
	if err := os.MkdirAll(filepath.Dir(target), 0o755); err != nil {
		writeErr(w, http.StatusInternalServerError, "恢复文件失败："+err.Error())
		return
	}
	virtualTarget := path.Join(site.Root, rel)
	if err := a.writeHostFileAtomic(virtualTarget, data, 0o644); err != nil {
		writeErr(w, http.StatusInternalServerError, "恢复文件失败："+err.Error())
		return
	}
	db := a.ssDB()
	if db != nil {
		_, _ = db.ExecContext(ctx,
			`INSERT INTO ss_web_files(site_id,path,sha256,size,mtime,updated_at) VALUES(?,?,?,?,?,?)
			 ON CONFLICT(site_id,path) DO UPDATE SET sha256=excluded.sha256, size=excluded.size, mtime=excluded.mtime, updated_at=excluded.updated_at`,
			site.ID, rel, sha, len(data), ts, ts)
	}
	cfg := a.getSiteCfg(ctx, site.ID)
	cfg.LastScanAt = ts
	_ = a.kvSetJSON(ctx, "web_site_cfg:"+site.ID, cfg)
	a.audit("shield-web", fmt.Sprintf("从基线恢复文件：%s/%s", site.Name, rel), "", "", map[string]any{
		"action": "integrity-restore", "siteId": site.ID, "path": rel, "size": len(data), "sha256": sha,
	})
	writeJSON(w, http.StatusOK, map[string]any{
		"ok": true, "siteId": site.ID, "path": rel, "sha256": sha, "size": len(data), "restoredAt": ts,
	})
}

/* ------------------------------ webshell ------------------------------ */

// latestRawScan loads the newest ss_scans row of kind.
func (a *App) latestRawScan(ctx context.Context, kind string) (id, started, finished, summaryJSON, findingsJSON string, found bool, err error) {
	db := a.ssDB()
	if db == nil {
		return "", "", "", "", "", false, errDBNotReady
	}
	rows, err := db.QueryContext(ssOctx(ctx),
		`SELECT id, started_at, finished_at, summary_json, findings_json FROM ss_scans WHERE kind=? ORDER BY started_at DESC, id DESC LIMIT 1`, kind)
	if err != nil {
		return "", "", "", "", "", false, err
	}
	defer rows.Close()
	if !rows.Next() {
		return "", "", "", "", "", false, rows.Err()
	}
	if err := rows.Scan(&id, &started, &finished, &summaryJSON, &findingsJSON); err != nil {
		return "", "", "", "", "", false, err
	}
	return id, started, finished, summaryJSON, findingsJSON, true, rows.Err()
}

// saveScanRow inserts a finished scan into ss_scans.
func (a *App) saveScanRow(ctx context.Context, kind string, summary any, findings any) (id, started, finished string, err error) {
	db := a.ssDB()
	if db == nil {
		return "", "", "", errDBNotReady
	}
	id = newID("scan")
	started = nowISO()
	finished = nowISO()
	sumJSON, _ := json.Marshal(summary)
	findJSON, _ := json.Marshal(findings)
	_, err = db.ExecContext(ssOctx(ctx),
		`INSERT INTO ss_scans(id,kind,status,summary_json,findings_json,started_at,finished_at) VALUES(?,?,?,?,?,?,?)`,
		id, kind, "done", string(sumJSON), string(findJSON), started, finished)
	return
}

// webshellTarget is one site root to scan.
type webshellTarget struct {
	site WebSite
	root string
}

func (a *App) resolveScanTargets(ctx context.Context, siteID string) ([]webshellTarget, int, string) {
	siteID = strings.TrimSpace(siteID)
	if siteID != "" {
		site, ok, err := a.FindSite(ctx, siteID)
		if err != nil {
			return nil, http.StatusInternalServerError, "读取站点失败：" + err.Error()
		}
		if !ok {
			return nil, http.StatusNotFound, "站点不存在"
		}
		root, rerr := a.siteRootReal(site)
		if rerr != nil {
			return nil, http.StatusBadRequest, rerr.Error()
		}
		return []webshellTarget{{site: site, root: root}}, http.StatusOK, ""
	}
	sites, err := a.DiscoverSites(ctx)
	if err != nil {
		return nil, http.StatusInternalServerError, "读取站点列表失败：" + err.Error()
	}
	targets := []webshellTarget{}
	for _, s := range sites {
		root, rerr := a.siteRootReal(s)
		if rerr != nil {
			continue
		}
		targets = append(targets, webshellTarget{site: s, root: root})
	}
	if len(targets) == 0 {
		return nil, http.StatusBadRequest, "没有可扫描的站点"
	}
	return targets, http.StatusOK, ""
}

func (a *App) handleWebshellScan(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	var req struct {
		SiteID string `json:"siteId"`
		DryRun bool   `json:"dryRun"`
	}
	if err := decodeOptionalJSON(r, &req); err != nil {
		writeDecodeErr(w, err)
		return
	}
	targets, status, msg := a.resolveScanTargets(ctx, req.SiteID)
	if status != http.StatusOK {
		writeErr(w, status, msg)
		return
	}
	all := []WebshellHit{}
	totalFiles := 0
	counts := map[string]int{"high": 0, "medium": 0, "low": 0}
	scannedSites := []string{}
	for _, t := range targets {
		hits, files, err := scanWebshellDirWithStats(t.root, 5000, &t.site.ID, false)
		if err != nil {
			continue
		}
		totalFiles += files
		scannedSites = append(scannedSites, t.site.ID)
		for _, h := range hits {
			if _, ok := counts[h.Severity]; ok {
				counts[h.Severity]++
			}
		}
		all = append(all, hits...)
	}
	summary := map[string]any{
		"siteId":        strings.TrimSpace(req.SiteID),
		"sites":         scannedSites,
		"filesScanned":  totalFiles,
		"findingsCount": len(all),
		"high":          counts["high"],
		"medium":        counts["medium"],
		"low":           counts["low"],
		"scannedAt":     nowISO(),
	}
	resp := map[string]any{"ok": true, "summary": summary, "findings": all, "total": len(all)}
	if req.DryRun {
		resp["dryRun"] = true
		resp["scanId"] = ""
		writeJSON(w, http.StatusOK, resp)
		return
	}
	scanID, started, finished, err := a.saveScanRow(ctx, "webshell", summary, all)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "保存扫描结果失败："+err.Error())
		return
	}
	a.audit("shield-web", fmt.Sprintf("Webshell 扫描：%d 个站点，%d 个文件，命中 %d 条", len(scannedSites), totalFiles, len(all)), "", "", map[string]any{
		"action": "webshell-scan", "siteId": strings.TrimSpace(req.SiteID), "filesScanned": totalFiles, "findings": len(all), "scanId": scanID,
	})
	resp["scanId"] = scanID
	resp["startedAt"] = started
	resp["finishedAt"] = finished
	writeJSON(w, http.StatusOK, resp)
}

func (a *App) handleWebshellLatest(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	id, started, finished, sumJSON, findJSON, found, err := a.latestRawScan(ctx, "webshell")
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "读取扫描结果失败："+err.Error())
		return
	}
	var summary any = map[string]any{}
	findings := []WebshellHit{}
	if found {
		_ = json.Unmarshal([]byte(sumJSON), &summary)
		if summary == nil {
			summary = map[string]any{}
		}
		_ = json.Unmarshal([]byte(findJSON), &findings)
		if findings == nil {
			findings = []WebshellHit{}
		}
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"scanId": id, "startedAt": started, "finishedAt": finished,
		"summary": summary, "findings": findings, "total": len(findings),
	})
}

// resolveWebFileTarget resolves a {siteId?, path} request into the owning
// site, the clean site-relative path and the real file path.
func (a *App) resolveWebFileTarget(ctx context.Context, siteID, rawPath string) (WebSite, string, string, int, string) {
	rawPath = strings.TrimSpace(strings.ReplaceAll(rawPath, "\\", "/"))
	if rawPath == "" {
		return WebSite{}, "", "", http.StatusBadRequest, "缺少文件路径"
	}
	normalize := func(s string) string { return strings.ReplaceAll(s, "\\", "/") }
	trySite := func(site WebSite, absHint bool) (WebSite, string, string, bool) {
		rootReal, err := a.siteRootReal(site)
		if err != nil {
			return WebSite{}, "", "", false
		}
		var rel string
		rootSlash := strings.TrimRight(normalize(site.Root), "/")
		rootRealNorm := strings.TrimRight(normalize(rootReal), "/")
		switch {
		case rootSlash != "" && strings.HasPrefix(rawPath, rootSlash+"/"):
			rel = strings.TrimPrefix(rawPath, rootSlash+"/")
		case rootRealNorm != "" && strings.HasPrefix(rawPath, rootRealNorm+"/"):
			rel = strings.TrimPrefix(rawPath, rootRealNorm+"/")
		case !strings.HasPrefix(rawPath, "/"):
			rel = rawPath
		default:
			return WebSite{}, "", "", false
		}
		cleanRel, rerr := toSiteRel(site.Root, rel)
		if rerr != nil {
			return WebSite{}, "", "", false
		}
		abs, rerr := ResolveSitePath(rootReal, cleanRel)
		if rerr != nil {
			return WebSite{}, "", "", false
		}
		_ = absHint
		if _, serr := os.Lstat(abs); serr != nil {
			return WebSite{}, "", "", false
		}
		return site, cleanRel, abs, true
	}
	if sid := strings.TrimSpace(siteID); sid != "" {
		site, ok, err := a.FindSite(ctx, sid)
		if err != nil {
			return WebSite{}, "", "", http.StatusInternalServerError, "读取站点失败：" + err.Error()
		}
		if !ok {
			return WebSite{}, "", "", http.StatusNotFound, "站点不存在"
		}
		rootReal, rerr := a.siteRootReal(site)
		if rerr != nil {
			return WebSite{}, "", "", http.StatusBadRequest, rerr.Error()
		}
		rel, terr := toSiteRel(site.Root, rawPath)
		if terr != nil {
			return WebSite{}, "", "", http.StatusBadRequest, terr.Error()
		}
		abs, aerr := ResolveSitePath(rootReal, rel)
		if aerr != nil {
			return WebSite{}, "", "", http.StatusBadRequest, aerr.Error()
		}
		if _, serr := os.Lstat(abs); serr != nil {
			return WebSite{}, "", "", http.StatusNotFound, "文件不存在"
		}
		return site, rel, abs, http.StatusOK, ""
	}
	sites, err := a.DiscoverSites(ctx)
	if err != nil {
		return WebSite{}, "", "", http.StatusInternalServerError, "读取站点列表失败：" + err.Error()
	}
	for _, s := range sites {
		if site, rel, abs, ok := trySite(s, strings.HasPrefix(rawPath, "/")); ok {
			return site, rel, abs, http.StatusOK, ""
		}
	}
	return WebSite{}, "", "", http.StatusNotFound, "文件不存在或不在站点目录内"
}

// quarantineFile copies abs to <DataDir>/shield/quarantine/<ts>/<siteID>/<rel>.
func (a *App) quarantineFile(site WebSite, rel, abs string) (string, int64, error) {
	st, err := os.Lstat(abs)
	if err != nil {
		return "", 0, os.ErrNotExist
	}
	if st.IsDir() {
		return "", 0, errors.New("不能隔离目录")
	}
	if st.Mode()&os.ModeSymlink != 0 {
		return "", 0, errors.New("不能隔离符号链接")
	}
	if st.Size() > 50<<20 {
		return "", 0, errors.New("文件过大（上限 50MB），拒绝隔离")
	}
	dd := a.dataDir()
	if dd == "" {
		return "", 0, errors.New("数据目录未配置")
	}
	ts := time.Now().UTC().Format("20060102-150405")
	base := filepath.Join(dd, "shield", "quarantine", ts, site.ID)
	dst := filepath.Join(base, filepath.FromSlash(rel))
	if !pathInside(filepath.Join(dd, "shield", "quarantine"), dst) {
		return "", 0, errors.New("隔离路径不合法")
	}
	data, err := os.ReadFile(abs)
	if err != nil {
		return "", 0, err
	}
	if err := os.MkdirAll(filepath.Dir(dst), 0o700); err != nil {
		return "", 0, err
	}
	if err := os.WriteFile(dst, data, 0o600); err != nil {
		return "", 0, err
	}
	_ = os.Chmod(dst, 0o600)
	return dst, int64(len(data)), nil
}

func (a *App) handleWebshellQuarantine(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	var req struct {
		Path   string `json:"path"`
		SiteID string `json:"siteId"`
		DryRun bool   `json:"dryRun"`
	}
	if err := decodeOptionalJSON(r, &req); err != nil {
		writeDecodeErr(w, err)
		return
	}
	site, rel, abs, status, msg := a.resolveWebFileTarget(ctx, req.SiteID, req.Path)
	if status != http.StatusOK {
		writeErr(w, status, msg)
		return
	}
	if st, err := os.Lstat(abs); err == nil && st.IsDir() {
		writeErr(w, http.StatusBadRequest, "不能隔离目录")
		return
	}
	if req.DryRun {
		writeJSON(w, http.StatusOK, map[string]any{"ok": true, "dryRun": true, "siteId": site.ID, "path": rel})
		return
	}
	dst, size, err := a.quarantineFile(site, rel, abs)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			writeErr(w, http.StatusNotFound, "文件不存在")
			return
		}
		writeErr(w, http.StatusInternalServerError, "隔离文件失败："+err.Error())
		return
	}
	if err := os.Remove(abs); err != nil {
		writeErr(w, http.StatusInternalServerError, "移入隔离区后删除原文件失败："+err.Error())
		return
	}
	a.audit("shield-web", fmt.Sprintf("隔离 Webshell 文件：%s/%s", site.Name, rel), "", "", map[string]any{
		"action": "webshell-quarantine", "siteId": site.ID, "path": rel, "size": size,
	})
	writeJSON(w, http.StatusOK, map[string]any{
		"ok": true, "siteId": site.ID, "path": rel, "size": size, "quarantinePath": dst, "removed": true,
	})
}

func (a *App) handleWebshellDelete(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	var req struct {
		Path    string `json:"path"`
		SiteID  string `json:"siteId"`
		Confirm bool   `json:"confirm"`
		DryRun  bool   `json:"dryRun"`
	}
	if err := decodeOptionalJSON(r, &req); err != nil {
		writeDecodeErr(w, err)
		return
	}
	if !req.Confirm {
		writeErr(w, http.StatusBadRequest, "删除文件需要确认（confirm:true）")
		return
	}
	site, rel, abs, status, msg := a.resolveWebFileTarget(ctx, req.SiteID, req.Path)
	if status != http.StatusOK {
		writeErr(w, status, msg)
		return
	}
	if st, err := os.Lstat(abs); err == nil && st.IsDir() {
		writeErr(w, http.StatusBadRequest, "不能删除目录")
		return
	}
	if req.DryRun {
		writeJSON(w, http.StatusOK, map[string]any{"ok": true, "dryRun": true, "siteId": site.ID, "path": rel})
		return
	}
	dst, size, err := a.quarantineFile(site, rel, abs)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			writeErr(w, http.StatusNotFound, "文件不存在")
			return
		}
		writeErr(w, http.StatusInternalServerError, "备份待删除文件失败："+err.Error())
		return
	}
	if err := os.Remove(abs); err != nil {
		writeErr(w, http.StatusInternalServerError, "删除文件失败："+err.Error())
		return
	}
	a.audit("shield-web", fmt.Sprintf("删除 Webshell 文件（已备份到隔离区）：%s/%s", site.Name, rel), "", "", map[string]any{
		"action": "webshell-delete", "siteId": site.ID, "path": rel, "size": size,
	})
	writeJSON(w, http.StatusOK, map[string]any{
		"ok": true, "siteId": site.ID, "path": rel, "size": size, "quarantinePath": dst, "deleted": true,
	})
}

/* ------------------------------ PHP 网站安全 ------------------------------ */

func (a *App) handlePHPStatus(w http.ResponseWriter, r *http.Request) {
	st := a.PHPStatus(r.Context())
	writeJSON(w, http.StatusOK, st)
}

func (a *App) handlePHPFindings(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	st := a.PHPStatus(ctx)
	if !st.Installed {
		writeJSON(w, http.StatusOK, map[string]any{
			"items": []PHPFinding{}, "total": 0, "available": false, "installed": false,
			"version": st.Version, "eol": st.EOL, "iniFile": st.IniFile, "note": st.Note,
		})
		return
	}
	ssl := a.siteHasSSL(ctx)
	items := BuildPHPFindings(st.Settings, ssl)
	writeJSON(w, http.StatusOK, map[string]any{
		"items": items, "total": len(items), "available": st.Available, "installed": st.Installed,
		"version": st.Version, "eol": st.EOL, "iniFile": st.IniFile, "ssl": ssl,
	})
}

func (a *App) handlePHPFix(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	var req struct {
		IDs    []string `json:"ids"`
		DryRun bool     `json:"dryRun"`
	}
	if err := decodeOptionalJSON(r, &req); err != nil {
		writeDecodeErr(w, err)
		return
	}
	content, applied, err := BuildPHPFixIni(req.IDs)
	if err != nil {
		writeErr(w, http.StatusBadRequest, err.Error())
		return
	}
	st := a.PHPStatus(ctx)
	version := st.Version
	if version == "" {
		writeErr(w, http.StatusBadRequest, "未检测到 PHP 环境，无法写入配置文件")
		return
	}
	vpath := "/etc/php/" + version + "/fpm/conf.d/99-nebula-shield.ini"
	if req.DryRun {
		writeJSON(w, http.StatusOK, map[string]any{
			"ok": true, "dryRun": true, "path": vpath, "content": content, "applied": applied, "version": version,
		})
		return
	}
	warning, werr := a.writePHPConfigAtomic(ctx, vpath, content, version)
	if werr != nil {
		var perr *phpConfigError
		if errors.As(werr, &perr) {
			writeErr(w, http.StatusBadRequest, perr.Error())
			return
		}
		writeErr(w, http.StatusInternalServerError, werr.Error())
		return
	}
	a.audit("shield-web", fmt.Sprintf("PHP 配置修复（PHP %s）：%s", version, strings.Join(applied, ", ")), "", "", map[string]any{
		"action": "php-fix", "version": version, "applied": applied, "path": vpath,
	})
	resp := map[string]any{"ok": true, "path": vpath, "content": content, "applied": applied, "version": version, "dryRun": false}
	if warning != "" {
		resp["warning"] = warning
	}
	writeJSON(w, http.StatusOK, resp)
}

func (a *App) handlePHPPool(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	var req struct {
		SiteID           string   `json:"siteId"`
		User             string   `json:"user"`
		DisableFunctions []string `json:"disableFunctions"`
		OpenBasedir      *bool    `json:"openBasedir"`
		RestrictUpload   *bool    `json:"restrictUpload"`
		DryRun           bool     `json:"dryRun"`
	}
	if err := decodeOptionalJSON(r, &req); err != nil {
		writeDecodeErr(w, err)
		return
	}
	sid := strings.TrimSpace(req.SiteID)
	if sid == "" {
		writeErr(w, http.StatusBadRequest, "缺少站点 ID（siteId）")
		return
	}
	site, ok, err := a.FindSite(ctx, sid)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "读取站点失败："+err.Error())
		return
	}
	if !ok {
		writeErr(w, http.StatusNotFound, "站点不存在")
		return
	}
	opts := PoolOptions{
		User:             req.User,
		DisableFunctions: req.DisableFunctions,
		OpenBasedir:      req.OpenBasedir,
		RestrictUpload:   req.RestrictUpload,
	}
	content, err := BuildFPMPool(site, opts)
	if err != nil {
		writeErr(w, http.StatusBadRequest, err.Error())
		return
	}
	st := a.PHPStatus(ctx)
	version := st.Version
	if version == "" {
		writeErr(w, http.StatusBadRequest, "未检测到 PHP 环境，无法写入 FPM pool 配置")
		return
	}
	vpath := "/etc/php/" + version + "/fpm/pool.d/nebula-shield-" + site.ID + ".conf"
	restrictUpload := true
	if opts.RestrictUpload != nil {
		restrictUpload = *opts.RestrictUpload
	}
	if req.DryRun {
		writeJSON(w, http.StatusOK, map[string]any{
			"ok": true, "dryRun": true, "path": vpath, "content": content, "siteId": site.ID, "version": version,
		})
		return
	}
	if restrictUpload {
		uploadDir := a.hostPath("/var/lib/php/nebula-shield/" + site.ID)
		_ = os.MkdirAll(uploadDir, 0o700)
	}
	warning, werr := a.writePHPConfigAtomic(ctx, vpath, content, version)
	if werr != nil {
		var perr *phpConfigError
		if errors.As(werr, &perr) {
			writeErr(w, http.StatusBadRequest, perr.Error())
			return
		}
		writeErr(w, http.StatusInternalServerError, werr.Error())
		return
	}
	a.audit("shield-web", fmt.Sprintf("生成 PHP-FPM 隔离池：站点 %s（%s）", site.Name, site.ID), "", "", map[string]any{
		"action": "php-pool", "siteId": site.ID, "version": version, "path": vpath, "user": opts.User,
	})
	resp := map[string]any{"ok": true, "path": vpath, "content": content, "siteId": site.ID, "version": version, "dryRun": false}
	if warning != "" {
		resp["warning"] = warning
	}
	writeJSON(w, http.StatusOK, resp)
}

func (a *App) handlePHPSites(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	sites, err := a.DiscoverSites(ctx)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "读取站点列表失败："+err.Error())
		return
	}
	items := make([]map[string]any, 0, len(sites))
	phpCount := 0
	for _, s := range sites {
		if s.HasPhp {
			phpCount++
		}
		items = append(items, map[string]any{
			"id": s.ID, "name": s.Name, "root": s.Root, "serverNames": s.ServerNames,
			"hasPhp": s.HasPhp, "ssl": s.SSL, "configFile": s.ConfigFile,
		})
	}
	writeJSON(w, http.StatusOK, map[string]any{"items": items, "total": len(items), "phpCount": phpCount})
}

func (a *App) handlePHPScan(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	var req struct {
		SiteID string `json:"siteId"`
		DryRun bool   `json:"dryRun"`
	}
	if err := decodeOptionalJSON(r, &req); err != nil {
		writeDecodeErr(w, err)
		return
	}
	targets, status, msg := a.resolveScanTargets(ctx, req.SiteID)
	if status != http.StatusOK {
		writeErr(w, status, msg)
		return
	}
	all := []WebshellHit{}
	totalFiles := 0
	counts := map[string]int{"high": 0, "medium": 0, "low": 0}
	scannedSites := []string{}
	for _, t := range targets {
		hits, files, err := a.phpScanRoot(t.root, t.site.ID)
		if err != nil {
			continue
		}
		totalFiles += files
		scannedSites = append(scannedSites, t.site.ID)
		for _, h := range hits {
			if _, ok := counts[h.Severity]; ok {
				counts[h.Severity]++
			}
		}
		all = append(all, hits...)
	}
	summary := map[string]any{
		"siteId":        strings.TrimSpace(req.SiteID),
		"sites":         scannedSites,
		"filesScanned":  totalFiles,
		"findingsCount": len(all),
		"high":          counts["high"],
		"medium":        counts["medium"],
		"low":           counts["low"],
		"extensions":    phpScanExts(),
		"scannedAt":     nowISO(),
	}
	resp := map[string]any{"ok": true, "summary": summary, "findings": all, "total": len(all)}
	if req.DryRun {
		resp["dryRun"] = true
		resp["scanId"] = ""
		writeJSON(w, http.StatusOK, resp)
		return
	}
	scanID, started, finished, err := a.saveScanRow(ctx, "php-scan", summary, all)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "保存扫描结果失败："+err.Error())
		return
	}
	a.audit("shield-web", fmt.Sprintf("PHP 代码扫描：%d 个站点，%d 个文件，发现 %d 条", len(scannedSites), totalFiles, len(all)), "", "", map[string]any{
		"action": "php-scan", "siteId": strings.TrimSpace(req.SiteID), "filesScanned": totalFiles, "findings": len(all), "scanId": scanID,
	})
	resp["scanId"] = scanID
	resp["startedAt"] = started
	resp["finishedAt"] = finished
	writeJSON(w, http.StatusOK, resp)
}

func (a *App) handlePHPScanLatest(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	id, started, finished, sumJSON, findJSON, found, err := a.latestRawScan(ctx, "php-scan")
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "读取扫描结果失败："+err.Error())
		return
	}
	var summary any = map[string]any{}
	findings := []WebshellHit{}
	if found {
		_ = json.Unmarshal([]byte(sumJSON), &summary)
		if summary == nil {
			summary = map[string]any{}
		}
		_ = json.Unmarshal([]byte(findJSON), &findings)
		if findings == nil {
			findings = []WebshellHit{}
		}
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"scanId": id, "startedAt": started, "finishedAt": finished,
		"summary": summary, "findings": findings, "total": len(findings),
	})
}
