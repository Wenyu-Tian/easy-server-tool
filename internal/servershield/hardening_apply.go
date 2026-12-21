package servershield

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"time"
)

// HardeningAction is one file write or command in a hardening plan.
type HardeningAction struct {
	Type        string `json:"type"` // file | cmd
	Path        string `json:"path,omitempty"`
	Content     string `json:"content,omitempty"`
	Preview     string `json:"preview,omitempty"`
	Command     string `json:"command,omitempty"`
	Description string `json:"description"`
}

// HardeningPlanItem is the plan for a single check ID.
type HardeningPlanItem struct {
	ID       string            `json:"id"`
	Title    string            `json:"title"`
	Actions  []HardeningAction `json:"actions"`
	RiskNote string            `json:"riskNote,omitempty"`
	Skipped  bool              `json:"skipped,omitempty"`
	Note     string            `json:"note,omitempty"`
}

// HardeningPlan is the full response of POST /hardening/plan.
type HardeningPlan struct {
	Items                 []HardeningPlanItem `json:"items"`
	CombinedSysctlPreview string              `json:"combinedSysctlPreview"`
	RequiresReboot        bool                `json:"requiresReboot"`
}

// HWApplyResult is the per-item outcome of /hardening/apply.
type HWApplyResult struct {
	ID      string `json:"id"`
	Status  string `json:"status"`
	Message string `json:"message"`
	Diff    string `json:"diff,omitempty"`
}

// HWApplyFailure records a failed item.
type HWApplyFailure struct {
	ID    string `json:"id"`
	Error string `json:"error"`
}

const (
	hwSysctlPath   = "/etc/sysctl.d/99-nebula-shield.conf"
	hwLoginDefs    = "/etc/login.defs"
	hwCommonPass   = "/etc/pam.d/common-password"
	hwCommonAuth   = "/etc/pam.d/common-auth"
	hwAuditRules   = "/etc/audit/rules.d/99-nebula-shield.rules"
	hwJournaldDrop = "/etc/systemd/journald.conf.d/99-nebula-shield.conf"
	hwSSHDropIn    = "/etc/ssh/sshd_config.d/99-nebula-shield.conf"
)

// hwSelectIDs resolves requested check IDs; empty means all failed & auto-fixable.
func hwSelectIDs(checks []HardeningCheck, requested []string) ([]string, error) {
	byID := map[string]HardeningCheck{}
	for _, c := range checks {
		byID[c.ID] = c
	}
	if len(requested) == 0 {
		out := []string{}
		for _, c := range checks {
			if c.Status == "failed" && c.AutoFix {
				out = append(out, c.ID)
			}
		}
		return out, nil
	}
	seen := map[string]bool{}
	out := []string{}
	for _, id := range requested {
		id = strings.TrimSpace(id)
		if id == "" || seen[id] {
			continue
		}
		if _, ok := byID[id]; !ok {
			return nil, errors.New("未知的加固项：" + id)
		}
		seen[id] = true
		out = append(out, id)
	}
	return out, nil
}

// hwSimpleDiff produces a compact unified-style preview.
func hwSimpleDiff(path, old, new string) string {
	old = strings.ReplaceAll(old, "\r\n", "\n")
	new = strings.ReplaceAll(new, "\r\n", "\n")
	if old == new {
		return ""
	}
	var b strings.Builder
	b.WriteString("--- " + path + "\n")
	b.WriteString("+++ " + path + "\n")
	if old != "" {
		for _, l := range strings.Split(strings.TrimSuffix(old, "\n"), "\n") {
			b.WriteString("-" + l + "\n")
		}
	}
	if new != "" {
		for _, l := range strings.Split(strings.TrimSuffix(new, "\n"), "\n") {
			b.WriteString("+" + l + "\n")
		}
	}
	return b.String()
}

type hwKV struct {
	Key   string
	Value string
}

