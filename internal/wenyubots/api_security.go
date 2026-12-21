package wenyubots

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"regexp"
	"strings"
)

const securityPolicyKVKey = "wenyu.security"

// securityPolicy is the kv["wenyu.security"] document.
type securityPolicy struct {
	DefaultMode     string   `json:"defaultMode"`
	EgressAllowlist []string `json:"egressAllowlist"`
	HostExecEnabled bool     `json:"hostExecEnabled"`
}

func defaultSecurityPolicy() securityPolicy {
	return securityPolicy{
		DefaultMode: "safe",
		EgressAllowlist: []string{
			"github.com",
			"api.github.com",
			"api.anthropic.com",
			"api.openai.com",
			"registry.npmjs.org",
		},
		HostExecEnabled: false,
	}
}

// loadSecurityPolicy reads kv["wenyu.security"], filling defaults for missing
// or invalid fields.
func (a *App) loadSecurityPolicy(ctx context.Context) securityPolicy {
	out := defaultSecurityPolicy()
	if a == nil || a.db == nil {
		return out
	}
	var raw string
	if err := w5QueryRowScan(ctx, a.db, []any{&raw}, `SELECT value FROM kv WHERE key=?`, securityPolicyKVKey); err != nil || strings.TrimSpace(raw) == "" {
		return out
	}
	var stored struct {
		DefaultMode     string    `json:"defaultMode"`
		EgressAllowlist *[]string `json:"egressAllowlist"`
		HostExecEnabled *bool     `json:"hostExecEnabled"`
	}
	if err := json.Unmarshal([]byte(raw), &stored); err != nil {
		return out
	}
	switch strings.ToLower(strings.TrimSpace(stored.DefaultMode)) {
	case "safe":
		out.DefaultMode = "safe"
	case "yolo":
		out.DefaultMode = "yolo"
	}
	if stored.EgressAllowlist != nil {
		clean := make([]string, 0, len(*stored.EgressAllowlist))
		seen := map[string]bool{}
		for _, e := range *stored.EgressAllowlist {
			e = strings.ToLower(strings.TrimSpace(e))
			if e == "" || seen[e] {
				continue
			}
			seen[e] = true
			clean = append(clean, e)
		}
		out.EgressAllowlist = clean
	}
	if stored.HostExecEnabled != nil {
		out.HostExecEnabled = *stored.HostExecEnabled
	}
	if out.EgressAllowlist == nil {
		out.EgressAllowlist = []string{}
	}
	return out
}

func (a *App) saveSecurityPolicy(ctx context.Context, pol securityPolicy) error {
	if a == nil || a.db == nil {
		return errors.New("数据库不可用")
	}
	if pol.EgressAllowlist == nil {
		pol.EgressAllowlist = []string{}
	}
	b, err := json.Marshal(pol)
	if err != nil {
		return err
	}
	_, err = a.db.ExecContext(ctx,
		`INSERT INTO kv(key,value,updated_at) VALUES(?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at`,
		securityPolicyKVKey, string(b), nowISO())
	return err
}

var egressEntryRe = regexp.MustCompile(`^(\*\.)?[a-z0-9]([a-z0-9.-]*[a-z0-9])?$`)

func w5ValidateEgressEntry(e string) bool {
	if e == "*" {
		return true
	}
	if len(e) == 0 || len(e) > 253 {
		return false
	}
	if strings.Contains(e, "://") || strings.ContainsAny(e, " \t/\\?#@") {
		return false
	}
	// Allow plain IPv4/IPv6 literals in addition to hostnames.
	if ip := parseLiteralIP(e); ip {
		return true
	}
	return egressEntryRe.MatchString(e)
}

func parseLiteralIP(s string) bool {
	// Simple literal check without importing net in this file's API path:
	// digits, dots, colons and hex digits, with at least one dot or colon.
	if !strings.ContainsAny(s, ".:") {
		return false
	}
	for _, r := range s {
		if !(r >= '0' && r <= '9') && !(r >= 'a' && r <= 'f') && r != '.' && r != ':' {
			return false
		}
	}
	return true
}

func (a *App) handleGetSecurityPolicy(w http.ResponseWriter, r *http.Request) {
	pol := a.loadSecurityPolicy(r.Context())
	writeJSON(w, http.StatusOK, map[string]any{"policy": pol})
}

