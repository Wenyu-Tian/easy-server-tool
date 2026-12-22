package cli

import (
	"archive/tar"
	"bufio"
	"bytes"
	"compress/gzip"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"mime/multipart"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"time"
)

func contextWithTimeout(timeoutSec int) (context.Context, context.CancelFunc) {
	if timeoutSec <= 0 {
		return context.WithCancel(context.Background())
	}
	return context.WithTimeout(context.Background(), time.Duration(timeoutSec)*time.Second)
}

func execCommand(bin string, args ...string) *exec.Cmd { return exec.Command(bin, args...) }

func stdinIsTerminal() bool {
	st, err := os.Stdin.Stat()
	if err != nil {
		return false
	}
	if st.Mode()&os.ModeCharDevice == 0 {
		return false
	}
	// A redirected/ignored stdin may point at /dev/null (also a char device).
	// Resolve the real device to distinguish a terminal from /dev/null.
	if target, err := os.Readlink("/proc/self/fd/0"); err == nil {
		if target == os.DevNull || strings.HasPrefix(target, "pipe:") || strings.HasPrefix(target, "socket:") {
			return false
		}
		return true
	}
	return true
}

func isProjectSubcommand(s string) bool {
	switch s {
	case "list", "create", "show", "deploy", "status", "rollback", "delete", "get", "apps":
		return true
	}
	return false
}

/* ---------------- versions ---------------- */

func cmdVersions(c *Client, g globals, appID string, args []string, exit func(error) int) int {
	if appID == "" {
		return exit(&CodedError{Code: "ND_E_APP_NOT_FOUND", ExitCode: ExitAppNotFound, Message: "缺少应用绑定：请先运行 nebula deploy 或 nebula link <appId>"})
	}
	var res map[string]any
	if err := c.doJSON("GET", "/apps/"+url.PathEscape(appID)+"/versions", nil, &res); err != nil {
		// Fallback for older servers: derive from deployments + status.
		if ae, ok := err.(*APIError); ok && ae.Status == 404 {
			var st map[string]any
			if serr := c.doJSON("GET", "/apps/"+url.PathEscape(appID)+"/status", nil, &st); serr == nil {
				app, _ := st["app"].(map[string]any)
				items := []map[string]any{{"version": num(app, "currentVersion"), "current": true, "previous": false, "rollbackable": num(app, "previousVersion") > 0, "status": str(app, "status")}}
				if num(app, "previousVersion") > 0 {
					items = append(items, map[string]any{"version": num(app, "previousVersion"), "current": false, "previous": true, "rollbackable": true, "status": "active"})
				}
				res = map[string]any{"ok": true, "appId": appID, "items": items, "total": len(items), "compatFallback": true}
			} else {
				return exit(err)
			}
		} else {
			return exit(err)
		}
	}
	items, _ := res["items"].([]any)
	human := fmt.Sprintf("版本历史（appId=%s，当前 v%d，上一版 v%d）：\n", appID, num(res, "currentVersion"), num(res, "previousVersion"))
	if len(items) == 0 {
		human += "  （暂无版本）\n"
	}
	for _, it := range items {
		m, _ := it.(map[string]any)
		mark := ""
		if b, _ := m["current"].(bool); b {
			mark += " [当前]"
		}
		if b, _ := m["previous"].(bool); b {
			mark += " [上一版]"
		}
		if prev, ok := m["preview"].(map[string]any); ok && len(prev) > 0 {
			mark += fmt.Sprintf(" [预热中 %s]", str(prev, "previewUrl"))
		}
		rb := ""
		if b, _ := m["rollbackable"].(bool); b {
			rb = " 可回滚"
		}
		human += fmt.Sprintf("  v%d  %s%s  bundle=%s  %s%s\n", num(m, "version"), nonEmpty(str(m, "status"), "active"), mark, shortID(str(m, "bundleId")), nonEmpty(str(m, "createdAt"), ""), rb)
	}
	if g.jsonOut {
		output(g, res, "")
	} else {
		fmt.Print(strings.TrimRight(human, "\n") + "\n")
	}
	return ExitOK
}

// loadBundleFromPackage reads bundle.json from an existing .ndpack (tar.gz).
func loadBundleFromPack(pkgPath string) (*bundlefmtBundle, []byte, error) {
	f, err := os.Open(pkgPath)
	if err != nil {
		return nil, nil, &APIError{Code: "ND_E_BUNDLE_INVALID", Message: "无法读取产物包：" + err.Error()}
	}
	defer f.Close()
	gz, err := gzip.NewReader(f)
	if err != nil {
		return nil, nil, &APIError{Code: "ND_E_BUNDLE_INVALID", Message: "产物包不是合法的 tar.gz：" + filepath.Base(pkgPath)}
	}
	defer gz.Close()
	tr := tar.NewReader(gz)
	for {
		hdr, err := tr.Next()
		if err == io.EOF {
			break
		}
		if err != nil {
			return nil, nil, &APIError{Code: "ND_E_BUNDLE_INVALID", Message: "读取产物包失败：" + err.Error()}
		}
		if hdr.Name == "bundle.json" {
			raw, rerr := io.ReadAll(io.LimitReader(tr, 4<<20))
			if rerr != nil {
				return nil, nil, &APIError{Code: "ND_E_BUNDLE_INVALID", Message: "读取 bundle.json 失败：" + rerr.Error()}
			}
			var b bundlefmtBundle
			if jerr := json.Unmarshal(raw, &b); jerr != nil {
				return nil, nil, &APIError{Code: "ND_E_BUNDLE_INVALID", Message: "bundle.json 不是合法 JSON"}
			}
			return &b, raw, nil
		}
	}
	return nil, nil, &APIError{Code: "ND_E_BUNDLE_INVALID", Message: "产物包内缺少 bundle.json：" + filepath.Base(pkgPath)}
}

func shortID(s string) string {
	if len(s) > 12 {
		return s[:12] + "…"
	}
	return s
}

/* ---------------- preheat ---------------- */

func cmdPreheat(c *Client, g globals, appID string, args []string, exit func(error) int) int {
	if appID == "" {
		return exit(&CodedError{Code: "ND_E_APP_NOT_FOUND", ExitCode: ExitAppNotFound, Message: "缺少应用绑定：请先运行 nebula deploy 或 nebula link <appId>"})
	}
	// Stop preview: nebula preheat --stop <previewId>
	if stopID := flagVal(args, "--stop", ""); stopID != "" {
		var sres map[string]any
		if err := c.doJSON("POST", "/apps/"+url.PathEscape(appID)+"/previews/"+url.PathEscape(stopID)+"/stop", map[string]any{}, &sres); err != nil {
			return exit(err)
		}
		return printJSONOrCLI(g, sres, "已停止预热实例 ✔ "+stopID)
	}
	if hasFlag(args, "--list") {
		var lres map[string]any
		if err := c.doJSON("GET", "/apps/"+url.PathEscape(appID)+"/previews", nil, &lres); err != nil {
			return exit(err)
		}
		items, _ := lres["items"].([]any)
		human := ""
		for _, it := range items {
			m, _ := it.(map[string]any)
			human += fmt.Sprintf("- %s  v%d  %s  %s  expires=%s\n", str(m, "previewId"), num(m, "version"), str(m, "status"), str(m, "previewUrl"), str(m, "expiresAt"))
		}
		if human == "" {
			human = "当前没有预热实例"
		}
		return printJSONOrCLI(g, lres, strings.TrimRight(human, "\n"))
	}
	body := map[string]any{}
	if v := flagVal(args, "--version", ""); v != "" {
		if n, err := strconv.Atoi(strings.TrimPrefix(v, "v")); err == nil {
			body["version"] = n
		}
	}
	if t := flagVal(args, "--ttl", ""); t != "" {
		if n, err := strconv.Atoi(t); err == nil {
			body["ttlSec"] = n
		}
	}
	var res map[string]any
	if err := c.doJSON("POST", "/apps/"+url.PathEscape(appID)+"/preheat", body, &res); err != nil {
		return exit(err)
	}
	prev, _ := res["preview"].(map[string]any)
	if prev == nil {
		prev, _ = res["preview"].(map[string]any)
	}
	human := ""
	if res["ok"] == false && res["error"] != nil {
		human = fmt.Sprintf("预热失败：%v", res["error"])
	} else {
		pview := prev
		if pview == nil {
			if p2, ok := res["preview"].(map[string]any); ok {
				pview = p2
			}
		}
		human = fmt.Sprintf("预热成功 ✔ 版本 v%d\n  预览地址：%s\n  直连地址：%s\n  到期时间：%s\n  （预热实例不切换线上流量；到期自动停止，也可 nebula preheat --stop <previewId>）",
			num(res, "version"), nonEmpty(str(res, "previewUrl"), str(pview, "previewUrl")), nonEmpty(str(res, "directUrl"), str(pview, "directUrl")), str(res, "expiresAt"))
	}
	return printJSONOrCLI(g, res, human)
}

func printJSONOrCLI(g globals, res map[string]any, human string) int {
	if _, ok := res["exitCode"]; !ok {
		res["exitCode"] = 0
	}
	if g.jsonOut {
		output(g, res, "")
	} else {
		fmt.Println(human)
	}
	return ExitOK
}

/* ---------------- logs --follow ---------------- */

