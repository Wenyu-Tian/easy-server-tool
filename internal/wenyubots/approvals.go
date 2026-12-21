package wenyubots

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"time"
)

// ErrRule is an error carrying an HTTP status code and a Chinese message.
type ErrRule struct {
	Code int
	Msg  string
}

func (e *ErrRule) Error() string {
	if e == nil {
		return ""
	}
	return e.Msg
}

// ErrHighRiskRule is returned by CreateRuleFromApproval for high/deny commands.
var ErrHighRiskRule = &ErrRule{Code: http.StatusBadRequest, Msg: "高危命令不支持记住，需逐次审批"}

const defaultRuleTTLMs int64 = 604800000 // 7 days
const maxRuleTTLMs int64 = 365 * 24 * 60 * 60 * 1000

/* ---------------- approval rule API ---------------- */

func (a *App) handleListApprovalRules(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	db := a.db
	if db == nil {
		writeErr(w, http.StatusServiceUnavailable, "数据库不可用")
		return
	}
	botID := strings.TrimSpace(r.URL.Query().Get("botId"))
	query := `SELECT ` + w5RuleCols + ` FROM wy_approval_rules WHERE owner_id='local' AND revoked_at='' AND expires_at > ?`
	args := []any{nowISO()}
	if botID != "" {
		query += ` AND bot_id=?`
		args = append(args, botID)
	}
	query += ` ORDER BY created_at DESC`
	rows, err := db.QueryContext(ctx, query, args...)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "读取审批规则失败")
		return
	}
	out := []map[string]any{}
	for rows.Next() {
		rule, serr := scanApprovalRule(rows)
		if serr != nil {
			continue
		}
		out = append(out, rule.view())
	}
	rerr := rows.Err()
	rows.Close()
	if rerr != nil {
		writeErr(w, http.StatusInternalServerError, "读取审批规则失败")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"rules": out})
}

func (a *App) loadApprovalRule(ctx context.Context, id string) (*ApprovalRule, error) {
	db := a.db
	if db == nil {
		return nil, errors.New("数据库不可用")
	}
	var rule *ApprovalRule
	rows, qerr := db.QueryContext(ctx, `SELECT `+w5RuleCols+` FROM wy_approval_rules WHERE id=? AND owner_id='local'`, id)
	if qerr != nil {
		return nil, qerr
	}
	defer rows.Close()
	if !rows.Next() {
		if e := rows.Err(); e != nil {
			return nil, e
		}
		return nil, nil
	}
	rule, qerr = scanApprovalRule(rows)
	if qerr != nil {
		return nil, qerr
	}
	return rule, rows.Err()
}

