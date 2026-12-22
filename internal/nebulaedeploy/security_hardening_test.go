package nebulaedeploy

import (
	"context"
	"encoding/json"
	"net/http/httptest"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/nebula-console/nebula/internal/nebulaedeploy/bundlefmt"
)

/* ---------------- P1-1: Agent action scope reverse route table ---------------- */

func TestAgentRouteActionScopeCoverage(t *testing.T) {
	files, err := filepath.Glob("*.go")
	if err != nil {
		t.Fatal(err)
	}
	routeRe := regexp.MustCompile(`HandleFunc\("([A-Z]+ /agent/[^"]+)"`)
	registered := map[string]bool{}
	for _, f := range files {
		if strings.HasSuffix(f, "_test.go") {
			continue
		}
		data, rerr := os.ReadFile(f)
		if rerr != nil {
			t.Fatalf("read %s: %v", f, rerr)
		}
		for _, m := range routeRe.FindAllStringSubmatch(string(data), -1) {
			registered[m[1]] = true
		}
	}
	if len(registered) < 30 {
		t.Fatalf("expected to discover all agent routes, found only %d", len(registered))
	}
	for pattern := range registered {
		act := scopeActionForPattern(pattern)
		if act == "" {
			t.Errorf("registered agent route missing scope action mapping: %q", pattern)
			continue
		}
		if _, ok := actionScopeGrants[act]; !ok {
			t.Errorf("agent route %q maps to action %q missing from actionScopeGrants", pattern, act)
		}
	}
	for pattern := range agentRouteActions {
		if !registered[pattern] {
			t.Errorf("agentRouteActions contains pattern not registered on mux: %q", pattern)
		}
	}
	if got := scopeActionForPattern("POST /agent/not-a-real-route"); got != "" {
		t.Errorf("unknown pattern should map to empty action, got %q", got)
	}

	// Explicit narrow tokens are denied unknown actions by default; unrestricted
	// tokens keep backward-compatible behavior.
	scopeApp := &App{}
	explicit := &AgentContext{Token: &Token{ID: "tok_explicit", Tier: tierDeployer, Scopes: TokenScopes{Applications: []string{"*"}, Actions: []string{"read"}}}}
	if e := scopeApp.requireScope(explicit, "not_a_real_action"); e == nil || e.Status != 403 || e.Code != "ND_E_TOKEN_SCOPE" {
		t.Errorf("explicit token should be denied unknown action, got %v", e)
	}
	if e := scopeApp.requireScope(explicit, ""); e == nil || e.Status != 403 {
		t.Errorf("explicit token should be denied empty action, got %v", e)
	}
	unrestricted := &AgentContext{Token: &Token{ID: "tok_unrestricted", Tier: tierDeployer, Scopes: TokenScopes{Applications: []string{"*"}}}}
	if e := scopeApp.requireScope(unrestricted, "not_a_real_action"); e != nil {
		t.Errorf("unrestricted token behavior must stay compatible, got %v", e)
	}

	// New action categories and route coverage.
	cases := []struct {
		actions []string
		action  string
		allow   bool
	}{
		{[]string{"read"}, "upload_init", false},
		{[]string{"read"}, "migration_dry_run", false},
		{[]string{"read"}, "app_usage", true},
		{[]string{"read"}, "list_images", true},
		{[]string{"read"}, "images_warm", false},
		{[]string{"deploy"}, "upload_init", true},
		{[]string{"deploy"}, "migration_dry_run", true},
		{[]string{"upload"}, "upload_complete", true},
		{[]string{"upload"}, "list_apps", false},
		{[]string{"migrate"}, "list_migrations", true},
		{[]string{"migrate"}, "list_apps", false},
		{[]string{"usage"}, "usage_overview", true},
		{[]string{"images"}, "images_warm", true},
		{[]string{"images"}, "list_apps", false},
		{[]string{"admin"}, "images_load", true},
		{[]string{"admin"}, "delete_app", true},
		{[]string{"*"}, "upload_init", true},
	}
	for _, c := range cases {
		ac := &AgentContext{Token: &Token{ID: "tok_case", Tier: tierAdmin, Scopes: TokenScopes{Applications: []string{"*"}, Actions: c.actions}}}
		e := (&App{}).requireScope(ac, c.action)
		if c.allow && e != nil {
			t.Errorf("actions %v should allow %s: %v", c.actions, c.action, e)
		}
		if !c.allow && (e == nil || e.Status != 403) {
			t.Errorf("actions %v should deny %s, got %v", c.actions, c.action, e)
		}
	}

	// Every server-side MCP tool must have an action policy entry.
	for _, tool := range mcpTools {
		grants, ok := actionScopeGrants[tool.Name]
		if !ok {
			t.Errorf("mcp tool %q missing from actionScopeGrants", tool.Name)
			continue
		}
		if tool.Name != "me" && len(grants) == 0 && tool.Name != "mcp" {
			t.Errorf("mcp tool %q has empty grants", tool.Name)
		}
	}
}