func (a *App) handlePutSecurityPolicy(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	cur := a.loadSecurityPolicy(ctx)
	var body struct {
		DefaultMode     *string   `json:"defaultMode"`
		EgressAllowlist *[]string `json:"egressAllowlist"`
		HostExecEnabled *bool     `json:"hostExecEnabled"`
	}
	if err := w5DecodeBody(r, 256*1024, &body); err != nil {
		w5WriteBodyErr(w, err)
		return
	}
	next := cur
	if body.DefaultMode != nil {
		v := strings.ToLower(strings.TrimSpace(*body.DefaultMode))
		switch v {
		case "safe", "yolo":
			next.DefaultMode = v
		default:
			writeErr(w, http.StatusBadRequest, "defaultMode 仅支持 safe / yolo")
			return
		}
	}
	if body.EgressAllowlist != nil {
		if len(*body.EgressAllowlist) > 200 {
			writeErr(w, http.StatusBadRequest, "出口白名单条目过多（上限 200）")
			return
		}
		clean := make([]string, 0, len(*body.EgressAllowlist))
		seen := map[string]bool{}
		for _, raw := range *body.EgressAllowlist {
			e := strings.ToLower(strings.TrimSpace(raw))
			if e == "" {
				continue
			}
			if !w5ValidateEgressEntry(e) {
				writeErr(w, http.StatusBadRequest, "出口白名单格式无效："+w5ClipRunes(raw, 60))
				return
			}
			if seen[e] {
				continue
			}
			seen[e] = true
			clean = append(clean, e)
		}
		next.EgressAllowlist = clean
	}
	if body.HostExecEnabled != nil {
		next.HostExecEnabled = *body.HostExecEnabled
	}
	if err := a.saveSecurityPolicy(ctx, next); err != nil {
		writeErr(w, http.StatusInternalServerError, "保存安全策略失败")
		return
	}
	changed := next.DefaultMode != cur.DefaultMode || next.HostExecEnabled != cur.HostExecEnabled || strings.Join(next.EgressAllowlist, ",") != strings.Join(cur.EgressAllowlist, ",")
	if changed {
		a.audit("bots-policy", "修改安全策略", "", "", map[string]any{
			"action": "policy.update", "policyKey": securityPolicyKVKey,
			"from": map[string]any{"defaultMode": cur.DefaultMode, "egressAllowlist": cur.EgressAllowlist, "hostExecEnabled": cur.HostExecEnabled},
			"to":   map[string]any{"defaultMode": next.DefaultMode, "egressAllowlist": next.EgressAllowlist, "hostExecEnabled": next.HostExecEnabled},
		})
	}
	writeJSON(w, http.StatusOK, map[string]any{"policy": next})
}

/* ---------------- POST /policy/check ---------------- */

func (a *App) handlePolicyCheck(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	var body struct {
		Argv        []string `json:"argv"`
		BotID       string   `json:"botId"`
		HostID      string   `json:"hostId"`
		WorkspaceID string   `json:"workspaceId"`
		DispatchID  string   `json:"dispatchId"`
		Kind        string   `json:"kind"`
		Path        string   `json:"path"`
		URL         string   `json:"url"`
		Tool        string   `json:"tool"`
		DryRun      bool     `json:"dryRun"`
		Action      *Action  `json:"action"`
	}
	if err := w5DecodeBody(r, 256*1024, &body); err != nil {
		w5WriteBodyErr(w, err)
		return
	}
	act := Action{}
	if body.Action != nil {
		act = *body.Action
	}
	if body.Kind != "" {
		act.Kind = body.Kind
	}
	if len(body.Argv) > 0 || (body.Action == nil) {
		if body.Action == nil || len(body.Argv) > 0 {
			act.Argv = body.Argv
		}
	}
	if body.Path != "" {
		act.Path = body.Path
	}
	if body.URL != "" {
		act.URL = body.URL
	}
	if body.Tool != "" {
		act.Tool = body.Tool
	}
	if body.HostID != "" {
		act.HostID = body.HostID
	}
	if body.BotID != "" {
		act.BotID = body.BotID
	}
	if strings.TrimSpace(act.Kind) == "" {
		act.Kind = "local_exec"
	}
	ref := DispatchRef{
		ID:          strings.TrimSpace(body.DispatchID),
		BotID:       strings.TrimSpace(body.BotID),
		HostID:      strings.TrimSpace(body.HostID),
		WorkspaceID: strings.TrimSpace(body.WorkspaceID),
	}
	if ref.ID != "" {
		ds := a.w5LookupDispatchScope(ctx, ref.ID)
		if ref.BotID == "" {
			ref.BotID = ds.BotID
		}
		if ref.HostID == "" {
			ref.HostID = ds.HostID
		}
		if ref.WorkspaceID == "" {
			ref.WorkspaceID = ds.WorkspaceID
		}
		ref.ChatID = ds.ChatID
		ref.RunID = ds.RunID
		ref.TaskID = ds.TaskID
	}
	if act.BotID == "" {
		act.BotID = ref.BotID
	}
	if act.HostID == "" {
		act.HostID = ref.HostID
	}
	pe := a.ensurePolicy()
	dec, err := pe.check(ctx, &ref, act, body.DryRun)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "策略检查失败："+err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"decision": dec})
}

/* ---------------- POST /worker/check ---------------- */

