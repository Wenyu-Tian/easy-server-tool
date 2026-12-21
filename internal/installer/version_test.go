package installer

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestValidateVersion(t *testing.T) {
	valid := []string{
		"", "latest", "9.15.0", "lts/*", "lts/jod", "22", "20.11.1", "node",
		"^18", "~1.2.3", "next", "1.6-2.1ubuntu3.4", "@scope/x", "1.0.0+build.1", "v1.2.3", "pr4475",
	}
	for _, v := range valid {
		if err := ValidateVersion(v); err != nil {
			t.Errorf("ValidateVersion(%q) = %v, want nil", v, err)
		}
	}
	invalid := []string{
		"1.0; rm -rf /", "1.0 2.0", `1.0'`, `1.0"`, "$(id)", "`id`", "1.0|cat", "1.0&", "1.0>out",
		"1.0\n2.0", "a,b", strings.Repeat("1", 65), "1.0\\x", "1.0*",
	}
	for _, v := range invalid {
		if err := ValidateVersion(v); err == nil {
			t.Errorf("ValidateVersion(%q) = nil, want error", v)
		}
	}
}

func TestBuildInstallPlanNpmVersion(t *testing.T) {
	npmTool := GetTool("pnpm")
	if npmTool == nil {
		t.Fatal("pnpm missing")
	}
	plat := HostPlatform{OS: "Linux", Distro: "ubuntu", PkgManager: "apt", Sudo: "passwordless", User: "ubuntu", Node: "v24.24.0"}

	// Explicit version → pkg@version.
	plan, err := BuildInstallPlan("pnpm", plat, "9.15.0")
	if err != nil {
		t.Fatalf("BuildInstallPlan pnpm@9.15.0: %v", err)
	}
	if len(plan.Steps) != 1 || plan.Steps[0].Phase != "install" {
		t.Fatalf("unexpected steps: %+v", plan.Steps)
	}
	cmd := plan.Steps[0].Command
	if !strings.Contains(cmd, `npm install -g --no-audit --no-fund 'pnpm@9.15.0'`) {
		t.Errorf("command missing pkg@version: %s", cmd)
	}
	if !strings.Contains(plan.Steps[0].Label, "pnpm@9.15.0") {
		t.Errorf("label = %q", plan.Steps[0].Label)
	}

	// Scoped package + dist-tag.
	plan, err = BuildInstallPlan("claude-code", plat, "next")
	if err != nil {
		t.Fatalf("BuildInstallPlan claude-code@next: %v", err)
	}
	if !strings.Contains(plan.Steps[0].Command, `'@anthropic-ai/claude-code@next'`) {
		t.Errorf("scoped command: %s", plan.Steps[0].Command)
	}

	// Empty / latest → legacy command without @latest suffix.
	legacy, err := BuildInstallPlan("pnpm", plat)
	if err != nil {
		t.Fatalf("legacy: %v", err)
	}
	if !strings.Contains(legacy.Steps[0].Command, `npm install -g --no-audit --no-fund 'pnpm'`) {
		t.Errorf("legacy command: %s", legacy.Steps[0].Command)
	}
	latest, err := BuildInstallPlan("pnpm", plat, "latest")
	if err != nil {
		t.Fatalf("latest: %v", err)
	}
	if latest.Steps[0].Command != legacy.Steps[0].Command {
		t.Errorf("latest should equal legacy:\n%s\n%s", latest.Steps[0].Command, legacy.Steps[0].Command)
	}

	// Fallback ~/.npm-global branch keeps @version too.
	noSudo := HostPlatform{OS: "Linux", Distro: "ubuntu", PkgManager: "apt", Sudo: "none", User: "ubuntu", Node: "v24.24.0"}
	plan, err = BuildInstallPlan("pnpm", noSudo, "9.15.0")
	if err != nil {
		t.Fatalf("no-sudo: %v", err)
	}
	if !strings.Contains(plan.Steps[0].Command, `NPM_CONFIG_PREFIX="$NPM_GLOBAL"`) || !strings.Contains(plan.Steps[0].Command, `'pnpm@9.15.0'`) {
		t.Errorf("no-sudo command: %s", plan.Steps[0].Command)
	}

	// needsNode prep still installs lts/* even when tool version is pinned.
	noNode := HostPlatform{OS: "Linux", Distro: "ubuntu", PkgManager: "apt", Sudo: "passwordless", User: "ubuntu"}
	plan, err = BuildInstallPlan("pnpm", noNode, "9.15.0")
	if err != nil {
		t.Fatalf("prep: %v", err)
	}
	if !plan.NeedsNodePrep || len(plan.Steps) != 2 || plan.Steps[0].Phase != "prep" {
		t.Fatalf("expected prep + install: %+v", plan.Steps)
	}
	if !strings.Contains(plan.Steps[0].Command, `nvm install 'lts/*'`) {
		t.Errorf("prep should use lts/*: %s", plan.Steps[0].Command)
	}
	if !strings.Contains(plan.Steps[1].Command, `'pnpm@9.15.0'`) {
		t.Errorf("install should use pinned version: %s", plan.Steps[1].Command)
	}
}

