package cli

import (
	"fmt"
	"strconv"
	"strings"
)

// cmdMigrate implements `nebula migrate [--plan|--dry-run] [--to VERSION] [--history] [--json]`.
// It uses the Agent API migration endpoints:
//
//	GET  /apps/{appId}/migrations
//	POST /apps/{appId}/migrations/plan
//	POST /apps/{appId}/migrations/dry-run
func cmdMigrate(c *Client, g globals, appID string, args []string, exit func(error) int) int {
	if appID == "" {
		return exit(fmt.Errorf("缺少应用绑定：请先运行 nebula deploy（首次发布自动创建）或 nebula link <appId>"))
	}
	if hasFlag(args, "--history") {
		var res map[string]any
		if err := c.doJSON("GET", "/apps/"+appID+"/migrations", nil, &res); err != nil {
			return exit(err)
		}
		human := ""
		if items, ok := res["items"].([]any); ok {
			if len(items) == 0 {
				human = "暂无迁移历史记录"
			}
			for _, it := range items {
				m, _ := it.(map[string]any)
				human += fmt.Sprintf("- #%v %s [%s] %s v%d %s", m["id"], str(m, "name"), str(m, "status"), str(m, "dbKey"), num(m, "version"), str(m, "appliedAt"))
				if str(m, "error") != "" {
					human += fmt.Sprintf("  错误：%s（第 %d 行）", str(m, "error"), num(m, "line"))
				}
				human += "\n"
			}
		}
		return printMigrateJSON(g, res, strings.TrimRight(human, "\n"))
	}
	body := map[string]any{}
	if t := flagVal(args, "--to", ""); t != "" {
		if n, err := strconv.Atoi(strings.TrimPrefix(t, "v")); err == nil && n > 0 {
			body["version"] = n
		}
	}
	dryRun := hasFlag(args, "--dry-run")
	path := "/apps/" + appID + "/migrations/plan"
	if dryRun {
		path = "/apps/" + appID + "/migrations/dry-run"
	}
	var res map[string]any
	if err := c.doJSON("POST", path, body, &res); err != nil {
		return exit(err)
	}
	human := formatMigrationPlan(res)
	return printMigrateJSON(g, res, human)
}

func printMigrateJSON(g globals, res map[string]any, human string) int {
	if g.jsonOut {
		output(g, res, "")
	} else {
		fmt.Println(human)
	}
	if ok, exists := res["ok"]; exists {
		if b, isBool := ok.(bool); isBool && !b {
			return 1
		}
	}
	return 0
}

func formatMigrationPlan(res map[string]any) string {
	var b strings.Builder
	mode := str(res, "mode")
	if mode == "" {
		mode = "plan"
	}
	okStr := "✔"
	if ok, _ := res["ok"].(bool); !ok {
		okStr = "✘"
	}
	b.WriteString(fmt.Sprintf("%s 迁移 %s（app=%s version=v%d bundle=%s）\n", okStr, mode, str(res, "appId"), num(res, "version"), str(res, "bundleId")))
	if items, ok := res["items"].([]any); ok {
		for _, it := range items {
			m, _ := it.(map[string]any)
			line := fmt.Sprintf("  - [%s] %s", str(m, "state"), str(m, "name"))
			if dk := str(m, "dbKey"); dk != "" {
				line += " db=" + dk
			}
			if n := num(m, "statements"); n > 0 {
				line += fmt.Sprintf(" statements=%d", n)
			}
			if str(m, "reason") != "" {
				line += " reason=" + str(m, "reason")
			}
			if errObj, ok := m["error"].(map[string]any); ok {
				line += fmt.Sprintf("  错误：%s（第 %d 行）", str(errObj, "message"), num(errObj, "line"))
			}
			b.WriteString(line + "\n")
			if impact, ok := m["impact"].([]any); ok && len(impact) > 0 {
				for _, im := range impact {
					imap, _ := im.(map[string]any)
					b.WriteString(fmt.Sprintf("      · 第 %d 行 %s %s\n", num(imap, "line"), str(imap, "kind"), str(imap, "table")))
				}
			}
		}
	}
	if errObj, ok := res["error"].(map[string]any); ok {
		b.WriteString(fmt.Sprintf("错误：%s（%s）\n", str(errObj, "message"), str(errObj, "code")))
	}
	if warns, ok := res["warnings"].([]any); ok {
		for _, w := range warns {
			b.WriteString(fmt.Sprintf("提示：%v\n", w))
		}
	}
	if rolled, _ := res["rolledBack"].(bool); rolled {
		b.WriteString("dry-run：所有事务均已回滚，未提交任何变更\n")
	}
	return strings.TrimRight(b.String(), "\n")
}

// cmdSnapshots implements `nebula snapshots [--kind pre-deploy|pre-recover|manual] [--json]`.
func cmdSnapshots(c *Client, g globals, appID string, args []string, exit func(error) int) int {
	if appID == "" {
		return exit(fmt.Errorf("缺少应用绑定：请先运行 nebula deploy 或 nebula link <appId>"))
	}
	path := "/apps/" + appID + "/snapshots"
	if k := flagVal(args, "--kind", ""); k != "" {
		path += "?kind=" + k
	}
	var res map[string]any
	if err := c.doJSON("GET", path, nil, &res); err != nil {
		return exit(err)
	}
	human := ""
	if items, ok := res["items"].([]any); ok {
		if len(items) == 0 {
			human = "暂无快照"
		}
		for _, it := range items {
			m, _ := it.(map[string]any)
			human += fmt.Sprintf("- %s [%s] 版本 v%d → v%d bundle=%s 创建于 %s（%v 字节）\n", str(m, "id"), str(m, "kind"), num(m, "fromVersion"), num(m, "targetVersion"), str(m, "bundleId"), str(m, "createdAt"), m["sizeBytes"])
			if ext, ok := m["externalDbs"].([]any); ok && len(ext) > 0 {
				names := []string{}
				for _, e := range ext {
					em, _ := e.(map[string]any)
					names = append(names, str(em, "key"))
				}
				human += "    外部库（不参与自动恢复）：" + strings.Join(names, ", ") + "\n"
			}
		}
	}
	if g.jsonOut {
		output(g, res, "")
	} else {
		fmt.Println(strings.TrimRight(human, "\n"))
	}
	return 0
}