func TestNormalizeTokenActionsNewCategories(t *testing.T) {
	got, apiErr := normalizeTokenActions([]string{"upload", "migrate", "usage", "images", "read"})
	if apiErr != nil {
		t.Fatalf("new actions should be accepted: %v", apiErr)
	}
	if strings.Join(got, ",") != "upload,migrate,usage,images,read" {
		t.Errorf("normalize new actions = %v", got)
	}
}

/* ---------------- P1-2: static root confinement ---------------- */

func validStaticTestBundle(root string) *bundlefmt.Bundle {
	b := &bundlefmt.Bundle{
		SchemaVersion: bundlefmt.SchemaVersion,
		App:           bundlefmt.AppRef{Name: "static-check", Environment: "prod"},
		Stack:         bundlefmt.StackStatic,
		Runtime: bundlefmt.RuntimeSpec{
			Static: &bundlefmt.StaticSpec{Root: root},
			Health: bundlefmt.HealthSpec{Path: "/"},
		},
		Artifacts: []bundlefmt.ArtifactSpec{
			{Path: "artifacts/dist/index.html", SHA256: strings.Repeat("a", 64), Size: 1, Mode: "0644"},
		},
		LocalVerify: bundlefmt.LocalVerify{
			OK: true, VerifiedAt: nowISO(),
			Checks: []bundlefmt.VerifyCheck{{Name: "static", OK: true}, {Name: "health", OK: true}},
		},
	}
	b.Hashes = bundlefmt.ComputeHashes(b)
	b.BundleID = bundlefmt.ComputeBundleID(b)
	return b
}

func TestValidateBundleRejectsStaticRootEscape(t *testing.T) {
	if apiErr := validateBundle(validStaticTestBundle("artifacts/dist")); apiErr != nil {
		t.Fatalf("valid static root rejected: %+v", apiErr)
	}
	badRoots := []string{
		"/etc", "../data", "../../etc", "artifacts/../etc", "artifacts/../data",
		`artifacts\dist`, "artifacts\\..\\etc", "etc", "dist", "artifacts", "artifacts/",
		"artifacts//dist", "artifacts/./dist", "artifacts/dist/../..",
	}
	for _, root := range badRoots {
		apiErr := validateBundle(validStaticTestBundle(root))
		if apiErr == nil {
			t.Errorf("static root %q should be rejected", root)
			continue
		}
		if apiErr.Code != "ND_E_BUNDLE_INVALID" {
			t.Errorf("static root %q should yield ND_E_BUNDLE_INVALID, got %s: %s", root, apiErr.Code, apiErr.Message)
		}
	}
}

