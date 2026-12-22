package cli

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"
)

type globals struct {
	server     string
	token      string
	dir        string
	jsonOut    bool
	appID      string
	serverFlag bool
}

func parseGlobal(args []string) (globals, []string, error) {
	var g globals
	rest := []string{}
	for i := 0; i < len(args); i++ {
		a := args[i]
		switch {
		case a == "--json":
			g.jsonOut = true
		case a == "--server" && i+1 < len(args):
			g.server = args[i+1]
			i++
		case strings.HasPrefix(a, "--server="):
			g.server = strings.TrimPrefix(a, "--server=")
		case a == "--token" && i+1 < len(args):
			g.token = args[i+1]
			i++
		case strings.HasPrefix(a, "--token="):
			g.token = strings.TrimPrefix(a, "--token=")
		case a == "--dir" && i+1 < len(args):
			g.dir = args[i+1]
			i++
		case strings.HasPrefix(a, "--dir="):
			g.dir = strings.TrimPrefix(a, "--dir=")
		case a == "--app" && i+1 < len(args):
			g.appID = args[i+1]
			i++
		case strings.HasPrefix(a, "--app="):
			g.appID = strings.TrimPrefix(a, "--app=")
		case a == "--help" || a == "-h":
			return g, []string{"__help__"}, nil
		default:
			rest = append(rest, a)
		}
	}
	return g, rest, nil
}

func flagVal(args []string, name, def string) string {
	for i := 0; i < len(args); i++ {
		if args[i] == name && i+1 < len(args) {
			return args[i+1]
		}
		if strings.HasPrefix(args[i], name+"=") {
			return strings.TrimPrefix(args[i], name+"=")
		}
	}
	return def
}

func hasFlag(args []string, name string) bool {
	for _, a := range args {
		if a == name || strings.HasPrefix(a, name+"=") {
			return true
		}
	}
	return false
}

func positional(args []string) []string {
	out := []string{}
	skipNext := false
	valueFlags := map[string]bool{"--server": true, "--token": true, "--dir": true, "--app": true, "--name": true, "--to": true, "--db": true, "--backup": true, "--environment": true, "--stack": true, "--reason": true, "--domain": true, "--sql": true, "--limit": true, "--lines": true, "--timeout-ms": true, "--snapshot": true, "--wait": true, "--label": true, "--project-id": true, "--targets": true, "--tier": true, "--expires-days": true, "--apps": true, "--out": true, "--url": true, "--package": true, "--chunk-size": true, "--chunk-threshold-mb": true}
	for _, a := range args {
		if skipNext {
			skipNext = false
			continue
		}
		if valueFlags[a] {
			skipNext = true
			continue
		}
		if strings.HasPrefix(a, "--") {
			continue
		}
		out = append(out, a)
	}
	return out
}

func output(g globals, v any, human string) {
	if g.jsonOut {
		raw, _ := json.MarshalIndent(v, "", "  ")
		fmt.Println(string(raw))
		return
	}
	if human != "" {
		fmt.Println(human)
	}
}

/* ---------------- usage ---------------- */

func Usage() string {
	return `nebula — NEBULA Deploy 本地 CLI（给 AI 与开发者使用）

用法：
  nebula <子命令> [选项]

本地命令（不需要服务器）：
  doctor [--json]                      探测本地构建环境（node/go/java/dotnet/docker）与当前项目技术栈
  pack [--dir DIR] [--out DIR]         本地构建 + 本地验证（临时数据库，不连线上库）+ 生成 bundle.json/.ndpack
  install-ai [--server URL --token ndt_...] [--targets claude,codex,workbuddy] [--dry-run]
                                       写入 Skill 与本地 MCP 配置到本机 AI 工具（Claude Code / Codex / WorkBuddy）
  login --server URL --token ndt_...   保存服务器地址与部署令牌到 ~/.nebula/deploy.json
  link <appId> [--dir DIR]             把本地项目绑定到已有应用（写回 .nebula/project.json）

发布命令（经 Agent API，需 login 或 --server/--token）：
  deploy [--dir DIR] [--force] [--snapshot] [--environment prod|staging] [--package FILE] [--json]
                                       打包并发布；首次发布自动创建应用并写回 .nebula/project.json
                                       大产物自动分段/断点续传（--chunked 强制分段，--chunk-size 字节，--chunk-threshold-mb 阈值）
  status [--app APP_ID]                查看应用状态（版本、健康、数据库、域名、待确认）
  logs [--app APP_ID] [--lines N] [--version vN]
  rollback [--app APP_ID] [--to N] [--reason TEXT]
  recover [--app APP_ID] [--to N] [--snapshot ID] [--reason TEXT]
                                       一键恢复代码+数据到发布前（需小白在 Console 二次确认）
  migrate [--plan|--dry-run] [--to VERSION] [--history] [--app APP_ID]
                                       查看/模拟当前版本的 SQL 迁移（plan 列出影响；dry-run 在事务中执行后回滚）
  snapshots [--kind pre-deploy|pre-recover|manual] [--app APP_ID]
                                       列出可用快照（配合 recover --snapshot 恢复到指定快照）
  list_apps                            列出可见应用（换机/丢失本地绑定时找回）
  bind_domain --domain D [--app APP_ID] [--www]
  check_domain [--domain D] [--app APP_ID]
  unbind_domain --domain D [--app APP_ID]
  db_overview [--app APP_ID]
  db_query --db DB_ID --sql "SELECT ..." [--limit N] [--timeout-ms N]
  db_backup --db DB_ID
  db_list_backups --db DB_ID
  db_restore --db DB_ID --backup BKP_ID
  deployments [--app APP_ID]
  confirm <CFM_ID>                     查询待确认请求状态
  project [--dir DIR]                  显示当前项目绑定（.nebula/project.json）
  images [--warm] [--stacks static,node,...] [--load ARCHIVE.tar]
                                       查看/预热/离线导入运行基础镜像（inspect 命中则跳过拉取）

通用选项：--json（机器可读输出），--server URL，--token ndt_...，--dir DIR
环境变量：NEBULA_DEPLOY_SERVER、NEBULA_DEPLOY_TOKEN、NEBULA_DEPLOY_PROJECT_DIR
`
}