func TestBuildInstallPlanNvmVersion(t *testing.T) {
	plat := HostPlatform{OS: "Linux", Distro: "ubuntu", PkgManager: "apt", Sudo: "passwordless", User: "ubuntu", Node: "v24.24.0", Nvm: true}
	for _, spec := range []string{"lts/jod", "22", "22.11.0", "node"} {
		plan, err := BuildInstallPlan("nodejs", plat, spec)
		if err != nil {
			t.Fatalf("BuildInstallPlan nodejs %s: %v", spec, err)
		}
		if len(plan.Steps) != 1 || plan.Steps[0].Phase != "install" {
			t.Fatalf("nodejs steps: %+v", plan.Steps)
		}
		cmd := plan.Steps[0].Command
		want := `nvm install '` + spec + `' && nvm alias default '` + spec + `' && nvm use '` + spec + `'`
		if !strings.Contains(cmd, want) {
			t.Errorf("spec %s: command missing %q: %s", spec, want, cmd)
		}
		if !strings.Contains(plan.Steps[0].Label, spec) {
			t.Errorf("spec %s: label = %q", spec, plan.Steps[0].Label)
		}
	}
	// Empty and lts/* keep the legacy LTS snippet.
	legacy, _ := BuildInstallPlan("nodejs", plat)
	lts, _ := BuildInstallPlan("nodejs", plat, "lts/*")
	if legacy.Steps[0].Command != lts.Steps[0].Command {
		t.Error("lts/* should equal default")
	}
	if !strings.Contains(legacy.Steps[0].Command, `nvm install 'lts/*'`) {
		t.Errorf("legacy nvm command: %s", legacy.Steps[0].Command)
	}
	if legacy.Steps[0].Label != "通过 nvm 确认 / 升级 Node.js LTS" {
		t.Errorf("legacy label = %q", legacy.Steps[0].Label)
	}
}

func TestBuildInstallPlanAptVersion(t *testing.T) {
	plat := HostPlatform{OS: "Linux", Distro: "ubuntu", PkgManager: "apt", Sudo: "passwordless", User: "ubuntu", Node: "v24.24.0"}
	plan, err := BuildInstallPlan("jq", plat, "1.6-2.1ubuntu3")
	if err != nil {
		t.Fatalf("jq version: %v", err)
	}
	cmd := plan.Steps[0].Command
	for _, want := range []string{"apt-get install -y -qq --allow-downgrades", "'jq=1.6-2.1ubuntu3'"} {
		if !strings.Contains(cmd, want) {
			t.Errorf("apt command missing %q: %s", want, cmd)
		}
	}
	if !strings.Contains(plan.Steps[0].Label, "jq=1.6-2.1ubuntu3") {
		t.Errorf("label = %q", plan.Steps[0].Label)
	}
	legacy, err := BuildInstallPlan("jq", plat)
	if err != nil {
		t.Fatalf("legacy: %v", err)
	}
	if strings.Contains(legacy.Steps[0].Command, "--allow-downgrades") || strings.Contains(legacy.Steps[0].Command, "jq=") {
		t.Errorf("legacy apt command should not pin version: %s", legacy.Steps[0].Command)
	}
	if !strings.Contains(legacy.Steps[0].Command, "apt-get install -y -qq -o Dpkg::Options::=--force-confdef") {
		t.Errorf("legacy apt command changed: %s", legacy.Steps[0].Command)
	}
	// Non-apt distro rejects explicit apt version.
	dnf := HostPlatform{OS: "Linux", Distro: "fedora", PkgManager: "dnf", Sudo: "passwordless", User: "fedora"}
	if _, err := BuildInstallPlan("jq", dnf, "1.6"); err == nil {
		t.Error("expected error for pinned apt version on dnf")
	}
}

