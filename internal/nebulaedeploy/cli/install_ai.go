package cli

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
)

// embeddedSkill returns the SKILL.md content (shipped in the repo under
// packaging/deploy/skill/nebula-deploy/SKILL.md and embedded below as fallback).
func skillMarkdown() string {
	candidates := []string{}
	if exe, err := os.Executable(); err == nil {
		dir := filepath.Dir(exe)
		candidates = append(candidates, filepath.Join(dir, "packaging", "deploy", "skill", "nebula-deploy", "SKILL.md"), filepath.Join(dir, "..", "packaging", "deploy", "skill", "nebula-deploy", "SKILL.md"))
	}
	if cwd, err := os.Getwd(); err == nil {
		candidates = append(candidates, filepath.Join(cwd, "packaging", "deploy", "skill", "nebula-deploy", "SKILL.md"))
	}
	if env := strings.TrimSpace(os.Getenv("NEBULA_DEPLOY_SKILL_PATH")); env != "" {
		candidates = append([]string{env}, candidates...)
	}
	for _, c := range candidates {
		if raw, err := os.ReadFile(c); err == nil && len(raw) > 0 {
			return string(raw)
		}
	}
	return builtinSkill
}

// mcpServerPath locates packaging/deploy/mcp/nebula-deploy-mcp.mjs.
func mcpServerPath() string {
	candidates := []string{}
	if env := strings.TrimSpace(os.Getenv("NEBULA_DEPLOY_MCP_PATH")); env != "" {
		candidates = append(candidates, env)
	}
	if exe, err := os.Executable(); err == nil {
		dir := filepath.Dir(exe)
		candidates = append(candidates, filepath.Join(dir, "nebula-deploy-mcp.mjs"), filepath.Join(dir, "packaging", "deploy", "mcp", "nebula-deploy-mcp.mjs"), filepath.Join(dir, "..", "packaging", "deploy", "mcp", "nebula-deploy-mcp.mjs"))
	}
	if cwd, err := os.Getwd(); err == nil {
		candidates = append(candidates, filepath.Join(cwd, "packaging", "deploy", "mcp", "nebula-deploy-mcp.mjs"))
	}
	candidates = append(candidates, "/opt/nebula/deploy/nebula-deploy-mcp.mjs")
	for _, c := range candidates {
		if st, err := os.Stat(c); err == nil && !st.IsDir() {
			return c
		}
	}
	return ""
}

// AI targets: claude (Claude Code), codex (Codex), workbuddy (WorkBuddy).
func aiHome() string { return homeDir() }

func claudeSkillPath(project bool) string {
	if project {
		cwd, _ := os.Getwd()
		return filepath.Join(cwd, ".claude", "skills", "nebula-deploy", "SKILL.md")
	}
	return filepath.Join(aiHome(), ".claude", "skills", "nebula-deploy", "SKILL.md")
}
func codexSkillPath() string {
	return filepath.Join(aiHome(), ".codex", "skills", "nebula-deploy", "SKILL.md")
}
func workbuddySkillPath() string {
	return filepath.Join(aiHome(), ".workbuddy", "skills", "nebula-deploy", "SKILL.md")
}

func detectAITargets() []string {
	home := aiHome()
	found := []string{}
	check := func(target string, dirs ...string) {
		for _, d := range dirs {
			if st, err := os.Stat(d); err == nil && st.IsDir() {
				found = append(found, target)
				return
			}
		}
	}
	check("claude", filepath.Join(home, ".claude"), "/usr/local/bin/claude", "/usr/bin/claude")
	check("codex", filepath.Join(home, ".codex"), "/usr/local/bin/codex", "/usr/bin/codex")
	check("workbuddy", filepath.Join(home, ".workbuddy"), filepath.Join(home, ".config", "workbuddy"))
	if which("claude") != "" && !contains(found, "claude") {
		found = append(found, "claude")
	}
	if which("codex") != "" && !contains(found, "codex") {
		found = append(found, "codex")
	}
	return found
}

func contains(list []string, v string) bool {
	for _, x := range list {
		if x == v {
			return true
		}
	}
	return false
}

type aiWrite struct {
	Target string `json:"target"`
	File   string `json:"file"`
	Action string `json:"action"` // written | created | updated | unchanged | skipped | would-write
}