func cmdLogsFollow(c *Client, g globals, appID string, args []string, exit func(error) int) int {
	timeout := 0
	if t := flagVal(args, "--follow-timeout", ""); t != "" {
		timeout, _ = strconv.Atoi(t)
	}
	if timeout == 0 {
		if v := strings.TrimSpace(os.Getenv("NEBULA_DEPLOY_FOLLOW_TIMEOUT_SEC")); v != "" {
			timeout, _ = strconv.Atoi(v)
		}
	}
	lines := 50
	if l := flagVal(args, "--lines", ""); l != "" {
		if n, err := strconv.Atoi(l); err == nil && n > 0 {
			lines = n
		}
	}
	// First print recent lines (same as logs).
	q := fmt.Sprintf("?lines=%d", lines)
	if v := flagVal(args, "--version", ""); v != "" {
		q += "&version=" + url.QueryEscape(v)
	}
	var first map[string]any
	if err := c.doJSON("GET", "/apps/"+url.PathEscape(appID)+"/logs"+q, nil, &first); err != nil {
		return exit(err)
	}
	seen := map[string]bool{}
	emit := func(line string) {
		if line == "" || seen[line] {
			return
		}
		seen[line] = true
		if g.jsonOut {
			raw, _ := json.Marshal(map[string]any{"type": "line", "line": line})
			fmt.Println(string(raw))
		} else {
			fmt.Println(line)
		}
	}
	if linesArr, ok := first["lines"].([]any); ok {
		for _, l := range linesArr {
			if s, ok := l.(string); ok {
				seen[s] = true
				if g.jsonOut {
					raw, _ := json.Marshal(map[string]any{"type": "line", "line": s})
					fmt.Println(string(raw))
				} else {
					fmt.Println(s)
				}
			}
		}
	}
	// Prefer SSE via agent deploy events endpoint? Agent has no app-level SSE in MVP;
	// use polling unless the server exposes GET /apps/{id}/logs/stream (SSE).
	if !g.jsonOut {
		fmt.Fprintln(os.Stderr, "[nebula] 实时跟随日志中（Ctrl-C 退出）…")
	}
	sseOK := c.followLogsSSE(appID, emit, timeout)
	if sseOK {
		return ExitOK
	}
	// Fallback: poll logs endpoint every 1.5s, printing new tail lines.
	deadline := time.Now().Add(time.Duration(timeout) * time.Second)
	if timeout <= 0 {
		deadline = time.Now().Add(24 * time.Hour)
	}
	lastLines := []string{}
	if linesArr, ok := first["lines"].([]any); ok {
		for _, l := range linesArr {
			if s, ok := l.(string); ok {
				lastLines = append(lastLines, s)
			}
		}
	}
	for time.Now().Before(deadline) {
		time.Sleep(1500 * time.Millisecond)
		var res map[string]any
		if err := c.doJSON("GET", "/apps/"+url.PathEscape(appID)+"/logs?lines=200", nil, &res); err != nil {
			continue
		}
		cur := []string{}
		if linesArr, ok := res["lines"].([]any); ok {
			for _, l := range linesArr {
				if s, ok := l.(string); ok {
					cur = append(cur, s)
				}
			}
		}
		// Find new lines by comparing suffix overlap with lastLines.
		start := 0
		if len(lastLines) > 0 && len(cur) >= len(lastLines) {
			matched := false
			if len(cur) >= len(lastLines) {
				same := true
				for i := range lastLines {
					if cur[len(cur)-len(lastLines)+i] != lastLines[i] {
						same = false
						break
					}
				}
				if same {
					start = len(cur) - len(lastLines)
					matched = true
				}
			}
			if !matched {
				start = 0
			}
		}
		if len(lastLines) == 0 {
			start = 0
		}
		newLines := cur[start:]
		for _, l := range newLines {
			emit(l)
		}
		lastLines = cur
	}
	return ExitOK
}

// followLogsSSE tries agent SSE endpoint if available; returns false on 404/error.
func (c *Client) followLogsSSE(appID string, emit func(string), timeoutSec int) bool {
	ctx, cancel := contextWithTimeout(timeoutSec)
	defer cancel()
	u := agentBase(c.BaseURL) + "/apps/" + url.PathEscape(appID) + "/logs/stream"
	if timeoutSec > 0 {
		u += fmt.Sprintf("?timeoutSec=%d", timeoutSec)
	}
	req, err := http.NewRequestWithContext(ctx, "GET", u, nil)
	if err != nil {
		return false
	}
	req.Header.Set("Authorization", "Bearer "+c.Token)
	req.Header.Set("Accept", "text/event-stream")
	client := &http.Client{Timeout: 0}
	resp, err := client.Do(req)
	if err != nil {
		return false
	}
	defer resp.Body.Close()
	if resp.StatusCode != 200 || !strings.Contains(strings.ToLower(resp.Header.Get("Content-Type")), "text/event-stream") {
		_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
		return false
	}
	sc := bufio.NewScanner(resp.Body)
	sc.Buffer(make([]byte, 0, 64*1024), 1<<20)
	for sc.Scan() {
		line := sc.Text()
		if strings.HasPrefix(line, "data:") {
			data := strings.TrimSpace(strings.TrimPrefix(line, "data:"))
			var m map[string]any
			if json.Unmarshal([]byte(data), &m) == nil {
				if msg := str(m, "message"); msg != "" {
					emit(msg)
				} else if msg := str(m, "line"); msg != "" {
					emit(msg)
				}
			}
		}
	}
	return true
}

/* ---------------- snapshots ---------------- */

func cmdSnapshots(c *Client, g globals, appID string, args []string, exit func(error) int) int {
	if appID == "" {
		return exit(&CodedError{Code: "ND_E_APP_NOT_FOUND", ExitCode: ExitAppNotFound, Message: "缺少应用绑定：请先运行 nebula deploy 或 nebula link <appId>"})
	}
	var res map[string]any
	if err := c.doJSON("GET", "/apps/"+url.PathEscape(appID)+"/snapshots", nil, &res); err != nil {
		return exit(err)
	}
	items, _ := res["items"].([]any)
	human := ""
	for _, it := range items {
		m, _ := it.(map[string]any)
		human += fmt.Sprintf("- %s  %s  from v%d  %s  %s\n", str(m, "id"), str(m, "kind"), num(m, "fromVersion"), str(m, "createdAt"), str(m, "label"))
	}
	if human == "" {
		human = "暂无快照"
	}
	return printJSONOrCLI(g, res, strings.TrimRight(human, "\n"))
}

/* ---------------- domain group ---------------- */

func cmdDomainV1(c *Client, g globals, appID string, args []string, reqApp func() (string, error), exit func(error) int) int {
	sub := ""
	if len(args) > 0 && !strings.HasPrefix(args[0], "-") {
		sub = args[0]
		args = args[1:]
	}
	if sub == "" {
		sub = "list"
	}
	switch sub {
	case "list":
		var res map[string]any
		if err := c.doJSON("GET", "/apps/"+url.PathEscape(appID)+"/status", nil, &res); err != nil && appID != "" {
			return exit(err)
		}
		if appID != "" {
			doms, _ := res["domains"].([]any)
			out := map[string]any{"ok": true, "items": doms, "domains": doms}
			human := ""
			for _, d := range doms {
				m, _ := d.(map[string]any)
				human += fmt.Sprintf("- %s  %s  %s\n", str(m, "domain"), str(m, "status"), nonEmpty(str(m, "httpsUrl"), ""))
			}
			if human == "" {
				human = "该应用尚未绑定域名"
			}
			return printJSONOrCLI(g, out, strings.TrimRight(human, "\n"))
		}
		var cres map[string]any
		if err := c.consoleReq("GET", "/domains", nil, &cres); err != nil {
			return exit(err)
		}
		items, _ := cres["items"].([]any)
		human := ""
		for _, d := range items {
			m, _ := d.(map[string]any)
			human += fmt.Sprintf("- %s  %s  app=%s  %s\n", str(m, "domain"), str(m, "status"), str(m, "appId"), nonEmpty(str(m, "httpsUrl"), ""))
		}
		if human == "" {
			human = "暂无域名"
		}
		return printJSONOrCLI(g, cres, strings.TrimRight(human, "\n"))
	case "check":
		// map to check_domain positional form
		return runServerCommand(g, "check_domain", append([]string{"--domain", flagVal(args, "--domain", "")}, args...), exit)
	case "bind":
		return runServerCommand(g, "bind_domain", args, exit)
	case "unbind":
		return runServerCommand(g, "unbind_domain", args, exit)
	}
	return exit(errUsage("用法：nebula domain list|bind|check|unbind ...（nebula domain --help 查看说明）"))
}

/* ---------------- db group & aliases ---------------- */

func cmdDBOverview(c *Client, g globals, appID string, exit func(error) int) int {
	q := ""
	if appID != "" {
		q = "?appId=" + url.QueryEscape(appID)
	}
	var res map[string]any
	if err := c.doJSON("GET", "/databases"+q, nil, &res); err != nil {
		return exit(err)
	}
	items, _ := res["databases"].([]any)
	human := ""
	for _, it := range items {
		m, _ := it.(map[string]any)
		dumps := ""
		if dm, ok := m["dumps"].(map[string]any); ok {
			dumps = fmt.Sprintf(" 备份=%d", num(dm, "count"))
		}
		human += fmt.Sprintf("- %s  dbId=%s  %s/%s  status=%s  port=%d%s  绑定变量=%v  绑定应用=%v\n", str(m, "name"), str(m, "id"), str(m, "engine"), str(m, "mode"), str(m, "status"), num(m, "port"), dumps, m["envNames"], m["boundApps"])
	}
	if human == "" {
		human = "暂无数据库"
	}
	return printJSONOrCLI(g, res, strings.TrimRight(human, "\n"))
}

