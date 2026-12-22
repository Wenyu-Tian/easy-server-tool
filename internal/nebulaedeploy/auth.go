package nebulaedeploy

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"net/http"
	"regexp"
	"strings"
	"time"
)

const (
	TokenPrefix  = "ndt_"
	tierReader   = "reader"
	tierDeployer = "deployer"
	tierAdmin    = "admin"
)

var (
	reTokenName   = regexp.MustCompile(`^[\p{L}\p{N} _.:/-]{1,64}$`)
	reAppName     = regexp.MustCompile(`^[a-z0-9][a-z0-9-]{1,30}$`)
	reDomainLabel = regexp.MustCompile(`^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$`)
)

func base64URLEncode(b []byte) string {
	return base64.RawURLEncoding.EncodeToString(b)
}

func hashToken(raw string) string {
	sum := sha256.Sum256([]byte(raw))
	return hex.EncodeToString(sum[:])
}

func generateDeployToken() (raw, prefix, hash string, err error) {
	b := make([]byte, 32)
	if _, err = rand.Read(b); err != nil {
		return "", "", "", err
	}
	raw = TokenPrefix + base64URLEncode(b)
	prefix = raw[:12]
	hash = hashToken(raw)
	return raw, prefix, hash, nil
}

// CreateTokenInput is the body for POST /console/tokens.
type CreateTokenInput struct {
	Name          string   `json:"name"`
	Tier          string   `json:"tier"`
	Apps          []string `json:"apps"`
	Actions       []string `json:"actions"`
	ExpiresInDays int      `json:"expiresInDays"`
	NoExpiry      bool     `json:"noExpiry"`
}

// CreateToken creates a deployment token, returning the plaintext once.
func (a *App) CreateToken(ctx context.Context, user string, in CreateTokenInput) (string, *Token, *apiError) {
	user = canonicalUser(user)
	if !reTokenName.MatchString(strings.TrimSpace(in.Name)) {
		return "", nil, newAPIError(400, "ND_E_VALIDATION", "令牌名称需为 1–64 个字符", map[string]any{"field": "name"})
	}
	tier := strings.ToLower(strings.TrimSpace(in.Tier))
	if tier == "" {
		tier = tierDeployer
	}
	if tier != tierReader && tier != tierDeployer && tier != tierAdmin {
		return "", nil, newAPIError(400, "ND_E_VALIDATION", "权限档只能是 reader / deployer / admin", map[string]any{"field": "tier"})
	}
	apps := in.Apps
	if len(apps) == 0 {
		apps = []string{"*"}
	}
	if apps[0] == "*" || (len(apps) == 1 && strings.TrimSpace(apps[0]) == "") {
		apps = []string{"*"}
	} else {
		for i := range apps {
			apps[i] = strings.TrimSpace(apps[i])
		}
	}
	days := in.ExpiresInDays
	if days == 0 && !in.NoExpiry {
		days = 90
	}
	if days < 0 || days > 3650 {
		return "", nil, newAPIError(400, "ND_E_VALIDATION", "有效期必须在 0 到 3650 天之间", map[string]any{"field": "expiresInDays"})
	}
	actions, actionErr := normalizeTokenActions(in.Actions)
	if actionErr != nil {
		return "", nil, actionErr
	}
	raw, prefix, hash, err := generateDeployToken()
	if err != nil {
		return "", nil, newAPIError(500, "ND_E_INTERNAL", "生成令牌失败", nil)
	}
	t := &Token{
		ID: newID("tok"), User: user, Name: strings.TrimSpace(in.Name), Tier: tier,
		Scopes: TokenScopes{Applications: apps, Actions: actions}, Prefix: prefix, TokenHash: hash,
		CreatedAt: nowISO(),
	}
	if days > 0 {
		t.ExpiresAt = time.Now().UTC().Add(time.Duration(days) * 24 * time.Hour).Format("2006-01-02T15:04:05.000Z")
	}
	if err := a.insertToken(ctx, t); err != nil {
		return "", nil, newAPIError(500, "ND_E_INTERNAL", "保存令牌失败", nil)
	}
	return raw, t, nil
}

