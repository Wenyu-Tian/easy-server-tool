package bundlefmt

import (
	"strings"
	"testing"
)

func TestComputeHashesDeterministic(t *testing.T) {
	b := &Bundle{
		Stack: StackNode,
		App:   AppRef{Name: "demo", Environment: "prod"},
		Runtime: RuntimeSpec{
			StartCommand: []string{"node", "server.js"}, Port: 3000,
			Health: HealthSpec{Path: "/health"},
			Env:    map[string]string{"B": "2", "A": "1"},
		},
		Databases: []DatabaseSpec{{Key: "main", Engine: "postgres", Mode: "managed", Env: map[string]string{"url": "DATABASE_URL"}}},
		Artifacts: []ArtifactSpec{
			{Path: "artifacts/server.js", SHA256: strings.Repeat("a", 64), Mode: "0644"},
			{Path: "artifacts/node_modules/x/index.js", SHA256: strings.Repeat("b", 64), Mode: "0644"},
		},
	}
	h1 := ComputeHashes(b)
	h2 := ComputeHashes(b)
	if h1 != h2 {
		t.Fatalf("hashes not deterministic: %+v vs %+v", h1, h2)
	}
	if h1.Code == h1.Deps || len(h1.Code) != 64 || len(h1.Config) != 64 {
		t.Fatalf("unexpected hashes: %+v", h1)
	}
	// changing code hash changes code only
	b.Artifacts[0].SHA256 = strings.Repeat("c", 64)
	h3 := ComputeHashes(b)
	if h3.Code == h1.Code || h3.Deps != h1.Deps || h3.Config != h1.Config {
		t.Fatalf("change detection granularity wrong: %+v vs %+v", h3, h1)
	}
}

func TestCanonicalJSONSorted(t *testing.T) {
	a := CanonicalJSON(map[string]any{"b": 1, "a": map[string]any{"z": 2, "y": []int{2, 1}}})
	b := CanonicalJSON(map[string]any{"a": map[string]any{"y": []int{2, 1}, "z": 2}, "b": 1})
	_ = b
	if a != b {
		t.Fatalf("canonical JSON not order independent: %s vs %s", a, b)
	}
	if a != `{"a":{"y":[2,1],"z":2},"b":1}` {
		t.Fatalf("unexpected canonical encoding: %s", a)
	}
}

func TestStackSupported(t *testing.T) {
	for _, s := range []string{"static", "node", "next", "dotnet", "go", "java"} {
		if !StackSupported(s) {
			t.Errorf("stack %s should be supported", s)
		}
	}
	if StackSupported("ruby") {
		t.Errorf("ruby should not be supported")
	}
}