func cmdDBQuery(c *Client, g globals, args []string, exit func(error) int) int {
	dbID := flagVal(args, "--db", "")
	sqlText := flagVal(args, "--sql", "")
	if sqlText == "" && len(positional(args)) > 0 {
		sqlText = positional(args)[0]
	}
	if dbID == "" || sqlText == "" {
		return exit(errUsage("用法：nebula db_query --db DB_ID --sql \"SELECT ...\" [--limit 100] [--timeout-ms 3000]"))
	}
	body := map[string]any{"sql": sqlText}
	if l := flagVal(args, "--limit", ""); l != "" {
		if n, err := strconv.Atoi(l); err == nil {
			body["limit"] = n
		}
	}
	if t := flagVal(args, "--timeout-ms", ""); t != "" {
		if n, err := strconv.Atoi(t); err == nil {
			body["timeoutMs"] = n
		}
	}
	if m := flagVal(args, "--max-rows", ""); m != "" {
		if n, err := strconv.Atoi(m); err == nil {
			body["maxRows"] = n
		}
	}
	var res map[string]any
	if err := c.doJSON("POST", "/databases/"+url.PathEscape(dbID)+"/query", body, &res); err != nil {
		return exit(err)
	}
	return printJSONOrCLI(g, res, formatTable(res))
}

func cmdDBBackup(c *Client, g globals, args []string, exit func(error) int) int {
	dbID := flagVal(args, "--db", "")
	if dbID == "" {
		return exit(errUsage("用法：nebula db_backup --db DB_ID [--label TEXT]"))
	}
	var res map[string]any
	if err := c.doJSON("POST", "/databases/"+url.PathEscape(dbID)+"/backup", map[string]any{"label": flagVal(args, "--label", "")}, &res); err != nil {
		return exit(err)
	}
	bk, _ := res["backup"].(map[string]any)
	return printJSONOrCLI(g, res, fmt.Sprintf("备份完成 ✔ backupId=%s 文件=%s 大小=%d 字节", str(bk, "id"), str(bk, "file"), int64Val(bk, "sizeBytes")))
}

func cmdDBListBackups(c *Client, g globals, args []string, exit func(error) int) int {
	dbID := flagVal(args, "--db", "")
	if dbID == "" {
		return exit(errUsage("用法：nebula db_list_backups --db DB_ID"))
	}
	var res map[string]any
	if err := c.doJSON("GET", "/databases/"+url.PathEscape(dbID)+"/backups", nil, &res); err != nil {
		return exit(err)
	}
	items, _ := res["items"].([]any)
	human := ""
	for _, it := range items {
		m, _ := it.(map[string]any)
		human += fmt.Sprintf("- %s  %s  %s  %d 字节  %s\n", str(m, "id"), str(m, "createdAt"), str(m, "file"), int64Val(m, "sizeBytes"), str(m, "kind"))
	}
	if human == "" {
		human = "暂无备份"
	}
	return printJSONOrCLI(g, res, strings.TrimRight(human, "\n"))
}

func cmdDBRestore(c *Client, g globals, args []string, exit func(error) int) int {
	dbID := flagVal(args, "--db", "")
	backupID := flagVal(args, "--backup", "")
	if dbID == "" || backupID == "" {
		return exit(errUsage("用法：nebula db_restore --db DB_ID --backup BKP_ID [--wait]"))
	}
	var res map[string]any
	if err := c.doJSON("POST", "/databases/"+url.PathEscape(dbID)+"/restore", map[string]any{"backupId": backupID}, &res); err != nil {
		return exit(err)
	}
	if hasFlag(args, "--wait") {
		if conf, ok := res["confirmation"].(map[string]any); ok {
			final, werr := waitConfirm(c, str(conf, "id"), 10*time.Minute, !g.jsonOut)
			if werr != nil {
				return exit(werr)
			}
			return printJSONOrCLI(g, final, fmt.Sprintf("数据库恢复结果：%s", str(final, "status")))
		}
	}
	human := ""
	if conf, ok := res["confirmation"].(map[string]any); ok {
		human = fmt.Sprintf("恢复数据库需要小白二次确认 ⚠\n%s\n确认链接：%s\n确认请求 ID：%s\n确认后运行：nebula confirm %s", str(conf, "summary"), str(conf, "confirmUrl"), str(conf, "id"), str(conf, "id"))
	}
	return printJSONOrCLI(g, res, human)
}

func cmdDBV1(c *Client, g globals, appID string, args []string, exit func(error) int) int {
	sub := ""
	if len(args) > 0 && !strings.HasPrefix(args[0], "-") {
		sub = args[0]
		args = args[1:]
	}
	switch sub {
	case "overview", "list":
		return cmdDBOverview(c, g, appID, exit)
	case "query":
		return cmdDBQuery(c, g, args, exit)
	case "backup":
		return cmdDBBackup(c, g, args, exit)
	case "backups", "list-backups":
		return cmdDBListBackups(c, g, args, exit)
	case "restore":
		return cmdDBRestore(c, g, args, exit)
	case "external":
		return cmdDBExternal(c, g, args, exit)
	}
	return exit(errUsage("用法：nebula db overview|list|query|backup|backups|restore|external ...（nebula db --help 查看说明）"))
}

func cmdDBExternal(c *Client, g globals, args []string, exit func(error) int) int {
	sub := "register"
	if len(args) > 0 && !strings.HasPrefix(args[0], "-") {
		sub = args[0]
		args = args[1:]
	}
	switch sub {
	case "register", "add":
		name := flagVal(args, "--name", "")
		engine := strings.ToLower(flagVal(args, "--engine", ""))
		connURL := flagVal(args, "--url", "")
		if name == "" || engine == "" || connURL == "" {
			return exit(errUsage("用法：nebula db external register --name NAME --engine postgres|mysql --url URL [--app APP_ID] [--test]"))
		}
		if engine != "postgres" && engine != "mysql" {
			return exit(errUsage("--engine 只能是 postgres 或 mysql"))
		}
		body := map[string]any{"name": name, "engine": engine, "url": connURL, "appId": flagVal(args, "--app", ""), "test": hasFlag(args, "--test")}
		var res map[string]any
		if err := c.consoleReq("POST", "/databases/external", body, &res); err != nil {
			return exit(err)
		}
		// Never print the connection URL back.
		if db, ok := res["database"].(map[string]any); ok {
			human := fmt.Sprintf("已注册外部数据库 ✔\n  dbId：%s\n  名称：%s（%s）\n  连接串已加密保存，不会在任何输出中显示", str(db, "id"), str(db, "name"), str(db, "engine"))
			return printJSONOrCLI(g, res, human)
		}
		return printJSONOrCLI(g, res, "已注册外部数据库 ✔")
	case "test":
		engine := strings.ToLower(flagVal(args, "--engine", "postgres"))
		connURL := flagVal(args, "--url", "")
		if connURL == "" {
			return exit(errUsage("用法：nebula db external test --engine postgres|mysql --url URL"))
		}
		var res map[string]any
		if err := c.consoleReq("POST", "/databases/test", map[string]any{"engine": engine, "url": connURL}, &res); err != nil {
			return exit(err)
		}
		return printJSONOrCLI(g, res, "连接测试通过 ✔")
	case "list":
		var res map[string]any
		if err := c.consoleReq("GET", "/databases", nil, &res); err != nil {
			return exit(err)
		}
		items, _ := res["items"].([]any)
		human := ""
		for _, it := range items {
			m, _ := it.(map[string]any)
			human += fmt.Sprintf("- %s dbId=%s %s/%s status=%s\n", str(m, "name"), str(m, "id"), str(m, "engine"), str(m, "mode"), str(m, "status"))
		}
		return printJSONOrCLI(g, res, strings.TrimRight(human, "\n"))
	}
	return exit(errUsage("用法：nebula db external register|test|list ..."))
}

/* ---------------- token ---------------- */

