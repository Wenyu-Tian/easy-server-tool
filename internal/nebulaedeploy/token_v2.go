package nebulaedeploy

import (
	"context"
	"database/sql"
	"net/http"
	"strings"
	"time"
)

/* ---------------- refined token action scopes ---------------- */

var validTokenActions = []string{"read", "deploy", "db", "domain", "admin"}

// normalizeTokenActions validates and normalizes the optional {applications, actions}
// scope action list. Empty means "no action restriction beyond tier" (backward
// compatible with MVP tokens).
func normalizeTokenActions(in []string) ([]string, *apiError) {
	if len(in) == 0 {
		return nil, nil
	}
	out := []string{}
	seen := map[string]bool{}
	for _, raw := range in {
		a := strings.ToLower(strings.TrimSpace(raw))
		if a == "" {
			continue
		}
		if a == "*" {
			return []string{"*"}, nil
		}
		ok := false
		for _, v := range validTokenActions {
			if a == v {
				ok = true
				break
			}
		}
		if !ok {
			return nil, newAPIError(400, "ND_E_VALIDATION", "令牌作用域 actions 只能包含 read/deploy/db/domain/admin 的子集（或 *）", map[string]any{"field": "actions", "value": raw, "allowed": append(append([]string{}, validTokenActions...), "*")})
		}
		if !seen[a] {
			seen[a] = true
			out = append(out, a)
		}
	}
	if len(out) == 0 {
		return nil, nil
	}
	return out, nil
}

// actionScopeGrants maps logical actions/endpoints to the scope action
// categories that permit them. Empty grants = always allowed for any token.
var actionScopeGrants = map[string][]string{
	// read
	"list_apps":         {"read"},
	"app_status":        {"read"},
	"app_logs":          {"read"},
	"confirm_status":    {"read"},
	"list_deployments":  {"read"},
	"list_versions":     {"read"},
	"deployment_get":    {"read"},
	"deployment_events": {"read"},
	"me":                {},
	// deploy
	"resolve_app": {"deploy"},
	"deploy":      {"deploy"},
	"rollback":    {"deploy"},
	"recover":     {"deploy"},
	"preheat":     {"deploy"},
	"delete_app":  {"admin"},
	// database
	"db_overview":     {"read", "db"},
	"db_query":        {"read", "db"},
	"db_list_backups": {"read", "db"},
	"db_backup":       {"db"},
	"db_restore":      {"db"},
	// domain
	"check_domain":  {"read", "domain"},
	"bind_domain":   {"domain"},
	"unbind_domain": {"domain"},
	// token self-administration
	"rotate_token": {"admin"},
}

// requireScope enforces the refined token action scope. Tokens without explicit
// actions are unrestricted (tier checks still apply).
func (a *App) requireScope(ac *AgentContext, action string) *apiError {
	if ac == nil || ac.Token == nil || action == "" {
		return nil
	}
	acts := ac.Token.Scopes.Actions
	if len(acts) == 0 {
		return nil
	}
	grants, ok := actionScopeGrants[action]
	if !ok || len(grants) == 0 {
		return nil
	}
	for _, x := range acts {
		if x == "*" {
			return nil
		}
	}
	for _, g := range grants {
		for _, x := range acts {
			if x == g {
				return nil
			}
		}
	}
	return newAPIError(403, "ND_E_TOKEN_SCOPE", "令牌作用域不包含此操作（需要 actions 含 "+strings.Join(grants, " 或 ")+"）", map[string]any{
		"action": action, "requiredActions": grants, "actions": acts, "applications": ac.Token.Scopes.Applications,
	})
}