// Run is the CLI entry point. Returns the process exit code.
func Run(args []string) int {
	if len(args) == 0 {
		fmt.Print(Usage())
		return 0
	}
	g, rest, err := parseGlobal(args)
	if err != nil {
		fmt.Fprintln(os.Stderr, "错误："+err.Error())
		return 2
	}
	if len(rest) == 0 {
		fmt.Print(Usage())
		return 0
	}
	if rest[0] == "__help__" {
		fmt.Print(Usage())
		return 0
	}
	cmd := rest[0]
	cmdArgs := rest[1:]
	exit := func(err error) int {
		if err == nil {
			return 0
		}
		var ae *APIError
		code := 1
		msg := err.Error()
		if errors.As(err, &ae) {
			if ae.Code == "ND_E_UNAUTHORIZED" || ae.Code == "ND_E_TOKEN_SCOPE" {
				code = 6
			} else if ae.Code == "ND_E_APP_NOT_FOUND" {
				code = 7
				if ae.Details != nil {
					if hint, ok := ae.Details["hint"].(string); ok {
						msg += "\n提示：" + hint
					}
				}
			} else if ae.Code == "ND_E_SERVER_MISMATCH" {
				code = 8
			}
		}
		if g.jsonOut {
			out := map[string]any{"ok": false, "error": msg}
			var ae *APIError
			if errors.As(err, &ae) {
				out["code"] = ae.Code
				out["details"] = ae.Details
			}
			raw, _ := json.MarshalIndent(out, "", "  ")
			fmt.Println(string(raw))
		} else {
			fmt.Fprintln(os.Stderr, "错误："+msg)
		}
		return code
	}
	switch cmd {
	case "help", "--help", "-h":
		fmt.Print(Usage())
		return 0
	case "doctor":
		return cmdDoctor(g, cmdArgs)
	case "pack":
		return cmdPack(g, cmdArgs)
	case "login":
		return cmdLogin(g, cmdArgs)
	case "link":
		return cmdLink(g, cmdArgs)
	case "install-ai":
		return cmdInstallAI(g, cmdArgs)
	case "project":
		return cmdProject(g, cmdArgs)
	}
	// Server commands
	return runServerCommand(g, cmd, cmdArgs, exit)
}

func cmdDoctor(g globals, args []string) int {
	dir := projectDir(g.dir)
	cfg, _ := loadConfigFile(dir)
	stack := detectStack(dir, cfg)
	tools := detectTools()
	dbs := []any{}
	if stack != "" {
		dbsAny := detectDatabases(dir)
		for _, d := range dbsAny {
			dbs = append(dbs, d)
		}
	}
	hints := []string{}
	for _, t := range tools {
		if !t.Installed && t.Hint != "" {
			hints = append(hints, t.Name+"："+t.Hint)
		}
	}
	ok := true
	switch stack {
	case "node", "next":
		ok = toolInstalled(tools, "node") && toolInstalled(tools, "npm")
	case "go":
		ok = toolInstalled(tools, "go")
	case "dotnet":
		ok = toolInstalled(tools, "dotnet")
	case "java":
		ok = toolInstalled(tools, "java")
	}
	res := map[string]any{"ok": ok, "dir": dir, "stack": stack, "tools": tools, "databases": dbs, "hints": hints, "project": projectSummary(dir)}
	if g.jsonOut {
		output(g, res, "")
	} else {
		fmt.Printf("项目目录：%s\n技术栈：%s\n", dir, nonEmpty(stack, "（未识别）"))
		for _, t := range tools {
			status := "✔"
			if !t.Installed {
				status = "✘"
			}
			fmt.Printf("  %s %-8s %s %s\n", status, t.Name, nonEmpty(t.Version, "未安装"), t.Path)
		}
		for _, h := range hints {
			fmt.Println("  提示：" + h)
		}
		for _, d := range dbs {
			raw, _ := json.Marshal(d)
			fmt.Println("  数据库依赖：" + string(raw))
		}
	}
	if !ok {
		return 3
	}
	return 0
}

func nonEmpty(s, def string) string {
	if strings.TrimSpace(s) == "" {
		return def
	}
	return s
}

func projectSummary(dir string) map[string]any {
	p, _ := loadProject(dir)
	if p == nil {
		return nil
	}
	return map[string]any{"appId": p.AppID, "projectId": p.ProjectID, "name": p.Name, "environment": p.Environment, "server": p.Server}
}