// extractBearer pulls the deploy token from Authorization/X-Deploy-Token.
func extractBearer(r *http.Request) string {
	if r == nil {
		return ""
	}
	if h := strings.TrimSpace(r.Header.Get("Authorization")); h != "" {
		if len(h) > 7 && strings.EqualFold(h[:7], "Bearer ") {
			return strings.TrimSpace(h[7:])
		}
	}
	if h := strings.TrimSpace(r.Header.Get("X-Deploy-Token")); h != "" {
		return h
	}
	return ""
}

// AgentContext is the authenticated agent identity for a request.
type AgentContext struct {
	Token *Token
	User  string
}

func (a *App) authenticateAgent(r *http.Request) (*AgentContext, *apiError) {
	raw := extractBearer(r)
	if raw == "" || !strings.HasPrefix(raw, TokenPrefix) || len(raw) < 20 {
		return nil, newAPIError(401, "ND_E_UNAUTHORIZED", "缺少或无效的部署令牌（Authorization: Bearer ndt_...）", nil)
	}
	t, err := a.getTokenByHash(r.Context(), hashToken(raw))
	if err != nil || t == nil {
		return nil, newAPIError(401, "ND_E_UNAUTHORIZED", "部署令牌无效", nil)
	}
	// constant-time-ish extra check (hash lookup already exact)
	if subtle.ConstantTimeCompare([]byte(t.TokenHash), []byte(hashToken(raw))) != 1 {
		return nil, newAPIError(401, "ND_E_UNAUTHORIZED", "部署令牌无效", nil)
	}
	if t.RevokedAt != "" {
		return nil, newAPIError(401, "ND_E_UNAUTHORIZED", "部署令牌已撤销", nil)
	}
	if t.Expired {
		return nil, newAPIError(401, "ND_E_UNAUTHORIZED", "部署令牌已过期", nil)
	}
	if !a.allowRate(t.ID) {
		return nil, newAPIError(429, "ND_E_RATE_LIMIT", "请求过于频繁，请稍后再试", nil)
	}
	a.touchToken(r.Context(), t.ID)
	return &AgentContext{Token: t, User: canonicalUser(t.User)}, nil
}

func (a *App) allowRate(tokenID string) bool {
	now := time.Now()
	cutoff := now.Add(-time.Minute)
	a.rlMu.Lock()
	defer a.rlMu.Unlock()
	list := a.rl[tokenID]
	kept := list[:0]
	for _, t := range list {
		if t.After(cutoff) {
			kept = append(kept, t)
		}
	}
	if len(kept) >= 240 {
		a.rl[tokenID] = kept
		return false
	}
	kept = append(kept, now)
	a.rl[tokenID] = kept
	return true
}

func (a *App) tokenAllowsApp(t *Token, appID string) bool {
	if t == nil {
		return false
	}
	for _, s := range t.Scopes.Applications {
		if s == "*" || s == appID {
			return true
		}
		// Allow binding by app name as well as appId.
		if m, err := a.getApp(context.Background(), appID); err == nil && m != nil && s == m.Name {
			return true
		}
	}
	return false
}

// requireTier enforces the token's permission tier against a minimum tier.
func (a *App) requireTier(ac *AgentContext, min string) *apiError {
	rank := map[string]int{tierReader: 1, tierDeployer: 2, tierAdmin: 3}
	if rank[ac.Token.Tier] < rank[min] {
		return newAPIError(403, "ND_E_FORBIDDEN", "当前部署令牌的权限档不足（需要 "+min+"）", map[string]any{"tier": ac.Token.Tier, "required": min})
	}
	return nil
}

// consoleUser resolves the logged-in console user from the plugin proxy header.
func canonicalUser(u string) string {
	u = strings.TrimSpace(u)
	if u == "" || strings.EqualFold(u, "local") {
		return "admin"
	}
	return u
}

func consoleUser(r *http.Request) string {
	return canonicalUser(r.Header.Get("X-Nebula-User-Id"))
}

/* ---------------- risk classification ---------------- */

const (
	RiskAuto    = "auto"
	RiskConfirm = "confirm"
	RiskNever   = "never"
)

