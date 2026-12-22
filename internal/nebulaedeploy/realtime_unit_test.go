package nebulaedeploy

import (
	"net/http/httptest"
	"testing"
)

func TestNormalizeTokenActions(t *testing.T) {
	// empty/invalid handling
	bad := [][]string{{"superuser"}, {"read", "write"}}
	for _, in := range bad {
		if _, apiErr := normalizeTokenActions(in); apiErr == nil || apiErr.Code != "ND_E_VALIDATION" {
			t.Errorf("expected validation error for %v, got %v", in, apiErr)
		}
	}
	got, err := normalizeTokenActions([]string{" Read ", "deploy", "read", ""})
	if err != nil || len(got) != 2 || got[0] != "read" || got[1] != "deploy" {
		t.Errorf("normalize = %v, %v", got, err)
	}
	got, err = normalizeTokenActions([]string{"read", "*"})
	if err != nil || len(got) != 1 || got[0] != "*" {
		t.Errorf("wildcard normalize = %v, %v", got, err)
	}
	if got, err := normalizeTokenActions(nil); err != nil || got != nil {
		t.Errorf("nil actions should stay unrestricted, got %v %v", got, err)
	}
}

func TestActionScopeEnforcement(t *testing.T) {
	a := &App{}
	// unrestricted token (no actions) passes everything
	unrestricted := &AgentContext{Token: &Token{ID: "tok_1", Tier: tierDeployer, Scopes: TokenScopes{Applications: []string{"*"}}}}
	for _, act := range []string{"deploy", "rollback", "db_backup", "bind_domain", "rotate_token"} {
		if e := a.requireScope(unrestricted, act); e != nil {
			t.Errorf("unrestricted token denied for %s: %v", act, e)
		}
	}
	readOnly := &AgentContext{Token: &Token{ID: "tok_2", Tier: tierDeployer, Scopes: TokenScopes{Applications: []string{"*"}, Actions: []string{"read"}}}}
	for _, act := range []string{"list_apps", "app_status", "db_overview", "check_domain", "list_deployments"} {
		if e := a.requireScope(readOnly, act); e != nil {
			t.Errorf("read token should allow %s: %v", act, e)
		}
	}
	for _, act := range []string{"deploy", "rollback", "preheat", "bind_domain", "db_backup", "rotate_token", "delete_app"} {
		e := a.requireScope(readOnly, act)
		if e == nil || e.Status != 403 || e.Code != "ND_E_TOKEN_SCOPE" {
			t.Errorf("read token should deny %s, got %v", act, e)
		}
	}
	domOnly := &AgentContext{Token: &Token{ID: "tok_3", Tier: tierDeployer, Scopes: TokenScopes{Applications: []string{"*"}, Actions: []string{"domain"}}}}
	if e := a.requireScope(domOnly, "bind_domain"); e != nil {
		t.Errorf("domain token should allow bind_domain: %v", e)
	}
	if e := a.requireScope(domOnly, "list_apps"); e == nil {
		t.Errorf("domain token should deny list_apps")
	}
	wild := &AgentContext{Token: &Token{ID: "tok_4", Scopes: TokenScopes{Applications: []string{"*"}, Actions: []string{"*"}}}}
	if e := a.requireScope(wild, "rollback"); e != nil {
		t.Errorf("wildcard token should allow rollback: %v", e)
	}
}

func TestScopeActionForPattern(t *testing.T) {
	cases := map[string]string{
		"POST /agent/apps/{appId}/deploy":          "deploy",
		"POST /agent/apps/{appId}/preheat":         "preheat",
		"GET /agent/deployments/{deployId}/events": "deployment_events",
		"POST /agent/me/token/rotate":              "rotate_token",
		"GET /agent/databases":                     "db_overview",
		"POST /agent/domains/bind":                 "bind_domain",
	}
	for p, want := range cases {
		if got := scopeActionForPattern(p); got != want {
			t.Errorf("pattern %q → %q, want %q", p, got, want)
		}
	}
}

func TestParseEventTypesAndLastEventID(t *testing.T) {
	def := []string{"deploy", "confirmation", "domain", "db"}
	if got := parseEventTypes("", def); len(got) != 4 {
		t.Errorf("default types = %v", got)
	}
	got := parseEventTypes("confirmation, domain, bogus", def)
	if len(got) != 2 || got[0] != "confirmation" || got[1] != "domain" {
		t.Errorf("filtered types = %v", got)
	}
	r := httptest.NewRequest("GET", "/x?lastEventId=42", nil)
	if id := lastEventIDOf(r); id != 42 {
		t.Errorf("lastEventId query = %d", id)
	}
	r = httptest.NewRequest("GET", "/x", nil)
	r.Header.Set("Last-Event-ID", "dep_abc_99")
	if id := lastEventIDOf(r); id != 99 {
		t.Errorf("Last-Event-ID header = %d", id)
	}
}

func TestSubsetStrings(t *testing.T) {
	if !isSubsetStrings([]string{"read", "deploy"}, []string{"read", "deploy", "db"}) {
		t.Errorf("subset should pass")
	}
	if isSubsetStrings([]string{"read", "admin"}, []string{"read", "deploy"}) {
		t.Errorf("superset should fail")
	}
	if !isSubsetStrings([]string{"admin"}, []string{"*"}) {
		t.Errorf("wildcard super should accept anything")
	}
}