func cmdPack(g globals, args []string) int {
	dir := projectDir(g.dir)
	outDir := flagVal(args, "--out", "")
	log := func(msg string) {
		if !g.jsonOut {
			fmt.Fprintln(os.Stderr, "[nebula pack] "+msg)
		}
	}
	if hasFlag(args, "--skip-verify") {
		fmt.Fprintln(os.Stderr, "错误：本地验证是发布前置条件，不允许跳过")
		return 2
	}
	defer CleanupLocalDBs()
	bundlePath, packPath, bundle, err := cmdPackInternal(dir, outDir, log)
	if err != nil {
		if g.jsonOut {
			raw, _ := json.MarshalIndent(map[string]any{"ok": false, "error": err.Error()}, "", "  ")
			fmt.Println(string(raw))
		} else {
			fmt.Fprintln(os.Stderr, "错误："+err.Error())
		}
		if strings.Contains(err.Error(), "缺少构建工具") || strings.Contains(err.Error(), "未检测到") {
			return 3
		}
		return 4
	}
	res := map[string]any{
		"ok": true, "bundlePath": bundlePath, "packagePath": packPath, "bundleId": bundle.BundleID,
		"app": bundle.App.Name, "stack": bundle.Stack, "hashes": bundle.Hashes,
		"databases": bundle.Databases, "artifacts": len(bundle.Artifacts), "migrations": len(bundle.Migrations),
		"sizeBytes": fileSize(packPath), "localVerify": bundle.LocalVerify,
	}
	if g.jsonOut {
		output(g, res, "")
	} else {
		fmt.Printf("打包完成 ✔\n  应用：%s（%s）\n  bundle：%s\n  产物包：%s（%.1f KB）\n  文件数：%d · 迁移：%d\n  数据库变量：%s\n  下一步：nebula deploy\n",
			bundle.App.Name, bundle.Stack, bundlePath, packPath, float64(fileSize(packPath))/1024, len(bundle.Artifacts), len(bundle.Migrations), formatDBVars(bundle.Databases))
	}
	if len(bundle.LocalVerify.Checks) > 0 && !g.jsonOut {
		fmt.Println("  本地验证：")
		for _, c := range bundle.LocalVerify.Checks {
			fmt.Printf("    ✔ %s\n", c.Name)
		}
	}
	// Warn about project.json writing later; pack doesn't create binding.
	_ = dir
	return 0
}

func cmdPackInternal(dir, outDir string, log func(string)) (string, string, *bundleBundle, error) {
	return packProject(dir, outDir, false, log)
}

// alias to keep cmdPackInternal signature readable without importing cycle
type bundleBundle = bundlefmtBundle

func fileSize(p string) int64 {
	st, err := os.Stat(p)
	if err != nil {
		return 0
	}
	return st.Size()
}

func formatDBVars(dbs []bundlefmtDatabaseSpec) string {
	if len(dbs) == 0 {
		return "（无）"
	}
	parts := []string{}
	for _, d := range dbs {
		envNames := []string{}
		for k, v := range d.Env {
			envNames = append(envNames, k+"="+v)
		}
		parts = append(parts, fmt.Sprintf("%s(%s:%s, confidence=%s)", d.Key, d.Engine, strings.Join(envNames, ","), nonEmpty(d.Confidence, "default")))
	}
	return strings.Join(parts, "; ")
}

func cmdLogin(g globals, args []string) int {
	server := g.server
	token := g.token
	if server == "" {
		server = flagVal(args, "--server", "")
	}
	if token == "" {
		token = flagVal(args, "--token", "")
	}
	if server == "" || token == "" {
		fmt.Fprintln(os.Stderr, "错误：用法 nebula login --server https://console.example.com --token ndt_...")
		return 2
	}
	if !strings.HasPrefix(token, "ndt_") {
		fmt.Fprintln(os.Stderr, "错误：部署令牌应以 ndt_ 开头")
		return 2
	}
	c := newClient(server, token)
	var me map[string]any
	if err := c.doJSON("GET", "/me", nil, &me); err != nil {
		fmt.Fprintln(os.Stderr, "错误：登录失败："+err.Error())
		return 1
	}
	cfg := &LocalConfig{Version: 1, ServerURL: strings.TrimRight(server, "/"), Token: token}
	if existing, _ := loadConfig(); existing != nil {
		cfg.DefaultAppID = existing.DefaultAppID
	}
	if err := saveConfig(cfg); err != nil {
		fmt.Fprintln(os.Stderr, "错误：保存配置失败："+err.Error())
		return 1
	}
	if g.jsonOut {
		output(g, map[string]any{"ok": true, "server": cfg.ServerURL, "configPath": configPath(), "me": me}, "")
	} else {
		fmt.Printf("已保存到 %s ✔\n  服务器：%s\n  服务器 ID：%s\n  令牌：%s（tier=%s）\n", configPath(), cfg.ServerURL, str(me["server"].(map[string]any), "serverId"), token[:10]+"…", tokenTier(me))
	}
	return 0
}

func tokenTier(me map[string]any) string {
	if tok, ok := me["token"].(map[string]any); ok {
		return str(tok, "tier")
	}
	return ""
}

func cmdLink(g globals, args []string) int {
	pos := positional(args)
	if len(pos) == 0 {
		fmt.Fprintln(os.Stderr, "错误：用法 nebula link <appId> [--dir DIR]")
		return 2
	}
	appID := pos[0]
	dir := projectDir(g.dir)
	server, token, err := resolveServer(g.server, g.token)
	if err != nil {
		fmt.Fprintln(os.Stderr, "错误："+err.Error())
		return 5
	}
	c := newClient(server, token)
	var me map[string]any
	_ = c.doJSON("GET", "/me", nil, &me)
	var list map[string]any
	if err := c.doJSON("GET", "/apps", nil, &list); err != nil {
		fmt.Fprintln(os.Stderr, "错误："+err.Error())
		return 1
	}
	found := map[string]any{}
	items, _ := list["items"].([]any)
	for _, it := range items {
		m, _ := it.(map[string]any)
		if str(m, "appId") == appID || str(m, "name") == appID {
			found = m
			break
		}
	}
	if len(found) == 0 {
		fmt.Fprintf(os.Stderr, "错误：当前令牌下找不到应用 %s（可运行 nebula list_apps 查看）\n", appID)
		return 7
	}
	existing, _ := loadProject(dir)
	p := &bundlefmtProjectFile{Version: 1, AppID: str(found, "appId"), ProjectID: str(found, "projectId"), Name: str(found, "name"), Stack: str(found, "stack"), Environment: str(found, "environment")}
	if existing != nil {
		p.CreatedAt = existing.CreatedAt
	}
	p.Server.URL = server
	if srv, ok := me["server"].(map[string]any); ok {
		p.Server.ServerID = str(srv, "serverId")
	}
	if err := saveProject(dir, p); err != nil {
		fmt.Fprintln(os.Stderr, "错误：写入 .nebula/project.json 失败："+err.Error())
		return 1
	}
	if g.jsonOut {
		output(g, map[string]any{"ok": true, "appId": p.AppID, "projectId": p.ProjectID, "name": p.Name, "projectFile": projectFilePath(dir)}, "")
	} else {
		fmt.Printf("已绑定项目到应用 %s（%s），已写回 %s ✔\n", p.Name, p.AppID, projectFilePath(dir))
	}
	return 0
}