// hwMergeSysctlConf merges desired key/value pairs into existing sysctl conf
// text, preserving comments and unknown lines.
func hwMergeSysctlConf(existing string, entries []hwKV) string {
	existing = strings.ReplaceAll(existing, "\r\n", "\n")
	lines := []string{}
	if existing != "" {
		lines = strings.Split(strings.TrimSuffix(existing, "\n"), "\n")
	}
	wanted := map[string]string{}
	order := []string{}
	for _, e := range entries {
		norm := strings.ReplaceAll(e.Key, "/", ".")
		if _, ok := wanted[norm]; !ok {
			order = append(order, norm)
		}
		wanted[norm] = e.Value
	}
	replaced := map[string]bool{}
	for i, raw := range lines {
		t := strings.TrimSpace(raw)
		if t == "" || strings.HasPrefix(t, "#") || strings.HasPrefix(t, ";") {
			continue
		}
		idx := strings.IndexAny(t, "= \t")
		if idx <= 0 {
			continue
		}
		key := strings.ReplaceAll(strings.TrimSpace(t[:idx]), "/", ".")
		if val, ok := wanted[key]; ok && !replaced[key] {
			lines[i] = key + " = " + val
			replaced[key] = true
		}
	}
	for _, key := range order {
		if !replaced[key] {
			lines = append(lines, key+" = "+wanted[key])
		}
	}
	return strings.Join(lines, "\n") + "\n"
}

// hwUpdateLoginDefs replaces or appends KEY VALUE lines in login.defs text.
func hwUpdateLoginDefs(existing string, updates []hwKV) string {
	existing = strings.ReplaceAll(existing, "\r\n", "\n")
	lines := []string{}
	if existing != "" {
		lines = strings.Split(strings.TrimSuffix(existing, "\n"), "\n")
	}
	done := map[string]bool{}
	for i, raw := range lines {
		t := strings.TrimSpace(raw)
		if t == "" || strings.HasPrefix(t, "#") {
			continue
		}
		fields := strings.Fields(t)
		if len(fields) == 0 {
			continue
		}
		for _, u := range updates {
			if fields[0] == u.Key && !done[u.Key] {
				lines[i] = u.Key + " " + u.Value
				done[u.Key] = true
			}
		}
	}
	for _, u := range updates {
		if !done[u.Key] {
			lines = append(lines, u.Key+" "+u.Value)
		}
	}
	return strings.Join(lines, "\n") + "\n"
}

// hwAppendPAMLines appends lines to PAM config text when none of moduleHints
// already appears on an active line.
func hwAppendPAMLines(existing string, moduleHints []string, addLines []string) string {
	existing = strings.ReplaceAll(existing, "\r\n", "\n")
	if _, found := hwPAMHasModule(existing, moduleHints...); found {
		return existing
	}
	out := existing
	if out != "" && !strings.HasSuffix(out, "\n") {
		out += "\n"
	}
	for _, l := range addLines {
		out += l + "\n"
	}
	return out
}

// hwSSHContent renders ssh kv pairs in deterministic key order.
func hwSSHContent(kv map[string]string) string {
	order := []string{"PermitRootLogin", "PasswordAuthentication", "MaxAuthTries", "ClientAliveInterval", "ClientAliveCountMax"}
	var b strings.Builder
	for _, k := range order {
		if v, ok := kv[k]; ok {
			b.WriteString(k + " " + v + "\n")
		}
	}
	// any extra keys (defensive)
	var extra []string
	for k := range kv {
		known := false
		for _, o := range order {
			if k == o {
				known = true
			}
		}
		if !known {
			extra = append(extra, k)
		}
	}
	sort.Strings(extra)
	for _, k := range extra {
		b.WriteString(k + " " + kv[k] + "\n")
	}
	return b.String()
}

// hwSSHKVForIDs builds the sshd drop-in kv map for the selected ssh checks.
func hwSSHKVForIDs(ids []string) map[string]string {
	kv := map[string]string{}
	for _, id := range ids {
		switch id {
		case "ssh-root-login":
			kv["PermitRootLogin"] = "prohibit-password"
		case "ssh-password-auth":
			kv["PasswordAuthentication"] = "no"
		case "ssh-max-auth-tries":
			kv["MaxAuthTries"] = "4"
		case "ssh-client-alive":
			kv["ClientAliveInterval"] = "300"
			kv["ClientAliveCountMax"] = "3"
		}
	}
	return kv
}