func cmdToken(g globals, c *Client, args []string, exit func(error) int) int {
	sub := ""
	if len(args) > 0 && !strings.HasPrefix(args[0], "-") {
		sub = args[0]
		args = args[1:]
	}
	switch sub {
	case "list", "ls":
		var res map[string]any
		if err := c.consoleReq("GET", "/tokens", nil, &res); err != nil {
			return exit(err)
		}
		items, _ := res["tokens"].([]any)
		if items == nil {
			items, _ = res["items"].([]any)
		}
		human := ""
		for _, it := range items {
			m, _ := it.(map[string]any)
			st := "active"
			if str(m, "revokedAt") != "" {
				st = "revoked"
			} else if b, _ := m["expired"].(bool); b {
				st = "expired"
			}
			human += fmt.Sprintf("- %s  %s  tier=%s  prefix=%s  %s  expires=%s\n", str(m, "id"), str(m, "name"), str(m, "tier"), str(m, "prefix"), st, nonEmpty(str(m, "expiresAt"), "never"))
		}
		if human == "" {
			human = "暂无部署令牌"
		}
		return printJSONOrCLI(g, res, strings.TrimRight(human, "\n"))
	case "create":
		body := map[string]any{
			"name": flagVal(args, "--name", ""), "tier": nonEmpty(flagVal(args, "--tier", ""), "deployer"),
			"expiresInDays": 90, "noExpiry": hasFlag(args, "--no-expiry"),
		}
		if d := flagVal(args, "--expires-days", ""); d != "" {
			if n, err := strconv.Atoi(d); err == nil {
				body["expiresInDays"] = n
			}
		}
		if a := flagVal(args, "--apps", "*"); a != "" {
			body["apps"] = splitCSV(a)
		}
		if a := flagVal(args, "--actions", ""); a != "" {
			body["actions"] = splitCSV(a)
		}
		if body["name"] == "" {
			return exit(errUsage("用法：nebula token create --name NAME [--tier deployer] [--apps *] [--actions read,deploy,...] [--expires-days 90]"))
		}
		var res map[string]any
		if err := c.consoleReq("POST", "/tokens", body, &res); err != nil {
			return exit(err)
		}
		// Save the fresh token locally for the user? Only when requested (never print secrets unprompted? CLI must show once).
		plain := str(res, "token")
		if g.jsonOut {
			output(g, res, "")
		} else {
			fmt.Printf("已创建部署令牌 ✔（明文只显示这一次，请妥善保存）\n  id：%s\n  名称：%s\n  权限档：%s\n  令牌：%s\n", str(res, "id"), body["name"], body["tier"], plain)
			if hasFlag(args, "--login") && plain != "" {
				cfg := &LocalConfig{Version: 1, ServerURL: c.BaseURL, Token: plain, AdminToken: c.AdminToken}
				if existing, _ := loadConfig(); existing != nil {
					cfg.DefaultAppID = existing.DefaultAppID
					if cfg.AdminToken == "" {
						cfg.AdminToken = existing.AdminToken
					}
				}
				if err := saveConfig(cfg); err == nil {
					fmt.Printf("  已写入本地配置：%s（0600）\n", configPath())
				}
			}
		}
		return ExitOK
	case "rotate":
		pos := positional(args)
		id := ""
		if len(pos) > 0 {
			id = pos[0]
		}
		if id == "" {
			return exit(errUsage("用法：nebula token rotate <TOKEN_ID> [--expires-days N] [--grace-seconds S] [--revoke-old]"))
		}
		body := map[string]any{}
		if v := flagVal(args, "--name", ""); v != "" {
			body["name"] = v
		}
		if v := flagVal(args, "--tier", ""); v != "" {
			body["tier"] = v
		}
		if v := flagVal(args, "--apps", ""); v != "" {
			body["apps"] = splitCSV(v)
		}
		if v := flagVal(args, "--actions", ""); v != "" {
			body["actions"] = splitCSV(v)
		}
		if v := flagVal(args, "--expires-days", ""); v != "" {
			if n, err := strconv.Atoi(v); err == nil {
				body["expiresInDays"] = n
			}
		}
		if v := flagVal(args, "--grace-seconds", ""); v != "" {
			if n, err := strconv.Atoi(v); err == nil {
				body["graceSeconds"] = n
			}
		}
		if hasFlag(args, "--revoke-old") || flagVal(args, "--grace-seconds", "") == "" {
			// default: revoke old immediately
			body["revokeOld"] = true
		}
		var res map[string]any
		if err := c.consoleReq("POST", "/tokens/"+url.PathEscape(id)+"/rotate", body, &res); err != nil {
			return exit(err)
		}
		plain := str(res, "token")
		if g.jsonOut {
			output(g, res, "")
		} else {
			fmt.Printf("已轮换令牌 ✔（新令牌明文只显示这一次）\n  旧令牌：%s\n  新令牌 id：%s\n  新令牌：%s\n", id, str(res, "id"), plain)
			old, _ := res["oldToken"].(map[string]any)
			if old != nil {
				if r := str(old, "revokedAt"); r != "" {
					fmt.Printf("  旧令牌已撤销：%s\n", r)
				} else if e := str(old, "expiresAt"); e != "" {
					fmt.Printf("  旧令牌将于 %s 过期（宽限期）\n", e)
				}
			}
			if hasFlag(args, "--login") && plain != "" {
				cfg := &LocalConfig{Version: 1, ServerURL: c.BaseURL, Token: plain, AdminToken: c.AdminToken}
				if existing, _ := loadConfig(); existing != nil {
					cfg.DefaultAppID = existing.DefaultAppID
					if cfg.AdminToken == "" {
						cfg.AdminToken = existing.AdminToken
					}
				}
				if err := saveConfig(cfg); err == nil {
					fmt.Printf("  已更新本地配置：%s（0600）\n", configPath())
				}
			}
		}
		return ExitOK
	case "revoke", "delete":
		pos := positional(args)
		if len(pos) == 0 {
			return exit(errUsage("用法：nebula token revoke <TOKEN_ID>"))
		}
		var res map[string]any
		if err := c.consoleReq("DELETE", "/tokens/"+url.PathEscape(pos[0]), nil, &res); err != nil {
			return exit(err)
		}
		return printJSONOrCLI(g, res, "已吊销令牌 ✔ "+pos[0])
	case "rotate-self":
		// Self-rotate using the current deployment token (Agent API).
		body := map[string]any{}
		if v := flagVal(args, "--expires-days", ""); v != "" {
			if n, err := strconv.Atoi(v); err == nil {
				body["expiresInDays"] = n
			}
		}
		if v := flagVal(args, "--grace-seconds", ""); v != "" {
			if n, err := strconv.Atoi(v); err == nil {
				body["graceSeconds"] = n
			}
		}
		var res map[string]any
		if err := c.doJSON("POST", "/me/token/rotate", body, &res); err != nil {
			return exit(err)
		}
		plain := str(res, "token")
		if !g.jsonOut {
			fmt.Printf("已轮换当前部署令牌 ✔\n  新令牌：%s\n", plain)
			if plain != "" {
				cfg := &LocalConfig{Version: 1, ServerURL: c.BaseURL, Token: plain}
				if existing, _ := loadConfig(); existing != nil {
					cfg.DefaultAppID = existing.DefaultAppID
					cfg.AdminToken = existing.AdminToken
				}
				if err := saveConfig(cfg); err == nil {
					fmt.Printf("  已更新本地配置：%s（0600）\n", configPath())
				}
			}
		} else {
			output(g, res, "")
		}
		return ExitOK
	case "cleanup":
		body := map[string]any{}
		if v := flagVal(args, "--older-than-days", ""); v != "" {
			if n, err := strconv.Atoi(v); err == nil {
				body["olderThanDays"] = n
			}
		}
		var res map[string]any
		if err := c.consoleReq("POST", "/tokens/cleanup", body, &res); err != nil {
			return exit(err)
		}
		return printJSONOrCLI(g, res, fmt.Sprintf("已清理 %d 个过期/撤销令牌", num(res, "removed")+num(res, "deleted")))
	}
	return exit(errUsage("用法：nebula token list|create|rotate|revoke|cleanup ...（nebula token --help 查看说明）"))
}

func splitCSV(s string) []string {
	out := []string{}
	for _, p := range strings.Split(s, ",") {
		p = strings.TrimSpace(p)
		if p != "" {
			out = append(out, p)
		}
	}
	return out
}

/* ---------------- webhook ---------------- */