// InstallAI writes the Skill file and local MCP server configuration into the
// detected (or requested) AI tools. dryRun reports planned writes only.
func InstallAI(server, token string, targets []string, dryRun, projectSkill bool) ([]aiWrite, []string, error) {
	home := aiHome()
	if len(targets) == 0 {
		targets = detectAITargets()
	}
	if len(targets) == 0 {
		// Nothing detected: still write Claude Code default? No — print guidance.
		return nil, []string{"未检测到已安装的 AI 工具（Claude Code / Codex / WorkBuddy）。可手动指定 --targets claude,codex,workbuddy，或安装对应工具后重试。"}, nil
	}
	writes := []aiWrite{}
	notes := []string{}
	skill := skillMarkdown()
	mcpPath := mcpServerPath()
	if mcpPath == "" {
		notes = append(notes, "未找到 nebula-deploy-mcp.mjs（packaging/deploy/mcp/）；MCP 配置将引用 /opt/nebula/deploy/nebula-deploy-mcp.mjs，请确认该文件存在")
		mcpPath = "/opt/nebula/deploy/nebula-deploy-mcp.mjs"
	}
	writeFile := func(target, path string, content []byte, mode os.FileMode) error {
		if dryRun {
			action := "would-create"
			if old, err := os.ReadFile(path); err == nil {
				if string(old) == string(content) {
					action = "would-keep"
				} else {
					action = "would-update"
				}
			}
			writes = append(writes, aiWrite{Target: target, File: path, Action: action})
			return nil
		}
		action := "created"
		if old, err := os.ReadFile(path); err == nil {
			if string(old) == string(content) {
				// Idempotent: identical content is left untouched.
				_ = os.Chmod(path, mode)
				writes = append(writes, aiWrite{Target: target, File: path, Action: "unchanged"})
				return nil
			}
			action = "updated"
		}
		if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
			return err
		}
		if err := os.WriteFile(path, content, mode); err != nil {
			return err
		}
		writes = append(writes, aiWrite{Target: target, File: path, Action: action})
		return nil
	}
	envBlock := ""
	if server != "" || token != "" {
		if server != "" {
			envBlock += fmt.Sprintf("NEBULA_DEPLOY_SERVER=%s\n", server)
		}
		if token != "" {
			envBlock += fmt.Sprintf("NEBULA_DEPLOY_TOKEN=%s\n", token)
		}
	}
	for _, t := range targets {
		switch strings.ToLower(strings.TrimSpace(t)) {
		case "claude":
			if projectSkill {
				if err := writeFile("claude", claudeSkillPath(true), []byte(skill), 0o644); err != nil {
					return writes, notes, err
				}
			} else {
				if err := writeFile("claude", claudeSkillPath(false), []byte(skill), 0o644); err != nil {
					return writes, notes, err
				}
			}
			// MCP config: ~/.claude.json mcpServers.nebula-deploy
			cfgPath := filepath.Join(home, ".claude.json")
			if server == "" {
				// fall back to existing config server
				if c, _ := loadConfig(); c != nil {
					envBlock = fmt.Sprintf("NEBULA_DEPLOY_SERVER=%s\n", c.ServerURL)
				}
			}
			entry := map[string]any{"command": "node", "args": []string{mcpPath}, "env": envMap(server, token)}
			if err := mergeJSONMCP("claude", cfgPath, "mcpServers", "nebula-deploy", entry, writeFile, dryRun); err != nil {
				notes = append(notes, "写入 Claude Code MCP 配置失败："+err.Error())
			} else if existing, _ := loadConfig(); existing != nil && token != "" {
				existing.ServerURL = nonBlank(server, existing.ServerURL)
				_ = saveConfig(existing)
			}
		case "codex":
			if err := writeFile("codex", codexSkillPath(), []byte(skill), 0o644); err != nil {
				return writes, notes, err
			}
			cfgPath := filepath.Join(home, ".codex", "config.toml")
			if err := mergeCodexMCP(cfgPath, mcpPath, server, token, writeFile, dryRun); err != nil {
				notes = append(notes, "写入 Codex MCP 配置失败："+err.Error())
			}
		case "workbuddy":
			if err := writeFile("workbuddy", workbuddySkillPath(), []byte(skill), 0o644); err != nil {
				return writes, notes, err
			}
			cfgPath := filepath.Join(home, ".workbuddy", "mcp.json")
			entry := map[string]any{"command": "node", "args": []string{mcpPath}, "env": envMap(server, token)}
			if err := mergeJSONMCP("workbuddy", cfgPath, "mcpServers", "nebula-deploy", entry, writeFile, dryRun); err != nil {
				notes = append(notes, "写入 WorkBuddy MCP 配置失败："+err.Error())
			}
		default:
			notes = append(notes, "未知 AI 工具目标："+t+"（支持 claude,codex,workbuddy）")
		}
	}
	if server != "" && token != "" {
		// Save local config so Skill/CLI works too.
		cfg := &LocalConfig{Version: 1, ServerURL: strings.TrimRight(server, "/"), Token: token}
		if existing, _ := loadConfig(); existing != nil {
			cfg.DefaultAppID = existing.DefaultAppID
		}
		if existing, _ := loadConfig(); existing != nil {
			cfg.AdminToken = existing.AdminToken
		}
		if dryRun {
			writes = append(writes, aiWrite{Target: "cli", File: configPath(), Action: "would-write"})
		} else if err := saveConfig(cfg); err == nil {
			writes = append(writes, aiWrite{Target: "cli", File: configPath(), Action: "written"})
		}
	}
	return writes, notes, nil
}