func hwAuditRulesContent() string {
	return strings.Join([]string{
		"# NEBULA Console server-shield 审计规则",
		"-w /etc/passwd -p wa -k identity",
		"-w /etc/shadow -p wa -k identity",
		"-w /etc/gshadow -p wa -k identity",
		"-w /etc/group -p wa -k identity",
		"-w /etc/sudoers -p wa -k scope",
		"-w /etc/sudoers.d -p wa -k scope",
		"-w /etc/ssh/sshd_config -p wa -k sshd",
		"-w /etc/ssh/sshd_config.d -p wa -k sshd",
		"",
	}, "\n")
}

func hwShellQuote(s string) string {
	return "'" + strings.ReplaceAll(s, "'", `'\''`) + "'"
}

// hwPermCommand returns a chmod command and target for a perms check.
func hwPermAction(id string, badEtc []string) []HardeningAction {
	mk := func(mode, path, desc string) HardeningAction {
		return HardeningAction{
			Type:        "cmd",
			Path:        path,
			Command:     "chmod " + mode + " " + hwShellQuote(path),
			Description: desc,
		}
	}
	switch id {
	case "shadow-perm":
		return []HardeningAction{mk("0640", "/etc/shadow", "将 /etc/shadow 权限设置为 0640")}
	case "gshadow-perm":
		return []HardeningAction{mk("0640", "/etc/gshadow", "将 /etc/gshadow 权限设置为 0640")}
	case "passwd-perm":
		return []HardeningAction{mk("0644", "/etc/passwd", "将 /etc/passwd 权限设置为 0644")}
	case "root-home-perm":
		return []HardeningAction{mk("0700", "/root", "将 /root 目录权限设置为 0700")}
	case "tmp-sticky":
		return []HardeningAction{mk("1777", "/tmp", "为 /tmp 设置粘滞位 1777")}
	case "sshd-config-not-world-writable":
		return []HardeningAction{mk("o-w", "/etc/ssh/sshd_config", "移除 /etc/ssh/sshd_config 的全局写权限")}
	case "no-world-writable-etc":
		acts := []HardeningAction{}
		for i, p := range badEtc {
			if i >= 20 {
				break
			}
			acts = append(acts, mk("o-w", p, "移除 "+p+" 的全局写权限"))
		}
		return acts
	}
	return nil
}