func cmdWebhook(g globals, c *Client, args []string, exit func(error) int) int {
	sub := ""
	if len(args) > 0 && !strings.HasPrefix(args[0], "-") {
		sub = args[0]
		args = args[1:]
	}
	switch sub {
	case "list", "ls":
		var res map[string]any
		if err := c.consoleReq("GET", "/webhooks", nil, &res); err != nil {
			return exit(err)
		}
		items, _ := res["items"].([]any)
		if items == nil {
			items, _ = res["webhooks"].([]any)
		}
		human := ""
		for _, it := range items {
			m, _ := it.(map[string]any)
			en := "enabled"
			if b, ok := m["enabled"].(bool); ok && !b {
				en = "disabled"
			}
			human += fmt.Sprintf("- %s  %s  %s  [%s] events=%v  last=%s\n", str(m, "id"), str(m, "name"), str(m, "url"), en, m["events"], nonEmpty(str(m, "lastStatus"), "-"))
		}
		if human == "" {
			human = "暂无 webhook 订阅"
		}
		return printJSONOrCLI(g, res, strings.TrimRight(human, "\n"))
	case "create":
		name := flagVal(args, "--name", "")
		wurl := flagVal(args, "--url", "")
		if name == "" || wurl == "" {
			return exit(errUsage("用法：nebula webhook create --name NAME --url URL [--events \"*\"] [--secret S]"))
		}
		events := splitCSV(flagVal(args, "--events", "*"))
		body := map[string]any{"name": name, "url": wurl, "events": events, "allowPrivate": hasFlag(args, "--allow-private")}
		if v := flagVal(args, "--secret", ""); v != "" {
			body["secret"] = v
		}
		if v := flagVal(args, "--max-attempts", ""); v != "" {
			if n, err := strconv.Atoi(v); err == nil {
				body["maxAttempts"] = n
			}
		}
		if v := flagVal(args, "--timeout-ms", ""); v != "" {
			if n, err := strconv.Atoi(v); err == nil {
				body["timeoutMs"] = n
			}
		}
		if v := flagVal(args, "--retry-base-ms", ""); v != "" {
			if n, err := strconv.Atoi(v); err == nil {
				body["retryBaseMs"] = n
			}
		}
		if hasFlag(args, "--disabled") {
			body["enabled"] = false
		}
		var res map[string]any
		if err := c.consoleReq("POST", "/webhooks", body, &res); err != nil {
			return exit(err)
		}
		if g.jsonOut {
			output(g, res, "")
		} else {
			fmt.Printf("已创建 webhook 订阅 ✔\n  id：%s\n  URL：%s\n  事件：%v\n", str(res, "webhookId"), wurl, events)
			if wh, ok := res["webhook"].(map[string]any); ok && str(wh, "id") != "" {
				fmt.Printf("  id：%s\n", str(wh, "id"))
			}
			if sec := str(res, "secret"); sec != "" {
				fmt.Printf("  签名密钥（只显示这一次）：%s\n", sec)
			}
		}
		return ExitOK
	case "update", "edit":
		pos := positional(args)
		if len(pos) == 0 {
			return exit(errUsage("用法：nebula webhook update <ID> [--name ...] [--url ...] [--events ...] [--enabled|--disabled] [--rotate-secret]"))
		}
		body := map[string]any{}
		if hasFlag(args, "--name") {
			body["name"] = flagVal(args, "--name", "")
		}
		if hasFlag(args, "--url") {
			body["url"] = flagVal(args, "--url", "")
		}
		if hasFlag(args, "--events") {
			body["events"] = splitCSV(flagVal(args, "--events", ""))
		}
		if hasFlag(args, "--enabled") {
			body["enabled"] = true
		}
		if hasFlag(args, "--disabled") {
			body["enabled"] = false
		}
		if hasFlag(args, "--rotate-secret") {
			body["rotateSecret"] = true
		}
		if hasFlag(args, "--allow-private") {
			body["allowPrivate"] = true
		}
		var res map[string]any
		if err := c.consoleReq("PATCH", "/webhooks/"+url.PathEscape(pos[0]), body, &res); err != nil {
			return exit(err)
		}
		human := "已更新 webhook 订阅 ✔ " + pos[0]
		if sec := str(res, "secret"); sec != "" {
			human += "\n新签名密钥（只显示这一次）：" + sec
		}
		return printJSONOrCLI(g, res, human)
	case "delete", "rm":
		pos := positional(args)
		if len(pos) == 0 {
			return exit(errUsage("用法：nebula webhook delete <ID>"))
		}
		var res map[string]any
		if err := c.consoleReq("DELETE", "/webhooks/"+url.PathEscape(pos[0]), nil, &res); err != nil {
			return exit(err)
		}
		return printJSONOrCLI(g, res, "已删除 webhook 订阅 ✔ "+pos[0])
	case "test":
		pos := positional(args)
		if len(pos) == 0 {
			return exit(errUsage("用法：nebula webhook test <ID>"))
		}
		var res map[string]any
		if err := c.consoleReq("POST", "/webhooks/"+url.PathEscape(pos[0])+"/test", map[string]any{}, &res); err != nil {
			return exit(err)
		}
		human := fmt.Sprintf("测试投递已发送：状态=%s  HTTP=%d", nonEmpty(str(res, "status"), nonEmpty(str(res, "deliveryStatus"), "sent")), num(res, "lastStatusCode")+num(res, "statusCode"))
		return printJSONOrCLI(g, res, human)
	case "deliveries", "logs":
		pos := positional(args)
		q := ""
		if l := flagVal(args, "--limit", ""); l != "" {
			q = "?limit=" + url.QueryEscape(l)
		}
		path := "/webhooks/deliveries" + q
		if len(pos) > 0 {
			path = "/webhooks/" + url.PathEscape(pos[0]) + "/deliveries" + q
		}
		var res map[string]any
		if err := c.consoleReq("GET", path, nil, &res); err != nil {
			return exit(err)
		}
		items, _ := res["items"].([]any)
		if items == nil {
			items, _ = res["deliveries"].([]any)
		}
		human := ""
		for _, it := range items {
			m, _ := it.(map[string]any)
			human += fmt.Sprintf("- %s  %s  %s  attempts=%d  HTTP=%d  %s\n", str(m, "id"), str(m, "eventType"), str(m, "status"), num(m, "attempts"), num(m, "lastStatusCode"), nonEmpty(str(m, "lastError"), ""))
		}
		if human == "" {
			human = "暂无投递记录"
		}
		return printJSONOrCLI(g, res, strings.TrimRight(human, "\n"))
	case "events":
		var res map[string]any
		if err := c.consoleReq("GET", "/webhooks", nil, &res); err != nil {
			return exit(err)
		}
		ev, _ := res["supportedEvents"].([]any)
		human := "支持的 webhook 事件：\n"
		for _, e := range ev {
			human += fmt.Sprintf("  - %v\n", e)
		}
		if len(ev) == 0 {
			human = "deploy.succeeded / deploy.failed / deploy.rolled_back / recover / db.backup.failed / domain.active / quota.exceeded / confirmation.pending / disk.low（或 *）"
		}
		return printJSONOrCLI(g, map[string]any{"ok": true, "supportedEvents": ev}, human)
	}
	return exit(errUsage("用法：nebula webhook list|create|update|delete|test|deliveries|events ...（nebula webhook --help 查看说明）"))
}

/* ---------------- project & batch ---------------- */

type batchItem struct {
	Dir  string
	App  string
	Path string
}

// parseBatchItems reads --dir/--app pairs and/or --manifest JSON.
func parseBatchItems(args []string, defaultDir string) ([]batchItem, error) {
	items := []batchItem{}
	for i := 0; i < len(args); i++ {
		if args[i] == "--dir" && i+1 < len(args) {
			d := args[i+1]
			i++
			app := ""
			if i+2 < len(args) && args[i+1] == "--app" {
				app = args[i+2]
				i += 2
			} else if i+1 < len(args) && strings.HasPrefix(args[i+1], "--app=") {
				app = strings.TrimPrefix(args[i+1], "--app=")
				i++
			}
			items = append(items, batchItem{Dir: d, App: app})
		}
	}
	if mf := flagVal(args, "--manifest", ""); mf != "" {
		raw, err := os.ReadFile(mf)
		if err != nil {
			return nil, fmt.Errorf("读取 manifest 失败：%v", err)
		}
		var doc struct {
			Items []struct {
				Dir        string `json:"dir"`
				Path       string `json:"path"`
				App        string `json:"app"`
				AppID      string `json:"appId"`
				BundlePath string `json:"bundlePath"`
				Package    string `json:"package"`
				Force      bool   `json:"force"`
				Snapshot   bool   `json:"snapshot"`
			} `json:"items"`
		}
		if err := json.Unmarshal(raw, &doc); err != nil {
			return nil, fmt.Errorf("manifest 不是合法 JSON：%v", err)
		}
		base := filepath.Dir(mf)
		for _, it := range doc.Items {
			d := it.Dir
			if d == "" {
				d = it.Path
			}
			if d != "" && !filepath.IsAbs(d) {
				d = filepath.Join(base, d)
			}
			app := it.AppID
			if app == "" {
				app = it.App
			}
			pkg := it.Package
			if pkg == "" {
				pkg = it.Package
			}
			items = append(items, batchItem{Dir: d, App: app, Path: pkg})
		}
	}
	if len(items) == 0 && defaultDir != "" {
		proj, _ := loadProject(defaultDir)
		if proj != nil && proj.AppID != "" {
			items = append(items, batchItem{Dir: defaultDir, App: proj.AppID})
		}
	}
	return items, nil
}

func cmdProjectV1(g globals, args []string, exit func(error) int) int {
	server, token, err := resolveServer(g.server, g.token)
	if err != nil {
		return exit(err)
	}
	c := newClient(server, token)
	if g.adminToken != "" {
		c.AdminToken = g.adminToken
	}
	if !g.jsonOut {
		c.Progress = func(msg string) { fmt.Fprintln(os.Stderr, "[nebula] "+msg) }
	}
	sub := args[0]
	rest := args[1:]
	dir := projectDir(g.dir)
	switch sub {
	case "list", "ls":
		var res map[string]any
		if err := c.consoleReq("GET", "/projects", nil, &res); err != nil {
			return exit(err)
		}
		items, _ := res["items"].([]any)
		human := ""
		for _, it := range items {
			m, _ := it.(map[string]any)
			human += fmt.Sprintf("- %s  %s  应用数=%d  %s\n", str(m, "projectId"), str(m, "name"), num(m, "appCount"), str(m, "description"))
		}
		if human == "" {
			human = "暂无项目（nebula project create --name NAME 创建）"
		}
		return printJSONOrCLI(g, res, strings.TrimRight(human, "\n"))
	case "create":
		name := flagVal(rest, "--name", "")
		if name == "" {
			return exit(errUsage("用法：nebula project create --name NAME [--description TEXT]"))
		}
		var res map[string]any
		if err := c.consoleReq("POST", "/projects", map[string]any{"name": name, "description": flagVal(rest, "--description", "")}, &res); err != nil {
			return exit(err)
		}
		p, _ := res["project"].(map[string]any)
		human := fmt.Sprintf("已创建项目 ✔\n  projectId：%s\n  名称：%s", str(p, "projectId"), str(p, "name"))
		return printJSONOrCLI(g, res, human)
	case "show", "get", "apps":
		pos := positional(rest)
		if len(pos) == 0 {
			// fall back to local project binding
			return cmdProject(g, []string{})
		}
		path := "/projects/" + url.PathEscape(pos[0])
		if sub == "apps" {
			path += "/apps"
		}
		var res map[string]any
		if err := c.consoleReq("GET", path, nil, &res); err != nil {
			return exit(err)
		}
		if g.jsonOut {
			output(g, res, "")
			return ExitOK
		}
		p, _ := res["project"].(map[string]any)
		human := fmt.Sprintf("项目：%s（%s）", nonEmpty(str(p, "name"), str(res, "name")), nonEmpty(str(p, "projectId"), str(res, "projectId")))
		if p == nil {
			human = fmt.Sprintf("项目：%s", pos[0])
		}
		if apps, ok := res["apps"].([]any); ok {
			human += fmt.Sprintf("\n应用（%d）：", len(apps))
			for _, a := range apps {
				m, _ := a.(map[string]any)
				human += fmt.Sprintf("\n  - %s  %s  appId=%s  v%d", str(m, "name"), str(m, "status"), str(m, "appId"), num(m, "currentVersion"))
			}
		}
		return printJSONOrCLI(g, res, human)
	case "status":
		return cmdBatchStatus(g, c, rest, exit)
	case "deploy":
		return cmdBatchDeploy(g, c, dir, rest, exit)
	case "rollback":
		return cmdBatchRollback(g, c, rest, exit)
	case "delete", "rm":
		pos := positional(rest)
		if len(pos) == 0 {
			return exit(errUsage("用法：nebula project delete <PRJ_ID>"))
		}
		var res map[string]any
		if err := c.consoleReq("DELETE", "/projects/"+url.PathEscape(pos[0]), nil, &res); err != nil {
			return exit(err)
		}
		return printJSONOrCLI(g, res, "已删除项目 ✔ "+pos[0])
	}
	return exit(errUsage("用法：nebula project list|create|show|deploy|status|rollback|delete ..."))
}