func TestStaticRootForConfinesToReleaseDir(t *testing.T) {
	a := &App{root: t.TempDir()}
	app := &AppModel{ID: "app_static", User: "admin", Slug: "static-app"}
	rel := &Release{AppID: app.ID, Version: 2, Bundle: bundlefmt.Bundle{
		Stack:   bundlefmt.StackStatic,
		Runtime: bundlefmt.RuntimeSpec{Static: &bundlefmt.StaticSpec{Root: "artifacts/dist"}},
	}}
	got, apiErr := a.staticRootFor(app, rel)
	if apiErr != nil {
		t.Fatalf("valid root rejected: %+v", apiErr)
	}
	want := filepath.Join(a.releaseDir(app, 2), "artifacts", "dist")
	if got != want {
		t.Fatalf("staticRootFor = %q, want %q", got, want)
	}
	relCheck, err := filepath.Rel(a.releaseDir(app, 2), got)
	if err != nil || strings.HasPrefix(relCheck, "..") || filepath.IsAbs(relCheck) {
		t.Fatalf("resolved static root escapes release dir: %q (%v)", got, err)
	}

	bad := []string{"../x", "../../etc", "/etc", "artifacts/../etc", `artifacts\dist`, "etc"}
	for _, root := range bad {
		badRel := &Release{AppID: app.ID, Version: 3, Bundle: bundlefmt.Bundle{
			Stack:   bundlefmt.StackStatic,
			Runtime: bundlefmt.RuntimeSpec{Static: &bundlefmt.StaticSpec{Root: root}},
		}}
		path, apiErr := a.staticRootFor(app, badRel)
		if apiErr == nil || path != "" {
			t.Errorf("Invalid static root %q should fail with structured error, path=%q err=%v", root, path, apiErr)
			continue
		}
		if apiErr.Status != 422 || apiErr.Code != "ND_E_BUNDLE_INVALID" {
			t.Errorf("root %q should yield 422 ND_E_BUNDLE_INVALID, got %d %s", root, apiErr.Status, apiErr.Code)
		}
	}

	if path, apiErr := a.staticRootFor(app, &Release{AppID: app.ID, Version: 1}); apiErr != nil || path != "" {
		t.Errorf("non-static release should return empty root without error, got %q %v", path, apiErr)
	}
}

func TestSyncProxyRejectsEscapingStaticRoot(t *testing.T) {
	a, _ := newTestApp(t)
	ctx := context.Background()
	m := insertTestApp(t, a, "escape-proxy-app")
	relDir := filepath.Join(a.appDir(m.User, m.Slug), "releases", "v1")
	b := bundlefmt.Bundle{
		SchemaVersion: bundlefmt.SchemaVersion, App: bundlefmt.AppRef{Name: m.Name},
		Stack:   bundlefmt.StackStatic,
		Runtime: bundlefmt.RuntimeSpec{Static: &bundlefmt.StaticSpec{Root: "../../etc"}},
	}
	if _, err := a.currentDB().ExecContext(ctx,
		`INSERT INTO nd_releases(app_id,version,bundle_id,bundle_json,hashes_json,path,status,created_at) VALUES(?,?,?,?,?,?,?,?)`,
		m.ID, 1, "bid", marshalJSON(b), "{}", relDir, "active", nowISO()); err != nil {
		t.Fatal(err)
	}
	m.CurrentVersion = 1
	if err := a.updateApp(ctx, m); err != nil {
		t.Fatal(err)
	}
	err := a.syncProxy(ctx, m)
	if err == nil {
		t.Fatalf("syncProxy should abort on escaping static root")
	}
	ae, ok := err.(*apiError)
	if !ok || ae.Code != "ND_E_BUNDLE_INVALID" {
		t.Fatalf("syncProxy error should be structured ND_E_BUNDLE_INVALID, got %T %v", err, err)
	}
	fp := a.px.(*fakeProxy)
	fp.mu.Lock()
	_, routed := fp.apps[m.ID]
	fp.mu.Unlock()
	if routed {
		t.Errorf("escaping static root must not be written to proxy route")
	}
}

func TestStaticContainerRootRequiresArtifactsPrefix(t *testing.T) {
	for _, root := range []string{"artifacts/dist", "artifacts/site"} {
		b := &bundlefmt.Bundle{Runtime: bundlefmt.RuntimeSpec{Static: &bundlefmt.StaticSpec{Root: root}}}
		got, err := staticContainerRoot(b)
		if err != nil || got != "/app/"+root {
			t.Errorf("staticContainerRoot(%q) = %q, %v", root, got, err)
		}
	}
	for _, root := range []string{"/etc", "../etc", "dist", "artifacts/../etc", `artifacts\dist`} {
		b := &bundlefmt.Bundle{Runtime: bundlefmt.RuntimeSpec{Static: &bundlefmt.StaticSpec{Root: root}}}
		if got, err := staticContainerRoot(b); err == nil {
			t.Errorf("staticContainerRoot(%q) should reject, got %q", root, got)
		}
	}
}

/* ---------------- P1-3: atomic confirmation approval ---------------- */