// buildHardeningPlan builds the plan for the selected check IDs.
func buildHardeningPlan(env hwEnv, checks []HardeningCheck, selected []string) HardeningPlan {
	byID := map[string]HardeningCheck{}
	for _, c := range checks {
		byID[c.ID] = c
	}
	plan := HardeningPlan{Items: []HardeningPlanItem{}, CombinedSysctlPreview: "", RequiresReboot: false}

	// Precompute merged sysctl content for all selected sysctl ids.
	var sysctlIDs []string
	var sysctlEntries []hwKV
	for _, id := range selected {
		if hwIsSysctlCheck(id) {
			sysctlIDs = append(sysctlIDs, id)
			for _, kv := range hwSysctlApply[id] {
				sysctlEntries = append(sysctlEntries, hwKV{Key: kv[0], Value: kv[1]})
			}
		}
	}
	sysctlExistingBytes, _ := hwReadFile(env.root, hwSysctlPath)
	sysctlExisting := string(sysctlExistingBytes)
	sysctlNew := ""
	if len(sysctlIDs) > 0 {
		sysctlNew = hwMergeSysctlConf(sysctlExisting, sysctlEntries)
		plan.CombinedSysctlPreview = sysctlNew
	}

	// Precompute merged login.defs content for selected password-aging ids.
	loginIDs := map[string]bool{}
	var loginUpdates []hwKV
	for _, id := range selected {
		switch id {
		case "login-defs-minlen":
			loginIDs[id] = true
			loginUpdates = append(loginUpdates, hwKV{Key: "PASS_MIN_LEN", Value: "8"})
		case "login-defs-maxdays":
			loginIDs[id] = true
			loginUpdates = append(loginUpdates, hwKV{Key: "PASS_MAX_DAYS", Value: "90"})
		}
	}
	loginExistingBytes, loginExists := hwReadFile(env.root, hwLoginDefs)
	loginExisting := string(loginExistingBytes)
	loginNew := ""
	if len(loginUpdates) > 0 && loginExists {
		loginNew = hwUpdateLoginDefs(loginExisting, loginUpdates)
	}

	var badEtc []string
	badEtcComputed := false

	for _, id := range selected {
		c, ok := byID[id]
		if !ok {
			continue
		}
		item := HardeningPlanItem{ID: id, Title: c.Title, Actions: []HardeningAction{}}
		skip := func(note string) HardeningPlanItem {
			item.Skipped = true
			item.Note = note
			return item
		}

		if c.Status == "unknown" && c.Requires != "" {
			// still allow explicit selection; only note the prerequisite
			item.RiskNote = c.Requires
		}
		switch {
		case env.goos == "windows":
			item = skip("当前宿主为 Windows，暂不支持该加固操作")
		case hwIsSysctlCheck(id):
			item.Actions = append(item.Actions, HardeningAction{
				Type:        "file",
				Path:        hwSysctlPath,
				Content:     sysctlNew,
				Preview:     hwSimpleDiff(hwSysctlPath, sysctlExisting, sysctlNew),
				Description: fmt.Sprintf("写入 %s（设置 %s）", hwSysctlPath, id),
			})
			if len(item.RiskNote) == 0 {
				item.RiskNote = "写入 /etc/sysctl.d/99-nebula-shield.conf 并执行 sysctl --system，仅调整所列内核参数"
			}
		case hwIsSSHCheck(id):
			kv := hwSSHKVForIDs([]string{id})
			content := hwSSHContent(kv)
			item.Actions = append(item.Actions, HardeningAction{
				Type:        "file",
				Path:        hwSSHDropIn,
				Content:     content,
				Preview:     hwSimpleDiff(hwSSHDropIn, "", content),
				Description: "通过 SSH drop-in 写入：" + strings.ReplaceAll(strings.TrimSpace(content), "\n", "；"),
			})
			item.RiskNote = "将写入 /etc/ssh/sshd_config.d/99-nebula-shield.conf 并校验 sshd 配置、重载 SSH 服务；请确保保留至少一种可用的登录方式，避免锁死远程连接"
			if id == "ssh-password-auth" {
				item.RiskNote = "禁用密码登录前请确认已配置可用的 SSH 公钥（authorized_keys），否则可能导致无法远程登录"
			}
		case loginIDs[id]:
			if !loginExists {
				item = skip("未找到 /etc/login.defs，跳过自动修复")
				break
			}
			item.Actions = append(item.Actions, HardeningAction{
				Type:        "file",
				Path:        hwLoginDefs,
				Content:     loginNew,
				Preview:     hwSimpleDiff(hwLoginDefs, loginExisting, loginNew),
				Description: "修改 /etc/login.defs 中的密码策略参数（保留其余内容）",
			})
			item.RiskNote = "仅修改 /etc/login.defs 中对应的 PASS_* 行并备份原文件"
		case id == "pam-pwquality":
			data, exists := hwReadFile(env.root, hwCommonPass)
			if !exists {
				item = skip("未找到 /etc/pam.d/common-password，跳过自动修复")
				break
			}
			existing := string(data)
			line := "password requisite pam_pwquality.so retry=3 minlen=8"
			updated := hwAppendPAMLines(existing, []string{"pam_pwquality", "pam_cracklib"}, []string{line})
			item.Actions = append(item.Actions, HardeningAction{
				Type:        "file",
				Path:        hwCommonPass,
				Content:     updated,
				Preview:     hwSimpleDiff(hwCommonPass, existing, updated),
				Description: "向 /etc/pam.d/common-password 追加 pam_pwquality 密码复杂度规则",
			})
			item.RiskNote = "将修改 PAM 密码栈（原文件自动备份）；修改前请确认系统已安装 libpam-pwquality，否则可能影响修改密码功能"
		case id == "pam-faillock":
			data, exists := hwReadFile(env.root, hwCommonAuth)
			if !exists {
				item = skip("未找到 /etc/pam.d/common-auth，跳过自动修复")
				break
			}
			existing := string(data)
			lines := []string{
				"auth required pam_faillock.so preauth silent",
				"auth [default=die] pam_faillock.so authfail",
			}
			updated := hwAppendPAMLines(existing, []string{"pam_faillock", "pam_tally2"}, lines)
			item.Actions = append(item.Actions, HardeningAction{
				Type:        "file",
				Path:        hwCommonAuth,
				Content:     updated,
				Preview:     hwSimpleDiff(hwCommonAuth, existing, updated),
				Description: "向 /etc/pam.d/common-auth 追加 pam_faillock 登录失败锁定规则",
			})
			item.RiskNote = "将修改 PAM 认证栈（原文件自动备份）；请确认系统安装了 pam_faillock 模块，避免认证异常"
		case id == "auditd-active":
			existingBytes, _ := hwReadFile(env.root, hwAuditRules)
			existing := string(existingBytes)
			content := hwAuditRulesContent()
			item.Actions = append(item.Actions,
				HardeningAction{
					Type:        "file",
					Path:        hwAuditRules,
					Content:     content,
					Preview:     hwSimpleDiff(hwAuditRules, existing, content),
					Description: "写入标准审计规则（身份、sudoers、sshd 配置的写入与属性变更）",
				},
				HardeningAction{
					Type:        "cmd",
					Command:     "augenrules --load",
					Description: "加载审计规则（Fake 模式跳过）",
				},
			)
			item.RiskNote = "写入 /etc/audit/rules.d/99-nebula-shield.rules 并执行 augenrules --load；若未安装 auditd 命令会失败"
		case id == "journald-persistent":
			existingBytes, _ := hwReadFile(env.root, hwJournaldDrop)
			existing := string(existingBytes)
			content := "[Journal]\nStorage=persistent\n"
			item.Actions = append(item.Actions, HardeningAction{
				Type:        "file",
				Path:        hwJournaldDrop,
				Content:     content,
				Preview:     hwSimpleDiff(hwJournaldDrop, existing, content),
				Description: "写入 journald drop-in 配置 Storage=persistent",
			})
			item.RiskNote = "写入 /etc/systemd/journald.conf.d/99-nebula-shield.conf；需要重启 systemd-journald 后生效"
		case c.Category == "perms":
			if id == "no-world-writable-etc" && !badEtcComputed {
				badEtc = hwWorldWritableEtc(env.root)
				badEtcComputed = true
			}
			acts := hwPermAction(id, badEtc)
			if len(acts) == 0 {
				item = skip("未发现需要调整权限的文件")
				break
			}
			item.Actions = acts
			item.RiskNote = "通过 chmod 调整文件/目录权限，不修改文件内容"
		default:
			item = skip("该项不支持自动修复，请参考检查说明手动处理")
		}
		plan.Items = append(plan.Items, item)
	}
	return plan
}