func TestBuildInstallPlanRejectsInjection(t *testing.T) {
	plat := HostPlatform{OS: "Linux", Distro: "ubuntu", PkgManager: "apt", Sudo: "passwordless", User: "ubuntu", Node: "v24.24.0"}
	for _, tool := range []string{"pnpm", "nodejs", "jq"} {
		for _, bad := range []string{"1.0; rm -rf /", "1.0 ' ; id", "$(id)", "1.0 2.0", "a\nb"} {
			if _, err := BuildInstallPlan(tool, plat, bad); err == nil {
				t.Errorf("BuildInstallPlan(%s, %q) = nil error, want rejection", tool, bad)
			}
		}
	}
}

func TestVersionMatches(t *testing.T) {
	cases := []struct {
		installed, target string
		want              bool
	}{
		{"v24.24.0", "24.24.0", true},
		{"v24.24.0 · npm 11.21.3", "24", true},
		{"v24.24.0 · npm 11.21.3", "22", false},
		{"9.15.0", "9.15.0", true},
		{"v9.15.0", "9.15", true},
		{"9.15.0", "9.1", false},
		{"1.6-2.1ubuntu3.4", "1.6-2.1ubuntu3.4", true},
		{"1.6-2.1ubuntu3.4", "1.6-2.1ubuntu3", false}, // next char is '.', allowed? boundary '.' → true actually
		{"", "1.0.0", false},
		{"1.0.0", "", false},
		{"2.4.3", "2", true},
		{"2.4.3", "2.4.4", false},
	}
	for _, c := range cases {
		got := VersionMatches(c.installed, c.target)
		if c.installed == "1.6-2.1ubuntu3.4" && c.target == "1.6-2.1ubuntu3" {
			// boundary rule treats '.' as a version separator, so prefix matches.
			if !got {
				t.Errorf("VersionMatches(%q,%q)=false, want true (prefix boundary)", c.installed, c.target)
			}
			continue
		}
		if got != c.want {
			t.Errorf("VersionMatches(%q,%q)=%v, want %v", c.installed, c.target, got, c.want)
		}
	}
}

func TestParseAptVersions(t *testing.T) {
	madison := strings.Join([]string{
		"        jq | 1.6-2.1ubuntu3.4 | https://mirrors.tuna.tsinghua.edu.cn/ubuntu jammy-updates/main amd64 Packages",
		"        jq | 1.6-2.1ubuntu3.4 | https://mirrors.tuna.tsinghua.edu.cn/ubuntu jammy-security/main amd64 Packages",
		"        jq | 1.6-2.1ubuntu3 | https://mirrors.tuna.tsinghua.edu.cn/ubuntu jammy/main amd64 Packages",
	}, "\n")
	policy := strings.Join([]string{
		"jq:",
		"  Installed: 1.6-2.1ubuntu3.4",
		"  Candidate: 1.6-2.1ubuntu3.4",
		"  Version table:",
		" *** 1.6-2.1ubuntu3.4 500",
		"        500 https://mirrors.tuna.tsinghua.edu.cn/ubuntu jammy-updates/main amd64 Packages",
		"     1.6-2.1ubuntu3 500",
		"        500 https://mirrors.tuna.tsinghua.edu.cn/ubuntu jammy/main amd64 Packages",
	}, "\n")
	cand, vers := parseAptVersions(madison, policy)
	if cand != "1.6-2.1ubuntu3.4" {
		t.Fatalf("candidate = %q", cand)
	}
	if len(vers) != 2 {
		t.Fatalf("versions = %+v", vers)
	}
	if vers[0].Version != "1.6-2.1ubuntu3.4" || !vers[0].IsLatest {
		t.Errorf("first version = %+v", vers[0])
	}
	if !strings.Contains(vers[0].Repo, "jammy-updates") {
		t.Errorf("repo = %q", vers[0].Repo)
	}
	// Policy-only fallback (madison empty).
	cand2, vers2 := parseAptVersions("", policy)
	if cand2 != "1.6-2.1ubuntu3.4" || len(vers2) < 2 {
		t.Fatalf("policy fallback: cand=%q vers=%+v", cand2, vers2)
	}
	// Empty output.
	cand3, vers3 := parseAptVersions("", "N: Unable to locate package nope\n")
	if cand3 != "" || len(vers3) != 0 {
		t.Fatalf("empty: cand=%q vers=%+v", cand3, vers3)
	}
}

