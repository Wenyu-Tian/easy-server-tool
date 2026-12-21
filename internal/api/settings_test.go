package api

import (
	"bytes"
	"io"
	"net/http"
	"strings"
	"testing"
)

func TestSettingsGetDefaults(t *testing.T) {
	e := newTestEnv(t, false)
	r := e.do("GET", "/api/settings", nil)
	e.mustStatus(r, 200, "GET /api/settings")
	settings, ok := r.Body["settings"].(map[string]any)
	if !ok {
		t.Fatalf("settings missing: %s", r.Text)
	}
	if settings["recordingEnabled"] != true {
		t.Fatalf("recordingEnabled default = %v, want true", settings["recordingEnabled"])
	}
}

func TestSettingsPatchMergeAndPersist(t *testing.T) {
	e := newTestEnv(t, false)

	// PATCH 写入 terminal 对象
	r := e.do("PATCH", "/api/settings", map[string]any{
		"terminal": map[string]any{"fontSize": 18, "theme": "matrix"},
	})
	e.mustStatus(r, 200, "PATCH /api/settings")
	settings := r.Body["settings"].(map[string]any)
	term := settings["terminal"].(map[string]any)
	if term["fontSize"] != float64(18) || term["theme"] != "matrix" {
		t.Fatalf("PATCH terminal = %v", term)
	}
	if settings["recordingEnabled"] != true {
		t.Fatalf("recordingEnabled changed unexpectedly: %v", settings["recordingEnabled"])
	}

	// 局部 PATCH terminal 应与已有字段合并（保留 theme）
	r = e.do("PATCH", "/api/settings", map[string]any{
		"terminal": map[string]any{"fontSize": 20},
	})
	e.mustStatus(r, 200, "PATCH /api/settings partial")
	term = r.Body["settings"].(map[string]any)["terminal"].(map[string]any)
	if term["fontSize"] != float64(20) || term["theme"] != "matrix" {
		t.Fatalf("partial merge terminal = %v", term)
	}

	// PUT 同义
	r = e.do("PUT", "/api/settings", map[string]any{
		"terminal": map[string]any{"cursorStyle": "block"},
	})
	e.mustStatus(r, 200, "PUT /api/settings")
	term = r.Body["settings"].(map[string]any)["terminal"].(map[string]any)
	if term["cursorStyle"] != "block" || term["theme"] != "matrix" {
		t.Fatalf("PUT terminal = %v", term)
	}

	// 顶层其它键写入
	r = e.do("PATCH", "/api/settings", map[string]any{"recordingEnabled": false})
	e.mustStatus(r, 200, "PATCH recordingEnabled")
	if r.Body["settings"].(map[string]any)["recordingEnabled"] != false {
		t.Fatalf("recordingEnabled = %v", r.Body["settings"].(map[string]any)["recordingEnabled"])
	}

	// GET 读回
	r = e.do("GET", "/api/settings", nil)
	e.mustStatus(r, 200, "GET after patch")
	term = r.Body["settings"].(map[string]any)["terminal"].(map[string]any)
	if term["fontSize"] != float64(20) || term["theme"] != "matrix" || term["cursorStyle"] != "block" {
		t.Fatalf("GET terminal = %v", term)
	}
	if r.Body["settings"].(map[string]any)["recordingEnabled"] != false {
		t.Fatalf("GET recordingEnabled = %v", r.Body["settings"].(map[string]any)["recordingEnabled"])
	}

	// Store 持久化（直接查库，验证重启后仍存在）
	reopened := e.srv.DB.GetSettings()
	if reopened["terminal"] == nil {
		t.Fatalf("terminal settings not persisted in SQLite: %v", reopened)
	}
}

func TestSettingsRejectsBadBodies(t *testing.T) {
	e := newTestEnv(t, false)

	cases := []struct {
		name string
		raw  string
		want int
	}{
		{"empty", "", 400},
		{"not json", "{bad", 400},
		{"array", "[1,2,3]", 400},
		{"null", "null", 400},
		{"trailing", `{"a":1}{"b":2}`, 400},
		{"too large", `{"x":"` + strings.Repeat("a", maxSettingsBodyBytes+100) + `"}`, 413},
	}
	for _, tc := range cases {
		req, err := http.NewRequest("PATCH", e.ts.URL+"/api/settings", bytes.NewBufferString(tc.raw))
		if err != nil {
			t.Fatalf("%s: NewRequest: %v", tc.name, err)
		}
		req.Header.Set("Content-Type", "application/json")
		res, err := e.client.Do(req)
		if err != nil {
			t.Fatalf("%s: do: %v", tc.name, err)
		}
		raw, _ := io.ReadAll(res.Body)
		res.Body.Close()
		if res.StatusCode != tc.want {
			t.Fatalf("%s: status = %d, want %d; body=%s", tc.name, res.StatusCode, tc.want, string(raw))
		}
		if !strings.Contains(string(raw), `"error"`) {
			t.Fatalf("%s: error response missing Chinese error field: %s", tc.name, string(raw))
		}
	}
}

func TestSettingsDoesNotBreakHealth(t *testing.T) {
	e := newTestEnv(t, true)
	r := e.do("GET", "/api/health", nil)
	e.mustStatus(r, 200, "health")
	if r.Body["ok"] != true {
		t.Fatalf("health ok = %v", r.Body["ok"])
	}
	// 未知子路径仍走 JSON 404
	r = e.do("GET", "/api/settings/unknown", nil)
	e.mustStatus(r, 404, "unknown api")
}