func TestConcurrentConfirmationApproveExecutesOnce(t *testing.T) {
	a, _ := newTestApp(t)
	ctx := context.Background()
	app := insertTestApp(t, a, "confirm-race-app")
	conf, apiErr := a.createPendingConfirmation(ctx, &Confirmation{
		AppID: app.ID, Action: "bind_domain", Title: "绑定域名 race.example.com",
		Summary: "并发批准测试", Payload: map[string]any{"appId": app.ID, "domain": "race.example.com", "www": false},
	})
	if apiErr != nil {
		t.Fatalf("createPendingConfirmation: %+v", apiErr)
	}
	// Sanity: a second claim without pending status must fail.
	ok, err := a.claimConfirmation(ctx, "cfm_does_not_exist", nowISO(), "admin", "")
	if err != nil || ok {
		t.Fatalf("claim of missing confirmation should be false,nil; got %v,%v", ok, err)
	}

	const n = 8
	statuses := make([]int, n)
	bodies := make([]string, n)
	var wg sync.WaitGroup
	start := make(chan struct{})
	for i := 0; i < n; i++ {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			<-start
			req := httptest.NewRequest("POST", "/console/confirmations/"+conf.ID+"/approve", strings.NewReader("{}"))
			req.Header.Set("Content-Type", "application/json")
			req.Header.Set("X-Nebula-User-Id", "admin")
			req.SetPathValue("id", conf.ID)
			rec := httptest.NewRecorder()
			a.handleConsoleApproveConfirmation(rec, req)
			statuses[idx] = rec.Code
			bodies[idx] = rec.Body.String()
		}(i)
	}
	close(start)
	wg.Wait()

	okCount, conflictCount := 0, 0
	for i, st := range statuses {
		switch st {
		case 200:
			okCount++
		case 409:
			conflictCount++
			if !strings.Contains(bodies[i], "ND_E_CONFIRM_DONE") {
				t.Errorf("409 response missing ND_E_CONFIRM_DONE: %s", bodies[i])
			}
		default:
			t.Errorf("unexpected status %d: %s", st, bodies[i])
		}
	}
	if okCount != 1 || conflictCount != n-1 {
		t.Fatalf("expected exactly 1 success and %d conflicts, got %d/%d (statuses=%v)", n-1, okCount, conflictCount, statuses)
	}

	cur, err := a.getConfirmation(ctx, conf.ID)
	if err != nil || cur == nil || cur.Status != "executed" {
		t.Fatalf("confirmation should be executed once, got %+v err=%v", cur, err)
	}
	if cur.DecidedBy != "admin" || cur.DecidedAt == "" {
		t.Errorf("confirmation decided metadata missing: %+v", cur)
	}
	// Execution side effect (executeBindDomain audit) must happen exactly once.
	audits, err := a.listAudit(ctx, 100)
	if err != nil {
		t.Fatal(err)
	}
	bindAudits := 0
	for _, row := range audits {
		if row.Action == "bind_domain" {
			bindAudits++
		}
	}
	if bindAudits != 1 {
		t.Errorf("bind_domain should execute exactly once, audits=%d", bindAudits)
	}
	// In-process idempotency guard: same confirmation cannot begin execution twice.
	if !a.beginConfirmationExecution("cfm_idempotent_test") {
		t.Fatalf("first beginConfirmationExecution should succeed")
	}
	if a.beginConfirmationExecution("cfm_idempotent_test") {
		t.Errorf("second beginConfirmationExecution while running must fail")
	}
	a.endConfirmationExecution("cfm_idempotent_test", true)
	if a.beginConfirmationExecution("cfm_idempotent_test") {
		t.Errorf("beginConfirmationExecution after success must fail")
	}
}

/* ---------------- P1-4: agent confirmation fallback ownership & minimal view ---------------- */