func (a *App) handleRevokeApprovalRule(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	id := strings.TrimSpace(r.PathValue("id"))
	if id == "" {
		writeErr(w, http.StatusBadRequest, "缺少规则 ID")
		return
	}
	rule, err := a.loadApprovalRule(ctx, id)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "读取审批规则失败")
		return
	}
	if rule == nil {
		writeErr(w, http.StatusNotFound, "审批规则不存在")
		return
	}
	now := nowISO()
	if rule.RevokedAt == "" {
		if _, err := a.db.ExecContext(ctx, `UPDATE wy_approval_rules SET revoked_at=? WHERE id=? AND owner_id='local' AND revoked_at=''`, now, id); err != nil {
			writeErr(w, http.StatusInternalServerError, "撤销审批规则失败")
			return
		}
		rule.RevokedAt = now
		a.audit("bots-approve", "撤销审批规则 "+w5ClipRunes(w5ShellJoin(rule.Pattern()), 80), "", "", map[string]any{
			"action": "rule.revoke", "ruleId": rule.ID, "botId": rule.BotID, "hostId": rule.HostID,
			"workspaceId": rule.WorkspaceID, "kind": rule.Kind, "risk": rule.Risk, "patternHash": rule.PatternHash,
		})
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

/* ---------------- rule creation from approval ---------------- */

func w5NeedField(n map[string]any, keys ...string) string {
	for _, k := range keys {
		if v, ok := n[k]; ok {
			if s, ok := v.(string); ok && strings.TrimSpace(s) != "" {
				return strings.TrimSpace(s)
			}
		}
	}
	return ""
}

func w5NeedArgv(n map[string]any) []string {
	for _, k := range []string{"argv", "argv_json", "argvJson"} {
		if v, ok := n[k]; ok {
			if arr := w5AnyStringArray(v); len(arr) > 0 {
				return arr
			}
		}
	}
	return nil
}

func w5NormalizeScope(scope string) string {
	switch strings.ToLower(strings.TrimSpace(scope)) {
	case "bot_host", "bothost", "host", "bot-host":
		return "bot_host"
	case "workspace", "ws":
		return "workspace"
	default:
		return "bot"
	}
}

// CreateRuleFromApproval creates (or refreshes) an argv_prefix approval rule
// from a permission need map. High/deny risk commands are refused with
// ErrHighRiskRule. scope "bot" → host_id=” workspace_id=”; "bot_host" →
// host_id from the argument, workspace_id=”.
func (p *PolicyEngine) CreateRuleFromApproval(n map[string]any, botID, hostID, wsID, scope string, ttlMs int64, maxUses int) (*ApprovalRule, error) {
	if p == nil || p.app == nil || p.app.db == nil {
		return nil, &ErrRule{Code: http.StatusServiceUnavailable, Msg: "数据库不可用"}
	}
	if n == nil {
		return nil, &ErrRule{Code: http.StatusBadRequest, Msg: "缺少审批信息"}
	}
	risk := strings.ToLower(w5NeedField(n, "risk", "Risk"))
	if risk == "" {
		risk = "medium"
	}
	if risk == "high" || risk == "deny" || risk == "critical" || risk == "urgent" {
		return nil, ErrHighRiskRule
	}
	if risk != "low" && risk != "medium" {
		return nil, &ErrRule{Code: http.StatusBadRequest, Msg: "不支持的风险等级"}
	}
	argv := w5NeedArgv(n)
	if len(argv) == 0 {
		body := w5NeedField(n, "body", "title", "question")
		if body != "" {
			argv = []string{body}
		}
	}
	norm := NormalizeCommand(argv)
	if len(norm) == 0 {
		return nil, &ErrRule{Code: http.StatusBadRequest, Msg: "缺少命令参数"}
	}
	// Re-classify server-side: a forged need must not smuggle a high/deny command into a rule.
	if cr, why := ClassifyCommand(norm); cr == "high" || cr == "deny" || cr == "critical" {
		_ = why
		return nil, ErrHighRiskRule
	} else if w5RiskRank(cr) > w5RiskRank(risk) {
		risk = cr
	}
	if bannedRulePrefixes[w5CmdBase(norm[0])] {
		return nil, ErrHighRiskRule
	}
	if botID == "" {
		botID = w5NeedField(n, "botId", "bot_id")
	}
	if botID == "" {
		return nil, &ErrRule{Code: http.StatusBadRequest, Msg: "缺少 Bot 标识"}
	}
	scope = w5NormalizeScope(scope)
	hostID = strings.TrimSpace(hostID)
	wsID = strings.TrimSpace(wsID)
	switch scope {
	case "bot":
		hostID = ""
		wsID = ""
	case "bot_host":
		wsID = ""
	case "workspace":
		// keep hostID, wsID
	}
	if ttlMs <= 0 {
		ttlMs = defaultRuleTTLMs
	}
	if ttlMs > maxRuleTTLMs {
		ttlMs = maxRuleTTLMs
	}
	if maxUses < 0 {
		maxUses = 0
	}
	patternJSON, _ := json.Marshal(norm)
	patternHash := PatternHash(norm)
	now := time.Now().UTC()
	nowStr := w5TimeISO(now)
	expiresAt := w5TimeISO(now.Add(time.Duration(ttlMs) * time.Millisecond))

	ctx := context.Background()
	var out *ApprovalRule
	err := p.app.tx(ctx, func(tx *sql.Tx) error {
		var existingID string
		selErr := w5QueryRowScan(ctx, tx, []any{&existingID},
			`SELECT id FROM wy_approval_rules WHERE owner_id='local' AND bot_id=? AND host_id=? AND workspace_id=? AND pattern_hash=? AND revoked_at='' AND expires_at > ? LIMIT 1`,
			botID, hostID, wsID, patternHash, nowStr)
		if selErr == nil && existingID != "" {
			if _, err := tx.ExecContext(ctx,
				`UPDATE wy_approval_rules SET kind='argv_prefix', pattern_json=?, risk=?, ttl_ms=?, max_uses=?, uses=0, created_by='owner', expires_at=?, revoked_at='' WHERE id=?`,
				string(patternJSON), risk, ttlMs, maxUses, expiresAt, existingID); err != nil {
				return err
			}
			var prevCreated, prevLast string
			_ = w5QueryRowScan(ctx, tx, []any{&prevCreated, &prevLast}, `SELECT created_at, last_used_at FROM wy_approval_rules WHERE id=?`, existingID)
			out = &ApprovalRule{
				ID: existingID, OwnerID: "local", BotID: botID, HostID: hostID, WorkspaceID: wsID,
				Kind: "argv_prefix", PatternJSON: string(patternJSON), PatternHash: patternHash, Risk: risk,
				TTLMs: ttlMs, MaxUses: maxUses, Uses: 0, CreatedBy: "owner", CreatedAt: prevCreated,
				ExpiresAt: expiresAt, RevokedAt: "", LastUsedAt: prevLast,
			}
			return nil
		}
		if selErr != nil && !errors.Is(selErr, sql.ErrNoRows) {
			return selErr
		}
		id := newID("rule")
		_, err := tx.ExecContext(ctx,
			`INSERT INTO wy_approval_rules(id, owner_id, bot_id, host_id, workspace_id, kind, pattern_json, pattern_hash, risk, ttl_ms, max_uses, uses, created_by, created_at, expires_at, revoked_at, last_used_at)
			 VALUES(?,'local',?,?,?,'argv_prefix',?,?,?,?,?,0,'owner',?,?,'','')`,
			id, botID, hostID, wsID, string(patternJSON), patternHash, risk, ttlMs, maxUses, nowStr, expiresAt)
		if err != nil {
			if wyIsUniqueErr(err) {
				// Concurrent creation: refresh the winner.
				var winner string
				if qerr := w5QueryRowScan(ctx, tx, []any{&winner},
					`SELECT id FROM wy_approval_rules WHERE owner_id='local' AND bot_id=? AND host_id=? AND workspace_id=? AND pattern_hash=? AND revoked_at='' LIMIT 1`,
					botID, hostID, wsID, patternHash); qerr == nil && winner != "" {
					if _, uerr := tx.ExecContext(ctx, `UPDATE wy_approval_rules SET risk=?, ttl_ms=?, max_uses=?, uses=0, expires_at=?, revoked_at='' WHERE id=?`,
						risk, ttlMs, maxUses, expiresAt, winner); uerr != nil {
						return uerr
					}
					out = &ApprovalRule{
						ID: winner, OwnerID: "local", BotID: botID, HostID: hostID, WorkspaceID: wsID,
						Kind: "argv_prefix", PatternJSON: string(patternJSON), PatternHash: patternHash, Risk: risk,
						TTLMs: ttlMs, MaxUses: maxUses, Uses: 0, CreatedBy: "owner", CreatedAt: nowStr,
						ExpiresAt: expiresAt, RevokedAt: "",
					}
					return nil
				}
			}
			return err
		}
		out = &ApprovalRule{
			ID: id, OwnerID: "local", BotID: botID, HostID: hostID, WorkspaceID: wsID,
			Kind: "argv_prefix", PatternJSON: string(patternJSON), PatternHash: patternHash, Risk: risk,
			TTLMs: ttlMs, MaxUses: maxUses, Uses: 0, CreatedBy: "owner", CreatedAt: nowStr,
			ExpiresAt: expiresAt, RevokedAt: "",
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	p.app.audit("bots-approve", "记住审批规则 "+w5ClipRunes(w5ShellJoin(norm), 80), hostID, "", map[string]any{
		"action": "rule.create", "ruleId": out.ID, "botId": botID, "hostId": hostID, "workspaceId": wsID,
		"kind": "argv_prefix", "risk": risk, "patternHash": patternHash, "ttlMs": ttlMs, "maxUses": maxUses, "scope": scope,
	})
	return out, nil
}

/* ---------------- answering a permission need ---------------- */

// w5NormalizeDecision maps answer choice/decision/text values to "allow" or
// "deny" ("" when nothing is present).
func w5NormalizeDecision(answer map[string]any) string {
	if answer == nil {
		return ""
	}
	for _, k := range []string{"choice", "decision", "action", "text"} {
		if v, ok := answer[k]; ok {
			s, ok := v.(string)
			if !ok {
				continue
			}
			if d := w5DecisionWord(s); d != "" {
				return d
			}
		}
	}
	return ""
}

// w5DecisionWord normalizes a single string to allow/deny ("" if unknown).
func w5DecisionWord(s string) string {
	raw := strings.TrimSpace(s)
	t := strings.ToLower(raw)
	if t == "" {
		return ""
	}
	switch t {
	case "deny", "denied", "reject", "rejected", "no", "false", "block", "blocked", "拒绝", "拒绝执行", "不同意", "禁止":
		return "deny"
	case "allow", "allowed", "approve", "approved", "yes", "true", "ok", "accept", "accepted", "允许", "批准", "同意", "放行":
		return "allow"
	}
	if strings.HasPrefix(t, "deny") || strings.HasPrefix(t, "reject") || strings.HasPrefix(raw, "拒绝") || strings.HasPrefix(raw, "不同意") || strings.HasPrefix(raw, "禁止") || strings.HasPrefix(raw, "不允许") {
		return "deny"
	}
	if strings.HasPrefix(t, "allow") || strings.HasPrefix(t, "approve") || strings.HasPrefix(raw, "允许") || strings.HasPrefix(raw, "批准") || strings.HasPrefix(raw, "同意") {
		return "allow"
	}
	return ""
}

// w5AnyInt converts JSON numbers/strings to int64.
func w5AnyInt(v any) (int64, bool) {
	switch t := v.(type) {
	case int:
		return int64(t), true
	case int64:
		return t, true
	case int32:
		return int64(t), true
	case float64:
		return int64(t), true
	case json.Number:
		if n, err := t.Int64(); err == nil {
			return n, true
		}
	case string:
		var n int64
		if _, err := fmt.Sscanf(strings.TrimSpace(t), "%d", &n); err == nil {
			return n, true
		}
	}
	return 0, false
}

// w5ParseRemember extracts remember options from an answer value.
func w5ParseRemember(v any) (present bool, scope string, ttlMs int64, maxUses int) {
	scope = "bot"
	switch t := v.(type) {
	case nil:
		return false, "", 0, 0
	case bool:
		if t {
			return true, "bot", 0, 0
		}
		return false, "", 0, 0
	case string:
		s := strings.ToLower(strings.TrimSpace(t))
		switch s {
		case "", "false", "0", "none", "no":
			return false, "", 0, 0
		case "bot_host", "bothost", "host":
			return true, "bot_host", 0, 0
		case "workspace", "ws":
			return true, "workspace", 0, 0
		default:
			return true, w5NormalizeScope(s), 0, 0
		}
	case map[string]any:
		scope = "bot"
		if s, ok := t["scope"].(string); ok && strings.TrimSpace(s) != "" {
			scope = w5NormalizeScope(s)
		}
		if n, ok := w5AnyInt(t["ttlMs"]); ok {
			ttlMs = n
		} else if n, ok := w5AnyInt(t["ttl_ms"]); ok {
			ttlMs = n
		}
		if n, ok := w5AnyInt(t["maxUses"]); ok {
			maxUses = int(n)
		} else if n, ok := w5AnyInt(t["max_uses"]); ok {
			maxUses = int(n)
		}
		return true, scope, ttlMs, maxUses
	default:
		return false, "", 0, 0
	}
}

type w5DispatchScope struct {
	BotID, ChatID, RunID, TaskID, WorkspaceID, HostID string
}

func (a *App) w5LookupDispatchScope(ctx context.Context, dispatchID string) w5DispatchScope {
	var s w5DispatchScope
	if a == nil || a.db == nil || strings.TrimSpace(dispatchID) == "" {
		return s
	}
	rows, err := a.db.QueryContext(ctx,
		`SELECT COALESCE(d.task_id,''), COALESCE(d.workspace_id,''), COALESCE(r.bot_id,''), COALESCE(r.chat_id,''), COALESCE(r.id,''), COALESCE(ws.host_id,'')
		 FROM wy_dispatches d
		 LEFT JOIN wy_runs r ON r.id=d.run_id
		 LEFT JOIN wy_workspaces ws ON ws.id=d.workspace_id
		 WHERE d.id=?`, dispatchID)
	if err != nil {
		return s
	}
	defer rows.Close()
	if rows.Next() {
		_ = rows.Scan(&s.TaskID, &s.WorkspaceID, &s.BotID, &s.ChatID, &s.RunID, &s.HostID)
	}
	return s
}

func (a *App) w5AppendDispatchLog(ctx context.Context, dispatchID, line string) {
	if a == nil || a.db == nil || dispatchID == "" || line == "" {
		return
	}
	_, _ = a.db.ExecContext(ctx,
		`UPDATE wy_dispatches SET log = substr(COALESCE(log,'') || ?, -262144), log_bytes = log_bytes + ? WHERE id=?`,
		line, len(line), dispatchID)
}

// applyPermissionAnswer applies the post-commit side effects of answering a
// permission need: denial is written to the dispatch log; allowance is logged
// and, when remember is present and risk <= medium, creates an approval rule.
// High-risk remember requests are ignored silently.
func (a *App) applyPermissionAnswer(ctx context.Context, need map[string]any, answer map[string]any) (applied bool, rule map[string]any, err error) {
	if ctx == nil {
		ctx = context.Background()
	}
	if need == nil {
		return true, nil, nil
	}
	decision := w5NormalizeDecision(answer)
	dispatchID := w5NeedField(need, "dispatchId", "dispatch_id")
	argv := w5NeedArgv(need)
	cmdText := w5ShellJoin(argv)
	if cmdText == "" {
		cmdText = w5ClipRunes(w5NeedField(need, "body", "title", "question"), 500)
	}
	now := nowISO()
	if decision != "allow" {
		reason := ""
		if answer != nil {
			if s, ok := answer["reason"].(string); ok {
				reason = strings.TrimSpace(s)
			}
			if reason == "" {
				if s, ok := answer["text"].(string); ok {
					ts := strings.TrimSpace(s)
					if ts != "" && w5DecisionWord(ts) == "" {
						reason = ts
					}
				}
			}
		}
		if reason == "" {
			reason = "用户拒绝"
		}
		reason = w5ClipRunes(strings.ReplaceAll(strings.ReplaceAll(reason, "\r", " "), "\n", " "), 1000)
		if a != nil {
			reason = a.redactText(reason)
		}
		if dispatchID != "" {
			a.w5AppendDispatchLog(ctx, dispatchID, fmt.Sprintf("\n[%s] 拒绝原因：%s\n", now, reason))
		}
		return true, nil, nil
	}

	// Allow: log on the dispatch.
	if dispatchID != "" {
		line := fmt.Sprintf("\n[%s] 已允许执行：%s\n", now, w5ClipRunes(cmdText, 1000))
		a.w5AppendDispatchLog(ctx, dispatchID, line)
	}

	// Remember may arrive as answer.remember or legacy alwaysAllow.
	var rememberVal any
	hasRemember := false
	if answer != nil {
		if v, ok := answer["remember"]; ok && v != nil {
			rememberVal, hasRemember = v, true
		}
		if !hasRemember {
			if v, ok := answer["alwaysAllow"]; ok {
				rememberVal, hasRemember = v, true
			} else if v, ok := answer["always_allow"]; ok {
				rememberVal, hasRemember = v, true
			}
		}
	}
	if !hasRemember {
		return true, nil, nil
	}
	present, scope, ttlMs, maxUses := w5ParseRemember(rememberVal)
	if !present {
		return true, nil, nil
	}
	risk := strings.ToLower(w5NeedField(need, "risk", "Risk"))
	if risk == "" {
		risk = "low"
	}
	if risk == "high" || risk == "deny" || risk == "critical" || risk == "urgent" {
		// High-risk commands can never be remembered: ignore the remember flag.
		return true, nil, nil
	}
	botID := w5NeedField(need, "botId", "bot_id")
	hostID, wsID := "", ""
	if scope != "bot" {
		ds := a.w5LookupDispatchScope(ctx, dispatchID)
		if botID == "" {
			botID = ds.BotID
		}
		hostID = ds.HostID
		wsID = ds.WorkspaceID
	}
	if botID == "" {
		botID = w5NeedField(need, "bot_id")
	}
	if botID == "" {
		return true, nil, nil
	}
	// Older callers may store only argv_json / body; make sure CreateRule can see argv.
	nm := map[string]any{}
	for k, v := range need {
		nm[k] = v
	}
	nm["risk"] = risk
	if w5NeedField(nm, "argv", "argv_json", "argvJson") == "" {
		nm["argv"] = argv
	}
	pe := a.ensurePolicy()
	r, cerr := pe.CreateRuleFromApproval(nm, botID, hostID, wsID, scope, ttlMs, maxUses)
	if cerr != nil {
		var re *ErrRule
		if errors.Is(cerr, ErrHighRiskRule) || (errors.As(cerr, &re) && re != nil && re.Code == http.StatusBadRequest) {
			// Ignore remember silently for high-risk or invalid commands.
			return true, nil, nil
		}
		return true, nil, cerr
	}
	if r == nil {
		return true, nil, nil
	}
	return true, r.view(), nil
}