func cmdBatch(g globals, c *Client, dir string, args []string, exit func(error) int) int {
	if g.adminToken != "" {
		c.AdminToken = g.adminToken
	}
	if !g.jsonOut {
		c.Progress = func(msg string) { fmt.Fprintln(os.Stderr, "[nebula] "+msg) }
	}
	sub := ""
	if len(args) > 0 && !strings.HasPrefix(args[0], "-") {
		sub = args[0]
		args = args[1:]
	}
	switch sub {
	case "status":
		return cmdBatchStatus(g, c, args, exit)
	case "deploy":
		return cmdBatchDeploy(g, c, dir, args, exit)
	case "rollback":
		return cmdBatchRollback(g, c, args, exit)
	}
	return exit(errUsage("用法：nebula batch status|deploy|rollback --project PRJ_ID ..."))
}

func cmdBatchStatus(g globals, c *Client, args []string, exit func(error) int) int {
	prj := flagVal(args, "--project", "")
	if prj == "" {
		return exit(errUsage("用法：nebula batch status --project PRJ_ID"))
	}
	var res map[string]any
	if err := c.consoleReq("GET", "/projects/"+url.PathEscape(prj)+"/status", nil, &res); err != nil {
		return exit(err)
	}
	items, _ := res["items"].([]any)
	if items == nil {
		items, _ = res["apps"].([]any)
	}
	human := fmt.Sprintf("项目 %s 状态（%d 个应用）：\n", prj, len(items))
	for _, it := range items {
		m, _ := it.(map[string]any)
		human += fmt.Sprintf("  - %s（%s）appId=%s 状态=%s v%d\n", str(m, "name"), str(m, "appId"), str(m, "appId"), str(m, "status"), num(m, "currentVersion"))
	}
	return printJSONOrCLI(g, res, strings.TrimRight(human, "\n"))
}

