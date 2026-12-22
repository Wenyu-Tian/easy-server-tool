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
	adminToken string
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
		case a == "--admin-token" && i+1 < len(args):
			g.adminToken = args[i+1]
			i++
		case strings.HasPrefix(a, "--admin-token="):
			g.adminToken = strings.TrimPrefix(a, "--admin-token=")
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
			// Keep --help if it follows a subcommand that has its own help.
			if len(rest) > 0 {
				rest = append(rest, a)
			} else {
				return g, []string{"__help__"}, nil
			}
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

// valueFlags lists all long options that take a value (used by positional()).
var valueFlags = map[string]bool{
	"--server": true, "--token": true, "--admin-token": true, "--dir": true, "--app": true,
	"--name": true, "--to": true, "--db": true, "--backup": true, "--environment": true,
	"--stack": true, "--reason": true, "--domain": true, "--sql": true, "--limit": true,
	"--lines": true, "--timeout-ms": true, "--snapshot": true, "--wait": true, "--label": true,
	"--project-id": true, "--targets": true, "--tier": true, "--expires-days": true,
	"--apps": true, "--out": true, "--url": true, "--version": true, "--follow-timeout": true,
	"--url-env": true, "--db-url-env": true, "--actions": true, "--scopes": true,
	"--events": true, "--secret": true, "--max-attempts": true,
	"--retry-base-ms": true, "--id": true, "--engine": true, "--mode": true,
	"--arch": true, "--rid": true, "--interval": true, "--max-rows": true, "--grace-seconds": true,
	"--event": true, "--types": true, "--project": true, "--description": true,
	"--to-version": true, "--old": true, "--new": true, "--user": true, "--password": true,
	"--host": true, "--port": true, "--database": true,
	"--package": true, "--chunk-size": true, "--chunk-threshold-mb": true,
}