func cmdProject(g globals, args []string) int {
	dir := projectDir(g.dir)
	p, err := loadProject(dir)
	if err != nil {
		fmt.Fprintln(os.Stderr, "错误："+err.Error())
		return 1
	}
	if p == nil {
		if g.jsonOut {
			output(g, map[string]any{"bound": false, "path": projectFilePath(dir)}, "")
		} else {
			fmt.Printf("尚未绑定（首次 nebula deploy 会自动创建并写回 %s）\n", projectFilePath(dir))
		}
		return 0
	}
	if g.jsonOut {
		output(g, map[string]any{"bound": true, "path": projectFilePath(dir), "project": p}, "")
	} else {
		fmt.Printf("应用：%s\nappId：%s\nprojectId：%s\n服务器：%s（%s）\n栈：%s · 环境：%s\n", p.Name, p.AppID, p.ProjectID, p.Server.URL, p.Server.ServerID, p.Stack, p.Environment)
	}
	return 0
}

/* ---------------- server commands ---------------- */

func runServerCommand(g globals, cmd string, args []string, exit func(error) int) int {
	server, token, err := resolveServer(g.server, g.token)
	if err != nil {
		return exit(err)
	}
	c := newClient(server, token)
	dir := projectDir(g.dir)
	proj, _ := loadProject(dir)
	appID := g.appID
	if appID == "" {
		appID = flagVal(args, "--app", "")
	}
	if appID == "" && proj != nil {
		appID = proj.AppID
	}
	requireApp := func() (string, error) {
		if appID != "" {
			return appID, nil
		}
		return "", errors.New("缺少应用绑定：请先运行 nebula deploy（首次发布自动创建）或 nebula link <appId>")
	}
	printJSONOr := func(res map[string]any, human string) int {
		if g.jsonOut {
			output(g, res, "")
		} else {
			fmt.Println(human)
		}
		if ok, exists := res["ok"]; exists {
			if b, isBool := ok.(bool); isBool && !b {
				if str(res, "status") == "failed" || str(res, "status") == "rolled_back" {
					return 1
				}
			}
		}
		if str(res, "status") == "failed" {
			return 1
		}
		return 0
	}
	switch cmd {
	case "migrate":
		return cmdMigrate(c, g, appID, args, exit)
	case "snapshots":
		return cmdSnapshots(c, g, appID, args, exit)
	case "deploy":
		return cmdDeploy(c, g, dir, proj, args, exit)
	case "status":
		id, err := requireApp()
		if err != nil {
			return exit(err)
		}
		var res map[string]any
		if err := c.doJSON("GET", "/apps/"+id+"/status", nil, &res); err != nil {
			return exit(err)
		}
		app, _ := res["app"].(map[string]any)
		human := fmt.Sprintf("应用：%s（%s）\n状态：%s · 当前版本：v%d · 上一版本：v%d\n访问地址：%s\n临时地址：%s\n", str(app, "name"), str(app, "appId"), str(app, "status"), num(app, "currentVersion"), num(app, "previousVersion"), nonEmpty(str(app, "url"), "（未绑定域名）"), str(app, "tempUrl"))
		if dbs, ok := res["databases"].([]any); ok && len(dbs) > 0 {
			human += "数据库：\n"
			for _, d := range dbs {
				m, _ := d.(map[string]any)
				human += fmt.Sprintf("  - %s: %s/%s 状态=%s 绑定变量=%v\n", str(m, "key"), str(m, "engine"), str(m, "mode"), str(m, "status"), m["envNames"])
			}
		}
		if doms, ok := res["domains"].([]any); ok && len(doms) > 0 {
			human += "域名：\n"
			for _, d := range doms {
				m, _ := d.(map[string]any)
				human += fmt.Sprintf("  - %s: %s %s\n", str(m, "domain"), str(m, "status"), nonEmpty(str(m, "httpsUrl"), ""))
			}
		}
		if confs, ok := res["confirmations"].([]any); ok && len(confs) > 0 {
			human += "待你确认（请在 Console 中处理）：\n"
			for _, cf := range confs {
				m, _ := cf.(map[string]any)
				human += fmt.Sprintf("  - %s（%s）%s\n", str(m, "title"), str(m, "id"), str(m, "confirmUrl"))
			}
		}
		return printJSONOr(res, human)

	case "logs":
		id, err := requireApp()
		if err != nil {
			return exit(err)
		}
		q := ""
		if l := flagVal(args, "--lines", ""); l != "" {
			q += "?lines=" + l
		}
		if v := flagVal(args, "--version", ""); v != "" {
			if q == "" {
				q = "?"
			} else {
				q += "&"
			}
			q += "version=" + v
		}
		var res map[string]any
		if err := c.doJSON("GET", "/apps/"+id+"/logs"+q, nil, &res); err != nil {
			return exit(err)
		}
		lines, _ := res["lines"].([]any)
		text := []string{}
		for _, l := range lines {
			if s, ok := l.(string); ok {
				text = append(text, s)
			}
		}
		return printJSONOr(res, strings.Join(text, "\n"))

	case "rollback":
		id, err := requireApp()
		if err != nil {
			return exit(err)
		}
		body := map[string]any{}
		if t := flagVal(args, "--to", ""); t != "" {
			if n, err := strconv.Atoi(strings.TrimPrefix(t, "v")); err == nil {
				body["toVersion"] = n
			}
		}
		if r := flagVal(args, "--reason", ""); r != "" {
			body["reason"] = r
		}
		var res map[string]any
		if err := c.doJSON("POST", "/apps/"+id+"/rollback", body, &res); err != nil {
			return exit(err)
		}
		return printJSONOr(res, fmt.Sprintf("已回滚到 v%d ✔ 健康检查：%v", num(res, "version"), res["health"]))

	case "recover":
		id, err := requireApp()
		if err != nil {
			return exit(err)
		}
		body := map[string]any{}
		if t := flagVal(args, "--to", ""); t != "" {
			if n, err := strconv.Atoi(strings.TrimPrefix(t, "v")); err == nil {
				body["toVersion"] = n
			}
		}
		if s := flagVal(args, "--snapshot", ""); s != "" {
			body["snapshotId"] = s
		}
		if r := flagVal(args, "--reason", ""); r != "" {
			body["reason"] = r
		}
		var res map[string]any
		if err := c.doJSON("POST", "/apps/"+id+"/recover", body, &res); err != nil {
			return exit(err)
		}
		human := ""
		if conf, ok := res["confirmation"].(map[string]any); ok {
			human = fmt.Sprintf("此操作需要小白确认 ⚠\n%s\n\n%s\n\n请打开 NEBULA Console 确认（需二次确认）：%s\n确认请求 ID：%s\n确认后运行：nebula confirm %s", str(conf, "title"), str(conf, "summary"), str(conf, "confirmUrl"), str(conf, "id"), str(conf, "id"))
			if hasFlag(args, "--wait") {
				final, werr := waitConfirm(c, str(conf, "id"), 10*time.Minute, !g.jsonOut)
				if werr != nil {
					return exit(werr)
				}
				return printJSONOr(final, fmt.Sprintf("恢复结果：%s", str(final, "status")))
			}
		}
		return printJSONOr(res, human)

	case "list_apps":
		var res map[string]any
		if err := c.doJSON("GET", "/apps", nil, &res); err != nil {
			return exit(err)
		}
		items, _ := res["items"].([]any)
		human := ""
		if len(items) == 0 {
			human = "暂无应用。在你的项目里运行 nebula deploy 首次发布即可创建。"
		}
		for _, it := range items {
			m, _ := it.(map[string]any)
			human += fmt.Sprintf("- %s  %s  appId=%s  projectId=%s  v%d  %s  %s\n", str(m, "name"), str(m, "status"), str(m, "appId"), str(m, "projectId"), num(m, "currentVersion"), nonEmpty(str(m, "environment"), "prod"), nonEmpty(str(m, "url"), str(m, "tempUrl")))
		}
		return printJSONOr(res, strings.TrimRight(human, "\n"))

	case "bind_domain":
		id, err := requireApp()
		if err != nil {
			return exit(err)
		}
		domain := flagVal(args, "--domain", "")
		if domain == "" && len(positional(args)) > 0 {
			domain = positional(args)[0]
		}
		if domain == "" {
			return exit(errors.New("用法：nebula bind_domain --domain app.example.com [--app APP_ID]"))
		}
		var res map[string]any
		if err := c.doJSON("POST", "/domains/bind", map[string]any{"appId": id, "domain": domain, "www": hasFlag(args, "--www")}, &res); err != nil {
			return exit(err)
		}
		human := ""
		if conf, ok := res["confirmation"].(map[string]any); ok {
			human = fmt.Sprintf("绑定域名 %s 需要小白确认 ⚠\n%s\n确认链接：%s\n确认请求 ID：%s\n确认后运行：nebula check_domain --domain %s", domain, str(conf, "summary"), str(conf, "confirmUrl"), str(conf, "id"), domain)
		}
		return printJSONOr(res, human)

	case "check_domain":
		id, err := requireApp()
		if err != nil {
			return exit(err)
		}
		q := "?appId=" + id
		if d := flagVal(args, "--domain", ""); d != "" {
			q += "&domain=" + d
		}
		var res map[string]any
		if err := c.doJSON("GET", "/domains/check"+q, nil, &res); err != nil {
			return exit(err)
		}
		dom, _ := res["domain"].(map[string]any)
		human := fmt.Sprintf("域名 %s：%s\n%s", str(dom, "domain"), str(dom, "status"), str(dom, "hint"))
		if u := str(dom, "httpsUrl"); u != "" {
			human += "\n访问地址：" + u
		}
		return printJSONOr(res, human)

	case "unbind_domain":
		id, err := requireApp()
		if err != nil {
			return exit(err)
		}
		domain := flagVal(args, "--domain", "")
		if domain == "" && len(positional(args)) > 0 {
			domain = positional(args)[0]
		}
		var res map[string]any
		if err := c.doJSON("POST", "/domains/unbind", map[string]any{"appId": id, "domain": domain}, &res); err != nil {
			return exit(err)
		}
		human := ""
		if conf, ok := res["confirmation"].(map[string]any); ok {
			human = fmt.Sprintf("解绑域名需要小白确认 ⚠\n%s\n确认链接：%s", str(conf, "summary"), str(conf, "confirmUrl"))
		}
		return printJSONOr(res, human)

	case "db_overview":
		q := ""
		if appID != "" {
			q = "?appId=" + appID
		}
		var res map[string]any
		if err := c.doJSON("GET", "/databases"+q, nil, &res); err != nil {
			return exit(err)
		}
		items, _ := res["databases"].([]any)
		human := ""
		for _, it := range items {
			m, _ := it.(map[string]any)
			human += fmt.Sprintf("- %s  dbId=%s  %s/%s  status=%s  port=%d  env=%v  绑定应用=%v\n", str(m, "name"), str(m, "id"), str(m, "engine"), str(m, "mode"), str(m, "status"), num(m, "port"), m["envNames"], m["boundApps"])
		}
		if human == "" {
			human = "暂无数据库"
		}
		return printJSONOr(res, strings.TrimRight(human, "\n"))

	case "db_query":
		dbID := flagVal(args, "--db", "")
		sqlText := flagVal(args, "--sql", "")
		if dbID == "" || sqlText == "" {
			return exit(errors.New("用法：nebula db_query --db DB_ID --sql \"SELECT ...\" [--limit 100]"))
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
		var res map[string]any
		if err := c.doJSON("POST", "/databases/"+dbID+"/query", body, &res); err != nil {
			return exit(err)
		}
		human := formatTable(res)
		return printJSONOr(res, human)

	case "db_backup":
		dbID := flagVal(args, "--db", "")
		if dbID == "" {
			return exit(errors.New("用法：nebula db_backup --db DB_ID"))
		}
		var res map[string]any
		if err := c.doJSON("POST", "/databases/"+dbID+"/backup", map[string]any{"label": flagVal(args, "--label", "")}, &res); err != nil {
			return exit(err)
		}
		bk, _ := res["backup"].(map[string]any)
		return printJSONOr(res, fmt.Sprintf("备份完成 ✔ backupId=%s 文件=%s 大小=%d 字节", str(bk, "id"), str(bk, "file"), num(bk, "sizeBytes")))

	case "db_list_backups":
		dbID := flagVal(args, "--db", "")
		if dbID == "" {
			return exit(errors.New("用法：nebula db_list_backups --db DB_ID"))
		}
		var res map[string]any
		if err := c.doJSON("GET", "/databases/"+dbID+"/backups", nil, &res); err != nil {
			return exit(err)
		}
		items, _ := res["items"].([]any)
		human := ""
		for _, it := range items {
			m, _ := it.(map[string]any)
			human += fmt.Sprintf("- %s  %s  %s  %d 字节  %s\n", str(m, "id"), str(m, "createdAt"), str(m, "file"), num(m, "sizeBytes"), str(m, "kind"))
		}
		if human == "" {
			human = "暂无备份"
		}
		return printJSONOr(res, strings.TrimRight(human, "\n"))

	case "db_restore":
		dbID := flagVal(args, "--db", "")
		backupID := flagVal(args, "--backup", "")
		if dbID == "" || backupID == "" {
			return exit(errors.New("用法：nebula db_restore --db DB_ID --backup BKP_ID"))
		}
		var res map[string]any
		if err := c.doJSON("POST", "/databases/"+dbID+"/restore", map[string]any{"backupId": backupID}, &res); err != nil {
			return exit(err)
		}
		human := ""
		if conf, ok := res["confirmation"].(map[string]any); ok {
			human = fmt.Sprintf("恢复数据库需要小白二次确认 ⚠\n%s\n确认链接：%s\n确认请求 ID：%s", str(conf, "summary"), str(conf, "confirmUrl"), str(conf, "id"))
		}
		return printJSONOr(res, human)

	case "deployments":
		id, err := requireApp()
		if err != nil {
			return exit(err)
		}
		var res map[string]any
		if err := c.doJSON("GET", "/apps/"+id+"/deployments", nil, &res); err != nil {
			return exit(err)
		}
		items, _ := res["items"].([]any)
		human := ""
		for _, it := range items {
			m, _ := it.(map[string]any)
			human += fmt.Sprintf("- %s  v%d  %s  %s  %s\n", str(m, "deployId"), num(m, "version"), str(m, "kind"), str(m, "status"), nonEmpty(str(m, "errorCode"), ""))
		}
		return printJSONOr(res, human)

	case "images":
		stacks := flagVal(args, "--stacks", "")
		if imgs, ok := flagVal(args, "--images", ""), true; ok && imgs != "" {
			stacks = imgs
		}
		// Also accept positional stack names: nebula images static node
		if pos := positional(args); len(pos) > 0 {
			if stacks != "" {
				stacks += ","
			}
			stacks += strings.Join(pos, ",")
		}
		if loadPath := flagVal(args, "--load", ""); loadPath != "" {
			var res map[string]any
			if err := c.doJSON("POST", "/images/load", map[string]any{"path": loadPath}, &res); err != nil {
				return exit(err)
			}
			return printJSONOr(res, fmt.Sprintf("离线导入完成：%s（已加载 %v）", loadPath, res["loaded"]))
		}
		if hasFlag(args, "--warm") {
			body := map[string]any{}
			if stacks != "" {
				body["stacks"] = splitList(stacks)
			}
			var res map[string]any
			if err := c.doJSON("POST", "/images/warm", body, &res); err != nil {
				return exit(err)
			}
			human := "运行镜像预热完成 ✔\n"
			if items, ok := res["items"].([]any); ok {
				for _, it := range items {
					m, _ := it.(map[string]any)
					state := "已存在"
					if b, _ := m["pulled"].(bool); b {
						state = "已拉取"
					}
					human += fmt.Sprintf("  - %-7s %-42s %s\n", str(m, "stack"), str(m, "image"), state)
				}
			}
			return printJSONOr(res, strings.TrimRight(human, "\n"))
		}
		q := ""
		if stacks != "" {
			q = "?stacks=" + stacks
		}
		var res map[string]any
		if err := c.doJSON("GET", "/images"+q, nil, &res); err != nil {
			return exit(err)
		}
		human := "运行基础镜像：\n"
		if items, ok := res["items"].([]any); ok {
			for _, it := range items {
				m, _ := it.(map[string]any)
				state := "未缓存"
				if b, _ := m["present"].(bool); b {
					state = "已缓存"
				}
				human += fmt.Sprintf("  - %-7s %-42s %s（来源=%s）\n", str(m, "stack"), str(m, "image"), state, str(m, "source"))
			}
		}
		if rt, ok := res["runtime"].(map[string]any); ok {
			human += fmt.Sprintf("Docker 可用：%v · 自动拉取：%v", rt["dockerAvailable"], rt["pullEnabled"])
		}
		return printJSONOr(res, strings.TrimRight(human, "\n"))

	case "confirm":
		pos := positional(args)
		if len(pos) == 0 {
			return exit(errors.New("用法：nebula confirm <CFM_ID>"))
		}
		var res map[string]any
		if err := c.doJSON("GET", "/confirmations/"+pos[0], nil, &res); err != nil {
			return exit(err)
		}
		conf, _ := res["confirmation"].(map[string]any)
		human := fmt.Sprintf("确认请求 %s：%s\n%s\n%s\n", str(conf, "id"), str(conf, "status"), str(conf, "title"), str(conf, "summary"))
		if str(conf, "status") == "pending" {
			human += "等待小白在 Console 中确认：" + str(conf, "confirmUrl")
		}
		if resField, ok := conf["result"].(map[string]any); ok && len(resField) > 0 {
			raw, _ := json.MarshalIndent(resField, "", "  ")
			human += "\n结果：" + string(raw)
		}
		return printJSONOr(res, human)
	}
	return exit(fmt.Errorf("未知命令：%s（运行 nebula --help 查看用法）", cmd))
}

func formatTable(res map[string]any) string {
	colsAny, _ := res["columns"].([]any)
	cols := []string{}
	for _, c := range colsAny {
		cols = append(cols, fmt.Sprint(c))
	}
	if len(cols) == 0 {
		text := str(res, "text")
		if text != "" {
			return text
		}
		return "(无列)"
	}
	rows, _ := res["rows"].([]any)
	var sb strings.Builder
	sb.WriteString(strings.Join(cols, " | ") + "\n")
	sb.WriteString(strings.Repeat("-", 40) + "\n")
	for _, r := range rows {
		row, _ := r.([]any)
		parts := make([]string, len(cols))
		for i := range cols {
			if i < len(row) {
				parts[i] = fmt.Sprint(row[i])
			}
		}
		sb.WriteString(strings.Join(parts, " | ") + "\n")
	}
	sb.WriteString(fmt.Sprintf("(%d 行，%v ms)", num(res, "rowCount"), res["durationMs"]))
	if b, _ := res["truncated"].(bool); b {
		sb.WriteString(" [已截断]")
	}
	if rc, ok := res["redactedColumns"].([]any); ok && len(rc) > 0 {
		sb.WriteString(fmt.Sprintf(" 脱敏列：%v", rc))
	}
	return sb.String()
}

// waitConfirm polls an agent confirmation until it leaves pending.
func waitConfirm(c *Client, id string, timeout time.Duration, log bool) (map[string]any, error) {
	deadline := time.Now().Add(timeout)
	lastStatus := ""
	for time.Now().Before(deadline) {
		var res map[string]any
		if err := c.doJSON("GET", "/confirmations/"+id, nil, &res); err != nil {
			return nil, err
		}
		conf, _ := res["confirmation"].(map[string]any)
		st := str(conf, "status")
		if st != lastStatus && log {
			fmt.Fprintln(os.Stderr, "[nebula] 确认状态："+st)
			lastStatus = st
		}
		if st != "pending" {
			return conf, nil
		}
		time.Sleep(1500 * time.Millisecond)
	}
	return map[string]any{"status": "pending", "id": id, "message": "等待超时，请稍后用 nebula confirm " + id + " 查询"}, nil
}

func cmdDeploy(c *Client, g globals, dir string, proj *bundlefmtProjectFile, args []string, exit func(error) int) int {
	log := func(msg string) {
		if !g.jsonOut {
			fmt.Fprintln(os.Stderr, "[nebula deploy] "+msg)
		}
	}
	defer CleanupLocalDBs()
	// 1) Verify project binding server match
	var me map[string]any
	if err := c.doJSON("GET", "/me", nil, &me); err != nil {
		return exit(err)
	}
	currentServerID := ""
	if srv, ok := me["server"].(map[string]any); ok {
		currentServerID = str(srv, "serverId")
	}
	if proj != nil && proj.Server.ServerID != "" && currentServerID != "" && proj.Server.ServerID != currentServerID {
		return exit(&APIError{Code: "ND_E_SERVER_MISMATCH", Message: fmt.Sprintf("本地项目绑定的服务器（%s）与当前服务器（%s）不一致：如已更换服务器，请运行 nebula list_apps 后 nebula link <appId> 重新绑定，或删除 .nebula/project.json 中的 appId 重新发布新建应用", proj.Server.ServerID, currentServerID), Details: map[string]any{"localServerId": proj.Server.ServerID, "currentServerId": currentServerID, "action": "rebind"}})
	}
	if proj != nil && proj.AppID != "" {
		// Validate app still exists on this server
		var st map[string]any
		err := c.doJSON("GET", "/apps/"+proj.AppID+"/status", nil, &st)
		if err != nil {
			var ae *APIError
			if errors.As(err, &ae) && ae.Code == "ND_E_APP_NOT_FOUND" {
				return exit(ae)
			}
		}
	}
	// 2) Pack locally (or reuse an existing .ndpack with --package)
	var bundlePath, packPath string
	var bundle *bundlefmtBundle
	var bundleRaw []byte
	if pkgArg := flagVal(args, "--package", ""); pkgArg != "" {
		p := pkgArg
		if !filepath.IsAbs(p) {
			if abs, aerr := filepath.Abs(filepath.Join(g.dir, p)); aerr == nil && fileExistsAt(abs) {
				p = abs
			} else if abs2, aerr2 := filepath.Abs(p); aerr2 == nil {
				p = abs2
			}
		}
		st, serr := os.Stat(p)
		if serr != nil || st.IsDir() {
			return exit(fmt.Errorf("找不到产物包：%s", pkgArg))
		}
		b, raw, lerr := loadBundleFromPackage(p)
		if lerr != nil {
			return exit(lerr)
		}
		packPath, bundle, bundleRaw = p, b, raw
		log("使用已有产物包：" + packPath)
	} else {
		log("本地构建与验证中…")
		bp, pp, b, perr := packProject(dir, "", false, log)
		if perr != nil {
			return exit(perr)
		}
		bundlePath, packPath, bundle = bp, pp, b
		bundleRaw, _ = os.ReadFile(bundlePath)
	}
	// 3) Resolve app (first deploy creates + writes back)
	appID := ""
	if proj != nil && proj.AppID != "" {
		appID = proj.AppID
	}
	env := flagVal(args, "--environment", "")
	if env == "" && bundle.App.Environment != "" {
		env = bundle.App.Environment
	}
	nameForResolve := bundle.App.Name
	if strings.HasSuffix(nameForResolve, "-staging") && env == "staging" {
		nameForResolve = strings.TrimSuffix(nameForResolve, "-staging")
	}
	if appID == "" {
		log("解析应用（首次发布将自动创建）…")
		var res map[string]any
		if err := c.doJSON("POST", "/apps/resolve", map[string]any{"name": nameForResolve, "environment": env, "stack": bundle.Stack, "projectId": ""}, &res); err != nil {
			return exit(err)
		}
		appMap, _ := res["app"].(map[string]any)
		appID = str(appMap, "appId")
		p := &bundlefmtProjectFile{Version: 1, AppID: appID, ProjectID: str(appMap, "projectId"), Name: str(appMap, "name"), Stack: bundle.Stack, Environment: nonEmpty(str(appMap, "environment"), "prod")}
		if proj != nil {
			p.CreatedAt = proj.CreatedAt
		}
		p.Server.URL = c.BaseURL
		p.Server.ServerID = currentServerID
		if err := saveProject(dir, p); err != nil {
			log("警告：写回 .nebula/project.json 失败：" + err.Error())
		} else {
			log("已写回 .nebula/project.json（appId=" + appID + "）")
		}
		if created, _ := res["created"].(bool); created {
			log("已创建新应用：" + str(appMap, "name"))
		} else if rebound, _ := res["rebound"].(bool); rebound {
			log("已找回已有应用：" + str(appMap, "name") + "（未重复创建）")
		}
		// If server created a staging-suffixed name, update bundle.app.appId/name and recompute
		if bundle.App.AppID == "" {
			// Recompute is not necessary: app.appId is optional and name check accepts staging suffix.
		}
	}
	// 4) Upload & deploy (small packages: single multipart request; large: chunked + resumable)
	log("上传产物并发布…")
	// Upload progress/retry notices go to stderr even in --json mode (stdout stays machine-readable).
	uploadLog := log
	if g.jsonOut {
		uploadLog = func(msg string) { fmt.Fprintln(os.Stderr, "[nebula deploy] "+msg) }
	}
	opts := uploadOptionsFromArgs(args, uploadLog)
	res, upInfo, err := c.deployAuto(appID, string(bundleRaw), packPath, hasFlag(args, "--force"), hasFlag(args, "--snapshot"), opts)
	if err != nil {
		if upInfo != nil {
			if uid, _ := upInfo["uploadId"].(string); uid != "" {
				log("上传未完成，服务器端会话 " + uid + " 已保留；重新运行相同命令会自动断点续传")
			}
			if serr, ok := err.(*APIError); ok && serr.Code == "ND_E_UPLOAD_HASH" {
				_ = c.uploadAbort(str(upInfo, "uploadId"))
			}
		}
		return exit(err)
	}
	if res != nil && upInfo != nil {
		res["upload"] = upInfo
	}
	if g.jsonOut {
		output(g, res, "")
	} else {
		status := str(res, "status")
		switch status {
		case "noop":
			fmt.Println("无需发布：与当前版本完全一致 ✔")
		case "succeeded":
			fmt.Printf("发布成功 ✔ 版本 v%d\n  访问地址：%s\n  临时地址：%s\n", num(res, "version"), nonEmpty(str(res, "url"), "（未绑定域名）"), str(res, "tempUrl"))
		default:
			fmt.Printf("发布未成功：%s（v%d）\n", nonEmpty(status, "failed"), num(res, "version"))
			if e, ok := res["error"].(map[string]any); ok {
				fmt.Printf("  错误：%s（%s）\n", str(e, "message"), str(e, "code"))
				if d, ok := e["details"].(map[string]any); ok {
					if hint, ok := d["hint"].(string); ok {
						fmt.Println("  提示：" + hint)
					}
					if tail, ok := d["logTail"].([]any); ok && len(tail) > 0 {
						fmt.Println("  日志尾部：")
						for _, l := range tail {
							fmt.Println("    " + fmt.Sprint(l))
						}
					}
				}
			}
			if h, ok := res["recoverHint"].(string); ok && h != "" {
				fmt.Println("  " + h + "（运行 nebula recover）")
			}
		}
	}
	if s := str(res, "status"); s == "failed" || s == "rolled_back" {
		return 1
	}
	return 0
}

func splitList(s string) []string {
	out := []string{}
	for _, p := range strings.Split(s, ",") {
		if p = strings.TrimSpace(p); p != "" {
			out = append(out, p)
		}
	}
	return out
}