func cmdBatchDeploy(g globals, c *Client, defaultDir string, args []string, exit func(error) int) int {
	prj := flagVal(args, "--project", "")
	if prj == "" {
		return exit(errUsage("用法：nebula batch deploy --project PRJ_ID --dir DIR --app APP_ID [--dir ... --app ...] 或 --manifest FILE"))
	}
	items, err := parseBatchItems(args, "")
	if err != nil {
		return exit(errUsage(err.Error()))
	}
	if len(items) == 0 {
		return exit(errUsage("批量发布需要至少一个 --dir DIR --app APP_ID 或 --manifest FILE（可指定多个）"))
	}
	type prepared struct {
		AppID   string
		Bundle  string
		PkgPath string
	}
	preps := []prepared{}
	for _, it := range items {
		dir := it.Dir
		if dir == "" {
			dir = defaultDir
		}
		appID := it.App
		if appID == "" {
			if p, _ := loadProject(dir); p != nil {
				appID = p.AppID
			}
		}
		if appID == "" {
			return exit(errUsage("批量发布项缺少 appId：为目录 " + dir + " 指定 --app <appId>"))
		}
		pkgPath := it.Path
		var bundleRaw []byte
		if pkgPath != "" {
			if !filepath.IsAbs(pkgPath) {
				pkgPath = filepath.Join(dir, pkgPath)
			}
			bundleRaw, _ = os.ReadFile(filepath.Join(dir, ".nebula", "build", "bundle.json"))
			if len(bundleRaw) == 0 {
				return exit(errUsage("无法读取 bundle.json（" + dir + "/.nebula/build/bundle.json）；请先 nebula pack 或指定 --manifest"))
			}
		} else {
			if !g.jsonOut {
				fmt.Fprintf(os.Stderr, "[nebula] 本地构建 %s（appId=%s）…\n", dir, appID)
			}
			bp, pp, _, perr := packProject(dir, "", false, func(string) {})
			if perr != nil {
				return exit(perr)
			}
			bundleRaw, _ = os.ReadFile(bp)
			pkgPath = pp
		}
		preps = append(preps, prepared{AppID: appID, Bundle: string(bundleRaw), PkgPath: pkgPath})
	}
	// Build multipart request: apps JSON + package:<appId> file parts.
	var buf bytes.Buffer
	mw := multipart.NewWriter(&buf)
	metaItems := []map[string]any{}
	for i, p := range preps {
		key := p.AppID
		if key == "" {
			key = fmt.Sprintf("item%d", i)
		}
		metaItems = append(metaItems, map[string]any{"appId": p.AppID, "bundle": json.RawMessage(p.Bundle), "force": hasFlag(args, "--force"), "snapshot": hasFlag(args, "--snapshot"), "packageField": key})
		part, werr := mw.CreateFormFile("package:"+key, filepath.Base(p.PkgPath))
		if werr != nil {
			return exit(werr)
		}
		f, oerr := os.Open(p.PkgPath)
		if oerr != nil {
			return exit(oerr)
		}
		_, cerr := io.Copy(part, f)
		_ = f.Close()
		if cerr != nil {
			return exit(cerr)
		}
	}
	metaRaw, _ := json.Marshal(map[string]any{"items": metaItems})
	_ = mw.WriteField("apps", string(metaRaw))
	_ = mw.Close()
	u := consoleBase(c.BaseURL) + "/projects/" + url.PathEscape(prj) + "/deploy"
	req, err := http.NewRequest("POST", u, &buf)
	if err != nil {
		return exit(err)
	}
	if c.AdminToken != "" {
		req.Header.Set("Authorization", "Bearer "+c.AdminToken)
	}
	req.Header.Set("X-Requested-With", "XMLHttpRequest")
	req.Header.Set("Content-Type", mw.FormDataContentType())
	resp, err := c.HTTP.Do(req)
	if err != nil {
		return exit(&APIError{Code: "ND_E_INTERNAL", Message: "批量发布请求失败：" + err.Error()})
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(io.LimitReader(resp.Body, 16<<20))
	if resp.StatusCode >= 400 {
		return exit(parseAPIError(resp.StatusCode, string(raw)))
	}
	var res map[string]any
	_ = json.Unmarshal(raw, &res)
	if g.jsonOut {
		output(g, res, "")
	} else {
		results, _ := res["results"].([]any)
		if results == nil {
			results, _ = res["items"].([]any)
		}
		fmt.Printf("批量发布完成：成功 %d，失败 %d（项目 %s）\n", num(res, "succeeded"), num(res, "failed"), prj)
		for _, r := range results {
			m, _ := r.(map[string]any)
			st := "✔"
			if ok, _ := m["ok"].(bool); !ok {
				st = "✘"
			}
			human := fmt.Sprintf("  %s %s（%s）", st, nonEmpty(str(m, "name"), str(m, "appId")), str(m, "status"))
			if e, ok := m["error"].(map[string]any); ok {
				human += " " + str(e, "code") + " " + str(e, "message")
			}
			fmt.Println(human)
		}
	}
	if f := num(res, "failed"); f > 0 {
		return ExitError
	}
	return ExitOK
}

func cmdBatchRollback(g globals, c *Client, args []string, exit func(error) int) int {
	prj := flagVal(args, "--project", "")
	if prj == "" {
		return exit(errUsage("用法：nebula batch rollback --project PRJ_ID [--to N] [--reason TEXT]"))
	}
	body := map[string]any{"reason": flagVal(args, "--reason", "")}
	if t := flagVal(args, "--to", ""); t != "" {
		if n, err := strconv.Atoi(strings.TrimPrefix(t, "v")); err == nil {
			body["toVersion"] = n
		}
	}
	var res map[string]any
	if err := c.consoleReq("POST", "/projects/"+url.PathEscape(prj)+"/rollback", body, &res); err != nil {
		return exit(err)
	}
	if g.jsonOut {
		output(g, res, "")
	} else {
		fmt.Printf("批量回滚完成：成功 %d，失败 %d（项目 %s）\n", num(res, "succeeded"), num(res, "failed"), prj)
		results, _ := res["results"].([]any)
		if results == nil {
			results, _ = res["items"].([]any)
		}
		for _, r := range results {
			m, _ := r.(map[string]any)
			st := "✔"
			if ok, _ := m["ok"].(bool); !ok {
				st = "✘"
			}
			fmt.Printf("  %s %s（%s）v%d\n", st, nonEmpty(str(m, "name"), str(m, "appId")), nonEmpty(str(m, "status"), "?"), num(m, "version"))
		}
	}
	if f := num(res, "failed"); f > 0 {
		return ExitError
	}
	return ExitOK
}

/* ---------------- install-admin / deploy-admin-init ---------------- */

func cmdDeployAdminInit(g globals, args []string, exit func(error) int) int {
	server := firstNonEmpty(g.server, flagVal(args, "--server", ""), os.Getenv("NEBULA_DEPLOY_SERVER"))
	if server == "" {
		port := nonEmpty(os.Getenv("PORT"), "3000")
		server = "http://127.0.0.1:" + port
	}
	server = strings.TrimRight(server, "/")
	cfg := loadAnyConfig()
	if cfg != nil && cfg.ServerURL != "" && flagVal(args, "--server", "") == "" && os.Getenv("NEBULA_DEPLOY_SERVER") == "" {
		server = strings.TrimRight(cfg.ServerURL, "/")
	}
	adminTok := resolveAdminToken(g.adminToken)
	hostname, _ := os.Hostname()
	if hostname == "" {
		hostname = "host"
	}
	name := flagVal(args, "--name", "")
	if name == "" {
		name = "nebula-deploy-" + hostname
		if len(name) > 64 {
			name = name[:64]
		}
	}
	body := map[string]any{
		"name": name, "tier": nonEmpty(flagVal(args, "--tier", ""), "deployer"),
		"apps": splitCSV(nonEmpty(flagVal(args, "--apps", ""), "*")), "expiresInDays": 90,
	}
	if d := flagVal(args, "--expires-days", ""); d != "" {
		if n, err := strconv.Atoi(d); err == nil {
			body["expiresInDays"] = n
		}
	}
	if hasFlag(args, "--no-expiry") {
		body["expiryNever"] = true
		body["noExpiry"] = true
		body["expiresInDays"] = 0
	}
	var res map[string]any
	if err := httpJSONAdmin(http.MethodPost, server+"/api/plugins/nebula-deploy/api/console/tokens", adminTok, body, &res); err != nil {
		return exit(err)
	}
	plain := str(res, "token")
	if plain == "" {
		return exit(&APIError{Code: "ND_E_INTERNAL", Message: "服务器未返回令牌明文"})
	}
	out := &LocalConfig{Version: 1, ServerURL: server, Token: plain, AdminToken: adminTok}
	if cfg != nil {
		out.DefaultAppID = cfg.DefaultAppID
	}
	if err := saveConfig(out); err != nil {
		return exit(&CodedError{Code: "", ExitCode: ExitError, Message: "保存 ~/.nebula/deploy.json 失败：" + err.Error()})
	}
	if g.jsonOut {
		output(g, map[string]any{"ok": true, "server": server, "tokenId": str(res, "id"), "token": plain, "configPath": configPath()}, "")
	} else {
		fmt.Printf("已生成部署令牌并写入 %s（0600）✔\n  名称：%s\n  令牌（只显示一次，请妥善保存）：%s\n", configPath(), name, plain)
	}
	return ExitOK
}

// httpJSONAdmin calls a host/console endpoint with an optional admin token.
func httpJSONAdmin(method, absURL, adminTok string, body any, out any) error {
	var rdr io.Reader
	if body != nil {
		raw, _ := json.Marshal(body)
		rdr = bytes.NewReader(raw)
	}
	req, err := http.NewRequest(method, absURL, rdr)
	if err != nil {
		return err
	}
	if adminTok != "" {
		req.Header.Set("Authorization", "Bearer "+adminTok)
	}
	req.Header.Set("X-Requested-With", "XMLHttpRequest")
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		return &APIError{Code: "ND_E_INTERNAL", Message: "无法连接本机控制台：" + err.Error()}
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(io.LimitReader(resp.Body, 8<<20))
	if resp.StatusCode >= 400 {
		err := parseAPIError(resp.StatusCode, string(raw))
		if ae, ok := err.(*APIError); ok && (ae.Status == 401 || ae.Status == 403) {
			ae.Code = "ND_E_UNAUTHORIZED"
			ae.Details = map[string]any{"hint": "创建部署令牌需要控制台管理员登录态或主机 API 令牌：请设置 NEBULA_DEPLOY_ADMIN_TOKEN（在 Console → API 令牌 创建）后重试，或在 Console 面板 → NEBULA Deploy → 令牌 手动新建"}
		}
		return err
	}
	if out != nil {
		_ = json.Unmarshal(raw, out)
	}
	return nil
}

/* ---------------- admin misc (images/maintenance/audit/usage/quota/alerts) ---------------- */

func cmdAdminMisc(g globals, c *Client, cmd, appID string, args []string, exit func(error) int) int {
	switch cmd {
	case "maintenance":
		sub := ""
		if len(args) > 0 && !strings.HasPrefix(args[0], "-") {
			sub = args[0]
		}
		if sub == "run" {
			var res map[string]any
			if err := c.consoleReq("POST", "/maintenance/run", map[string]any{"force": true}, &res); err != nil {
				return exit(err)
			}
			return printJSONOrCLI(g, res, "维护任务已执行 ✔")
		}
		var res map[string]any
		if err := c.consoleReq("GET", "/maintenance", nil, &res); err != nil {
			return exit(err)
		}
		return printJSONOrCLI(g, res, formatGeneric(res))
	case "audit":
		q := "?limit=" + nonEmpty(flagVal(args, "--limit", ""), "50")
		var res map[string]any
		if err := c.consoleReq("GET", "/audit"+q, nil, &res); err != nil {
			return exit(err)
		}
		items, _ := res["items"].([]any)
		human := ""
		for _, it := range items {
			m, _ := it.(map[string]any)
			human += fmt.Sprintf("- %s  %s  %s  %s\n", str(m, "ts"), str(m, "actor"), str(m, "action"), str(m, "summary"))
		}
		if human == "" {
			human = "暂无审计记录"
		}
		return printJSONOrCLI(g, res, strings.TrimRight(human, "\n"))
	case "usage", "quota":
		path := "/usage"
		if appID != "" {
			path = "/apps/" + url.PathEscape(appID) + "/" + cmd
		}
		if cmd == "quota" && appID != "" && len(args) > 0 && (args[0] == "set" || hasFlag(args, "--disk-mb")) {
			body := map[string]any{}
			if v := flagVal(args, "--disk-mb", ""); v != "" {
				if n, err := strconv.Atoi(v); err == nil {
					body["diskMb"] = n
				}
			}
			if v := flagVal(args, "--memory-mb", ""); v != "" {
				if n, err := strconv.Atoi(v); err == nil {
					body["memoryMb"] = n
				}
			}
			if v := flagVal(args, "--cpu", ""); v != "" {
				if f, err := strconv.ParseFloat(v, 64); err == nil {
					body["cpu"] = f
				}
			}
			var res map[string]any
			if err := c.consoleReq("PUT", "/apps/"+url.PathEscape(appID)+"/quota", body, &res); err != nil {
				return exit(err)
			}
			return printJSONOrCLI(g, res, "配额已更新 ✔")
		}
		var res map[string]any
		if err := c.consoleReq("GET", path, nil, &res); err != nil {
			return exit(err)
		}
		return printJSONOrCLI(g, res, formatGeneric(res))
	case "alerts":
		var res map[string]any
		if err := c.consoleReq("GET", "/alerts", nil, &res); err != nil {
			return exit(err)
		}
		return printJSONOrCLI(g, res, formatGeneric(res))
	case "images":
		var res map[string]any
		if err := c.doJSON("GET", "/images", nil, &res); err != nil {
			if ae, ok := err.(*APIError); ok && (ae.Status == 404 || ae.Code == "ND_E_NOT_FOUND") {
				return exit(errUnsupported("当前服务器不支持镜像列表接口（需升级 NEBULA Console 后使用，或在 Console 面板查看）", "真实 Docker 运行时镜像由 docker images / 环境变量 NEBULA_DEPLOY_IMAGE_<STACK> 配置"))
			}
			return exit(err)
		}
		return printJSONOrCLI(g, res, formatGeneric(res))
	}
	return exit(errUsage("未知命令：" + cmd))
}

func formatGeneric(res map[string]any) string {
	raw, _ := json.MarshalIndent(res, "", "  ")
	return string(raw)
}

/* ---------------- mcp info ---------------- */

func cmdMCPInfo(g globals, args []string) int {
	mcpPath := mcpServerPath()
	if mcpPath == "" {
		mcpPath = "/opt/nebula/deploy/nebula-deploy-mcp.mjs"
	}
	cfg := loadAnyConfig()
	server := firstNonEmpty(g.server, os.Getenv("NEBULA_DEPLOY_SERVER"))
	token := firstNonEmpty(g.token, os.Getenv("NEBULA_DEPLOY_TOKEN"))
	if cfg != nil {
		if server == "" {
			server = cfg.ServerURL
		}
		if token == "" {
			token = cfg.Token
		}
	}
	if server == "" {
		server = "https://你的控制台地址"
	}
	res := map[string]any{
		"ok": true,
		"localStdio": map[string]any{
			"script": mcpPath, "protocolVersion": "2024-11-05", "transport": "stdio",
			"requires": "Node.js >= 18", "configured": cfg != nil,
			"config": map[string]any{
				"command": "node", "args": []string{mcpPath},
				"env": map[string]string{"NEBULA_DEPLOY_SERVER": server, "NEBULA_DEPLOY_TOKEN": "ndt_…（或留空，使用 ~/.nebula/deploy.json）"},
			},
			"check": "node " + mcpPath + " --check",
		},
		"remoteServer": map[string]any{
			"url":             strings.TrimRight(server, "/") + "/api/plugins/nebula-deploy/api/agent/mcp",
			"transport":       "HTTP POST（JSON-RPC 2.0，Streamable HTTP 风格）",
			"auth":            "Authorization: Bearer ndt_...",
			"protocolVersion": "2024-11-05",
		},
		"notes": []string{
			"本地 MCP 是薄的 stdio 转发器：每个工具调用直接转发到服务端 Agent API（POST /agent/mcp），不包含业务逻辑。",
			"推荐运行 nebula install-ai 自动把本地 MCP 与 Skill 写入 Claude Code / Codex / WorkBuddy；本命令 only 打印说明，不启动常驻服务。",
			"若在 AI 工具中配置远程 MCP：直接填 remoteServer.url 和你的部署令牌即可，工具集与本地 MCP 完全一致。",
			"本地 MCP 工具：list_apps、resolve_app、deploy、rollback、recover、app_status、app_logs、confirm_status、bind_domain、check_domain、unbind_domain、db_overview、db_query、db_backup、db_list_backups、db_restore、delete_app、list_deployments、versions、preheat（详见 node <script> --tools 或 mcp 的 tools/list）。",
		},
	}
	if g.jsonOut {
		output(g, res, "")
		return ExitOK
	}
	loc := res["localStdio"].(map[string]any)
	rem := res["remoteServer"].(map[string]any)
	fmt.Printf(`本地 stdio MCP 服务器（薄封装，需 Node.js >= 18）
  脚本：%s
  协议：MCP %s（stdin/stdout 每行一条 JSON-RPC 2.0）
  自检：node %s --check
  配置片段（Claude Code ~/.claude.json / WorkBuddy ~/.workbuddy/mcp.json）：
    "mcpServers": { "nebula-deploy": %s }

远程服务端 MCP（无需本地脚本）：
  URL：%s
  鉴权：%s
  协议：%s

提示：
  - 运行 nebula install-ai 会自动写入 Claude Code / Codex / WorkBuddy 的 Skill 与 MCP 配置（幂等）。
  - 本命令只打印接入说明，不会常驻运行；MCP 服务器由 AI 工具以 stdio 方式直接拉起。
  - 工具集：list_apps、resolve_app、deploy、rollback、recover、app_status、app_logs、confirm_status、
    bind_domain、check_domain、unbind_domain、db_overview、db_query、db_backup、db_list_backups、
    db_restore、delete_app、list_deployments、versions、preheat 等。
`, loc["script"], loc["protocolVersion"], loc["script"], mustJSON(loc["config"]), rem["url"], rem["auth"], rem["protocolVersion"])
	return ExitOK
}

func mustJSON(v any) string {
	raw, _ := json.MarshalIndent(v, "    ", "  ")
	return string(raw)
}

/* ---------------- dev-db ---------------- */

func cmdDevDB(g globals, args []string) int {
	sub := "status"
	if len(args) > 0 && !strings.HasPrefix(args[0], "-") {
		sub = args[0]
		args = args[1:]
	}
	statePath := filepath.Join(homeDir(), ".nebula", "dev-db.json")
	type devDB struct {
		Name      string `json:"name"`
		Engine    string `json:"engine"`
		Container string `json:"container"`
		Port      int    `json:"port"`
		User      string `json:"user"`
		Database  string `json:"database"`
		Password  string `json:"password"`
		URL       string `json:"url"`
		CreatedAt string `json:"createdAt"`
	}
	load := func() []devDB {
		raw, err := os.ReadFile(statePath)
		if err != nil {
			return nil
		}
		var list []devDB
		_ = json.Unmarshal(raw, &list)
		return list
	}
	save := func(list []devDB) error {
		_ = os.MkdirAll(filepath.Dir(statePath), 0o700)
		raw, _ := json.MarshalIndent(list, "", "  ")
		return os.WriteFile(statePath, raw, 0o600)
	}
	switch sub {
	case "start":
		engine := strings.ToLower(nonEmpty(flagVal(args, "--engine", ""), "postgres"))
		if engine != "postgres" && engine != "mysql" {
			return printError(g, errUsage("--engine 只能是 postgres 或 mysql"))
		}
		bin := which("docker")
		if bin == "" {
			bin = which("podman")
		}
		if bin == "" {
			return printError(g, errToolMissing("未检测到 docker 或 podman", "请安装 Docker（https://docs.docker.com/get-docker/）后重试，或使用 --db-url-env 指定已有的本机临时库"))
		}
		if !dockerAvailableLocal(bin) {
			return printError(g, codedError("ND_E_LOCAL_TOOL_MISSING", ExitToolMissing, "Docker 已安装但守护进程不可用", "请启动 Docker 服务（sudo systemctl start docker）后重试", nil))
		}
		name := flagVal(args, "--name", "dev")
		name = sanitizeLocal(name)
		if name == "" {
			name = "dev"
		}
		port := 0
		if p := flagVal(args, "--port", ""); p != "" {
			port, _ = strconv.Atoi(p)
		}
		if port <= 0 {
			port = 45200 + int(time.Now().UnixNano()%300)
			for portBusy(port) {
				port++
				if port > 45500 {
					port = 45200
				}
			}
		}
		image := "postgres:16"
		if engine == "mysql" {
			image = "mysql:8"
		}
		if c := flagVal(args, "--image", ""); c != "" {
			image = c
		}
		container := "nebula-dev-db-" + name
		pass := "dev" + randomLocal(16)
		if !runDockerLocal(bin, engine, container, image, port, pass) {
			_ = execCommandQuiet(bin, "rm", "-f", container)
			return printError(g, codedError("ND_E_LOCAL_VERIFY", ExitLocalVerify, "启动本地临时数据库失败（镜像 "+image+" 不存在且无法拉取，或容器启动超时）", "请检查 Docker 与网络，或使用 --image 指定本机已有镜像，或 --db-url-env 指定本机临时库", nil))
		}
		scheme := "postgres"
		if engine == "mysql" {
			scheme = "mysql"
		}
		conn := fmt.Sprintf("%s://verifyuser:%s@127.0.0.1:%d/verifydb", scheme, pass, port)
		d := devDB{Name: name, Engine: engine, Container: container, Port: port, User: "verifyuser", Database: "verifydb", Password: pass, URL: conn, CreatedAt: time.Now().UTC().Format(time.RFC3339)}
		list := load()
		out := []devDB{}
		for _, x := range list {
			if x.Name != name {
				out = append(out, x)
			}
		}
		out = append(out, d)
		_ = save(out)
		res := map[string]any{"ok": true, "name": name, "engine": engine, "container": container, "port": port, "url": conn, "user": d.User, "database": d.Database, "password": d.Password, "engineImage": image}
		if g.jsonOut {
			output(g, res, "")
		} else {
			fmt.Printf("本地临时数据库已启动 ✔（%s，容器 %s）\n  连接串：%s\n  用于本地验证：\n    %s=%s nebula pack --db-url-env %s\n  验证完成后：nebula dev-db stop --name %s\n  （仅监听 127.0.0.1，仅供本机验证，禁止用于线上）\n", engine, container, conn, "NEBULA_DEPLOY_DEV_DB_URL", conn, "NEBULA_DEPLOY_DEV_DB_URL", name)
		}
		return ExitOK
	case "status", "list", "ls":
		list := load()
		items := []map[string]any{}
		for _, d := range list {
			running := false
			if bin := firstNonEmpty(which("docker"), which("podman")); bin != "" {
				running = execCommandQuiet(bin, "inspect", "--format", "{{.State.Running}}", d.Container) == nil
			}
			items = append(items, map[string]any{"name": d.Name, "engine": d.Engine, "container": d.Container, "port": d.Port, "url": d.URL, "running": running, "createdAt": d.CreatedAt})
		}
		res := map[string]any{"ok": true, "items": items, "total": len(items)}
		if g.jsonOut {
			output(g, res, "")
		} else if len(items) == 0 {
			fmt.Println("没有由 nebula dev-db 启动的本地临时数据库（nebula dev-db start 创建）")
		} else {
			for _, d := range list {
				fmt.Printf("- %s  %s  %s  %s\n", d.Name, d.Engine, d.URL, d.Container)
			}
		}
		return ExitOK
	case "url":
		engine := strings.ToLower(nonEmpty(flagVal(args, "--engine", ""), "postgres"))
		list := load()
		for i := len(list) - 1; i >= 0; i-- {
			if list[i].Engine == engine {
				if g.jsonOut {
					output(g, map[string]any{"ok": true, "url": list[i].URL, "engine": engine, "name": list[i].Name}, "")
				} else {
					fmt.Println(list[i].URL)
				}
				return ExitOK
			}
		}
		return printError(g, &APIError{Code: "ND_E_DB_NOT_FOUND", Message: "没有运行中的 " + engine + " 临时数据库：先运行 nebula dev-db start --engine " + engine})
	case "stop", "rm":
		name := flagVal(args, "--name", "")
		bin := firstNonEmpty(which("docker"), which("podman"))
		list := load()
		out := []devDB{}
		stopped := []string{}
		for _, d := range list {
			if name != "" && d.Name != name {
				out = append(out, d)
				continue
			}
			if bin != "" {
				_ = execCommandQuiet(bin, "rm", "-f", d.Container)
			}
			stopped = append(stopped, d.Name)
		}
		_ = save(out)
		res := map[string]any{"ok": true, "stopped": stopped}
		if g.jsonOut {
			output(g, res, "")
		} else if len(stopped) == 0 {
			fmt.Println("没有匹配的本地临时数据库")
		} else {
			fmt.Printf("已停止并删除本地临时数据库：%s\n", strings.Join(stopped, "、"))
		}
		return ExitOK
	}
	return printError(g, errUsage("用法：nebula dev-db start|status|url|stop [--engine postgres|mysql] [--name 名称] [--port PORT]"))
}

// execCommandQuiet runs a command discarding output.
func execCommandQuiet(bin string, args ...string) error {
	cmd := execCommand(bin, args...)
	return cmd.Run()
}