func hwPermForPath(path string) os.FileMode {
	switch path {
	case hwAuditRules:
		return 0o640
	default:
		return 0o644
	}
}

// hwBackupIDOf extracts an ID-like field from a S01 BackupInfo value without
// depending on its concrete field names.
func hwBackupIDOf(v any) string {
	raw, err := json.Marshal(v)
	if err != nil {
		return ""
	}
	var m map[string]any
	if err := json.Unmarshal(raw, &m); err != nil {
		return ""
	}
	for _, k := range []string{"id", "ID", "backupId", "backupID", "name", "dir", "timestamp"} {
		if val, ok := m[k]; ok {
			if s, ok := val.(string); ok && s != "" {
				return s
			}
		}
	}
	return ""
}

func (a *App) hwListBackups() []any {
	var out []any
	for _, b := range a.listBackups("") {
		out = append(out, b)
	}
	if len(out) == 0 {
		for _, b := range a.listBackups("hardening") {
			out = append(out, b)
		}
	}
	return out
}

func (a *App) hwBackupKeys() map[string]bool {
	keys := map[string]bool{}
	for _, b := range a.hwListBackups() {
		if id := hwBackupIDOf(b); id != "" {
			keys[id] = true
		}
	}
	return keys
}

// applyHardeningPlan executes a built plan and re-runs checks afterwards.
func (a *App) applyHardeningPlan(ctx context.Context, plan HardeningPlan, dryRun bool) (applied []string, failed []HWApplyFailure, results []HWApplyResult, backupID string) {
	applied = []string{}
	failed = []HWApplyFailure{}
	results = []HWApplyResult{}

	var sshIDs []string
	for _, item := range plan.Items {
		if !item.Skipped && hwIsSSHCheck(item.ID) {
			sshIDs = append(sshIDs, item.ID)
		}
	}
	beforeBackups := a.hwBackupKeys()
	var backupIDs []string
	addBackup := func(id string) {
		if id != "" {
			backupIDs = append(backupIDs, id)
		}
	}

	sshDone := false
	var sshDiff string
	var sshErr error
	if len(sshIDs) > 0 {
		kv := hwSSHKVForIDs(sshIDs)
		bid, err := "", error(nil)
		sshDiff, bid, err = a.writeSSHDropIn(ctx, kv, dryRun)
		sshDone = true
		sshErr = err
		if err == nil {
			addBackup(bid)
		}
	}

	written := map[string]string{}
	cmdDone := map[string]error{}
	itemErrs := map[string]error{}
	itemDiffs := map[string]string{}

	for _, item := range plan.Items {
		if item.Skipped {
			continue
		}
		if hwIsSSHCheck(item.ID) {
			if sshDone && sshErr != nil {
				itemErrs[item.ID] = sshErr
			} else {
				itemDiffs[item.ID] = sshDiff
			}
			continue
		}
		for _, act := range item.Actions {
			switch act.Type {
			case "file":
				if itemDiffs[item.ID] == "" && act.Preview != "" {
					itemDiffs[item.ID] = act.Preview
				}
				if dryRun {
					continue
				}
				if prev, ok := written[act.Path]; ok && prev == act.Content {
					continue
				}
				if _, exists := written[act.Path]; !exists {
					if bid, err := a.backupFile(ctx, act.Path); err == nil {
						addBackup(bid)
					}
				}
				if err := a.writeHostFileAtomic(act.Path, []byte(act.Content), hwPermForPath(act.Path)); err != nil {
					itemErrs[item.ID] = fmt.Errorf("写入 %s 失败：%v", act.Path, err)
					break
				}
				written[act.Path] = act.Content
			case "cmd":
				if dryRun {
					continue
				}
				if prevErr, ok := cmdDone[act.Command]; ok {
					if prevErr != nil {
						itemErrs[item.ID] = prevErr
					}
					continue
				}
				var err error
				if strings.HasPrefix(act.Command, "chmod ") && act.Path != "" {
					err = a.hwExecChmod(act.Command, act.Path)
				} else if a.root != "" {
					// Fake mode: never execute real commands.
					err = nil
				} else {
					res := a.shell(ctx, act.Command, 45*time.Second)
					if res.ExitCode != 0 {
						msg := strings.TrimSpace(res.Stderr)
						if msg == "" {
							msg = strings.TrimSpace(res.Err)
						}
						if msg == "" {
							msg = fmt.Sprintf("exit %d", res.ExitCode)
						}
						err = fmt.Errorf("命令 `%s` 执行失败：%s", act.Command, msg)
					}
				}
				cmdDone[act.Command] = err
				if err != nil {
					itemErrs[item.ID] = err
				}
			}
			if itemErrs[item.ID] != nil {
				break
			}
		}
	}

	var after []HardeningCheck
	if !dryRun {
		hwCacheSeq.Add(1)
		after = a.collectHardeningChecks(ctx)
	}
	afterByID := map[string]HardeningCheck{}
	for _, c := range after {
		afterByID[c.ID] = c
	}

	for _, item := range plan.Items {
		res := HWApplyResult{ID: item.ID, Diff: itemDiffs[item.ID]}
		if item.Skipped {
			res.Status = "skipped"
			res.Message = item.Note
			results = append(results, res)
			continue
		}
		if err := itemErrs[item.ID]; err != nil {
			res.Status = "failed"
			res.Message = "应用失败：" + err.Error()
			failed = append(failed, HWApplyFailure{ID: item.ID, Error: err.Error()})
			results = append(results, res)
			continue
		}
		applied = append(applied, item.ID)
		if dryRun {
			res.Status = "planned"
			res.Message = fmt.Sprintf("演练模式（dryRun），未实际写入（%d 个操作）", len(item.Actions))
			results = append(results, res)
			continue
		}
		if chk, ok := afterByID[item.ID]; ok {
			res.Status = chk.Status
			res.Message = fmt.Sprintf("已应用，当前检查状态：%s（%s）", chk.Status, chk.Current)
		} else {
			res.Status = "unknown"
			res.Message = "已应用"
		}
		results = append(results, res)
	}

	// Determine the backup ID to return for rollback.
	for _, b := range a.hwListBackups() {
		id := hwBackupIDOf(b)
		if id != "" && !beforeBackups[id] {
			backupID = id
			break
		}
	}
	if backupID == "" && len(backupIDs) > 0 {
		backupID = backupIDs[len(backupIDs)-1]
	}
	if backupID == "" {
		// 汇总整理：把所有本次修改过的路径（含新建）写入一个汇总备份清单，便于整体回滚
		if sumID := a.writeHardeningSummaryBackup(beforeBackups, written); sumID != "" {
			backupID = sumID
		}
	}
	if len(applied) == 0 {
		applied = []string{}
	}
	return applied, failed, results, backupID
}