// riskTable maps action/tool names to their risk level (contract §4.2).
var riskTable = map[string]string{
	"list_apps":        RiskAuto,
	"resolve_app":      RiskAuto,
	"deploy":           RiskAuto,
	"rollback":         RiskAuto,
	"app_status":       RiskAuto,
	"app_logs":         RiskAuto,
	"confirm_status":   RiskAuto,
	"check_domain":     RiskAuto,
	"list_deployments": RiskAuto,
	"db_overview":      RiskAuto,
	"db_query":         RiskAuto,
	"db_backup":        RiskAuto,
	"db_list_backups":  RiskAuto,
	"recover":          RiskConfirm,
	"bind_domain":      RiskConfirm,
	"unbind_domain":    RiskConfirm,
	"db_restore":       RiskConfirm,
	"delete_app":       RiskConfirm,
	"db_delete":        RiskConfirm,
	"set_quota":        RiskConfirm,
	// never exposed to agents
	"exec":        RiskNever,
	"shell":       RiskNever,
	"ssh":         RiskNever,
	"db_write":    RiskNever,
	"read_secret": RiskNever,
}

func actionRisk(action string) string {
	if r, ok := riskTable[action]; ok {
		return r
	}
	return RiskNever
}

// requiresSecond reports whether an action needs the two-step confirmation.
func requiresSecond(action string) bool {
	switch action {
	case "recover", "delete_app", "db_delete", "db_restore":
		return true
	}
	return false
}

// isNeverAllowed guards Agent API entry points for explicitly forbidden actions.
func isNeverAllowed(action string) bool { return actionRisk(action) == RiskNever }

/* ---------------- confirmation creation ---------------- */

// createPendingConfirmation stores a pending confirmation and returns it.
func (a *App) createPendingConfirmation(ctx context.Context, c *Confirmation) (*Confirmation, *apiError) {
	if existing := a.findPendingConfirmation(ctx, c.Action, c.AppID, c.DBID); existing != nil {
		// Reuse a pending confirmation for the same action+topic only if same payload.
		if marshalJSON(existing.Payload) == marshalJSON(c.Payload) {
			return existing, nil
		}
	}
	settings, _ := a.loadSettings(ctx)
	ttlMin := 30
	if settings != nil && settings.ConfirmTTLMinutes > 0 {
		ttlMin = settings.ConfirmTTLMinutes
	}
	if ttl := envInt("NEBULA_DEPLOY_CONFIRM_TTL_MIN", 0); ttl > 0 {
		ttlMin = ttl
	}
	c.ID = newID("cfm")
	c.User = "admin"
	c.Status = "pending"
	c.Risk = RiskConfirm
	c.RequiresSecond = requiresSecond(c.Action)
	c.CreatedAt = nowISO()
	c.ExpiresAt = time.Now().UTC().Add(time.Duration(ttlMin) * time.Minute).Format("2006-01-02T15:04:05.000Z")
	c.ConfirmURL = "/?view=plugin-panel:nebula-deploy:nebula-deploy&confirm=" + c.ID
	if err := a.insertConfirmation(ctx, c); err != nil {
		return nil, newAPIError(500, "ND_E_INTERNAL", "创建待确认请求失败", nil)
	}
	a.event("deploy.confirm.pending", map[string]any{
		"id": c.ID, "action": c.Action, "title": c.Title, "summary": c.Summary, "confirmUrl": c.ConfirmURL,
		"appId": c.AppID, "requiresSecond": c.RequiresSecond, "expiresAt": c.ExpiresAt,
	})
	a.emitConfirmation(ctx, c, "pending", "待确认："+c.Title)
	return c, nil
}

// confirmationForAgent returns the agent-facing view of a confirmation.
func confirmationAgentView(c *Confirmation) map[string]any {
	if c == nil {
		return nil
	}
	return map[string]any{
		"id": c.ID, "status": c.Status, "action": c.Action, "title": c.Title, "summary": c.Summary,
		"confirmUrl": c.ConfirmURL, "requiresSecond": c.RequiresSecond,
		"result": c.Result, "errorCode": c.ErrorCode, "errorDetail": c.ErrorDetail,
		"createdAt": c.CreatedAt, "expiresAt": c.ExpiresAt, "decidedAt": c.DecidedAt,
	}
}

// pendingConfirmationResponse is the response returned for confirm-risk tools.
func pendingConfirmationResponse(c *Confirmation) map[string]any {
	return map[string]any{
		"status":       "pending",
		"ok":           false,
		"pending":      true,
		"confirmation": confirmationAgentView(c),
		"message":      "此操作需要小白（管理员）在 NEBULA Console 中确认后才会执行：" + c.Title,
	}
}

var errNotOwner = errors.New("only the bound user can confirm")