func TestQueryNvmVersionsRemoteAndFallback(t *testing.T) {
	origURL, origClient, origTTL := nodeDistURL, nodeHTTPClient, nodeDistTTL
	t.Cleanup(func() {
		nodeDistURL, nodeHTTPClient, nodeDistTTL = origURL, origClient, origTTL
		nodeDistMu.Lock()
		nodeDistCache = nil
		nodeDistMu.Unlock()
	})
	nodeDistTTL = 0

	// Remote success with a small synthetic index.json.
	payload := `[
	  {"version":"v27.0.0","lts":false},
	  {"version":"v26.2.0","lts":"Lithium"},
	  {"version":"v26.1.0","lts":"Lithium"},
	  {"version":"v24.4.0","lts":"Krypton"},
	  {"version":"v24.3.0","lts":"Krypton"},
	  {"version":"v22.5.0","lts":"Jod"},
	  {"version":"v20.9.0","lts":"Iron"},
	  {"version":"v18.1.0","lts":"Hydrogen"}
	]`
	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(payload))
	}))
	defer ts.Close()
	nodeDistURL = ts.URL
	nodeHTTPClient = ts.Client()

	res := queryNvmVersions()
	if res.ToolID != "" { // set by QueryVersions, not here
		t.Errorf("unexpected toolId")
	}
	if res.Note != "" {
		t.Errorf("unexpected note: %s", res.Note)
	}
	if len(res.QuickOptions) == 0 || res.QuickOptions[0] != "lts/*" {
		t.Errorf("quickOptions = %v", res.QuickOptions)
	}
	if !contains(res.QuickOptions, "lts/jod") || !contains(res.QuickOptions, "22") || !contains(res.QuickOptions, "node") {
		t.Errorf("quickOptions missing entries: %v", res.QuickOptions)
	}
	if len(res.LTSNames) == 0 || res.LTSNames[0].Name != "lts/lithium" || res.LTSNames[0].Major != 26 {
		t.Errorf("ltsNames = %+v", res.LTSNames)
	}
	if len(res.Versions) == 0 || res.Versions[0].Version != "26.2.0" || !res.Versions[0].IsLatestLts || res.Versions[0].Codename != "Lithium" {
		t.Errorf("versions[0] = %+v", res.Versions[0])
	}
	foundJod := false
	for _, v := range res.Versions {
		if v.Version == "22.5.0" && v.IsLTS && v.Codename == "Jod" {
			foundJod = true
		}
	}
	if !foundJod {
		t.Errorf("missing lts/jod version in %+v", res.Versions)
	}
	if res.Latest != "27.0.0" {
		t.Errorf("latest = %q", res.Latest)
	}

	// Remote failure → static fallback.
	nodeDistURL = "http://127.0.0.1:1/unreachable"
	nodeHTTPClient = &http.Client{Timeout: 500 * 1e6}
	res2 := queryNvmVersions()
	if res2.Note == "" {
		t.Error("expected fallback note")
	}
	if !contains(res2.QuickOptions, "lts/iron") || !contains(res2.QuickOptions, "lts/*") {
		t.Errorf("fallback quickOptions = %v", res2.QuickOptions)
	}
	if len(res2.LTSNames) < 4 {
		t.Errorf("fallback ltsNames = %+v", res2.LTSNames)
	}
}

func TestFilterVersionOptions(t *testing.T) {
	opts := []VersionOption{
		{Version: "22.5.0", Codename: "Jod", IsLTS: true},
		{Version: "20.9.0", Codename: "Iron", IsLTS: true},
		{Version: "12.30.1", Tag: "latest"},
	}
	if got := FilterVersionOptions(opts, "22"); len(got) != 1 || got[0].Version != "22.5.0" {
		t.Errorf("filter 22 = %+v", got)
	}
	if got := FilterVersionOptions(opts, "iron"); len(got) != 1 || got[0].Version != "20.9.0" {
		t.Errorf("filter iron = %+v", got)
	}
	if got := FilterVersionOptions(opts, ""); len(got) != 3 {
		t.Errorf("empty filter = %+v", got)
	}
}

func contains(list []string, s string) bool {
	for _, x := range list {
		if x == s {
			return true
		}
	}
	return false
}