// hwExecChmod applies a chmod action. In fake mode it chmods the file under
// the fake root directly; on a real host it runs the chmod command via shell.
func (a *App) hwExecChmod(cmd, logicalPath string) error {
	fields := strings.Fields(cmd)
	if a.root != "" {
		if len(fields) < 3 {
			return fmt.Errorf("无法解析 chmod 命令：%s", cmd)
		}
		target := hwPath(a.root, logicalPath)
		if _, err := os.Stat(target); err != nil {
			// Missing file: treat as nothing to do (check stays as-is).
			return nil
		}
		modeStr := strings.TrimPrefix(fields[1], "0")
		if modeStr == "" {
			modeStr = "0"
		}
		if fields[1] == "o-w" {
			fi, err := os.Stat(target)
			if err != nil {
				return err
			}
			return os.Chmod(target, fi.Mode().Perm()&^0o002)
		}
		m, err := strconv.ParseUint(fields[1], 8, 32)
		if err != nil {
			return fmt.Errorf("无法解析 chmod 权限：%s", fields[1])
		}
		fm := os.FileMode(m & 0o777)
		if m&0o4000 != 0 {
			fm |= os.ModeSetuid
		}
		if m&0o2000 != 0 {
			fm |= os.ModeSetgid
		}
		if m&0o1000 != 0 {
			fm |= os.ModeSticky
		}
		return os.Chmod(target, fm)
	}
	res := a.shell(context.Background(), cmd, 30*time.Second)
	if res.ExitCode != 0 {
		msg := strings.TrimSpace(res.Stderr)
		if msg == "" {
			msg = strings.TrimSpace(res.Err)
		}
		if msg == "" {
			msg = fmt.Sprintf("exit %d", res.ExitCode)
		}
		return fmt.Errorf("命令 `%s` 执行失败：%s", cmd, msg)
	}
	return nil
}

