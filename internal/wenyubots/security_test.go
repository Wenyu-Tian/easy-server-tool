package wenyubots

import (
	"bytes"
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/nebula-console/nebula/internal/plugins/builtin"
	"github.com/nebula-console/nebula/internal/store"
)

type w5Audit struct {
	Typ, Message, HostID, HostName string
	Meta                           map[string]any
}

type w5TestDB struct{ st *store.Store }

func (d *w5TestDB) ExecContext(ctx context.Context, q string, args ...any) (sql.Result, error) {
	return d.st.DB.ExecContext(ctx, q, args...)
}

func (d *w5TestDB) QueryContext(ctx context.Context, q string, args ...any) (*sql.Rows, error) {
	return d.st.DB.QueryContext(ctx, q, args...)
}

func (d *w5TestDB) BeginTx(ctx context.Context, opts *sql.TxOptions) (*sql.Tx, error) {
	return d.st.DB.BeginTx(ctx, opts)
}

func (d *w5TestDB) Generation() uint64 { return 0 }

type w5TestEnv struct {
	t      *testing.T
	app    *App
	st     *store.Store
	ts     *httptest.Server
	mu     sync.Mutex
	audits []w5Audit
	client *http.Client
}

func newW5TestEnv(t *testing.T) *w5TestEnv {
	t.Helper()
	t.Setenv("CONSOLE_ENCRYPTION_KEY", "00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff")
	st, err := store.Open(t.TempDir())
	if err != nil {
		t.Fatalf("store.Open: %v", err)
	}
	env := &w5TestEnv{t: t, st: st}
	dbh := &w5TestDB{st: st}
	deps := builtin.Deps{
		Audit: func(typ, message, hostID, hostName string, meta map[string]any) {
			env.mu.Lock()
			env.audits = append(env.audits, w5Audit{Typ: typ, Message: message, HostID: hostID, HostName: hostName, Meta: meta})
			env.mu.Unlock()
		},
		DataDir: t.TempDir(),
		Version: "test-w05",
		DB:      dbh,
		BaseURL: "http://127.0.0.1:0",
	}
	app := NewApp(deps)
	env.app = app
	if err := app.Start(context.Background()); err != nil {
		_ = st.Close()
		t.Fatalf("app.Start: %v", err)
	}
	env.ts = httptest.NewServer(app)
	env.client = env.ts.Client()
	t.Cleanup(func() {
		env.ts.Close()
		_ = app.Stop(context.Background())
		_ = st.Close()
	})
	return env
}

func (e *w5TestEnv) do(method, path string, body any) (int, map[string]any) {
	e.t.Helper()
	status, out, _ := e.doRaw(method, path, body, nil)
	return status, out
}