// scopeActionForPattern maps the routed agent endpoint pattern to a logical
// action name for action-scope enforcement.
func scopeActionForPattern(pattern string) string {
	switch pattern {
	case "GET /agent/me":
		return "me"
	case "POST /agent/me/token/rotate", "POST /agent/me/rotate", "POST /agent/token/rotate":
		return "rotate_token"
	case "GET /agent/apps":
		return "list_apps"
	case "POST /agent/apps/resolve":
		return "resolve_app"
	case "POST /agent/apps/{appId}/deploy":
		return "deploy"
	case "POST /agent/apps/{appId}/rollback":
		return "rollback"
	case "POST /agent/apps/{appId}/recover":
		return "recover"
	case "POST /agent/apps/{appId}/preheat":
		return "preheat"
	case "GET /agent/apps/{appId}/status":
		return "app_status"
	case "GET /agent/apps/{appId}/logs":
		return "app_logs"
	case "GET /agent/apps/{appId}/versions":
		return "list_versions"
	case "GET /agent/apps/{appId}/deployments":
		return "list_deployments"
	case "GET /agent/apps/{appId}/previews":
		return "list_versions"
	case "POST /agent/apps/{appId}/previews/{previewId}/stop":
		return "preheat"
	case "GET /agent/deployments/{deployId}":
		return "deployment_get"
	case "GET /agent/deployments/{deployId}/events":
		return "deployment_events"
	case "GET /agent/confirmations/{id}":
		return "confirm_status"
	case "POST /agent/domains/bind":
		return "bind_domain"
	case "GET /agent/domains/check":
		return "check_domain"
	case "POST /agent/domains/unbind":
		return "unbind_domain"
	case "GET /agent/databases":
		return "db_overview"
	case "POST /agent/databases/{dbId}/query":
		return "db_query"
	case "POST /agent/databases/{dbId}/backup":
		return "db_backup"
	case "GET /agent/databases/{dbId}/backups":
		return "db_list_backups"
	case "POST /agent/databases/{dbId}/restore":
		return "db_restore"
	case "POST /agent/apps/{appId}/delete":
		return "delete_app"
	}
	return ""
}

/* ---------------- token rotation ---------------- */

// RotateTokenInput is the body for Console rotate and Agent self-rotate.
type RotateTokenInput struct {
	Name          string   `json:"name"`
	Tier          string   `json:"tier"`
	Apps          []string `json:"apps"`
	Actions       []string `json:"actions"`
	ExpiresInDays int      `json:"expiresInDays"`
	NoExpiry      bool     `json:"noExpiry"`
	GraceSeconds  int      `json:"graceSeconds"`
	RevokeOld     *bool    `json:"revokeOld"`
}

func (a *App) expireTokenAt(ctx context.Context, id, expiresAt string) error {
	db := a.currentDB()
	if db == nil {
		return errDBNotReady
	}
	_, err := db.ExecContext(ctx, `UPDATE nd_tokens SET expires_at=? WHERE id=? AND revoked_at=''`, expiresAt, id)
	return err
}

// RotateToken generates a new token (plaintext returned once), inheriting the
// old token's user/tier/scopes unless overridden, and either revokes the old
// token immediately or sets its expiry time (graceSeconds > 0).
func (a *App) RotateToken(ctx context.Context, oldTok *Token, in RotateTokenInput) (string, *Token, *Token, *apiError) {
	if oldTok == nil {
		return "", nil, nil, newAPIError(404, "ND_E_NOT_FOUND", "令牌不存在", nil)
	}
	if oldTok.RevokedAt != "" {
		return "", nil, nil, newAPIError(409, "ND_E_VALIDATION", "令牌已撤销，不能轮换", map[string]any{"tokenId": oldTok.ID})
	}
	name := strings.TrimSpace(in.Name)
	if name == "" {
		name = oldTok.Name
	}
	tier := strings.TrimSpace(in.Tier)
	if tier == "" {
		tier = oldTok.Tier
	}
	apps := in.Apps
	if len(apps) == 0 {
		apps = append([]string(nil), oldTok.Scopes.Applications...)
	}
	if len(apps) == 0 {
		apps = []string{"*"}
	}
	var actions []string
	if len(in.Actions) > 0 {
		act, apiErr := normalizeTokenActions(in.Actions)
		if apiErr != nil {
			return "", nil, nil, apiErr
		}
		actions = act
	} else {
		actions = append([]string(nil), oldTok.Scopes.Actions...)
	}
	days := in.ExpiresInDays
	if days == 0 && !in.NoExpiry {
		days = 90
	}
	raw, prefix, hash, err := generateDeployToken()
	if err != nil {
		return "", nil, nil, newAPIError(500, "ND_E_INTERNAL", "生成令牌失败", nil)
	}
	nt := &Token{
		ID: newID("tok"), User: oldTok.User, Name: name, Tier: tier,
		Scopes: TokenScopes{Applications: apps, Actions: actions}, Prefix: prefix, TokenHash: hash,
		CreatedAt: nowISO(),
	}
	if days > 0 {
		nt.ExpiresAt = time.Now().UTC().Add(time.Duration(days) * 24 * time.Hour).Format("2006-01-02T15:04:05.000Z")
	}
	// Validate inputs the same way as CreateToken (name/tier/days).
	if !reTokenName.MatchString(name) {
		return "", nil, nil, newAPIError(400, "ND_E_VALIDATION", "令牌名称需为 1–64 个字符", map[string]any{"field": "name"})
	}
	if tier != tierReader && tier != tierDeployer && tier != tierAdmin {
		return "", nil, nil, newAPIError(400, "ND_E_VALIDATION", "权限档只能是 reader / deployer / admin", map[string]any{"field": "tier"})
	}
	if days < 0 || days > 3650 {
		return "", nil, nil, newAPIError(400, "ND_E_VALIDATION", "有效期必须在 0 到 3650 天之间", map[string]any{"field": "expiresInDays"})
	}
	if err := a.insertToken(ctx, nt); err != nil {
		return "", nil, nil, newAPIError(500, "ND_E_INTERNAL", "保存新令牌失败", nil)
	}
	// Old token: revoke immediately or expire after grace period.
	revokeOld := true
	if in.RevokeOld != nil {
		revokeOld = *in.RevokeOld
	}
	oldAfter := *oldTok
	now := time.Now().UTC()
	if in.GraceSeconds > 0 {
		if in.GraceSeconds > 30*24*3600 {
			in.GraceSeconds = 30 * 24 * 3600
		}
		oldAfter.ExpiresAt = now.Add(time.Duration(in.GraceSeconds) * time.Second).Format("2006-01-02T15:04:05.000Z")
		_ = a.expireTokenAt(ctx, oldTok.ID, oldAfter.ExpiresAt)
	} else if revokeOld {
		oldAfter.RevokedAt = nowISO()
		_ = a.revokeToken(ctx, oldTok.ID)
	}
	return raw, nt, &oldAfter, nil
}