func positional(args []string) []string {
	out := []string{}
	skipNext := false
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

一句话用法：进到项目目录 → nebula doctor → nebula pack → nebula deploy
（AI 工具请一律加 --json，便于解析结果）

用法：
  nebula <子命令> [选项]
  nebula <子命令> --help      查看某个子命令的详细说明

本地命令（不需要连接服务器）：
  doctor [--json]              探测本机构建环境（node/go/java/dotnet/docker 等）与当前项目技术栈
  pack [--dir DIR] [--out DIR] 本地构建 + 本地验证（用本地临时库，绝不连线上库）+ 生成 bundle.json/.ndpack
  dev-db start|stop|status|url 启动/停止本机临时数据库（用于带数据库应用的本地验证）
  login --server URL --token ndt_...
                               保存服务器地址与部署令牌到 ~/.nebula/deploy.json（0600）
  link <appId> [--dir DIR]     把本地项目绑定到已有应用（写回 .nebula/project.json）
  project [--dir DIR]          显示当前项目绑定；project create/list 管理项目分组（需管理员令牌）
  install-ai [--server URL --token ndt_...] [--targets claude,codex,workbuddy] [--dry-run]
                               把 Skill 与本地 MCP 配置写入本机 AI 工具（Claude Code / Codex / WorkBuddy）
  mcp [--stdio]                说明本地 MCP 与远程服务端 MCP 的接入方式
  deploy-admin-init [--name NAME] 本机初始化：为安装脚本创建默认部署令牌（需管理员令牌/关闭鉴权）

应用发布命令（经 Agent API，需 login 或 --server/--token）：
  deploy [--dir DIR] [--force] [--snapshot] [--environment prod|staging] [--package FILE] [--rebind] [--json]
                               打包并发布；首次发布自动创建应用并写回 .nebula/project.json
                               大产物自动分段/断点续传（--chunked 强制分段，--chunk-size 字节，--chunk-threshold-mb 阈值）
  status [--app APP_ID]        查看应用状态（版本、健康、数据库、域名、待确认）+ 资源用量
  versions [--app APP_ID]      列出版本历史（current/previous/可回滚/预热状态）
  preheat [--app APP_ID] [--version N] [--ttl SEC]
                               预热（预启动）某个版本但不切换线上流量，返回预览地址
  logs [--app APP_ID] [--lines N] [--version vN] [--follow]
                               查看运行日志；--follow 实时跟随（SSE，自动回退轮询）
  rollback [--app APP_ID] [--to N] [--reason TEXT]
                               回滚到已有版本（默认上一版本），不恢复数据；自动执行
  recover [--app APP_ID] [--to N] [--snapshot ID] [--reason TEXT] [--wait] [--yes-second]
                               一键恢复代码+数据到发布前（需小白在 Console 二次确认；
                               交互确认请用 --yes-second，仅表示已知晓风险，仍需 Console 二次确认）
  migrate [--plan|--dry-run] [--to VERSION] [--history] [--app APP_ID]
                               查看/模拟当前版本的 SQL 迁移（plan 列出影响；dry-run 在事务中执行后回滚）
  snapshots [--kind pre-deploy|pre-recover|manual] [--app APP_ID]
                               列出可用快照（配合 recover --snapshot 恢复到指定快照）
  list_apps                    列出可见应用（换机/丢失本地绑定时找回）
  deployments [--app APP_ID]   发布/回滚/恢复历史
  confirm <CFM_ID> [--wait]    查询待确认请求状态；--wait 轮询到有结果
  domains [--app APP_ID] / domain bind|check|unbind|list（同 bind_domain/check_domain/unbind_domain）
  bind_domain --domain D [--app APP_ID] [--www]
  check_domain [--domain D] [--app APP_ID]
  unbind_domain --domain D [--app APP_ID]
  images [--warm] [--stacks static,node,...] [--load ARCHIVE.tar]
                               查看/预热/离线导入运行基础镜像（inspect 命中则跳过拉取）

数据库命令：
  db overview [--app APP_ID] / db list   （别名 db_overview）
  db query --db DB_ID --sql "SELECT ..." [--limit N] [--timeout-ms N]  （别名 db_query，只读）
  db backup --db DB_ID [--label TEXT] / db backups --db DB_ID / db restore --db DB_ID --backup BKP_ID
                                （别名 db_backup / db_list_backups / db_restore；restore 需二次确认）
  db external register --name NAME --engine postgres|mysql --url URL [--app APP_ID] [--test]
                               注册外部数据库（连接串加密保存，需管理员令牌或关闭鉴权）

管理命令（Console API；需主机 API 令牌 --admin-token 或 NEBULA_DEPLOY_ADMIN_TOKEN）：
  token list|create|rotate|revoke
  webhook list|create|update|delete|test|deliveries
  project list|create|show|deploy|status|rollback|delete
  batch status|deploy|rollback --project PRJ_ID
  images / admin ...           查看/管理服务端资源

通用选项：
  --json                       机器可读 JSON 输出（包含 ok/code/exitCode 等字段）
  --server URL --token ndt_... 覆盖配置（也可用 NEBULA_DEPLOY_SERVER / NEBULA_DEPLOY_TOKEN）
  --admin-token nb_...         主机 API 令牌（用于 token/webhook/project/db external 等管理命令）
  --dir DIR                    指定项目目录（默认当前目录 / NEBULA_DEPLOY_PROJECT_DIR）

退出码（与错误码对应，方便 AI 与脚本判断）：
  0 成功
  1 一般错误 / 服务器返回错误
  2 参数/用法错误
  3 本地缺少构建工具（ND_E_LOCAL_TOOL_MISSING）
  4 本地构建或验证失败（ND_E_LOCAL_VERIFY）
  5 未配置服务器或令牌（ND_E_LOCAL_NOT_CONFIGURED）
  6 令牌无效/过期/权限不足（ND_E_UNAUTHORIZED / ND_E_TOKEN_SCOPE）
  7 找不到应用（ND_E_APP_NOT_FOUND）
  8 本地绑定与当前服务器不一致（ND_E_SERVER_MISMATCH）

环境变量：NEBULA_DEPLOY_SERVER、NEBULA_DEPLOY_TOKEN、NEBULA_DEPLOY_ADMIN_TOKEN、
  NEBULA_DEPLOY_PROJECT_DIR、NEBULA_DEPLOY_CONFIG、NEBULA_DEPLOY_CHUNK_THRESHOLD_MB
`
}

// Run is the CLI entry point. Returns the process exit code.
func Run(args []string) int {
	if len(args) == 0 {
		fmt.Print(Usage())
		return ExitOK
	}
	g, rest, err := parseGlobal(args)
	if err != nil {
		if g.jsonOut {
			return printError(g, errUsage(err.Error()))
		}
		fmt.Fprintln(os.Stderr, "错误："+err.Error())
		return ExitUsage
	}
	if len(rest) == 0 {
		fmt.Print(Usage())
		return ExitOK
	}
	if rest[0] == "__help__" {
		fmt.Print(Usage())
		return ExitOK
	}
	cmd := rest[0]
	cmdArgs := rest[1:]
	fail := func(err error) int { return printError(g, err) }
	if len(cmdArgs) > 0 {
		for _, a := range cmdArgs {
			if a == "--help" || a == "-h" {
				fmt.Print(commandHelp(cmd))
				return ExitOK
			}
		}
	}
	switch cmd {
	case "help", "--help", "-h":
		fmt.Print(Usage())
		return ExitOK
	case "doctor":
		return cmdDoctor(g, cmdArgs)
	case "pack":
		return cmdPack(g, cmdArgs)
	case "dev-db":
		return cmdDevDB(g, cmdArgs)
	case "login":
		return cmdLogin(g, cmdArgs)
	case "link":
		return cmdLink(g, cmdArgs)
	case "install-ai":
		return cmdInstallAI(g, cmdArgs)
	case "mcp":
		return cmdMCPInfo(g, cmdArgs)
	case "project":
		if len(cmdArgs) > 0 && isProjectSubcommand(cmdArgs[0]) {
			return cmdProjectV1(g, cmdArgs, fail)
		}
		return cmdProject(g, cmdArgs)
	case "install-admin", "deploy-admin-init", "admin-init":
		return cmdDeployAdminInit(g, cmdArgs, fail)
	}
	// Server commands (Agent API)
	return runServerCommand(g, cmd, cmdArgs, fail)
}

func commandHelp(cmd string) string {
	switch cmd {
	case "doctor":
		return `nebula doctor [--dir DIR] [--json]
探测本机构建环境（node/npm/go/java/mvn/gradle/dotnet/docker/tar/git）与当前项目技术栈，
并给出缺失工具的中文安装建议。缺少当前技术栈必需工具时退出码 3。
--json 输出：{ok, dir, stack, tools:[{name,installed,version,path,hint,required}], databases, hints, project}
`
	case "pack":
		return `nebula pack [--dir DIR] [--out DIR] [--json]
在本地完成：依赖安装 → 构建 → 本地验证（启动产物做健康检查；数据库用本地临时库，
绝不连接 .env 里配置的线上数据库）→ 生成 .nebula/build/bundle.json 与 .nebula/dist/<app>-<ts>.ndpack。
支持技术栈：static / node / next / dotnet / go / java。
可选 nebula.config.json 字段：app, stack, entry, port, health, buildCommand, verifyCommand,
staticDir, env, databases, startCommand, migrationsDir, targetArch, next.autoStandalone,
dotnetSelfContained, dotnetRid, dotnetProject, javaWar。
失败退出码：3（缺少构建工具）或 4（本地构建/验证失败）。
`
	case "dev-db":
		return `nebula dev-db start [--engine postgres|mysql] [--name 名称] [--port PORT]
nebula dev-db status [--json]    列出本机由 dev-db 启动的临时数据库与连接串（仅本机）
nebula dev-db stop [--name 名称]  停止并删除临时数据库
nebula dev-db url [--engine postgres|mysql]  打印连接串（用于 export NEBULA_DEPLOY_DB_URL_ENV 或 --db-url-env）
仅允许本机 Docker/Podman；启动的数据库仅监听 127.0.0.1，用于 nebula pack 本地验证。
`
	case "deploy":
		return `nebula deploy [--dir DIR] [--force] [--snapshot] [--environment prod|staging] [--json]
先本地 pack（构建+验证），再上传产物并发布。
- 小产物单请求 multipart；大于阈值（默认 8MB，NEBULA_DEPLOY_CHUNK_THRESHOLD_MB 可调）自动分段上传，
  支持断点续传与分块重试；服务器不支持时自动回退单请求上传。
- 首次发布自动创建应用并写回 .nebula/project.json；之后复用 appId。
- --force 忽略“与当前版本无变化”的跳过；--snapshot 强制发布前快照。
`
	case "recover":
		return `nebula recover [--app APP_ID] [--to N] [--snapshot ID] [--reason TEXT] [--wait] [--yes-second] [--json]
把应用代码与数据（含数据库）恢复到发布前/指定快照。这是破坏性操作：
首次调用只会创建“待确认请求”（pending），必须在 NEBULA Console 中由小白勾选确认并二次确认后才会执行。
--yes-second：在终端里跳过“请确认你已读懂风险”的本地交互提问（非交互环境/脚本用）；
  注意它不能代替用户在 Console 中的二次确认，AI 也不得代替用户确认。
--wait：创建后轮询确认结果直到 executed/rejected/expired。
`
	case "logs":
		return `nebula logs [--app APP_ID] [--lines N] [--version vN] [--follow] [--json]
查看应用运行日志（已脱敏）。--follow 实时跟随新日志（优先 SSE，失败自动回退为 1.5 秒轮询；Ctrl-C 退出）。
`
	case "preheat":
		return `nebula preheat [--app APP_ID] [--version N] [--ttl 秒] [--json]
预热（预启动）指定版本的新实例但不切换线上流量，返回预览端口/预览地址（TTL 到期自动停止）。
用于发布前暖机或人工预览；不改变 current/previous。
`
	case "versions":
		return `nebula versions [--app APP_ID] [--json]
列出应用版本历史：版本号、bundleId、创建时间、状态、是否 current/previous、是否可回滚、是否有预热实例。
`
	case "install-ai":
		return `nebula install-ai [--server URL --token ndt_...] [--targets claude,codex,workbuddy]
                   [--dry-run] [--project-skill] [--json]
把 Skill（SKILL.md）与本地 MCP 配置写入本机 AI 工具目录（幂等，不破坏已有配置）：
  Claude Code: ~/.claude/skills/nebula-deploy/SKILL.md + ~/.claude.json 的 mcpServers.nebula-deploy
  Codex:       ~/.codex/skills/nebula-deploy/SKILL.md + ~/.codex/config.toml 的 [mcp_servers.nebula-deploy]
  WorkBuddy:   ~/.workbuddy/skills/nebula-deploy/SKILL.md + ~/.workbuddy/mcp.json 的 mcpServers.nebula-deploy
--dry-run 只打印计划不写文件；--project-skill 额外写入当前项目 .claude/skills/。
`
	case "mcp":
		return `nebula mcp [--json]
打印本地 stdio MCP 服务器（nebula-deploy-mcp.mjs）与远程服务端 MCP（POST /api/plugins/nebula-deploy/api/agent/mcp）
的接入说明和配置文件片段。本身不启动服务；本地 MCP 由各 AI 工具以 stdio 方式直接拉起。
`
	case "token":
		return `nebula token list|create|rotate|revoke ...（管理部署令牌，走 Console API，需要主机 API 令牌）
  token list [--json]                         列出令牌（不含明文）
  token create --name NAME [--tier reader|deployer|admin] [--apps "*"|appId,appId] [--actions read,deploy,...] [--expires-days 90] [--no-expiry]
                                              创建令牌（明文只返回一次）
  token rotate <TOKEN_ID> [--name NAME] [--expires-days N] [--grace-seconds S] [--revoke-old] [--tier ...] [--apps ...] [--actions ...]
                                              轮换令牌（返回新明文一次；旧令牌立即吊销或按 grace 秒过期）
  token revoke <TOKEN_ID>                     吊销令牌
`
	case "webhook":
		return `nebula webhook list|create|update|delete|test|deliveries ...（管理 Webhook 订阅，走 Console API）
  webhook list [--json]
  webhook create --name NAME --url URL [--events "deploy.succeeded,deploy.failed,*"] [--secret S] [--enabled]
                 [--allow-private] [--max-attempts N] [--timeout-ms N]
  webhook update <ID> [--name ...] [--url ...] [--events ...] [--enabled|--disabled] [--rotate-secret]
  webhook delete <ID>
  webhook test <ID>
  webhook deliveries [<ID>] [--limit N]
事件类型：deploy.succeeded / deploy.failed / deploy.rolled_back / recover / db.backup.failed /
domain.active / quota.exceeded / confirmation.pending / disk.low 或 *。
`
	case "project":
		return `nebula project [--dir DIR] [--json]                显示当前项目本地绑定（.nebula/project.json）
nebula project list|create|show|deploy|status|rollback|delete ...   管理服务端项目分组（Console API）
  project list | create --name NAME [--description TEXT] | show <PRJ_ID>
  project deploy <PRJ_ID> [--dir A --app appId [--dir B --app appId2] ...] 或 --manifest FILE
  project status <PRJ_ID> | rollback <PRJ_ID> [--to N] | delete <PRJ_ID>
`
	case "batch":
		return `nebula batch status|deploy|rollback --project PRJ_ID ...
批量操作项目下的多个应用（Console API），返回逐项结果：
  batch status --project PRJ_ID
  batch deploy --project PRJ_ID [--dir A --app appId --dir B --app appId2 ...] | --manifest FILE
  batch rollback --project PRJ_ID [--to N]
`
	case "db":
		return `nebula db overview|query|backup|backups|restore|list|external ...（数据库管理）
  db overview [--app APP_ID]                   查看数据库概览（无密码）
  db query --db DB_ID --sql "SELECT ..." [--limit N] [--timeout-ms N] [--max-rows N]   只读查询
  db backup --db DB_ID [--label TEXT]          手动备份
  db backups --db DB_ID / db list [--app APP_ID]  列出备份 / 列出数据库
  db restore --db DB_ID --backup BKP_ID        恢复（pending，需 Console 二次确认）[--wait]
  db external register --name NAME --engine postgres|mysql --url URL [--app APP_ID] [--test]
                                               注册外部数据库（连接串加密保存，需管理员令牌）
`
	case "domain", "domains":
		return `nebula domain bind|check|unbind|list ...（域名管理）
  domain list [--app APP_ID]                   列出域名
  domain bind --domain D [--app APP_ID] [--www]  绑定域名（需用户确认）
  domain check [--domain D] [--app APP_ID]      检查 DNS 与证书状态
  domain unbind --domain D [--app APP_ID]       解绑域名（需用户确认）
（bind_domain / check_domain / unbind_domain 为等价别名）
`
	case "deploy-admin-init":
		return `nebula deploy-admin-init [--name 名称] [--tier deployer] [--expires-days 90]
本机初始化用：调用 Console API 创建一个默认部署令牌并保存到 ~/.nebula/deploy.json；
需要主机 API 令牌（--admin-token / NEBULA_DEPLOY_ADMIN_TOKEN）或控制台关闭登录鉴权时可用。
安装脚本 scripts/install-linux.sh 会自动调用。令牌明文只显示一次。
`
	}
	return Usage()
}

func cmdDoctor(g globals, args []string) int {
	dir := projectDir(g.dir)
	cfg, _ := loadConfigFile(dir)
	stack := detectStack(dir, cfg)
	tools := detectTools()
	markRequiredTools(tools, dir, stack)
	dbs := []any{}
	if stack != "" {
		dbsAny := detectDatabases(dir)
		for _, d := range dbsAny {
			dbs = append(dbs, d)
		}
	}
	hints := []string{}
	missingReq := []string{}
	for _, t := range tools {
		if !t.Installed {
			if t.Required {
				missingReq = append(missingReq, t.Name)
				hints = append(hints, "【必须】"+t.Name+"："+t.Hint)
			} else if t.Hint != "" && (t.Name != "docker" && t.Name != "podman" && t.Name != "unzip") {
				hints = append(hints, t.Name+"："+t.Hint)
			}
		}
	}
	ok := true
	if stack != "" {
		ok, _ = stackReady(dir, stack, tools)
	}
	// Extra helpful hints.
	if len(dbsAnyList(dbs)) > 0 {
		hasDocker := toolInstalled(tools, "docker") || toolInstalled(tools, "podman")
		if hasDocker {
			h := toolByName(tools, "docker")
			if h != nil && !h.Installed {
				h = toolByName(tools, "podman")
			}
			if h != nil && h.Installed {
				if !dockerAvailableLocal(h.Path) {
					hints = append(hints, "检测到 docker 命令但守护进程不可用（Docker Desktop/daemon 未运行？）：本地数据库验证会使用占位配置，可运行 nebula dev-db 或检查 Docker 服务")
				}
			}
		} else {
			hints = append(hints, "项目使用了数据库：建议安装 Docker/Podman 以获得真实临时库验证，或使用 nebula dev-db / --db-url-env 指定本机临时库（不会连接线上库）")
		}
	}
	res := map[string]any{"ok": ok, "exitCode": 0, "dir": dir, "stack": stack, "tools": tools, "databases": dbs, "hints": hints, "project": projectSummary(dir)}
	if !ok {
		res["exitCode"] = ExitToolMissing
	}
	if g.jsonOut {
		output(g, res, "")
	} else {
		fmt.Printf("项目目录：%s\n技术栈：%s\n", dir, nonEmpty(stack, "（未识别，可在 nebula.config.json 指定 stack）"))
		for _, t := range tools {
			status := "✔"
			if !t.Installed {
				status = "✘"
				if t.Required {
					status = "✘(必须)"
				}
			}
			fmt.Printf("  %s %-8s %s %s\n", status, t.Name, nonEmpty(t.Version, "未安装"), t.Path)
		}
		for _, h := range hints {
			fmt.Println("  提示：" + h)
		}
		for _, d := range dbs {
			m, _ := d.(bundlefmtDatabaseSpec)
			raw, _ := json.Marshal(m)
			fmt.Println("  数据库依赖：" + string(raw))
		}
		if ok {
			fmt.Println("环境就绪 ✔ 下一步：nebula pack")
		} else {
			fmt.Println("环境未就绪 ✘ 请先按提示安装缺失的工具")
		}
	}
	if !ok {
		return ExitToolMissing
	}
	return ExitOK
}

func dbsAnyList(dbs []any) []any { return dbs }

func toolByName(tools []ToolInfo, name string) *ToolInfo {
	for i := range tools {
		if tools[i].Name == name {
			return &tools[i]
		}
	}
	return nil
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
	// Accept --db-url-env NAME (alias of NEBULA_DEPLOY_DB_URL_ENV).
	if v := flagVal(args, "--db-url-env", ""); v != "" {
		_ = os.Setenv("NEBULA_DEPLOY_DB_URL_ENV", v)
	}
	log := func(msg string) {
		if !g.jsonOut {
			fmt.Fprintln(os.Stderr, "[nebula pack] "+msg)
		}
	}
	if hasFlag(args, "--skip-verify") {
		return printError(g, codedError("ND_E_LOCAL_VERIFY", ExitLocalVerify, "本地验证是发布前置条件，不允许跳过", "请去掉 --skip-verify；本地验证不通过时请修复问题", nil))
	}
	defer CleanupLocalDBs()
	lastBuildNotes = nil
	bundlePath, packPath, bundle, err := cmdPackInternal(dir, outDir, log)
	if err != nil {
		// Normalize legacy plain errors to coded ND_E_LOCAL_VERIFY.
		var ce *CodedError
		if !errors.As(err, &ce) {
			err = errLocalVerify(err.Error(), "", nil)
		}
		return printError(g, err)
	}
	res := map[string]any{
		"ok": true, "exitCode": 0, "bundlePath": bundlePath, "packagePath": packPath, "bundleId": bundle.BundleID,
		"app": bundle.App.Name, "stack": bundle.Stack, "hashes": bundle.Hashes,
		"databases": bundle.Databases, "artifacts": len(bundle.Artifacts), "migrations": len(bundle.Migrations),
		"sizeBytes": fileSize(packPath), "localVerify": bundle.LocalVerify,
	}
	if len(lastBuildNotes) > 0 {
		res["warnings"] = lastBuildNotes
	}
	if g.jsonOut {
		output(g, res, "")
	} else {
		fmt.Printf("打包完成 ✔\n  应用：%s（%s）\n  bundle：%s\n  产物包：%s（%.1f KB）\n  文件数：%d · 迁移：%d\n  数据库变量：%s\n",
			bundle.App.Name, bundle.Stack, bundlePath, packPath, float64(fileSize(packPath))/1024, len(bundle.Artifacts), len(bundle.Migrations), formatDBVars(bundle.Databases))
		fmt.Println("  本地验证：")
		for _, c := range bundle.LocalVerify.Checks {
			detail := ""
			if c.Detail != "" {
				detail = "（" + c.Detail + "）"
			}
			fmt.Printf("    ✔ %s%s\n", c.Name, detail)
		}
		for _, w := range lastBuildNotes {
			fmt.Println("  提示：" + w)
		}
		fmt.Println("下一步：nebula deploy（首次发布会自动创建应用并写回 .nebula/project.json）")
	}
	return ExitOK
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
		keys := make([]string, 0, len(d.Env))
		for k := range d.Env {
			keys = append(keys, k)
		}
		sortStrings(keys)
		for _, k := range keys {
			envNames = append(envNames, k+"="+d.Env[k])
		}
		parts = append(parts, fmt.Sprintf("%s(%s:%s, confidence=%s)", d.Key, d.Engine, strings.Join(envNames, ","), nonEmpty(d.Confidence, "default")))
	}
	return strings.Join(parts, "; ")
}

func sortStrings(a []string) {
	for i := 1; i < len(a); i++ {
		for j := i; j > 0 && a[j] < a[j-1]; j-- {
			a[j], a[j-1] = a[j-1], a[j]
		}
	}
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
		return printError(g, errUsage("用法：nebula login --server https://console.example.com --token ndt_..."))
	}
	if !strings.HasPrefix(token, "ndt_") {
		return printError(g, errUsage("部署令牌应以 ndt_ 开头（在 Console → NEBULA Deploy → 令牌 中创建）"))
	}
	c := newClient(server, token)
	if g.adminToken != "" {
		c.AdminToken = g.adminToken
	}
	var me map[string]any
	if err := c.doJSON("GET", "/me", nil, &me); err != nil {
		return printError(g, err)
	}
	cfg := &LocalConfig{Version: 1, ServerURL: strings.TrimRight(server, "/"), Token: token}
	if existing, _ := loadConfig(); existing != nil {
		cfg.DefaultAppID = existing.DefaultAppID
		cfg.AdminToken = existing.AdminToken
	}
	if g.adminToken != "" {
		cfg.AdminToken = g.adminToken
	}
	if err := saveConfig(cfg); err != nil {
		return printError(g, codedError("", ExitError, "保存配置失败："+err.Error(), "请检查 ~/.nebula 目录权限", nil))
	}
	res := map[string]any{"ok": true, "exitCode": 0, "server": cfg.ServerURL, "configPath": configPath(), "me": me}
	if g.jsonOut {
		output(g, res, "")
	} else {
		srv, _ := me["server"].(map[string]any)
		fmt.Printf("已保存到 %s ✔\n  服务器：%s\n  服务器 ID：%s\n  令牌：%s（tier=%s）\n  过期时间：%s\n",
			configPath(), cfg.ServerURL, str(srv, "serverId"), token[:10]+"…", tokenTier(me), nonEmpty(str(me["token"].(map[string]any), "expiresAt"), "永不过期"))
		fmt.Println("下一步：进入项目目录运行 nebula pack && nebula deploy")
	}
	return ExitOK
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
		return printError(g, errUsage("用法：nebula link <appId> [--dir DIR]（先用 nebula list_apps 查看 appId）"))
	}
	appID := pos[0]
	dir := projectDir(g.dir)
	server, token, err := resolveServer(g.server, g.token)
	if err != nil {
		return printError(g, err)
	}
	c := newClient(server, token)
	var me map[string]any
	_ = c.doJSON("GET", "/me", nil, &me)
	var list map[string]any
	if err := c.doJSON("GET", "/apps", nil, &list); err != nil {
		return printError(g, err)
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
		return printError(g, &APIError{Code: "ND_E_APP_NOT_FOUND", Message: fmt.Sprintf("当前令牌下找不到应用 %s（可运行 nebula list_apps 查看）", appID)})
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
		return printError(g, codedError("", ExitError, "写入 .nebula/project.json 失败："+err.Error(), "请检查项目目录写权限", nil))
	}
	if g.jsonOut {
		output(g, map[string]any{"ok": true, "exitCode": 0, "appId": p.AppID, "projectId": p.ProjectID, "name": p.Name, "projectFile": projectFilePath(dir)}, "")
	} else {
		fmt.Printf("已绑定项目到应用 %s（%s），已写回 %s ✔\n", p.Name, p.AppID, projectFilePath(dir))
	}
	return ExitOK
}

func cmdProject(g globals, args []string) int {
	dir := projectDir(g.dir)
	p, err := loadProject(dir)
	if err != nil {
		return printError(g, codedError("", ExitError, "读取 .nebula/project.json 失败："+err.Error(), "", nil))
	}
	if p == nil {
		if g.jsonOut {
			output(g, map[string]any{"ok": true, "bound": false, "path": projectFilePath(dir)}, "")
		} else {
			fmt.Printf("尚未绑定（首次 nebula deploy 会自动创建并写回 %s）\n", projectFilePath(dir))
		}
		return ExitOK
	}
	if g.jsonOut {
		output(g, map[string]any{"ok": true, "bound": true, "path": projectFilePath(dir), "project": p}, "")
	} else {
		fmt.Printf("应用：%s\nappId：%s\nprojectId：%s\n服务器：%s（%s）\n栈：%s · 环境：%s\n", p.Name, p.AppID, p.ProjectID, p.Server.URL, p.Server.ServerID, p.Stack, p.Environment)
	}
	return ExitOK
}

/* ---------------- server commands ---------------- */

func runServerCommand(g globals, cmd string, args []string, exit func(error) int) int {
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
		return "", &CodedError{Code: "ND_E_APP_NOT_FOUND", ExitCode: ExitAppNotFound, Message: "缺少应用绑定：请先运行 nebula deploy（首次发布自动创建）或 nebula link <appId>", Hint: "在项目目录运行 nebula list_apps 找到应用后 nebula link <appId>"}
	}
	printJSONOr := func(res map[string]any, human string) int {
		if _, ok := res["ok"]; !ok {
			if str(res, "status") == "failed" || str(res, "status") == "rolled_back" {
				res["ok"] = false
			}
		}
		if _, ok := res["exitCode"]; !ok {
			res["exitCode"] = 0
		}
		if g.jsonOut {
			output(g, res, "")
		} else {
			fmt.Println(human)
		}
		if ok, exists := res["ok"]; exists {
			if b, isBool := ok.(bool); isBool && !b {
				if str(res, "status") == "failed" || str(res, "status") == "rolled_back" {
					return ExitError
				}
			}
		}
		if s := str(res, "status"); s == "failed" || s == "rolled_back" {
			return ExitError
		}
		return ExitOK
	}
	switch cmd {
	case "migrate":
		return cmdMigrate(c, g, appID, args, exit)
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
		if usage, ok := res["usage"].(map[string]any); ok && len(usage) > 0 {
			human += fmt.Sprintf("资源用量：总计 %.1f MB", float64(int64Val(usage, "totalBytes"))/1048576)
			if q, ok := usage["quota"].(map[string]any); ok && num(q, "diskMb") > 0 {
				human += fmt.Sprintf(" / 配额 %d MB", num(q, "diskMb"))
			}
			if over, _ := usage["overQuota"].(bool); over {
				human += " ⚠ 已超限"
			}
			human += "\n"
		}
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
		if hasFlag(args, "--follow") || hasFlag(args, "-f") {
			return cmdLogsFollow(c, g, id, args, exit)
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
		v := num(res, "version")
		if v == 0 {
			if app, ok := res["app"].(map[string]any); ok {
				v = num(app, "currentVersion")
			}
		}
		return printJSONOr(res, fmt.Sprintf("已回滚到 v%d ✔ 健康检查：%v", v, res["health"]))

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
		yesSecond := hasFlag(args, "--yes-second")
		if !yesSecond && !hasFlag(args, "--non-interactive") && stdinIsTerminal() && !g.jsonOut {
			fmt.Fprintln(os.Stderr, "⚠ 一键恢复会把代码与数据（含数据库）恢复到发布前/指定快照，发布后产生的数据会丢失。")
			fmt.Fprint(os.Stderr, "请输入 yes 表示你已知晓（不会代替用户在 Console 中的二次确认）：")
			answer := ""
			fmt.Fscanln(os.Stdin, &answer)
			if !strings.EqualFold(strings.TrimSpace(answer), "yes") && strings.TrimSpace(answer) != "是" {
				return printError(g, codedError("", ExitError, "已取消：需要确认已知晓风险（或使用 --yes-second 非交互确认）", "", nil))
			}
		}
		var res map[string]any
		if err := c.doJSON("POST", "/apps/"+id+"/recover", body, &res); err != nil {
			return exit(err)
		}
		human := "已提交恢复请求（pending）"
		if conf, ok := res["confirmation"].(map[string]any); ok {
			human = fmt.Sprintf("此操作需要小白确认 ⚠\n%s\n\n%s\n\n请打开 NEBULA Console 确认（需二次确认）：%s\n确认请求 ID：%s\n确认后运行：nebula confirm %s",
				str(conf, "title"), str(conf, "summary"), str(conf, "confirmUrl"), str(conf, "id"), str(conf, "id"))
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
			return exit(errUsage("用法：nebula bind_domain --domain app.example.com [--app APP_ID]"))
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
		if domain == "" {
			return exit(errUsage("用法：nebula unbind_domain --domain app.example.com [--app APP_ID]"))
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
		return cmdDBOverview(c, g, appID, exit)

	case "db_query":
		return cmdDBQuery(c, g, args, exit)

	case "db_backup":
		return cmdDBBackup(c, g, args, exit)

	case "db_list_backups":
		return cmdDBListBackups(c, g, args, exit)

	case "db_restore":
		return cmdDBRestore(c, g, args, exit)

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
			return exit(errUsage("用法：nebula confirm <CFM_ID> [--wait]"))
		}
		if hasFlag(args, "--wait") {
			conf, werr := waitConfirm(c, pos[0], 10*time.Minute, !g.jsonOut)
			if werr != nil {
				return exit(werr)
			}
			return printJSONOr(map[string]any{"ok": true, "confirmation": conf}, fmt.Sprintf("确认请求 %s：%s\n%s\n%s", str(conf, "id"), str(conf, "status"), str(conf, "title"), str(conf, "summary")))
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

	/* ---------------- v1 commands ---------------- */
	case "versions":
		return cmdVersions(c, g, appID, args, exit)
	case "preheat":
		return cmdPreheat(c, g, appID, args, exit)
	case "snapshots":
		return cmdSnapshots(c, g, appID, args, exit)
	case "domain", "domains":
		return cmdDomainV1(c, g, appID, args, reqAppFunc(requireApp), exit)
	case "db":
		return cmdDBV1(c, g, appID, args, exit)
	case "token":
		return cmdToken(g, c, args, exit)
	case "webhook":
		return cmdWebhook(g, c, args, exit)
	case "batch":
		return cmdBatch(g, c, dir, args, exit)
	case "maintenance", "audit", "usage", "quota", "alerts":
		return cmdAdminMisc(g, c, cmd, appID, args, exit)
	}
	return exit(&APIError{Code: "ND_E_NOT_FOUND", Message: fmt.Sprintf("未知命令：%s（运行 nebula --help 查看用法）", cmd)})
}

func reqAppFunc(requireApp func() (string, error)) func() (string, error) { return requireApp }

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
		// "pending" waits for the user; "executing" is an in-flight transition
		// (approval handler still running) — keep polling until a final state.
		if st != "pending" && st != "executing" && st != "approving" && st != "" {
			return conf, nil
		}
		if st == "" {
			return nil, errors.New("确认响应缺少 status")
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
	if !g.jsonOut {
		c.Progress = func(msg string) { fmt.Fprintln(os.Stderr, "[nebula] "+msg) }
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
	if proj != nil && proj.Server.ServerID != "" && currentServerID != "" && proj.Server.ServerID != currentServerID && !hasFlag(args, "--rebind") {
		return exit(&APIError{Code: "ND_E_SERVER_MISMATCH", Message: fmt.Sprintf("本地项目绑定的服务器（%s）与当前服务器（%s）不一致：如已更换服务器，请运行 nebula list_apps 后 nebula link <appId> 重新绑定，或删除 .nebula/project.json 中的 appId 重新发布新建应用", proj.Server.ServerID, currentServerID), Details: map[string]any{"localServerId": proj.Server.ServerID, "currentServerId": currentServerID, "action": "rebind", "hint": "运行 nebula list_apps 找到应用后 nebula link <appId> 重新绑定"}})
	}
	if proj != nil && proj.AppID != "" && !hasFlag(args, "--rebind") {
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
	if hasFlag(args, "--rebind") && proj != nil {
		proj = nil
	}
	// 2) Pack locally (or reuse an existing .ndpack with --package)
	var bundlePath, packPath string
	var bundle *bundlefmtBundle
	var bundleRaw []byte
	if pkgArg := flagVal(args, "--package", ""); pkgArg != "" {
		p := pkgArg
		if !filepath.IsAbs(p) {
			if abs, aerr := filepath.Abs(filepath.Join(dir, p)); aerr == nil && fileExists(abs) {
				p = abs
			} else if abs2, aerr2 := filepath.Abs(p); aerr2 == nil {
				p = abs2
			}
		}
		st, serr := os.Stat(p)
		if serr != nil || st.IsDir() {
			return exit(errUsage("找不到产物包：" + pkgArg))
		}
		b, raw, lerr := loadBundleFromPack(p)
		if lerr != nil {
			return exit(lerr)
		}
		packPath, bundle, bundleRaw = p, b, raw
		log("使用已有产物包：" + packPath)
	} else {
		log("本地构建与验证中…")
		lastBuildNotes = nil
		bp, pp, b, err := packProject(dir, "", false, log)
		if err != nil {
			return exit(err)
		}
		if !g.jsonOut {
			for _, n := range lastBuildNotes {
				log("提示：" + n)
			}
		}
		bundlePath, packPath, bundle = bp, pp, b
		bundleRaw, _ = os.ReadFile(bundlePath)
	}
	_ = bundlePath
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
	if env == "staging" && !strings.HasSuffix(nameForResolve, "-staging") {
		nameForResolve = nameForResolve + "-staging"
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
	}
	// 4) Upload & deploy (small: single multipart; large: chunked/resumable)
	if v := flagVal(args, "--chunk-threshold-mb", ""); v != "" {
		if n, perr := strconv.Atoi(v); perr == nil && n >= 0 {
			c.ChunkThresholdBytes = int64(n) << 20
		}
	}
	if hasFlag(args, "--chunked") || os.Getenv("NEBULA_DEPLOY_FORCE_CHUNKED") == "1" {
		c.ChunkThresholdBytes = 0
	}
	if v := flagVal(args, "--chunk-size", ""); v != "" {
		if n, perr := strconv.ParseInt(v, 10, 64); perr == nil && n >= 64<<10 {
			c.ChunkSize = n
		}
	}
	// 4) Upload & deploy (small: single multipart; large: chunked/resumable)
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
	if res != nil {
		if upInfo != nil {
			res["upload"] = upInfo
		} else if c.LastUpload != nil {
			if _, ok := res["upload"]; !ok {
				res["upload"] = c.LastUpload
			}
		}
	}
	if g.jsonOut {
		output(g, res, "")
	} else {
		status := str(res, "status")
		switch status {
		case "noop":
			fmt.Println("无需发布：与当前版本完全一致 ✔（如需强制发布加 --force）")
		case "succeeded":
			fmt.Printf("发布成功 ✔ 版本 v%d\n  访问地址：%s\n  临时地址：%s\n", num(res, "version"), nonEmpty(str(res, "url"), "（未绑定域名）"), str(res, "tempUrl"))
			if deployID := str(res, "deployId"); deployID != "" {
				fmt.Printf("  部署记录：%s（实时日志：nebula logs --follow，或 Console 面板查看）\n", deployID)
			}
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
		return ExitError
	}
	return ExitOK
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