func (e *w5TestEnv) doRaw(method, path string, body any, headers map[string]string) (int, map[string]any, []byte) {
	e.t.Helper()
	var rd io.Reader
	switch v := body.(type) {
	case nil:
	case string:
		rd = strings.NewReader(v)
	case []byte:
		rd = bytes.NewReader(v)
	default:
		raw, err := json.Marshal(v)
		if err != nil {
			e.t.Fatalf("marshal body: %v", err)
		}
		rd = bytes.NewReader(raw)
	}
	req, err := http.NewRequest(method, e.ts.URL+path, rd)
	if err != nil {
		e.t.Fatalf("new request: %v", err)
	}
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	for k, v := range headers {
		req.Header.Set(k, v)
	}
	resp, err := e.client.Do(req)
	if err != nil {
		e.t.Fatalf("%s %s: %v", method, path, err)
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(resp.Body)
	out := map[string]any{}
	if len(bytes.TrimSpace(raw)) > 0 {
		_ = json.Unmarshal(raw, &out)
	}
	return resp.StatusCode, out, raw
}

func (e *w5TestEnv) createBot(name, agent string) string {
	e.t.Helper()
	status, body := e.do("POST", "/bots", map[string]any{"name": name, "agent": agent})
	if status != http.StatusCreated {
		e.t.Fatalf("create bot %q status=%d body=%v", name, status, body)
	}
	bot, _ := body["bot"].(map[string]any)
	id, _ := bot["id"].(string)
	if id == "" {
		e.t.Fatalf("bot id missing: %v", body)
	}
	return id
}

func (e *w5TestEnv) homeChat(botID string) string {
	e.t.Helper()
	var chatID string
	if err := e.st.DB.QueryRow(`SELECT id FROM wy_chats WHERE bot_id=? AND is_home=1 LIMIT 1`, botID).Scan(&chatID); err != nil {
		e.t.Fatalf("home chat: %v", err)
	}
	return chatID
}

func (e *w5TestEnv) auditCount(typ string) int {
	e.mu.Lock()
	defer e.mu.Unlock()
	n := 0
	for _, a := range e.audits {
		if a.Typ == typ {
			n++
		}
	}
	return n
}

func w5Str(m map[string]any, k string) string {
	v, _ := m[k].(string)
	return v
}

func w5Obj(m map[string]any, k string) map[string]any {
	v, _ := m[k].(map[string]any)
	return v
}

func w5InsertDispatch(t *testing.T, st *store.Store, dispatchID, token, botID, chatID, wsID string) {
	t.Helper()
	now := nowISO()
	if _, err := st.DB.Exec(`INSERT INTO wy_runs(id, chat_id, bot_id, objective, status, plan_json, result_md, max_workers, budget_json, error, rev, created_at)
		VALUES(?,?,?,?,'running','{}','',4,'{}','',1,?)`, "run_"+dispatchID, chatID, botID, "test", now); err != nil {
		t.Fatalf("insert run: %v", err)
	}
	if _, err := st.DB.Exec(`INSERT INTO wy_tasks(id, run_id, parent_id, title, spec, role, deps_json, on_dep_fail, verify_json, acceptance, timeout_ms, status, cancel_requested, attempt, max_attempts, result_summary, error_code, error_msg, retry_at, updated_at)
		VALUES(?,?,?,'t','spec','','[]','','','',1000,'dispatched',0,1,3,'','','','',?)`, "task_"+dispatchID, "run_"+dispatchID, "", now); err != nil {
		t.Fatalf("insert task: %v", err)
	}
	sum := sha256.Sum256([]byte(token))
	hash := hex.EncodeToString(sum[:])
	exp := w5TimeISO(time.Now().UTC().Add(time.Hour))
	if _, err := st.DB.Exec(`INSERT INTO wy_dispatches(id, run_id, task_id, attempt, status, runtime, agent, model, workspace_id, spec, token_hash, token_expires_at, queued_at, started_at)
		VALUES(?,?,?,1,'running','','shell','',?,'',?,?,?,?)`, dispatchID, "run_"+dispatchID, "task_"+dispatchID, wsID, hash, exp, now, now); err != nil {
		t.Fatalf("insert dispatch: %v", err)
	}
}

/* ---------------- secrets ---------------- */

func TestSecretsCryptoAndAPI(t *testing.T) {
	e := newW5TestEnv(t)
	botID := e.createBot("凭据bot", "shell")
	secret := "sk-ant-secret-value-1234"

	status, body := e.do("POST", "/secrets", map[string]any{
		"botId": botID, "name": "ANTHROPIC_API_KEY", "provider": "anthropic", "value": secret,
	})
	if status != http.StatusCreated {
		t.Fatalf("POST /secrets = %d %v", status, body)
	}
	view := w5Obj(body, "secret")
	if view == nil || w5Str(view, "id") == "" || w5Str(view, "hint") != "…1234" || view["hasValue"] != true {
		t.Fatalf("secret view wrong: %v", body)
	}
	if _, ok := view["ciphertext"]; ok {
		t.Fatalf("view leaked ciphertext field")
	}
	rawJSON, _ := json.Marshal(body)
	if strings.Contains(string(rawJSON), secret) || strings.Contains(string(rawJSON), "enc:v1:") {
		t.Fatalf("secret response leaked data: %s", rawJSON)
	}
	secID := w5Str(view, "id")

	// Direct DB check: ciphertext is enc:v1 and contains no plaintext.
	var ct string
	if err := e.st.DB.QueryRow(`SELECT ciphertext FROM wy_secrets WHERE id=?`, secID).Scan(&ct); err != nil {
		t.Fatalf("select ciphertext: %v", err)
	}
	if !strings.HasPrefix(ct, "enc:v1:") || strings.Contains(ct, secret) {
		t.Fatalf("ciphertext not encrypted properly: %q", ct)
	}

	// Duplicate name → 409.
	status, body = e.do("POST", "/secrets", map[string]any{"botId": botID, "name": "ANTHROPIC_API_KEY", "value": "other-value-9999"})
	if status != http.StatusConflict || w5Str(body, "error") != "同名凭据已存在" {
		t.Fatalf("duplicate = %d %v", status, body)
	}
	// Validation.
	if status, _ := e.do("POST", "/secrets", map[string]any{"name": "lower", "value": "x"}); status != http.StatusBadRequest {
		t.Errorf("invalid name status = %d", status)
	}
	if status, _ := e.do("POST", "/secrets", map[string]any{"name": "EMPTY_VALUE", "value": ""}); status != http.StatusBadRequest {
		t.Errorf("empty value status = %d", status)
	}
	if status, _ := e.do("POST", "/secrets", map[string]any{"name": "TOO_BIG", "value": strings.Repeat("a", secretValueMaxBytes+1)}); status != http.StatusBadRequest {
		t.Errorf("oversize value status = %d", status)
	}

	// GET list never includes plaintext/ciphertext.
	status, body = e.do("GET", "/secrets?botId="+botID, nil)
	if status != http.StatusOK {
		t.Fatalf("GET /secrets = %d %v", status, body)
	}
	rawJSON, _ = json.Marshal(body)
	if strings.Contains(string(rawJSON), secret) || strings.Contains(string(rawJSON), "enc:v1:") {
		t.Fatalf("list leaked secret data: %s", rawJSON)
	}

	// PATCH keepSecret keeps the old ciphertext.
	status, body = e.do("PATCH", "/secrets/"+secID, map[string]any{"value": "", "keepSecret": true})
	if status != http.StatusOK || w5Str(w5Obj(body, "secret"), "hint") != "…1234" {
		t.Fatalf("PATCH keepSecret = %d %v", status, body)
	}
	var ctAfterKeep string
	_ = e.st.DB.QueryRow(`SELECT ciphertext FROM wy_secrets WHERE id=?`, secID).Scan(&ctAfterKeep)
	if ctAfterKeep != ct {
		t.Fatalf("keepSecret changed ciphertext")
	}

	// PATCH new value re-encrypts, updates hint and fingerprint.
	status, body = e.do("PATCH", "/secrets/"+secID, map[string]any{"value": "new-value-5678"})
	if status != http.StatusOK || w5Str(w5Obj(body, "secret"), "hint") != "…5678" {
		t.Fatalf("PATCH new value = %d %v", status, body)
	}
	var ct2, fp string
	_ = e.st.DB.QueryRow(`SELECT ciphertext, fingerprint FROM wy_secrets WHERE id=?`, secID).Scan(&ct2, &fp)
	if ct2 == ct || fp != w5SecretFingerprint("new-value-5678") {
		t.Fatalf("PATCH did not re-encrypt: ct changed=%v fp=%s", ct2 != ct, fp)
	}
	// Empty value without keepSecret is rejected.
	if status, _ := e.do("PATCH", "/secrets/"+secID, map[string]any{"value": ""}); status != http.StatusBadRequest {
		t.Errorf("empty PATCH status = %d", status)
	}

	// SecretBox.Values decrypts and registers; literal replacement works.
	vals, err := e.app.secrets.Values(context.Background(), botID, []string{"ANTHROPIC_API_KEY"})
	if err != nil || vals["ANTHROPIC_API_KEY"] != "new-value-5678" {
		t.Fatalf("Values = %v err=%v", vals, err)
	}
	if got := e.app.redactText("leaked new-value-5678 here"); strings.Contains(got, "new-value-5678") {
		t.Fatalf("redactText did not replace literal: %q", got)
	}
	var lastUsed string
	_ = e.st.DB.QueryRow(`SELECT last_used_at FROM wy_secrets WHERE id=?`, secID).Scan(&lastUsed)
	if lastUsed == "" {
		t.Errorf("last_used_at not updated")
	}

	// Audit events contain no secret material.
	e.mu.Lock()
	for _, a := range e.audits {
		if a.Typ != "bots-secret" {
			continue
		}
		blob, _ := json.Marshal(a)
		if strings.Contains(string(blob), "new-value-5678") || strings.Contains(string(blob), "secret-value-1234") {
			t.Errorf("audit leaked secret value: %s", blob)
		}
	}
	e.mu.Unlock()
	if e.auditCount("bots-secret") < 3 {
		t.Errorf("expected bots-secret audits, got %d", e.auditCount("bots-secret"))
	}

	// DELETE requires confirm:true.
	status, body = e.do("DELETE", "/secrets/"+secID, map[string]any{})
	if status != http.StatusBadRequest || w5Str(body, "error") != "删除凭据需确认" {
		t.Fatalf("DELETE without confirm = %d %v", status, body)
	}
	status, body = e.do("DELETE", "/secrets/"+secID, map[string]any{"confirm": true})
	if status != http.StatusOK || body["ok"] != true {
		t.Fatalf("DELETE = %d %v", status, body)
	}
	status, body = e.do("GET", "/secrets", nil)
	if status != http.StatusOK {
		t.Fatalf("GET after delete = %d", status)
	}
	if arr, _ := body["secrets"].([]any); len(arr) != 0 {
		t.Fatalf("secrets not deleted: %v", body)
	}
}

/* ---------------- policy / approvals ---------------- */

func TestPolicyCheckNeedsAndRulesFlow(t *testing.T) {
	e := newW5TestEnv(t)
	botID := e.createBot("审批bot", "shell")
	otherBot := e.createBot("另一个bot", "shell")

	// Deny short-circuits without creating a need.
	status, body := e.do("POST", "/policy/check", map[string]any{"argv": []string{"rm", "-rf", "/"}, "botId": botID})
	if status != http.StatusOK {
		t.Fatalf("policy check deny = %d %v", status, body)
	}
	dec := w5Obj(body, "decision")
	if w5Str(dec, "effect") != "deny" || !strings.HasPrefix(w5Str(dec, "reason"), "高危命令已拒绝：") {
		t.Fatalf("deny decision = %v", dec)
	}
	if n, _ := w5Count(context.Background(), e.app.db, `SELECT COUNT(*) FROM wy_needs WHERE kind='permission'`); n != 0 {
		t.Fatalf("deny created %d needs", n)
	}

	// Ask creates a permission need; dryRun does not.
	status, body = e.do("POST", "/policy/check", map[string]any{"argv": []string{"git", "push", "origin", "main"}, "botId": botID, "dryRun": true})
	if status != http.StatusOK {
		t.Fatalf("dryRun = %d %v", status, body)
	}
	dec = w5Obj(body, "decision")
	if w5Str(dec, "effect") != "ask" || w5Str(dec, "needId") != "" {
		t.Fatalf("dryRun decision = %v", dec)
	}

	status, body = e.do("POST", "/policy/check", map[string]any{
		"argv": []string{"git", "push", "origin", "main"}, "botId": botID, "dispatchId": "dsp_pol1",
	})
	if status != http.StatusOK {
		t.Fatalf("policy check = %d %v", status, body)
	}
	dec = w5Obj(body, "decision")
	needID := w5Str(dec, "needId")
	if w5Str(dec, "effect") != "ask" || needID == "" || w5Str(dec, "risk") != "medium" {
		t.Fatalf("ask decision = %v", dec)
	}
	// Dedupe: same dispatch + command reuses the pending need.
	_, body = e.do("POST", "/policy/check", map[string]any{
		"argv": []string{"git", "push", "origin", "main"}, "botId": botID, "dispatchId": "dsp_pol1",
	})
	if got := w5Str(w5Obj(body, "decision"), "needId"); got != needID {
		t.Fatalf("dedupe needId = %q, want %q", got, needID)
	}
	// Inspect the persisted need.
	var title, bodyText, opts, prio, risk, argvJSON, dedupe string
	if err := e.st.DB.QueryRow(`SELECT title, body, options_json, priority, risk, argv_json, dedupe_key FROM wy_needs WHERE id=?`, needID).
		Scan(&title, &bodyText, &opts, &prio, &risk, &argvJSON, &dedupe); err != nil {
		t.Fatalf("need row: %v", err)
	}
	if !strings.HasPrefix(title, "请求执行：") || bodyText != "git push origin main" || prio != "normal" || risk != "medium" ||
		!strings.Contains(opts, `"allow"`) || !strings.Contains(opts, `"deny"`) || argvJSON != `["git","push","origin","main"]` || dedupe == "" {
		t.Fatalf("need row wrong: title=%q body=%q opts=%s prio=%s risk=%s argv=%s dedupe=%s", title, bodyText, opts, prio, risk, argvJSON, dedupe)
	}

	// Answer with remember → rule created.
	status, body = e.do("POST", "/needs/"+needID+"/answer", map[string]any{"choice": "allow", "remember": map[string]any{"scope": "bot"}})
	if status != http.StatusOK || body["applied"] != true {
		t.Fatalf("answer allow = %d %v", status, body)
	}
	rule := w5Obj(body, "rule")
	ruleID := w5Str(rule, "id")
	if ruleID == "" || rule["uses"] != float64(0) {
		t.Fatalf("rule missing in answer response: %v", body)
	}
	if w5Str(rule, "botId") != botID || w5Str(rule, "hostId") != "" || w5Str(rule, "workspaceId") != "" {
		t.Fatalf("bot scope rule fields wrong: %v", rule)
	}

	// Same command on same bot → allow via rule (uses increments).
	_, body = e.do("POST", "/policy/check", map[string]any{"argv": []string{"git", "push", "origin", "main"}, "botId": botID})
	dec = w5Obj(body, "decision")
	if w5Str(dec, "effect") != "allow" || w5Str(dec, "ruleId") != ruleID {
		t.Fatalf("rule allow decision = %v (rule %s)", dec, ruleID)
	}
	var uses int
	var lastUsed string
	_ = e.st.DB.QueryRow(`SELECT uses, last_used_at FROM wy_approval_rules WHERE id=?`, ruleID).Scan(&uses, &lastUsed)
	if uses != 1 || lastUsed == "" {
		t.Fatalf("rule uses=%d lastUsed=%q", uses, lastUsed)
	}

	// Different command / different bot → ask.
	_, body = e.do("POST", "/policy/check", map[string]any{"argv": []string{"git", "push", "--force", "origin", "main"}, "botId": botID})
	dec = w5Obj(body, "decision")
	if w5Str(dec, "effect") != "ask" || w5Str(dec, "risk") != "high" {
		t.Fatalf("force push decision = %v", dec)
	}
	highNeedID := w5Str(dec, "needId")
	// high-risk need has priority high.
	if err := e.st.DB.QueryRow(`SELECT priority FROM wy_needs WHERE id=?`, highNeedID).Scan(&prio); err != nil || prio != "high" {
		t.Fatalf("high need priority=%q err=%v", prio, err)
	}
	// Remember on a high-risk command is ignored silently.
	status, body = e.do("POST", "/needs/"+highNeedID+"/answer", map[string]any{"choice": "allow", "remember": map[string]any{"scope": "bot"}})
	if status != http.StatusOK || body["applied"] != true {
		t.Fatalf("high answer = %d %v", status, body)
	}
	if _, ok := body["rule"]; ok {
		t.Fatalf("high-risk remember created a rule: %v", body)
	}
	if n, _ := w5Count(context.Background(), e.app.db, `SELECT COUNT(*) FROM wy_approval_rules`); n != 1 {
		t.Fatalf("rule count after high remember = %d, want 1", n)
	}
	// CreateRuleFromApproval refuses high risk directly.
	if _, err := e.app.ensurePolicy().CreateRuleFromApproval(map[string]any{
		"risk": "high", "argv": []any{"DROP", "TABLE", "users"}, "botId": botID,
	}, botID, "", "", "bot", 0, 0); err == nil || !strings.Contains(err.Error(), "高危命令不支持记住") {
		t.Fatalf("high rule err = %v", err)
	}

	// Other bot asks.
	_, body = e.do("POST", "/policy/check", map[string]any{"argv": []string{"git", "push", "origin", "main"}, "botId": otherBot})
	if got := w5Str(w5Obj(body, "decision"), "effect"); got != "ask" {
		t.Fatalf("other bot effect = %q, want ask", got)
	}

	// Rules list.
	status, body = e.do("GET", "/approvals/rules?botId="+botID, nil)
	if status != http.StatusOK {
		t.Fatalf("GET rules = %d %v", status, body)
	}
	rules, _ := body["rules"].([]any)
	if len(rules) != 1 {
		t.Fatalf("rules = %v", body)
	}
	if pat, _ := rules[0].(map[string]any)["pattern"].([]any); len(pat) != 4 {
		t.Fatalf("rule pattern = %v", rules[0])
	}

	// Revoke via DELETE; rule no longer allows.
	if status, _ := e.do("DELETE", "/approvals/rules/"+ruleID, nil); status != http.StatusOK {
		t.Fatalf("revoke = %d", status)
	}
	_, body = e.do("POST", "/policy/check", map[string]any{"argv": []string{"git", "push", "origin", "main"}, "botId": botID})
	if got := w5Str(w5Obj(body, "decision"), "effect"); got != "ask" {
		t.Fatalf("after revoke effect = %q, want ask", got)
	}
	if e.auditCount("bots-approve") == 0 {
		t.Errorf("no bots-approve audit events")
	}

	// maxUses limit: rule allows once then asks again.
	pe := e.app.ensurePolicy()
	needMap := map[string]any{"risk": "medium", "argv": []any{"npm", "ci"}, "botId": botID}
	rule2, err := pe.CreateRuleFromApproval(needMap, botID, "", "", "bot", 0, 1)
	if err != nil || rule2 == nil {
		t.Fatalf("CreateRuleFromApproval = %v err=%v", rule2, err)
	}
	if rule2.ExpiresAt == "" || rule2.TTLMs != defaultRuleTTLMs {
		t.Fatalf("default ttl wrong: %+v", rule2)
	}
	_, body = e.do("POST", "/policy/check", map[string]any{"argv": []string{"npm", "ci"}, "botId": botID})
	if got := w5Str(w5Obj(body, "decision"), "effect"); got != "allow" {
		t.Fatalf("maxUses first effect = %q", got)
	}
	_, body = e.do("POST", "/policy/check", map[string]any{"argv": []string{"npm", "ci"}, "botId": botID})
	if got := w5Str(w5Obj(body, "decision"), "effect"); got != "ask" {
		t.Fatalf("maxUses exhausted effect = %q, want ask", got)
	}
	// Re-creating the same rule refreshes it (upsert).
	rule3, err := pe.CreateRuleFromApproval(needMap, botID, "", "", "bot", 60000, 2)
	if err != nil || rule3.ID != rule2.ID || rule3.MaxUses != 2 || rule3.Uses != 0 {
		t.Fatalf("rule refresh = %+v err=%v", rule3, err)
	}

	// Deny flow writes reason to dispatch log.
	_, body = e.do("POST", "/policy/check", map[string]any{"argv": []string{"curl", "https://example.com"}, "botId": botID, "dispatchId": "dsp_deny1"})
	denyNeed := w5Str(w5Obj(body, "decision"), "needId")
	status, body = e.do("POST", "/needs/"+denyNeed+"/answer", map[string]any{"choice": "deny", "reason": "不允许外连"})
	if status != http.StatusOK || body["applied"] != true {
		t.Fatalf("deny answer = %d %v", status, body)
	}
	// No dispatch row exists for dsp_deny1; the UPDATE is a harmless no-op.
	if _, ok := body["rule"]; ok && body["rule"] != nil {
		t.Fatalf("deny should not create a rule: %v", body)
	}
}

func TestPolicyOtherActionKinds(t *testing.T) {
	e := newW5TestEnv(t)
	botID := e.createBot("动作bot", "shell")
	now := nowISO()
	if _, err := e.st.DB.Exec(`INSERT INTO wy_projects(id,name,abbr,color,description,sort_order,rev,archived_at,created_at,updated_at) VALUES('prj_w5','P','P','#22d3ee','',0,1,'',?,?)`, now, now); err != nil {
		t.Fatalf("insert project: %v", err)
	}
	if _, err := e.st.DB.Exec(`INSERT INTO wy_workspaces(id,project_id,name,host_id,path,branch,base_branch,is_worktree,lifecycle,last_error_code,last_error,last_error_at,rev,created_at,updated_at,deleted_at) VALUES('ws_w5','prj_w5','main','','/srv/work/app','main','',0,'active','','','',1,?,?,'')`, now, now); err != nil {
		t.Fatalf("insert workspace: %v", err)
	}

	// fs_write inside workspace → allow; outside → ask.
	_, body := e.do("POST", "/policy/check", map[string]any{"kind": "fs_write", "path": "/srv/work/app/src/a.go", "workspaceId": "ws_w5", "botId": botID})
	if dec := w5Obj(body, "decision"); w5Str(dec, "effect") != "allow" {
		t.Fatalf("fs_write inside = %v", dec)
	}
	_, body = e.do("POST", "/policy/check", map[string]any{"kind": "fs_write", "path": "/etc/passwd", "workspaceId": "ws_w5", "botId": botID, "dryRun": true})
	if dec := w5Obj(body, "decision"); w5Str(dec, "effect") != "ask" {
		t.Fatalf("fs_write outside = %v", dec)
	}
	_, body = e.do("POST", "/policy/check", map[string]any{"kind": "fs_write", "path": "/srv/work/app/../escape.txt", "workspaceId": "ws_w5", "botId": botID, "dryRun": true})
	if dec := w5Obj(body, "decision"); w5Str(dec, "effect") != "ask" {
		t.Fatalf("fs_write traversal = %v", dec)
	}

	// net_fetch: private / loopback denied; allowlisted host allowed; other host denied.
	for _, u := range []string{"http://127.0.0.1:8080/x", "http://localhost/x", "http://10.0.0.5/x", "http://192.168.1.2/x", "http://169.254.169.254/latest", "http://[::1]/x", "file:///etc/passwd", "gopher://x/"} {
		_, body = e.do("POST", "/policy/check", map[string]any{"kind": "net_fetch", "url": u, "dryRun": true})
		if dec := w5Obj(body, "decision"); w5Str(dec, "effect") != "deny" {
			t.Errorf("net_fetch %q = %v, want deny", u, dec)
		}
	}
	_, body = e.do("POST", "/policy/check", map[string]any{"kind": "net_fetch", "url": "https://api.github.com/repos", "dryRun": true})
	if dec := w5Obj(body, "decision"); w5Str(dec, "effect") != "allow" {
		t.Errorf("net_fetch github = %v", dec)
	}
	_, body = e.do("POST", "/policy/check", map[string]any{"kind": "net_fetch", "url": "https://evil.example.com/x", "dryRun": true})
	if dec := w5Obj(body, "decision"); w5Str(dec, "effect") != "deny" || !strings.Contains(w5Str(dec, "reason"), "白名单") {
		t.Errorf("net_fetch non-allowlisted = %v", dec)
	}

	// Empty command and unknown kind.
	_, body = e.do("POST", "/policy/check", map[string]any{"argv": []string{}, "dryRun": true})
	if dec := w5Obj(body, "decision"); w5Str(dec, "effect") != "deny" {
		t.Errorf("empty argv = %v", dec)
	}
	_, body = e.do("POST", "/policy/check", map[string]any{"kind": "bogus", "dryRun": true})
	if dec := w5Obj(body, "decision"); w5Str(dec, "effect") != "deny" {
		t.Errorf("unknown kind = %v", dec)
	}
}

func TestWorkerCheckAndRuleScope(t *testing.T) {
	e := newW5TestEnv(t)
	botID := e.createBot("worker bot", "shell")
	chatID := e.homeChat(botID)
	token := "wy_" + w5RandomHex(16)
	dispatchID := "dsp_w5check"
	w5InsertDispatch(t, e.st, dispatchID, token, botID, chatID, "")

	headers := map[string]string{WorkerTokenHeader: token}

	// Missing/invalid token → 401.
	if status, _ := e.do("POST", "/worker/check", map[string]any{"argv": []string{"ls"}}); status != http.StatusUnauthorized {
		t.Fatalf("no token status = %d", status)
	}
	if status, _, _ := e.doRaw("POST", "/worker/check", map[string]any{"argv": []string{"ls"}}, map[string]string{WorkerTokenHeader: "wy_bad"}); status != http.StatusUnauthorized {
		t.Fatalf("bad token status = %d", status)
	}
	// Mismatched dispatchId in body → 403.
	if status, _, _ := e.doRaw("POST", "/worker/check", map[string]any{"dispatchId": "dsp_other", "argv": []string{"ls"}}, headers); status != http.StatusForbidden {
		t.Fatalf("mismatched dispatch status = %d", status)
	}
	// Ask: creates need bound to the dispatch context.
	status, body, _ := e.doRaw("POST", "/worker/check", map[string]any{"argv": []string{"git", "push", "origin", "main"}}, headers)
	if status != http.StatusOK {
		t.Fatalf("worker/check = %d %v", status, body)
	}
	dec := w5Obj(body, "decision")
	needID := w5Str(dec, "needId")
	if w5Str(dec, "effect") != "ask" || needID == "" {
		t.Fatalf("worker ask = %v", body)
	}
	var nBot, nChat, nRun, nTask, nDispatch, nKind string
	if err := e.st.DB.QueryRow(`SELECT bot_id, chat_id, run_id, task_id, dispatch_id, kind FROM wy_needs WHERE id=?`, needID).
		Scan(&nBot, &nChat, &nRun, &nTask, &nDispatch, &nKind); err != nil {
		t.Fatalf("need row: %v", err)
	}
	if nBot != botID || nChat != chatID || nRun != "run_"+dispatchID || nTask != "task_"+dispatchID || nDispatch != dispatchID || nKind != "permission" {
		t.Fatalf("need context wrong: bot=%s chat=%s run=%s task=%s disp=%s kind=%s", nBot, nChat, nRun, nTask, nDispatch, nKind)
	}
	// Approve + remember → dispatch log gets 已允许执行, rule allows next check.
	status, body = e.do("POST", "/needs/"+needID+"/answer", map[string]any{"choice": "allow", "remember": map[string]any{"scope": "bot"}})
	if status != http.StatusOK || body["applied"] != true {
		t.Fatalf("answer = %d %v", status, body)
	}
	var logText string
	_ = e.st.DB.QueryRow(`SELECT log FROM wy_dispatches WHERE id=?`, dispatchID).Scan(&logText)
	if !strings.Contains(logText, "已允许执行：git push origin main") {
		t.Fatalf("dispatch log missing allow line: %q", logText)
	}
	_, body, _ = e.doRaw("POST", "/worker/check", map[string]any{"argv": []string{"git", "push", "origin", "main"}}, headers)
	dec = w5Obj(body, "decision")
	if w5Str(dec, "effect") != "allow" || w5Str(dec, "ruleId") == "" {
		t.Fatalf("worker allow = %v", body)
	}
	// High risk returns ask (never auto-allowed); deny command returns deny.
	_, body, _ = e.doRaw("POST", "/worker/check", map[string]any{"argv": []string{"DROP", "TABLE", "users"}}, headers)
	dec = w5Obj(body, "decision")
	if w5Str(dec, "effect") != "ask" || w5Str(dec, "risk") != "high" {
		t.Fatalf("worker high = %v", body)
	}
	_, body, _ = e.doRaw("POST", "/worker/check", map[string]any{"argv": []string{"rm", "-rf", "/"}}, headers)
	dec = w5Obj(body, "decision")
	if w5Str(dec, "effect") != "deny" {
		t.Fatalf("worker deny = %v", body)
	}

	// Deny answer writes reason to dispatch log.
	_, body, _ = e.doRaw("POST", "/worker/check", map[string]any{"argv": []string{"curl", "https://example.com"}}, headers)
	denyNeed := w5Str(w5Obj(body, "decision"), "needId")
	status, body = e.do("POST", "/needs/"+denyNeed+"/answer", map[string]any{"choice": "deny", "reason": "不允许外连"})
	if status != http.StatusOK || body["applied"] != true {
		t.Fatalf("deny = %d %v", status, body)
	}
	_ = e.st.DB.QueryRow(`SELECT log FROM wy_dispatches WHERE id=?`, dispatchID).Scan(&logText)
	if !strings.Contains(logText, "拒绝原因：不允许外连") {
		t.Fatalf("dispatch log missing deny reason: %q", logText)
	}
}

func TestSecurityPolicyAPI(t *testing.T) {
	e := newW5TestEnv(t)
	status, body := e.do("GET", "/security/policy", nil)
	if status != http.StatusOK {
		t.Fatalf("GET policy = %d %v", status, body)
	}
	pol := w5Obj(body, "policy")
	if w5Str(pol, "defaultMode") != "safe" || pol["hostExecEnabled"] != false {
		t.Fatalf("default policy = %v", pol)
	}
	allow, _ := pol["egressAllowlist"].([]any)
	if len(allow) == 0 {
		t.Fatalf("default egressAllowlist empty: %v", pol)
	}

	// Invalid values rejected.
	if status, _ := e.do("PUT", "/security/policy", map[string]any{"defaultMode": "wild"}); status != http.StatusBadRequest {
		t.Errorf("bad defaultMode status = %d", status)
	}
	if status, _ := e.do("PUT", "/security/policy", map[string]any{"egressAllowlist": []string{"http://bad host/"}}); status != http.StatusBadRequest {
		t.Errorf("bad allowlist status = %d", status)
	}

	// Save yolo + allowlist; audit bots-policy.
	status, body = e.do("PUT", "/security/policy", map[string]any{
		"defaultMode": "yolo", "egressAllowlist": []string{"Example.COM", "*.openai.com", "example.com"}, "hostExecEnabled": true,
	})
	if status != http.StatusOK {
		t.Fatalf("PUT policy = %d %v", status, body)
	}
	pol = w5Obj(body, "policy")
	if w5Str(pol, "defaultMode") != "yolo" || pol["hostExecEnabled"] != true {
		t.Fatalf("saved policy = %v", pol)
	}
	if al, _ := pol["egressAllowlist"].([]any); len(al) != 2 {
		t.Fatalf("allowlist not deduped: %v", pol)
	}
	if e.auditCount("bots-policy") == 0 {
		t.Errorf("no bots-policy audit")
	}
	_, body = e.do("GET", "/security/policy", nil)
	if w5Str(w5Obj(body, "policy"), "defaultMode") != "yolo" {
		t.Fatalf("policy not persisted: %v", body)
	}

	// In yolo mode low/medium commands are allowed automatically, high still asks, deny stays deny.
	botID := e.createBot("yolo bot", "shell")
	_, body = e.do("POST", "/policy/check", map[string]any{"argv": []string{"git", "status"}, "botId": botID})
	if dec := w5Obj(body, "decision"); w5Str(dec, "effect") != "allow" {
		t.Fatalf("yolo low = %v", dec)
	}
	_, body = e.do("POST", "/policy/check", map[string]any{"argv": []string{"git", "push", "origin", "main"}, "botId": botID, "dryRun": true})
	if dec := w5Obj(body, "decision"); w5Str(dec, "effect") != "allow" {
		t.Fatalf("yolo medium = %v", dec)
	}
	_, body = e.do("POST", "/policy/check", map[string]any{"argv": []string{"DROP", "TABLE", "x"}, "botId": botID, "dryRun": true})
	if dec := w5Obj(body, "decision"); w5Str(dec, "effect") != "ask" || w5Str(dec, "risk") != "high" {
		t.Fatalf("yolo high = %v", dec)
	}
	_, body = e.do("POST", "/policy/check", map[string]any{"argv": []string{"rm", "-rf", "/"}, "botId": botID})
	if dec := w5Obj(body, "decision"); w5Str(dec, "effect") != "deny" {
		t.Fatalf("yolo deny = %v", dec)
	}
}

/* ---------------- webhooks ---------------- */

func TestWebhooksAPIAndTrigger(t *testing.T) {
	e := newW5TestEnv(t)
	botID := e.createBot("webhook bot", "shell")
	chatID := e.homeChat(botID)

	status, body := e.do("POST", "/webhooks", map[string]any{"name": "CI 通知", "botId": botID})
	if status != http.StatusCreated {
		t.Fatalf("POST /webhooks = %d %v", status, body)
	}
	hook := w5Obj(body, "webhook")
	hookID := w5Str(hook, "id")
	secret := w5Str(body, "secret")
	if hookID == "" || !strings.HasPrefix(secret, "whsec_") || w5Str(hook, "chatId") != chatID || hook["hasSecret"] != true {
		t.Fatalf("webhook create response = %v", body)
	}
	// Secret is stored encrypted and not echoed by list.
	var enc string
	_ = e.st.DB.QueryRow(`SELECT value FROM kv WHERE key=?`, webhookKVKey).Scan(&enc)
	if !strings.Contains(enc, "enc:v1:") || strings.Contains(enc, secret) {
		t.Fatalf("webhook secret not encrypted in kv: %q", enc)
	}
	status, body = e.do("GET", "/webhooks", nil)
	if status != http.StatusOK {
		t.Fatalf("GET /webhooks = %d", status)
	}
	rawList, _ := json.Marshal(body)
	if strings.Contains(string(rawList), secret) || strings.Contains(string(rawList), "enc:v1:") || strings.Contains(string(rawList), "secretEnc") {
		t.Fatalf("webhook list leaked secret: %s", rawList)
	}

	// Pause the bot so triggering does not spawn an agent process.
	if _, err := e.st.DB.Exec(`UPDATE wy_bots SET paused=1 WHERE id=?`, botID); err != nil {
		t.Fatalf("pause bot: %v", err)
	}

	signed := func(payload []byte, ts time.Time, secret, delivery string) map[string]string {
		tsStr := strconv.FormatInt(ts.Unix(), 10)
		h := map[string]string{
			"X-Nebula-Timestamp": tsStr,
			"X-Nebula-Signature": webhookSignatureHeader(secret, tsStr, payload),
		}
		if delivery != "" {
			h["X-Nebula-Delivery"] = delivery
		}
		return h
	}
	now := time.Now()

	// Valid trigger writes a redacted user message and runs without error.
	payload := []byte(`{"message":"build done sk-ant-api03-ABCDEFGHIJKLMNOPQRSTUVWXYZ"}`)
	status, body, _ = e.doRaw("POST", "/webhooks/"+hookID+"/trigger", payload, signed(payload, now, secret, "dlv-1"))
	if status != http.StatusOK || body["ok"] != true || w5Str(body, "messageId") == "" {
		t.Fatalf("trigger = %d %v", status, body)
	}
	var msgBody, msgRole string
	if err := e.st.DB.QueryRow(`SELECT body, role FROM wy_messages WHERE id=?`, w5Str(body, "messageId")).Scan(&msgBody, &msgRole); err != nil {
		t.Fatalf("message row: %v", err)
	}
	if msgRole != "user" || !strings.Contains(msgBody, "build done") || strings.Contains(msgBody, "sk-ant-") {
		t.Fatalf("trigger message role=%q body=%q", msgRole, msgBody)
	}

	// Replay of the same delivery nonce → 409.
	status, body, _ = e.doRaw("POST", "/webhooks/"+hookID+"/trigger", payload, signed(payload, now, secret, "dlv-1"))
	if status != http.StatusConflict || w5Str(body, "error") != "重复的 webhook 投递" {
		t.Fatalf("replay = %d %v", status, body)
	}
	// Bad signature → 401.
	bad := signed(payload, now, "wrong-secret", "dlv-2")
	status, _, _ = e.doRaw("POST", "/webhooks/"+hookID+"/trigger", payload, bad)
	if status != http.StatusUnauthorized {
		t.Fatalf("bad signature status = %d", status)
	}
	// Stale timestamp → 401.
	stale := signed(payload, now.Add(-10*time.Minute), secret, "dlv-3")
	status, _, _ = e.doRaw("POST", "/webhooks/"+hookID+"/trigger", payload, stale)
	if status != http.StatusUnauthorized {
		t.Fatalf("stale timestamp status = %d", status)
	}
	// Missing headers → 401.
	status, _, _ = e.doRaw("POST", "/webhooks/"+hookID+"/trigger", payload, nil)
	if status != http.StatusUnauthorized {
		t.Fatalf("missing headers status = %d", status)
	}
	// Oversized body → 413.
	big := []byte(`{"message":"` + strings.Repeat("a", webhookBodyMaxBytes+10) + `"}`)
	status, _, _ = e.doRaw("POST", "/webhooks/"+hookID+"/trigger", big, signed(big, now, secret, "dlv-big"))
	if status != http.StatusRequestEntityTooLarge {
		t.Fatalf("oversize status = %d", status)
	}

	// Template hook.
	status, body = e.do("POST", "/webhooks", map[string]any{"name": "模板", "botId": botID, "template": "CI: {{message}}"})
	if status != http.StatusCreated {
		t.Fatalf("create template hook = %d %v", status, body)
	}
	th := w5Obj(body, "webhook")
	thSecret := w5Str(body, "secret")
	tp := []byte(`{"message":"deploy ok"}`)
	status, body, _ = e.doRaw("POST", "/webhooks/"+w5Str(th, "id")+"/trigger", tp, signed(tp, now, thSecret, "dlv-t1"))
	if status != http.StatusOK {
		t.Fatalf("template trigger = %d %v", status, body)
	}
	_ = e.st.DB.QueryRow(`SELECT body FROM wy_messages WHERE id=?`, w5Str(body, "messageId")).Scan(&msgBody)
	if msgBody != "CI: deploy ok" {
		t.Fatalf("template message = %q", msgBody)
	}

	// Delete.
	status, body = e.do("DELETE", "/webhooks/"+hookID, nil)
	if status != http.StatusOK || body["ok"] != true {
		t.Fatalf("delete hook = %d %v", status, body)
	}
	if status, _ := e.do("POST", "/webhooks/"+hookID+"/trigger", payload); status != http.StatusNotFound {
		t.Fatalf("deleted hook trigger status = %d", status)
	}
}