// handleConsoleRotateToken: POST /console/tokens/{id}/rotate
func (a *App) handleConsoleRotateToken(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	id := r.PathValue("id")
	oldTok, err := a.getTokenByID(ctx, id)
	if err != nil || oldTok == nil {
		writeAPIError(w, newAPIError(404, "ND_E_NOT_FOUND", "令牌不存在："+id, nil))
		return
	}
	var in RotateTokenInput
	if r.ContentLength > 0 {
		if err := decodeJSON(r, &in); err != nil {
			writeDecodeErr(w, err)
			return
		}
	}
	raw, nt, oldAfter, apiErr := a.RotateToken(ctx, oldTok, in)
	if apiErr != nil {
		writeAPIError(w, apiErr)
		return
	}
	a.audit(ctx, "console", nt.ID, "", "rotate_token", RiskAuto, true, "轮换部署令牌 "+oldTok.Name+"（旧令牌 "+oldTok.ID+" → 新令牌 "+nt.ID+"）", map[string]any{
		"oldTokenId": oldTok.ID, "newTokenId": nt.ID, "oldRevokedAt": oldAfter.RevokedAt, "oldExpiresAt": oldAfter.ExpiresAt, "actions": nt.Scopes.Actions,
	})
	writeJSON(w, 200, map[string]any{
		"ok": true, "token": raw, "id": nt.ID, "info": nt,
		"oldToken": map[string]any{"id": oldAfter.ID, "prefix": oldAfter.Prefix, "revokedAt": oldAfter.RevokedAt, "expiresAt": oldAfter.ExpiresAt},
	})
}

// handleAgentRotateToken: POST /agent/me/token/rotate (and aliases). The caller
// authenticates with its current token and receives a fresh token once.
func (a *App) handleAgentRotateToken(w http.ResponseWriter, r *http.Request, ac *AgentContext) {
	ctx := r.Context()
	var in RotateTokenInput
	if r.ContentLength > 0 {
		if err := decodeJSON(r, &in); err != nil {
			writeDecodeErr(w, err)
			return
		}
	}
	// Self-rotation cannot raise privileges beyond the old token.
	if strings.TrimSpace(in.Tier) != "" && in.Tier != ac.Token.Tier {
		writeAPIError(w, newAPIError(403, "ND_E_FORBIDDEN", "自查轮换不能修改权限档，请在 Console 中轮换", map[string]any{"tier": ac.Token.Tier}))
		return
	}
	if len(in.Apps) > 0 && !isSubsetStrings(in.Apps, ac.Token.Scopes.Applications) {
		writeAPIError(w, newAPIError(403, "ND_E_FORBIDDEN", "自查轮换不能扩大应用作用域，请在 Console 中轮换", map[string]any{"applications": ac.Token.Scopes.Applications}))
		return
	}
	if len(in.Actions) > 0 {
		reqAct, aerr := normalizeTokenActions(in.Actions)
		if aerr != nil {
			writeAPIError(w, aerr)
			return
		}
		if len(ac.Token.Scopes.Actions) > 0 && !isSubsetStrings(reqAct, ac.Token.Scopes.Actions) {
			writeAPIError(w, newAPIError(403, "ND_E_FORBIDDEN", "自查轮换不能扩大操作作用域，请在 Console 中轮换", map[string]any{"actions": ac.Token.Scopes.Actions}))
			return
		}
	}
	in.Tier = ""
	raw, nt, oldAfter, apiErr := a.RotateToken(ctx, ac.Token, in)
	if apiErr != nil {
		writeAPIError(w, apiErr)
		return
	}
	a.audit(ctx, "agent", ac.Token.ID, "", "rotate_token", RiskAuto, true, "自查轮换部署令牌 "+ac.Token.Name, map[string]any{
		"oldTokenId": ac.Token.ID, "newTokenId": nt.ID, "oldRevokedAt": oldAfter.RevokedAt, "oldExpiresAt": oldAfter.ExpiresAt,
	})
	writeJSON(w, 200, map[string]any{
		"ok": true, "token": raw, "id": nt.ID, "info": nt, "expiresAt": nt.ExpiresAt,
		"oldToken": map[string]any{"id": oldAfter.ID, "prefix": oldAfter.Prefix, "revokedAt": oldAfter.RevokedAt, "expiresAt": oldAfter.ExpiresAt},
	})
}