func envMap(server, token string) map[string]string {
	m := map[string]string{}
	if server != "" {
		m["NEBULA_DEPLOY_SERVER"] = server
	}
	if token != "" {
		m["NEBULA_DEPLOY_TOKEN"] = token
	}
	return m
}

func nonBlank(s, def string) string {
	if strings.TrimSpace(s) == "" {
		return def
	}
	return s
}

func mergeJSONMCP(target, path, key, name string, entry map[string]any, writeFile func(string, string, []byte, os.FileMode) error, dryRun bool) error {
	doc := map[string]any{}
	if raw, err := os.ReadFile(path); err == nil && len(strings.TrimSpace(string(raw))) > 0 {
		if err := json.Unmarshal(raw, &doc); err != nil {
			return fmt.Errorf("%s 不是合法 JSON，未修改", path)
		}
	}
	servers, _ := doc[key].(map[string]any)
	if servers == nil {
		servers = map[string]any{}
	}
	servers[name] = entry
	doc[key] = servers
	raw, _ := json.MarshalIndent(doc, "", "  ")
	return writeFile(target, path, raw, 0o600)
}

func mergeCodexMCP(path, mcpPath, server, token string, writeFile func(string, string, []byte, os.FileMode) error, dryRun bool) error {
	existing := ""
	if raw, err := os.ReadFile(path); err == nil {
		existing = string(raw)
	}
	section := "[mcp_servers.nebula-deploy]\ncommand = \"node\"\nargs = [" + tomlQuote(mcpPath) + "]\n"
	envParts := []string{}
	if server != "" {
		envParts = append(envParts, "NEBULA_DEPLOY_SERVER = "+tomlQuote(server))
	}
	if token != "" {
		envParts = append(envParts, "NEBULA_DEPLOY_TOKEN = "+tomlQuote(token))
	}
	if len(envParts) > 0 {
		section += "\n[mcp_servers.nebula-deploy.env]\n" + strings.Join(envParts, "\n") + "\n"
	}
	if strings.Contains(existing, "[mcp_servers.nebula-deploy]") {
		// Replace the nebula-deploy section block up to next top-level table header.
		lines := strings.Split(existing, "\n")
		out := []string{}
		skipping := false
		for _, l := range lines {
			trim := strings.TrimSpace(l)
			if strings.HasPrefix(trim, "[mcp_servers.nebula-deploy") {
				skipping = true
				continue
			}
			if skipping && strings.HasPrefix(trim, "[") {
				skipping = false
			}
			if !skipping {
				out = append(out, l)
			}
		}
		existing = strings.TrimRight(strings.Join(out, "\n"), "\n") + "\n"
	}
	content := existing
	if content != "" && !strings.HasSuffix(content, "\n") {
		content += "\n"
	}
	if content != "" {
		content += "\n"
	}
	content += section
	return writeFile("codex", path, []byte(content), 0o600)
}

func tomlQuote(s string) string {
	return `"` + strings.ReplaceAll(strings.ReplaceAll(s, `\`, `\\`), `"`, `\"`) + `"`
}

func cmdInstallAI(g globals, args []string) int {
	server := g.server
	if server == "" {
		server = flagVal(args, "--server", "")
	}
	token := g.token
	if token == "" {
		token = flagVal(args, "--token", "")
	}
	targetsRaw := flagVal(args, "--targets", "")
	targets := []string{}
	if targetsRaw != "" {
		for _, t := range strings.Split(targetsRaw, ",") {
			if strings.TrimSpace(t) != "" {
				targets = append(targets, strings.TrimSpace(t))
			}
		}
	}
	dryRun := hasFlag(args, "--dry-run")
	projectSkill := hasFlag(args, "--project-skill")
	writes, notes, err := InstallAI(server, token, targets, dryRun, projectSkill)
	if err != nil {
		fmt.Fprintln(os.Stderr, "错误："+err.Error())
		return 1
	}
	if g.jsonOut {
		output(g, map[string]any{"ok": true, "dryRun": dryRun, "writes": writes, "notes": notes}, "")
	} else {
		if len(writes) == 0 {
			fmt.Println("未写入任何文件")
		}
		for _, w := range writes {
			fmt.Printf("  [%s] %s → %s\n", w.Action, w.Target, w.File)
		}
		for _, n := range notes {
			fmt.Println("  提示：" + n)
		}
		if dryRun {
			fmt.Println("（--dry-run：未实际写入）")
		} else {
			fmt.Println("完成 ✔ 现在可以在 Claude Code / Codex / WorkBuddy 里直接说「帮我把这个项目发布上线」")
		}
	}
	return 0
}