func TestAgentConfirmFallbackRequiresOwnerAndMinimalFields(t *testing.T) {
	a, _ := newTestApp(t)
	ctx := context.Background()
	c := &Confirmation{
		ID: "cfm_deleted_app_1", AppID: "app_deleted_000001", User: "admin", TokenID: "tok_owner",
		Action: "bind_domain", Title: "敏感标题", Summary: "敏感摘要内容",
		Payload: map[string]any{"appId": "app_deleted_000001", "secret": "payload-secret"},
		Status:  "executed", Result: map[string]any{"ok": true, "secret": "result-secret"},
		ErrorCode: "ND_E_TEST", ErrorDetail: "detail-secret", CreatedAt: nowISO(), ExpiresAt: nowISO(), DecidedAt: nowISO(),
	}
	if err := a.insertConfirmation(ctx, c); err != nil {
		t.Fatal(err)
	}
	call := func(user string, apps []string) (int, map[string]any, string) {
		ac := &AgentContext{User: canonicalUser(user), Token: &Token{
			ID: "tok_" + user, Tier: tierDeployer, Scopes: TokenScopes{Applications: apps},
		}}
		req := httptest.NewRequest("GET", "/agent/confirmations/"+c.ID, nil)
		req.SetPathValue("id", c.ID)
		rec := httptest.NewRecorder()
		a.handleAgentConfirmStatus(rec, req, ac)
		var body map[string]any
		_ = json.Unmarshal(rec.Body.Bytes(), &body)
		return rec.Code, body, rec.Body.String()
	}

	// Other user with same app scope (or "*") must not read the confirmation.
	if st, _, raw := call("bob", []string{"*"}); st == 200 {
		t.Errorf("other user should not access deleted-app confirmation: %s", raw)
	}
	if st, _, _ := call("bob", []string{c.AppID}); st == 200 {
		t.Errorf("other user with matching app scope should not access confirmation")
	}
	// Owning user without app scope must still be denied.
	if st, _, _ := call("admin", []string{"app_some_other"}); st == 200 {
		t.Errorf("owner without app scope should be denied")
	}

	for _, apps := range [][]string{{"*"}, {c.AppID}} {
		st, body, raw := call("admin", apps)
		if st != 200 {
			t.Fatalf("owner fallback should succeed for scope %v, got %d %s", apps, st, raw)
		}
		for _, leaked := range []string{"敏感摘要", "payload-secret", "result-secret", "detail-secret"} {
			if strings.Contains(raw, leaked) {
				t.Errorf("fallback view leaked %q: %s", leaked, raw)
			}
		}
		confView, _ := body["confirmation"].(map[string]any)
		if confView == nil {
			t.Fatalf("fallback response missing confirmation object: %s", raw)
		}
		for _, forbidden := range []string{"summary", "title", "result", "payload", "errorCode", "errorDetail", "confirmUrl"} {
			if _, ok := confView[forbidden]; ok {
				t.Errorf("fallback view must not include %q: %s", forbidden, raw)
			}
		}
		if confView["id"] != c.ID || confView["status"] != "executed" {
			t.Errorf("fallback minimal fields wrong: %v", confView)
		}
	}

	// Normal path (app exists) keeps full agent view for the owner.
	app := insertTestApp(t, a, "confirm-normal-app")
	normal := &Confirmation{
		ID: "cfm_normal_1", AppID: app.ID, User: "admin", TokenID: "tok_owner", Action: "bind_domain",
		Title: "正常标题", Summary: "正常摘要", Status: "executed", Result: map[string]any{"ok": true},
		CreatedAt: nowISO(), ExpiresAt: nowISO(), DecidedAt: nowISO(),
	}
	if err := a.insertConfirmation(ctx, normal); err != nil {
		t.Fatal(err)
	}
	ac := &AgentContext{User: "admin", Token: &Token{ID: "tok_normal", Tier: tierDeployer, Scopes: TokenScopes{Applications: []string{"*"}}}}
	req := httptest.NewRequest("GET", "/agent/confirmations/"+normal.ID, nil)
	req.SetPathValue("id", normal.ID)
	rec := httptest.NewRecorder()
	a.handleAgentConfirmStatus(rec, req, ac)
	if rec.Code != 200 {
		t.Fatalf("normal status view failed: %d %s", rec.Code, rec.Body.String())
	}
	var normalBody map[string]any
	_ = json.Unmarshal(rec.Body.Bytes(), &normalBody)
	view, _ := normalBody["confirmation"].(map[string]any)
	if view["summary"] != "正常摘要" || view["result"] == nil {
		t.Errorf("normal confirmation view should retain full fields: %v", view)
	}
	// Ensure expiry timestamp formatting helper used above is valid.
	if _, ok := parseISO(time.Now().UTC().Format("2006-01-02T15:04:05.000Z")); !ok {
		t.Fatal("time format sanity check failed")
	}
}