/* ---------------- token listing / expiry cleanup ---------------- */

func (a *App) listTokensAll(ctx context.Context) ([]Token, error) {
	db := a.currentDB()
	if db == nil {
		return nil, errDBNotReady
	}
	a.ensureRealtimeSchema(ctx)
	rows, err := db.QueryContext(ctx, `SELECT `+tokenCols+` FROM nd_tokens ORDER BY created_at DESC`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []Token{}
	for rows.Next() {
		t, err := scanToken(rows)
		if err != nil {
			continue
		}
		t.TokenHash = ""
		t.Revoked = t.RevokedAt != ""
		out = append(out, *t)
	}
	return out, nil
}

// cleanupExpiredTokens removes revoked/expired token rows older than olderThan.
// olderThan <= 0 removes every already-expired or revoked token.
func (a *App) cleanupExpiredTokens(ctx context.Context, olderThan time.Duration) (int64, error) {
	db := a.currentDB()
	if db == nil {
		return 0, errDBNotReady
	}
	cutoff := time.Now().UTC()
	if olderThan > 0 {
		cutoff = cutoff.Add(-olderThan)
	}
	cutoffISO := cutoff.Format("2006-01-02T15:04:05.000Z")
	res, err := db.ExecContext(ctx, `DELETE FROM nd_tokens WHERE (expires_at<>'' AND expires_at<=?) OR (revoked_at<>'' AND revoked_at<=?)`, cutoffISO, cutoffISO)
	if err != nil {
		return 0, err
	}
	n, _ := res.RowsAffected()
	return n, nil
}

// handleConsoleCleanupTokens: POST /console/tokens/cleanup {olderThanDays?}
func (a *App) handleConsoleCleanupTokens(w http.ResponseWriter, r *http.Request) {
	var body struct {
		OlderThanDays *int `json:"olderThanDays"`
	}
	if r.ContentLength > 0 {
		if err := decodeJSON(r, &body); err != nil {
			writeDecodeErr(w, err)
			return
		}
	}
	days := 30
	if body.OlderThanDays != nil {
		days = *body.OlderThanDays
	}
	if days < 0 {
		days = 0
	}
	if days > 3650 {
		days = 3650
	}
	n, err := a.cleanupExpiredTokens(r.Context(), time.Duration(days)*24*time.Hour)
	if err != nil {
		writeAPIError(w, newAPIError(500, "ND_E_INTERNAL", "清理过期令牌失败", nil))
		return
	}
	a.audit(r.Context(), "console", "", "", "cleanup_tokens", RiskAuto, true, "清理过期/已撤销令牌 "+itoa64(n)+" 个", map[string]any{"removed": n, "olderThanDays": days})
	writeJSON(w, 200, map[string]any{"ok": true, "removed": n, "olderThanDays": days})
}

func isSubsetStrings(sub, super []string) bool {
	for _, s := range super {
		if s == "*" {
			return true
		}
	}
	for _, s := range sub {
		found := false
		for _, p := range super {
			if p == s {
				found = true
				break
			}
		}
		if !found {
			return false
		}
	}
	return true
}

func itoa64(n int64) string {
	if n == 0 {
		return "0"
	}
	neg := n < 0
	if neg {
		n = -n
	}
	var b []byte
	for n > 0 {
		b = append([]byte{byte('0' + n%10)}, b...)
		n /= 10
	}
	if neg {
		b = append([]byte{'-'}, b...)
	}
	return string(b)
}

var _ = sql.ErrNoRows