// handleWorkerCheck authenticates the worker token and delegates to workerCheck.
func (a *App) handleWorkerCheck(w http.ResponseWriter, r *http.Request) {
	dispatchID, ok := a.authWorker(r)
	if !ok {
		writeErr(w, http.StatusUnauthorized, "worker 令牌无效")
		return
	}
	a.workerCheck(w, r, dispatchID)
}

// workerCheck evaluates a worker's proposed action on behalf of dispatchID and
// returns {decision:{effect,risk,needId,reason,ruleId}}. Permission needs are
// created when the effect is "ask".
func (a *App) workerCheck(w http.ResponseWriter, r *http.Request, dispatchID string) {
	ctx := r.Context()
	var body struct {
		Argv       []string `json:"argv"`
		Kind       string   `json:"kind"`
		Risk       string   `json:"risk"`
		Path       string   `json:"path"`
		URL        string   `json:"url"`
		Tool       string   `json:"tool"`
		DispatchID string   `json:"dispatchId"`
		Action     *Action  `json:"action"`
		DryRun     bool     `json:"dryRun"`
	}
	if err := w5DecodeBody(r, 256*1024, &body); err != nil {
		w5WriteBodyErr(w, err)
		return
	}
	if body.DispatchID != "" && body.DispatchID != dispatchID {
		writeErr(w, http.StatusForbidden, "令牌与任务不匹配")
		return
	}
	act := Action{}
	if body.Action != nil {
		act = *body.Action
	}
	if body.Kind != "" {
		act.Kind = body.Kind
	}
	if body.Action == nil || len(body.Argv) > 0 {
		act.Argv = body.Argv
	}
	if body.Path != "" {
		act.Path = body.Path
	}
	if body.URL != "" {
		act.URL = body.URL
	}
	if body.Tool != "" {
		act.Tool = body.Tool
	}
	if strings.TrimSpace(act.Kind) == "" {
		act.Kind = "local_exec"
	}
	ds := a.w5LookupDispatchScope(ctx, dispatchID)
	ref := DispatchRef{
		ID:          dispatchID,
		BotID:       ds.BotID,
		ChatID:      ds.ChatID,
		RunID:       ds.RunID,
		TaskID:      ds.TaskID,
		WorkspaceID: ds.WorkspaceID,
		HostID:      ds.HostID,
	}
	if act.Kind == "ssh_exec" {
		if ds.HostID != "" {
			act.HostID = ds.HostID
		}
	}
	act.BotID = ref.BotID
	pe := a.ensurePolicy()
	dec, err := pe.check(ctx, &ref, act, body.DryRun)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "策略检查失败："+err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"decision": dec})
}

/* ---------------- route registration ---------------- */

// ownerOnly rejects requests that carry a worker capability token. Worker
// tokens are scoped to /worker/* and must never manage secrets, approvals,
// security policy or webhooks (defense in depth when host auth is disabled).
func ownerOnly(h http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if strings.TrimSpace(r.Header.Get(WorkerTokenHeader)) != "" {
			writeErr(w, http.StatusForbidden, "worker 令牌无权访问该接口")
			return
		}
		h(w, r)
	}
}

// registerSecurity wires secrets, approvals, security policy, policy check,
// worker check and webhook routes. Called by W01's routes() after
// registerNeeds.
func (a *App) registerSecurity(mux *http.ServeMux) {
	// Secrets
	mux.HandleFunc("GET /secrets", ownerOnly(a.handleListSecrets))
	mux.HandleFunc("POST /secrets", ownerOnly(a.handleCreateSecret))
	mux.HandleFunc("PATCH /secrets/{id}", ownerOnly(a.handlePatchSecret))
	mux.HandleFunc("DELETE /secrets/{id}", ownerOnly(a.handleDeleteSecret))

	// Approval rules
	mux.HandleFunc("GET /approvals/rules", ownerOnly(a.handleListApprovalRules))
	mux.HandleFunc("DELETE /approvals/rules/{id}", ownerOnly(a.handleRevokeApprovalRule))
	mux.HandleFunc("POST /approvals/rules/{id}/revoke", ownerOnly(a.handleRevokeApprovalRule))

	// Security policy + policy debug check
	mux.HandleFunc("GET /security/policy", ownerOnly(a.handleGetSecurityPolicy))
	mux.HandleFunc("PUT /security/policy", ownerOnly(a.handlePutSecurityPolicy))
	mux.HandleFunc("POST /policy/check", ownerOnly(a.handlePolicyCheck))

	// Worker policy check (authenticated by worker token inside the handler)
	mux.HandleFunc("POST /worker/check", a.handleWorkerCheck)

	// Webhooks
	mux.HandleFunc("GET /webhooks", ownerOnly(a.handleListWebhooks))
	mux.HandleFunc("POST /webhooks", ownerOnly(a.handleCreateWebhook))
	mux.HandleFunc("DELETE /webhooks/{id}", ownerOnly(a.handleDeleteWebhook))
	mux.HandleFunc("POST /webhooks/{id}/trigger", ownerOnly(a.handleTriggerWebhook))
}