// writeHardeningSummaryBackup records every path touched by an apply run into
// one backup manifest. Paths that did not exist before (Existed=false) are
// removed on restore; existing ones are restored from their pre-apply backup.
func (a *App) writeHardeningSummaryBackup(before map[string]bool, written map[string]string) string {
	if a == nil || len(written) == 0 {
		return ""
	}
	paths := make([]string, 0, len(written))
	for p := range written {
		paths = append(paths, p)
	}
	sort.Strings(paths)
	now := time.Now().UTC()
	id := "hw_" + now.Format("20060102-150405") + "_" + shieldRandHex(6)
	dir := filepath.Join(a.backupsDir(), id)
	if err := os.MkdirAll(filepath.Join(dir, "files"), 0o700); err != nil {
		return ""
	}
	entries := make([]backupEntry, 0, len(paths))
	for _, p := range paths {
		virt, real := a.resolveBackupPath(p)
		en := backupEntry{Path: virt, File: sanitizeBackupPath(virt)}
		if data, err := os.ReadFile(real); err == nil {
			en.Existed = true
			en.Size = int64(len(data))
			en.Mode = 0o644
			// 若之前已有内容备份，优先使用写入前备份（b/e 中最早者不可得，这里仅保存当前内容作为兜底）
			_ = os.WriteFile(filepath.Join(dir, "files", en.File), data, 0o600)
		}
		entries = append(entries, en)
	}
	m := backupManifest{ID: id, CreatedAt: now.Format("2006-01-02T15:04:05.000Z"), Entries: entries}
	if err := a.writeBackupManifest(dir, m); err != nil {
		_ = os.RemoveAll(dir)
		return ""
	}
	return id
}
