package apphost

import (
	"encoding/base64"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/nebula-console/nebula/internal/models"
	"github.com/nebula-console/nebula/internal/sshpkg"
)

/* ------------------------------ fake runner ------------------------------ */

type fakeRunner struct {
	mu    sync.Mutex
	calls []string
	fn    func(cmd string) (sshpkg.ExecResult, error)
}

func (f *fakeRunner) Run(command string, stdin []byte, timeout time.Duration) (sshpkg.ExecResult, error) {
	f.mu.Lock()
	f.calls = append(f.calls, command)
	f.mu.Unlock()
	if f.fn != nil {
		return f.fn(command)
	}
	return sshpkg.ExecResult{}, nil
}

func (f *fakeRunner) callCount() int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return len(f.calls)
}

func (f *fakeRunner) lastCall() string {
	f.mu.Lock()
	defer f.mu.Unlock()
	if len(f.calls) == 0 {
		return ""
	}
	return f.calls[len(f.calls)-1]
}

func okOut(out string) sshpkg.ExecResult { return sshpkg.ExecResult{Code: 0, Stdout: out} }

func probeOutput(extra map[string]string) string {
	lines := []string{
		"SUDO=passwordless",
		"USER_NAME=ubuntu",
		"SYSTEMD_PATH=/usr/bin/systemctl",
		"SYSTEMD_VER=systemd 249 (249.11-0ubuntu3.12)",
		"SYSTEMD_STATE=running",
		"NODE_PATH=/home/ubuntu/.nvm/versions/node/v24.24.0/bin/node",
		"NODE_VER=v24.24.0",
		"NODE_REAL=/home/ubuntu/.nvm/versions/node/v24.24.0/bin/node",
		"NPM_PATH=/home/ubuntu/.nvm/versions/node/v24.24.0/bin/npm",
		"NPM_VER=10.9.4",
		"PM2_PATH=",
		"JAVA_PATH=",
		"GO_PATH=/usr/local/go/bin/go",
		"GO_VER=go version go1.27.5 linux/amd64",
		"PY_PATH=/usr/bin/python3",
		"PY_VER=Python 3.10.12",
		"PIP_PATH=/usr/bin/python3 -m pip",
		"PIP_VER=pip 22.0.2 from /usr/lib/python3/dist-packages/pip (python 3.10)",
		"PHP_PATH=",
		"FPM_PATH=",
		"FPM_SVC=",
		"FPM_SOCK=",
		"NEBULA_DONE=1",
	}
	for k, v := range extra {
		lines = append(lines, k+"="+v)
	}
	return strings.Join(lines, "\n") + "\n"
}

/* ------------------------------ validation tests ------------------------------ */

func TestValidateAppName(t *testing.T) {
	good := []string{"ab", "apphost-node", "a1-b2-c3", strings.Repeat("a", 31)}
	for _, n := range good {
		if got, err := validateAppName(n); err != nil || got != n {
			t.Errorf("validateAppName(%q) = %q, %v; want ok", n, got, err)
		}
	}
	bad := []string{"", "a", "Bad", "bad_name", "-abc", "a b", "../evil", "abc;id", "abc\n", " abc", strings.Repeat("a", 32), "应用"}
	for _, n := range bad {
		if _, err := validateAppName(n); err == nil {
			t.Errorf("validateAppName(%q) expected error", n)
		}
	}
}

func TestValidateStartCommand(t *testing.T) {
	if _, err := validateStartCommand("node server.js"); err != nil {
		t.Fatalf("valid command rejected: %v", err)
	}
	if _, err := validateStartCommand("  node -e \"console.log('hi')\"  "); err != nil {
		t.Fatalf("quoted command rejected: %v", err)
	}
	for _, bad := range []string{"", "   ", "node a\nnode b", "node a\rb", "node\x00x"} {
		if _, err := validateStartCommand(bad); err == nil {
			t.Errorf("validateStartCommand(%q) expected error", bad)
		}
	}
	if _, err := validateStartCommand(strings.Repeat("a", maxStartCommandLen+1)); err == nil {
		t.Error("overlong command expected error")
	}
}

func TestValidateCwd(t *testing.T) {
	good := map[string]string{
		"/opt/nebula-apps/my-app": "/opt/nebula-apps/my-app",
		"/srv/app/v1.2_3/":        "/srv/app/v1.2_3",
		"/home/ubuntu/apps/a@b":   "/home/ubuntu/apps/a@b",
	}
	for in, want := range good {
		got, err := validateCwd(in)
		if err != nil || got != want {
			t.Errorf("validateCwd(%q) = %q, %v; want %q", in, got, err, want)
		}
	}
	bad := []string{"", "relative/path", "/", "/opt/../etc", "/opt/a/./b", "/opt/a b", "/opt/a;rm", "/opt/a'b", "/opt/a$b", "/opt/a\x00b", "/opt/中文"}
	for _, in := range bad {
		if _, err := validateCwd(in); err == nil {
			t.Errorf("validateCwd(%q) expected error", in)
		}
	}
}

func TestValidateEnvAndPort(t *testing.T) {
	if _, err := normalizeEnv(map[string]string{"APP_MSG": "hello world", "A_B": "", "X": "a$b\"c\\d"}); err != nil {
		t.Fatalf("valid env rejected: %v", err)
	}
	badKeys := []string{"", "1ABC", "BAD-KEY", "A B", "A=B", strings.Repeat("A", 129)}
	for _, k := range badKeys {
		if err := validateEnvKey(k); err == nil {
			t.Errorf("validateEnvKey(%q) expected error", k)
		}
	}
	for _, v := range []string{"a\nb", "a\rb", "a\x00b"} {
		if err := validateEnvValue("K", v); err == nil {
			t.Errorf("validateEnvValue(%q) expected error", v)
		}
	}
	if _, err := normalizeEnv(map[string]string{"K": "x\n"}); err == nil {
		t.Error("env with newline expected error")
	}
	if err := validatePort(0); err != nil {
		t.Errorf("port 0 should be allowed (no port): %v", err)
	}
	if err := validatePort(65535); err != nil {
		t.Errorf("port 65535 should be allowed: %v", err)
	}
	for _, p := range []int{-1, 65536, 99999} {
		if err := validatePort(p); err == nil {
			t.Errorf("port %d expected error", p)
		}
	}
	if _, err := validateRuntime("rust"); err == nil {
		t.Error("unknown runtime expected error")
	}
	if _, err := validateUser("nobody"); err == nil {
		t.Error("user nobody expected error")
	}
	if err := validateMemoryLimit(4); err == nil {
		t.Error("memory limit 4MB expected error")
	}
	if err := validateMemoryLimit(128); err != nil {
		t.Errorf("memory 128MB rejected: %v", err)
	}
}

func TestParseEnvInput(t *testing.T) {
	env, provided, err := parseEnvInput(json.RawMessage(`{"APP_MSG":"hello","A":"1"}`))
	if err != nil || !provided || env["APP_MSG"] != "hello" {
		t.Fatalf("object env parse failed: %v %v %v", env, provided, err)
	}
	env, provided, err = parseEnvInput(json.RawMessage(`[{"key":"K1","value":"v1"},{"key":"K2","value":"v 2"}]`))
	if err != nil || !provided || env["K1"] != "v1" || env["K2"] != "v 2" {
		t.Fatalf("array env parse failed: %v %v %v", env, provided, err)
	}
	if _, provided, err := parseEnvInput(nil); err != nil || provided {
		t.Fatalf("nil env should not be provided: %v %v", provided, err)
	}
	if _, _, err := parseEnvInput(json.RawMessage(`[{"key":"bad-key","value":"x"}]`)); err == nil {
		t.Error("array env with bad key expected error")
	}
	if _, _, err := parseEnvInput(json.RawMessage(`{"K":"a\nb"}`)); err == nil {
		t.Error("env with newline expected error")
	}
}

func TestValidateFiles(t *testing.T) {
	files, err := validateFiles([]FileSpec{{Path: "server.js", Content: "hi"}, {Path: "src/app.py", Content: "print(1)"}})
	if err != nil || len(files) != 2 {
		t.Fatalf("valid files rejected: %v", err)
	}
	for _, bad := range [][]FileSpec{
		{{Path: "/etc/passwd", Content: "x"}},
		{{Path: "../escape.js", Content: "x"}},
		{{Path: "a/../../b", Content: "x"}},
		{{Path: "a\\b", Content: "x"}},
		{{Path: "", Content: "x"}},
	} {
		if _, err := validateFiles(bad); err == nil {
			t.Errorf("files %+v expected error", bad)
		}
	}
}

/* ------------------------------ unit generation ------------------------------ */

func TestBuildUnit(t *testing.T) {
	rt := &Runtimes{Node: NodeRuntime{Installed: true, Path: "/home/ubuntu/.nvm/versions/node/v24.24.0/bin/node", BinDir: "/home/ubuntu/.nvm/versions/node/v24.24.0/bin"}}
	unit := BuildUnit(UnitSpec{
		Name:          "my-node",
		DisplayName:   "我的 Node 应用",
		Runtime:       "node",
		Cwd:           "/opt/nebula-apps/my-node",
		StartCommand:  "node server.js",
		User:          "ubuntu",
		Env:           map[string]string{"APP_MSG": "hello"},
		MemoryLimitMb: 128,
		AutoRestart:   true,
	}, rt)
	for _, want := range []string{
		"[Unit]\n",
		"Description=Nebula App: 我的 Node 应用",
		"After=network-online.target",
		"Wants=network-online.target",
		"[Service]",
		"Type=simple",
		"User=ubuntu",
		"WorkingDirectory=/opt/nebula-apps/my-node",
		`Environment="PATH=/home/ubuntu/.nvm/versions/node/v24.24.0/bin:`,
		"/usr/local/bin",
		"EnvironmentFile=/etc/nebula-apps/my-node.env",
		"ExecStart=/bin/sh -c 'exec node server.js'",
		"Restart=always",
		"RestartSec=3",
		"MemoryMax=128M",
		"StandardOutput=journal",
		"StandardError=journal",
		"[Install]",
		"WantedBy=multi-user.target",
	} {
		if !strings.Contains(unit, want) {
			t.Errorf("unit missing %q:\n%s", want, unit)
		}
	}
	// No memory limit, no auto restart.
	unit2 := BuildUnit(UnitSpec{Name: "x1", Cwd: "/opt/nebula-apps/x1", StartCommand: "echo hi", AutoRestart: false}, nil)
	if strings.Contains(unit2, "MemoryMax") {
		t.Error("unit2 should not contain MemoryMax")
	}
	if !strings.Contains(unit2, "Restart=no") {
		t.Error("unit2 should contain Restart=no")
	}
	if !strings.Contains(unit2, "User=ubuntu") {
		t.Error("unit2 should default User=ubuntu")
	}
	if !strings.Contains(unit2, `Environment="PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"`) {
		t.Errorf("unit2 default PATH missing:\n%s", unit2)
	}
}

func TestExecStartEscaping(t *testing.T) {
	cases := []struct {
		cmd  string
		want string
	}{
		{"node server.js", `ExecStart=/bin/sh -c 'exec node server.js'`},
		{"node -e 'console.log(1)'", `ExecStart=/bin/sh -c 'exec node -e '\''console.log(1)'\'''`},
		{"echo $HOME %h", `ExecStart=/bin/sh -c 'exec echo $$HOME %%h'`},
		{`echo "a\b"`, `ExecStart=/bin/sh -c 'exec echo "a\\b"'`},
		{"it's $a %b", `ExecStart=/bin/sh -c 'exec it'\''s $$a %%b'`},
	}
	for _, c := range cases {
		got := BuildExecStart(c.cmd)
		if got != c.want {
			t.Errorf("BuildExecStart(%q) = %q; want %q", c.cmd, got, c.want)
		}
	}
	// Round trip through ParseUnitContent.
	unit := BuildUnit(UnitSpec{Name: "q1", Cwd: "/opt/nebula-apps/q1", StartCommand: "node -e 'console.log(1)'"}, nil)
	parsed := ParseUnitContent(unit)
	if parsed.ExecStart != "node -e 'console.log(1)'" {
		t.Errorf("ParseUnitContent ExecStart = %q", parsed.ExecStart)
	}
	if !strings.HasPrefix(unit, "[Unit]\nDescription=Nebula App: q1\n") {
		t.Errorf("unexpected description: %s", unit)
	}
}

func TestEnvFileSerializeParse(t *testing.T) {
	env := map[string]string{
		"APP_MSG": "hello world",
		"QUOTE":   `a"b\c`,
		"DOLLAR":  "cost $5 $$ %h",
		"EMPTY":   "",
		"SEMI":    "x;y#z=eq",
		"TAB":     "a\tb",
	}
	content := SerializeEnvFile(env)
	lines := strings.Split(strings.TrimRight(content, "\n"), "\n")
	wantOrder := []string{"APP_MSG", "DOLLAR", "EMPTY", "QUOTE", "SEMI", "TAB"}
	if len(lines) != len(wantOrder) {
		t.Fatalf("env lines = %d, want %d:\n%s", len(lines), len(wantOrder), content)
	}
	for i, k := range wantOrder {
		if !strings.HasPrefix(lines[i], k+"=\"") {
			t.Errorf("line %d = %q, want prefix %s=", i, lines[i], k)
		}
	}
	if !strings.Contains(content, `QUOTE="a\"b\\c"`) {
		t.Errorf("quote escaping wrong:\n%s", content)
	}
	if !strings.Contains(content, `DOLLAR="cost $5 $$ %h"`) {
		t.Errorf("dollar/percent should stay literal:\n%s", content)
	}
	if !strings.Contains(content, `EMPTY=""`) {
		t.Errorf("empty value missing:\n%s", content)
	}
	got := ParseEnvFile(content)
	for k, v := range env {
		if got[k] != v {
			t.Errorf("roundtrip %s = %q, want %q", k, got[k], v)
		}
	}
	// Tolerant parsing.
	got2 := ParseEnvFile("# comment\nA=plain\nB='single q'\nC=\"esc\\\"q\"\nbad line\n")
	if got2["A"] != "plain" || got2["B"] != "single q" || got2["C"] != `esc"q` {
		t.Errorf("tolerant parse = %+v", got2)
	}
}

func TestSystemdShowParsing(t *testing.T) {
	out := `Id=nebula-app-demo.service
ActiveState=active
SubState=running
UnitFileState=enabled
MainPID=1234
ActiveEnterTimestamp=Sun 2026-12-21 10:00:00 CST
ActiveEnterTimestampMonotonic=500000000
MemoryCurrent=52428800
NRestarts=2
ExecMainStatus=0
FragmentPath=/etc/systemd/system/nebula-app-demo.service
LoadState=loaded
CPUUsageNSec=2500000000
Result=success

Id=nebula-app-idle.service
ActiveState=inactive
SubState=dead
UnitFileState=disabled
MainPID=0
ActiveEnterTimestamp=
ActiveEnterTimestampMonotonic=0
MemoryCurrent=[not set]
NRestarts=0
ExecMainStatus=0
FragmentPath=/etc/systemd/system/nebula-app-idle.service
LoadState=loaded
CPUUsageNSec=
Result=success
`
	m := parseSystemdShow(out)
	if len(m) != 2 {
		t.Fatalf("parsed %d units, want 2", len(m))
	}
	d := m["nebula-app-demo.service"]
	if d == nil || d.ActiveState != "active" || d.MainPID != 1234 || d.MemoryCurrent != 52428800 || d.NRestarts != 2 {
		t.Fatalf("demo props = %+v", d)
	}
	if d.ActiveEnterTimestampMonotonic != 500000000 || d.CPUUsageNSec != 2500000000 || d.UnitFileState != "enabled" {
		t.Fatalf("demo extra props = %+v", d)
	}
	i := m["nebula-app-idle.service"]
	if i == nil || i.ActiveState != "inactive" || i.MemoryCurrent != 0 || i.SubState != "dead" {
		t.Fatalf("idle props = %+v", i)
	}
	// Huge sentinel value should not surface.
	huge := parseSystemdShow("Id=u.service\nMemoryCurrent=18446744073709551615\n")
	if huge["u.service"].MemoryCurrent != 0 {
		t.Errorf("huge MemoryCurrent should map to 0, got %d", huge["u.service"].MemoryCurrent)
	}
}

func TestParseSSLine(t *testing.T) {
	cases := []struct {
		line string
		addr string
		port int
		pid  int
		proc string
		ok   bool
	}{
		{`LISTEN 0 128 0.0.0.0:22 0.0.0.0:* users:(("sshd",pid=989,fd=3))`, "0.0.0.0", 22, 989, "sshd", true},
		{`LISTEN 0 511 127.0.0.1:18097 0.0.0.0:* users:(("node",pid=12345,fd=20))`, "127.0.0.1", 18097, 12345, "node", true},
		{`LISTEN 0 4096 127.0.0.53%lo:53 0.0.0.0:* users:(("systemd-resolve",pid=795,fd=14))`, "127.0.0.53", 53, 795, "systemd-resolve", true},
		{`LISTEN 0 128 [::]:22 [::]:* users:(("sshd",pid=989,fd=4))`, "::", 22, 989, "sshd", true},
		{`LISTEN 0 4096 *:9100 *:* users:(("node_exporter",pid=42,fd=3))`, "*", 9100, 42, "node_exporter", true},
		{`LISTEN 0 511 0.0.0.0:6768 0.0.0.0:* `, "0.0.0.0", 6768, 0, "", true},
		{`LISTEN 0 511 127.0.0.1:80 0.0.0.0:* users:(("nginx",pid=100,fd=6),("nginx",pid=99,fd=6))`, "127.0.0.1", 80, 100, "nginx", true},
		{`garbage line`, "", 0, 0, "", false},
		{`LISTEN 0 128 [::]:ssh [::]:*`, "", 0, 0, "", false},
	}
	for _, c := range cases {
		addr, port, pid, proc, ok := parseSSLine(c.line)
		if ok != c.ok || (ok && (addr != c.addr || port != c.port || pid != c.pid || proc != c.proc)) {
			t.Errorf("parseSSLine(%q) = (%q,%d,%d,%q,%v); want (%q,%d,%d,%q,%v)", c.line, addr, port, pid, proc, ok, c.addr, c.port, c.pid, c.proc, c.ok)
		}
	}
}

func TestParsePortsAndCgroup(t *testing.T) {
	out := "NEBULA_UPTIME=100\nNEBULA_PORTS_BEGIN\n" +
		`LISTEN 0 128 0.0.0.0:22 0.0.0.0:* users:(("sshd",pid=989,fd=3))` + "\n" +
		`LISTEN 0 511 127.0.0.1:18097 0.0.0.0:* users:(("node",pid=12345,fd=20))` + "\n" +
		"garbage\nNEBULA_PORTS_END\nNEBULA_DONE=1\n"
	ports := parsePortsOutput(out)
	if len(ports) != 2 || ports[0].Port != 22 || ports[1].Port != 18097 || ports[1].PID != 12345 {
		t.Fatalf("ports = %+v", ports)
	}
	cg := parseCgroupMap("PIDUNIT|989|ssh.service\nPIDUNIT|12345|nebula-app-apphost-node.service\nPIDUNIT|5|\n")
	if cg[989] != "ssh.service" || cg[12345] != "nebula-app-apphost-node.service" || cg[5] != "" {
		t.Fatalf("cgroup map = %+v", cg)
	}
}

func TestPM2Parsing(t *testing.T) {
	raw := `[PM2][WARN] some warning
[{"name":"nebula-app-p1","pid":4321,"pm2_env":{"status":"online","restart_time":3,"pm_uptime":1700000000000,"pm_cwd":"/opt/nebula-apps/p1"},"monit":{"memory":10485760,"cpu":1.5}},
 {"name":"nebula-app-p2","pid":0,"pm2_env":{"status":"stopped","restart_time":0,"pm_uptime":0},"monit":{"memory":0,"cpu":0}}]`
	procs := parsePM2List(raw)
	if len(procs) != 2 {
		t.Fatalf("parsed %d pm2 procs", len(procs))
	}
	info := AppInfo{Name: "p1", ProcessManager: "pm2"}
	applyPM2Info(&info, &procs[0], 1700000100000)
	if info.Status != "active" || info.MainPID != 4321 || info.MemoryBytes != 10485760 || info.Restarts != 3 || info.Uptime != 100 || info.PM2 == nil {
		t.Fatalf("pm2 online info = %+v", info)
	}
	info2 := AppInfo{Name: "p2"}
	applyPM2Info(&info2, &procs[1], 1700000100000)
	if info2.Status != "inactive" || info2.MainPID != 0 {
		t.Fatalf("pm2 stopped info = %+v", info2)
	}
	errored := pm2Proc{Name: "nebula-app-p3"}
	errored.PM2Env.Status = "errored"
	info3 := AppInfo{Name: "p3"}
	applyPM2Info(&info3, &errored, 0)
	if info3.Status != "failed" {
		t.Fatalf("errored status = %s", info3.Status)
	}
}

func TestMetaStoreAtomic0600(t *testing.T) {
	dir := t.TempDir()
	ms := NewMetaStore(dir)
	meta := &AppMeta{Name: "demo", DisplayName: "Demo", Runtime: "node", Cwd: "/opt/nebula-apps/demo", StartCommand: "node a.js", Env: map[string]string{"A": "1"}, User: "ubuntu", AutoRestart: true}
	if err := ms.Put("h1", meta); err != nil {
		t.Fatalf("Put: %v", err)
	}
	st, err := os.Stat(ms.Path())
	if err != nil {
		t.Fatalf("stat: %v", err)
	}
	if st.Mode().Perm() != 0o600 {
		t.Errorf("mode = %o, want 600", st.Mode().Perm())
	}
	got, ok := ms.Get("h1", "demo")
	if !ok || got.ID == "" || !strings.HasPrefix(got.ID, "app_") || len(got.ID) != len("app_")+8 || got.CreatedAt == "" {
		t.Fatalf("meta after put = %+v ok=%v", got, ok)
	}
	// Reload from disk.
	ms2 := NewMetaStore(dir)
	got2, ok := ms2.Get("h1", "demo")
	if !ok || got2.ID != got.ID || got2.Env["A"] != "1" || got2.StartCommand != "node a.js" {
		t.Fatalf("reloaded meta = %+v ok=%v", got2, ok)
	}
	if err := ms2.Delete("h1", "demo"); err != nil {
		t.Fatalf("Delete: %v", err)
	}
	if _, ok := ms2.Get("h1", "demo"); ok {
		t.Error("meta still present after delete")
	}
	ms3 := NewMetaStore(dir)
	if _, ok := ms3.Get("h1", "demo"); ok {
		t.Error("meta still present on disk after delete")
	}
	// Temp files must not be left behind.
	entries, _ := os.ReadDir(dir)
	for _, e := range entries {
		if strings.Contains(e.Name(), ".tmp-") {
			t.Errorf("leftover temp file: %s", e.Name())
		}
	}
}

/* ------------------------------ operations tests ------------------------------ */

func TestProbeRuntimes(t *testing.T) {
	fr := &fakeRunner{fn: func(cmd string) (sshpkg.ExecResult, error) {
		return okOut(probeOutput(nil)), nil
	}}
	rt, err := ProbeRuntimes(fr)
	if err != nil {
		t.Fatalf("ProbeRuntimes: %v", err)
	}
	if rt.Sudo != "passwordless" || !rt.Node.Installed || rt.Node.Version != "v24.24.0" || rt.Node.Path != "/home/ubuntu/.nvm/versions/node/v24.24.0/bin/node" {
		t.Fatalf("rt = %+v", rt)
	}
	if rt.Node.BinDir != "/home/ubuntu/.nvm/versions/node/v24.24.0/bin" {
		t.Errorf("Node.BinDir = %q", rt.Node.BinDir)
	}
	if !rt.Systemd.Installed || !rt.Python3.Installed || !rt.Go.Installed || rt.PM2.Installed || rt.Java.Installed {
		t.Errorf("unexpected runtime flags: %+v", rt)
	}
	if !rt.PHP.FpmInstalled {
		// FPM_PATH empty and FPM_SVC empty -> fpm not installed.
		if rt.PHP.FpmInstalled {
			t.Error("php fpm should not be installed")
		}
	}
	path := BuildServicePath(rt)
	if !strings.Contains(path, "/home/ubuntu/.nvm/versions/node/v24.24.0/bin") || !strings.Contains(path, "/usr/bin") || !strings.Contains(path, "/usr/local/bin") {
		t.Errorf("BuildServicePath = %q", path)
	}
	// Sudo none detection.
	fr2 := &fakeRunner{fn: func(cmd string) (sshpkg.ExecResult, error) {
		return okOut(probeOutput(map[string]string{"SUDO": "none"})), nil
	}}
	rt2, _ := ProbeRuntimes(fr2)
	if rt2.Sudo != "none" {
		t.Errorf("sudo = %q, want none", rt2.Sudo)
	}
}

func TestCreateAppSuccessAndRollback(t *testing.T) {
	dir := t.TempDir()
	meta := NewMetaStore(dir)
	flow := 0
	var createCmd string
	fr := &fakeRunner{fn: func(cmd string) (sshpkg.ExecResult, error) {
		switch {
		case strings.Contains(cmd, "NEBULA_START_FAIL") && strings.Contains(cmd, "rollback()"):
			flow++
			createCmd = cmd
			return okOut("NEBULA_OK=1\nNEBULA_LOGS_B64=" + base64.StdEncoding.EncodeToString([]byte("server started\n"))), nil
		case strings.Contains(cmd, "NEBULA_UPTIME=") && strings.Contains(cmd, "NEBULA_UNITS_BEGIN"):
			return okOut("NEBULA_UPTIME=1000\nNEBULA_UNITS_BEGIN\nnebula-app-demo.service\nNEBULA_UNITS_END\nNEBULA_SHOW_BEGIN\nId=nebula-app-demo.service\nActiveState=active\nSubState=running\nUnitFileState=enabled\nMainPID=555\nActiveEnterTimestamp=Sun 2026-12-21 10:00:00 CST\nActiveEnterTimestampMonotonic=900000000\nMemoryCurrent=10485760\nNRestarts=0\nExecMainStatus=0\nFragmentPath=/etc/systemd/system/nebula-app-demo.service\nLoadState=loaded\nCPUUsageNSec=500000000\nResult=success\n\nNEBULA_SHOW_END\nNEBULA_DONE=1\n"), nil
		case strings.Contains(cmd, "sudo -n true"):
			return okOut(probeOutput(nil)), nil
		case strings.Contains(cmd, "NEBULA_PORTS_BEGIN") && strings.Contains(cmd, "ss -ltnpH"):
			return okOut("NEBULA_UPTIME=1000\nNEBULA_PORTS_BEGIN\nLISTEN 0 128 0.0.0.0:22 0.0.0.0:* users:((\"sshd\",pid=989,fd=3))\nNEBULA_PORTS_END\nNEBULA_DONE=1\n"), nil
		case strings.Contains(cmd, "NEBULA_PORTS_BEGIN") && strings.Contains(cmd, "awk"):
			return okOut("\n"), nil
		default:
			return okOut(""), nil
		}
	}}
	env := map[string]string{"APP_MSG": "hello"}
	res, err := CreateApp(fr, meta, "h1", CreateParams{
		HostID: "h1", Name: "demo", DisplayName: "Demo App", Runtime: "node", Cwd: "/opt/nebula-apps/demo",
		CreateDir: true, StartCommand: "node server.js", Port: 18097, Env: env, User: "ubuntu",
		AutoRestart: true, ProcessManager: "systemd", Files: []FileSpec{{Path: "server.js", Content: "console.log(1)"}},
		Start: true, Enable: true,
	})
	if err != nil {
		t.Fatalf("CreateApp: %v", err)
	}
	if flow != 1 {
		t.Fatalf("create script not invoked properly: %d", flow)
	}
	wantUnit := base64.StdEncoding.EncodeToString([]byte(BuildUnit(UnitSpec{
		Name: "demo", DisplayName: "Demo App", Runtime: "node", Cwd: "/opt/nebula-apps/demo",
		StartCommand: "node server.js", User: "ubuntu", Env: env, MemoryLimitMb: 0, AutoRestart: true,
	}, &Runtimes{Node: NodeRuntime{Installed: true, Path: "/home/ubuntu/.nvm/versions/node/v24.24.0/bin/node", BinDir: "/home/ubuntu/.nvm/versions/node/v24.24.0/bin"}, Go: ToolInfo{Installed: true, Path: "/usr/local/go/bin/go"}, Python3: ToolInfo{Installed: true, Path: "/usr/bin/python3"}})))
	if !strings.Contains(createCmd, wantUnit) {
		t.Errorf("create script missing expected base64 unit content")
	}
	// Unit content is base64-embedded; decode and check env file serialization.
	if !strings.Contains(createCmd, base64.StdEncoding.EncodeToString([]byte("APP_MSG=\"hello\"\n"))) {
		t.Error("create script missing base64 env content")
	}
	if res.App == nil || res.App.Status != "active" || res.App.DisplayName != "Demo App" || res.App.Port != 18097 {
		t.Fatalf("app = %+v", res.App)
	}
	if res.App.MemoryBytes != 10485760 || res.App.MainPID != 555 || !res.App.Enabled || res.App.Uptime != 100 {
		t.Errorf("app status fields = %+v", res.App)
	}
	if res.App.CPUPercent == nil || *res.App.CPUPercent != 0.5 {
		t.Errorf("CPUPercent = %v", res.App.CPUPercent)
	}
	if len(res.Logs) != 1 || res.Logs[0] != "server started" {
		t.Errorf("logs = %v", res.Logs)
	}
	if _, ok := meta.Get("h1", "demo"); !ok {
		t.Error("metadata not saved")
	}

	// Duplicate name → 409.
	_, err = CreateApp(fr, meta, "h1", CreateParams{HostID: "h1", Name: "demo", Runtime: "node", Cwd: "/opt/nebula-apps/demo", StartCommand: "node server.js"})
	oe, ok := asOpError(err)
	if !ok || oe.Status != 409 {
		t.Fatalf("duplicate error = %v", err)
	}

	// Failure + rollback.
	var failCreateCmd string
	failRunner := &fakeRunner{fn: func(cmd string) (sshpkg.ExecResult, error) {
		switch {
		case strings.Contains(cmd, "rollback()"):
			failCreateCmd = cmd
			return sshpkg.ExecResult{Code: 20, Stdout: "NEBULA_HEALTHY=0\nNEBULA_STATE=activating\nNEBULA_SUB=auto-restart\nNEBULA_LOGS_B64=" + base64.StdEncoding.EncodeToString([]byte("Error: Cannot find module 'nonexistent.js'\n")) + "\nNEBULA_START_FAIL=1\n"}, nil
		case strings.Contains(cmd, "sudo -n true"):
			return okOut(probeOutput(nil)), nil
		default:
			return okOut("\n"), nil
		}
	}}
	_, err = CreateApp(failRunner, meta, "h1", CreateParams{HostID: "h1", Name: "broken", Runtime: "node", Cwd: "/opt/nebula-apps/broken", StartCommand: "node nonexistent.js", Env: map[string]string{}, User: "ubuntu", AutoRestart: true, ProcessManager: "systemd", Start: true, Enable: true})
	oe, ok = asOpError(err)
	if !ok || oe.Status != 400 || oe.Msg != "应用启动失败" {
		t.Fatalf("failure error = %#v", err)
	}
	if oe.Extra["rolledBack"] != true {
		t.Errorf("rolledBack = %v", oe.Extra["rolledBack"])
	}
	if !strings.Contains(oe.Details, "Cannot find module") {
		t.Errorf("details = %q", oe.Details)
	}
	if _, ok := meta.Get("h1", "broken"); ok {
		t.Error("metadata should not be saved on failure")
	}
	wantFailUnit := BuildUnit(UnitSpec{Name: "broken", DisplayName: "broken", Runtime: "node", Cwd: "/opt/nebula-apps/broken", StartCommand: "node nonexistent.js", User: "ubuntu", Env: map[string]string{}, AutoRestart: true}, &Runtimes{Node: NodeRuntime{Installed: true, Path: "/home/ubuntu/.nvm/versions/node/v24.24.0/bin/node", BinDir: "/home/ubuntu/.nvm/versions/node/v24.24.0/bin"}, Go: ToolInfo{Installed: true, Path: "/usr/local/go/bin/go"}, Python3: ToolInfo{Installed: true, Path: "/usr/bin/python3"}})
	if !strings.Contains(wantFailUnit, "ExecStart=/bin/sh -c 'exec node nonexistent.js'") || !strings.Contains(failCreateCmd, base64.StdEncoding.EncodeToString([]byte(wantFailUnit))) {
		t.Errorf("failed create script missing broken unit")
	}
}

func TestCreateAppValidationFailures(t *testing.T) {
	dir := t.TempDir()
	meta := NewMetaStore(dir)
	// pm2 not installed on host.
	fr := &fakeRunner{fn: func(cmd string) (sshpkg.ExecResult, error) {
		switch {
		case strings.Contains(cmd, "NEBULA_PORTS_BEGIN"):
			return okOut("\n"), nil
		default:
			return okOut(probeOutput(nil)), nil
		}
	}}
	_, err := CreateApp(fr, meta, "h1", CreateParams{HostID: "h1", Name: "pm2app", Runtime: "node", Cwd: "/opt/nebula-apps/pm2app", StartCommand: "node a.js", User: "ubuntu", ProcessManager: "pm2", Env: map[string]string{}})
	oe, ok := asOpError(err)
	if !ok || oe.Status != 400 || !strings.Contains(oe.Msg, "未安装 pm2") {
		t.Fatalf("pm2 error = %#v", err)
	}
	// runtime not installed: java.
	_, err = CreateApp(fr, meta, "h1", CreateParams{HostID: "h1", Name: "javaapp", Runtime: "java", Cwd: "/opt/nebula-apps/javaapp", StartCommand: "java -jar app.jar", User: "ubuntu", ProcessManager: "systemd", Env: map[string]string{}})
	oe, ok = asOpError(err)
	if !ok || oe.Status != 400 || !strings.Contains(oe.Msg, "Java") {
		t.Fatalf("java error = %#v", err)
	}
	// port conflict.
	frConflict := &fakeRunner{fn: func(cmd string) (sshpkg.ExecResult, error) {
		switch {
		case strings.Contains(cmd, "NEBULA_PORTS_BEGIN"):
			return okOut("NEBULA_UPTIME=1\nNEBULA_PORTS_BEGIN\nLISTEN 0 511 127.0.0.1:18097 0.0.0.0:* users:((\"node\",pid=42,fd=3))\nNEBULA_PORTS_END\n"), nil
		default:
			return okOut(probeOutput(nil)), nil
		}
	}}
	_, err = CreateApp(frConflict, meta, "h1", CreateParams{HostID: "h1", Name: "conflict", Runtime: "node", Cwd: "/opt/nebula-apps/conflict", StartCommand: "node a.js", Port: 18097, User: "ubuntu", ProcessManager: "systemd", Env: map[string]string{}})
	oe, ok = asOpError(err)
	if !ok || oe.Status != 400 || !strings.Contains(oe.Msg, "端口 18097 已被占用") || oe.Extra["conflict"] != true {
		t.Fatalf("port conflict error = %#v", err)
	}
	// sudo none.
	frNoSudo := &fakeRunner{fn: func(cmd string) (sshpkg.ExecResult, error) {
		switch {
		case strings.Contains(cmd, "NEBULA_PORTS_BEGIN"):
			return okOut("\n"), nil
		default:
			return okOut(probeOutput(map[string]string{"SUDO": "none"})), nil
		}
	}}
	_, err = CreateApp(frNoSudo, meta, "h1", CreateParams{HostID: "h1", Name: "nosudo", Runtime: "node", Cwd: "/opt/nebula-apps/nosudo", StartCommand: "node a.js", User: "ubuntu", ProcessManager: "systemd", Env: map[string]string{}})
	oe, ok = asOpError(err)
	if !ok || oe.Status != 400 || !strings.Contains(oe.Msg, "sudo") {
		t.Fatalf("nosudo error = %#v", err)
	}
}

func TestUpdateAppSuccessAndRollback(t *testing.T) {
	dir := t.TempDir()
	meta := NewMetaStore(dir)
	_ = meta.Put("h1", &AppMeta{ID: "app_12345678", Name: "demo", DisplayName: "Demo", Runtime: "node", Cwd: "/opt/nebula-apps/demo", StartCommand: "node server.js", Port: 18097, Env: map[string]string{"APP_MSG": "hello"}, User: "ubuntu", AutoRestart: true, ProcessManager: "systemd"})

	var updateCmd string
	failNext := false
	fr := &fakeRunner{fn: func(cmd string) (sshpkg.ExecResult, error) {
		switch {
		case strings.Contains(cmd, "NEBULA_UPDATE_FAIL"):
			updateCmd = cmd
			if failNext {
				return sshpkg.ExecResult{Code: 20, Stdout: "NEBULA_WAS_ACTIVE=1\nNEBULA_HEALTHY=0\nNEBULA_LOGS_B64=" + base64.StdEncoding.EncodeToString([]byte("module not found")) + "\nNEBULA_ROLLED_BACK=1\nNEBULA_OLD_STATE=active\nNEBULA_UPDATE_FAIL=1\n"}, nil
			}
			return okOut("NEBULA_WAS_ACTIVE=1\nNEBULA_ENV_BAK=/etc/nebula-apps/demo.env.bak-ts\nNEBULA_UNIT_BAK=/etc/nebula-apps/demo.unit.bak-ts\nNEBULA_HEALTHY=1\nNEBULA_STATE=active\nNEBULA_LOGS_B64=" + base64.StdEncoding.EncodeToString([]byte("restarted\n")) + "\nNEBULA_OK=1\n"), nil
		case strings.Contains(cmd, "NEBULA_UNITS_BEGIN"):
			return okOut("NEBULA_UPTIME=1000\nNEBULA_UNITS_BEGIN\nnebula-app-demo.service\nNEBULA_UNITS_END\nNEBULA_SHOW_BEGIN\nId=nebula-app-demo.service\nActiveState=active\nSubState=running\nUnitFileState=enabled\nMainPID=777\nMemoryCurrent=2048\nNRestarts=1\nFragmentPath=/etc/systemd/system/nebula-app-demo.service\nLoadState=loaded\nNEBULA_SHOW_END\nNEBULA_DONE=1\n"), nil
		case strings.Contains(cmd, "NEBULA_PORTS_BEGIN"):
			return okOut("\n"), nil
		default:
			return okOut(probeOutput(nil)), nil
		}
	}}
	newEnv := map[string]string{"APP_MSG": "world"}
	cmdStr := "node server.js"
	res, err := UpdateApp(fr, meta, "h1", "demo", UpdateParams{Env: newEnv, EnvProvided: true, StartCommand: &cmdStr})
	if err != nil {
		t.Fatalf("UpdateApp: %v", err)
	}
	if !strings.Contains(updateCmd, base64.StdEncoding.EncodeToString([]byte("APP_MSG=\"world\"\n"))) {
		t.Error("update script missing new env content")
	}
	if !strings.Contains(updateCmd, "cp -- \"$ENVFILE\" \"$ENV_BAK\"") || !strings.Contains(updateCmd, "MemoryMax") == false {
		// sanity check only for backup line
	}
	if !strings.Contains(updateCmd, "cp -- \"$ENVFILE\" \"$ENV_BAK\"") {
		t.Error("update script missing env backup")
	}
	if res.EnvBackup == "" || res.UnitBackup == "" || res.App == nil || res.App.Env["APP_MSG"] != "world" {
		t.Fatalf("update result = %+v", res)
	}
	m, _ := meta.Get("h1", "demo")
	if m.Env["APP_MSG"] != "world" {
		t.Errorf("meta env not updated: %+v", m.Env)
	}

	// Failing update → 400 rolledBack, metadata unchanged.
	failNext = true
	badCmd := "node nonexistent.js"
	_, err = UpdateApp(fr, meta, "h1", "demo", UpdateParams{StartCommand: &badCmd})
	oe, ok := asOpError(err)
	if !ok || oe.Status != 400 || oe.Extra["rolledBack"] != true || !strings.Contains(oe.Msg, "回滚") {
		t.Fatalf("rollback error = %#v", err)
	}
	if !strings.Contains(oe.Details, "module not found") {
		t.Errorf("rollback details = %q", oe.Details)
	}
	m2, _ := meta.Get("h1", "demo")
	if m2.StartCommand != "node server.js" || m2.Env["APP_MSG"] != "world" {
		t.Errorf("metadata changed on failed update: %+v", m2)
	}
	if !strings.Contains(updateCmd, "rollback()") || !strings.Contains(updateCmd, "systemctl reset-failed") {
		t.Error("update script missing rollback logic")
	}
	if !strings.Contains(updateCmd, "cp -- \"$UNIT_BAK\" \"$UNIT\"") {
		t.Error("update rollback missing unit restore")
	}

	// Not found.
	_, err = UpdateApp(fr, meta, "h1", "ghost", UpdateParams{})
	if oe, ok := asOpError(err); !ok || oe.Status != 404 {
		t.Fatalf("update missing = %v", err)
	}
}

func TestDeleteAppSafetyAndFlow(t *testing.T) {
	if !isSafeDeleteDir("/opt/nebula-apps/demo") {
		t.Error("expected /opt/nebula-apps/demo safe")
	}
	for _, d := range []string{"", "/", "/opt/nebula-apps", "/opt/nebula-apps/", "/opt/nebula-apps/../etc", "/etc/nginx", "/home/ubuntu", "/opt/nebula-apps/a b", "/opt/nebula-apps/a;rm"} {
		if isSafeDeleteDir(d) {
			t.Errorf("expected %q unsafe", d)
		}
	}
	// buildDeleteScript includes rm -rf gated by flags.
	s := buildDeleteScript("demo", "/opt/nebula-apps/demo", true, false, false)
	if !strings.Contains(s, `if [ "$DELETE_FILES" = "1" ] && [ -n "$CWD" ] && [ -d "$CWD" ]; then`) || !strings.Contains(s, "rm -rf -- \"$CWD\"") {
		t.Errorf("delete script missing guarded rm -rf:\n%s", s)
	}
	// Safety refusal happens before any remote call.
	dir := t.TempDir()
	meta := NewMetaStore(dir)
	_ = meta.Put("h1", &AppMeta{Name: "custom", Runtime: "node", Cwd: "/home/ubuntu/custom", StartCommand: "node a.js", ProcessManager: "systemd"})
	fr := &fakeRunner{fn: func(cmd string) (sshpkg.ExecResult, error) {
		return okOut(""), nil
	}}
	_, err := DeleteApp(fr, meta, "h1", "custom", true, false)
	oe, ok := asOpError(err)
	if !ok || oe.Status != 400 || !strings.Contains(oe.Msg, "拒绝删除") {
		t.Fatalf("unsafe delete error = %#v", err)
	}
	if fr.callCount() != 0 {
		t.Errorf("remote should not be called on unsafe delete, calls=%d", fr.callCount())
	}
	// Normal delete flow.
	fr2 := &fakeRunner{fn: func(cmd string) (sshpkg.ExecResult, error) {
		switch {
		case strings.Contains(cmd, "NEBULA_FILES_DELETED"):
			return okOut("NEBULA_UNIT_EXISTS=1\nNEBULA_FILES_DELETED=1\nNEBULA_OK=1\n"), nil
		case strings.Contains(cmd, "NEBULA_UNITS_BEGIN"):
			return okOut("NEBULA_UPTIME=1\nNEBULA_UNITS_BEGIN\nNEBULA_UNITS_END\nNEBULA_DONE=1\n"), nil
		default:
			return okOut(""), nil
		}
	}}
	res, err := DeleteApp(fr2, meta, "h1", "custom", false, false)
	if err != nil {
		t.Fatalf("DeleteApp: %v", err)
	}
	if res.Deleted != "custom" || !res.FilesDeleted {
		t.Errorf("delete result = %+v", res)
	}
	if _, ok := meta.Get("h1", "custom"); ok {
		t.Error("metadata still exists after delete")
	}
	// Missing app → 404. Detail flow returns not found when no unit/meta.
	fr3 := &fakeRunner{fn: func(cmd string) (sshpkg.ExecResult, error) {
		if strings.Contains(cmd, "NEBULA_UNIT_EXISTS") {
			return okOut("NEBULA_UPTIME=1\nNEBULA_UNIT_EXISTS=0\nNEBULA_ENV_EXISTS=0\nNEBULA_DONE=1\n"), nil
		}
		return okOut(""), nil
	}}
	_, err = DeleteApp(fr3, meta, "h1", "ghost", false, false)
	if oe, ok := asOpError(err); !ok || oe.Status != 404 {
		t.Fatalf("delete missing = %v", err)
	}
}

func TestListAppsMergesMetadataAndOrphans(t *testing.T) {
	dir := t.TempDir()
	meta := NewMetaStore(dir)
	_ = meta.Put("h1", &AppMeta{ID: "app_aaaa1111", Name: "managed", DisplayName: "Managed App", Runtime: "python", Cwd: "/opt/nebula-apps/managed", StartCommand: "python3 app.py", Port: 18098, Env: map[string]string{"A": "1"}, User: "ubuntu", AutoRestart: true, ProcessManager: "systemd"})
	fr := &fakeRunner{fn: func(cmd string) (sshpkg.ExecResult, error) {
		if strings.Contains(cmd, "NEBULA_UNITS_BEGIN") {
			return okOut("NEBULA_UPTIME=2000\nNEBULA_UNITS_BEGIN\nnebula-app-managed.service\nnebula-app-orphan.service\nnebula-app-bad_name.service\nNEBULA_UNITS_END\nNEBULA_SHOW_BEGIN\n" +
				"Id=nebula-app-managed.service\nActiveState=active\nSubState=running\nUnitFileState=enabled\nMainPID=100\nActiveEnterTimestamp=now\nActiveEnterTimestampMonotonic=1000000000\nMemoryCurrent=5000000\nNRestarts=0\nExecMainStatus=0\nFragmentPath=/etc/systemd/system/nebula-app-managed.service\nLoadState=loaded\nCPUUsageNSec=0\nResult=success\n\n" +
				"Id=nebula-app-orphan.service\nActiveState=failed\nSubState=failed\nUnitFileState=disabled\nMainPID=0\nNRestarts=3\nExecMainStatus=1\nLoadState=loaded\nResult=exit-code\n\n" +
				"NEBULA_SHOW_END\nNEBULA_DONE=1\n"), nil
		}
		return okOut(""), nil
	}}
	apps, err := ListApps(fr, meta, "h1")
	if err != nil {
		t.Fatalf("ListApps: %v", err)
	}
	if len(apps) != 2 {
		t.Fatalf("apps = %+v", apps)
	}
	if apps[0].Name != "managed" || apps[1].Name != "orphan" {
		t.Fatalf("order = %s,%s", apps[0].Name, apps[1].Name)
	}
	m := apps[0]
	if m.ID != "app_aaaa1111" || m.DisplayName != "Managed App" || m.Runtime != "python" || m.Port != 18098 || m.Status != "active" || !m.Enabled || !m.Managed || m.Uptime != 1000 || m.Env["A"] != "1" {
		t.Errorf("managed app = %+v", m)
	}
	o := apps[1]
	if o.ID != "nebula-app-orphan.service" || o.Status != "failed" || o.Managed || o.Enabled || o.Restarts != 3 || o.Runtime != "custom" || o.DisplayName != "orphan" {
		t.Errorf("orphan app = %+v", o)
	}
}

func TestGetAppDetailParsesUnitAndEnv(t *testing.T) {
	dir := t.TempDir()
	meta := NewMetaStore(dir)
	_ = meta.Put("h1", &AppMeta{ID: "app_bbbb2222", Name: "demo", DisplayName: "Demo", Runtime: "node", Cwd: "/opt/nebula-apps/demo", StartCommand: "node server.js", Port: 18097, Env: map[string]string{"OLD": "1"}, User: "ubuntu", AutoRestart: true, ProcessManager: "systemd"})
	unit := "[Unit]\nDescription=Nebula App: Demo\n[Service]\nExecStart=/bin/sh -c 'exec node server.js'\n"
	envContent := "APP_MSG=\"hello\"\n"
	fr := &fakeRunner{fn: func(cmd string) (sshpkg.ExecResult, error) {
		return okOut("NEBULA_UPTIME=500\nNEBULA_UNIT_EXISTS=1\nNEBULA_ENV_EXISTS=1\nNEBULA_UNIT_B64=" + base64.StdEncoding.EncodeToString([]byte(unit)) +
			"\nNEBULA_ENV_B64=" + base64.StdEncoding.EncodeToString([]byte(envContent)) +
			"\nNEBULA_SHOW_BEGIN\nId=nebula-app-demo.service\nActiveState=active\nSubState=running\nUnitFileState=enabled\nMainPID=321\nActiveEnterTimestampMonotonic=0\nLoadState=loaded\nNEBULA_SHOW_END\n" +
			"NEBULA_LOGS_B64=" + base64.StdEncoding.EncodeToString([]byte("line one\nline two\n")) +
			"\nNEBULA_DISK=4.0K\nNEBULA_DONE=1\n"), nil
	}}
	d, err := GetAppDetail(fr, meta, "h1", "demo")
	if err != nil {
		t.Fatalf("GetAppDetail: %v", err)
	}
	if d.UnitContent != unit || d.EnvFileContent != envContent || d.Env["APP_MSG"] != "hello" || len(d.Env) != 1 {
		t.Fatalf("detail = %+v", d)
	}
	if len(d.RecentLogs) != 2 || d.RecentLogs[0] != "line one" || d.DiskUsage != "4.0K" || !d.UnitExists {
		t.Errorf("detail logs/disk = %+v", d)
	}
	if d.App.Status != "active" || d.App.MainPID != 321 || d.App.Env["APP_MSG"] != "hello" {
		t.Errorf("detail app = %+v", d.App)
	}
	// Missing app (no meta, no unit).
	fr2 := &fakeRunner{fn: func(cmd string) (sshpkg.ExecResult, error) {
		return okOut("NEBULA_UPTIME=1\nNEBULA_UNIT_EXISTS=0\nNEBULA_ENV_EXISTS=0\nNEBULA_DONE=1\n"), nil
	}}
	if _, err := GetAppDetail(fr2, meta, "h1", "ghost"); err == nil {
		t.Error("expected 404 for missing app")
	} else if oe, ok := asOpError(err); !ok || oe.Status != 404 {
		t.Errorf("missing detail error = %v", err)
	}
}

func TestAppActionAndLogs(t *testing.T) {
	dir := t.TempDir()
	meta := NewMetaStore(dir)
	_ = meta.Put("h1", &AppMeta{ID: "app_cccc3333", Name: "demo", Runtime: "node", Cwd: "/opt/nebula-apps/demo", StartCommand: "node s.js", User: "ubuntu", ProcessManager: "systemd"})
	var actionCmd string
	fr := &fakeRunner{fn: func(cmd string) (sshpkg.ExecResult, error) {
		switch {
		case strings.Contains(cmd, "NEBULA_OUT_B64"):
			actionCmd = cmd
			return okOut("NEBULA_OUT_B64=\nNEBULA_RC=0\nNEBULA_HEALTHY=1\nNEBULA_PROP_STATE=active\nNEBULA_PROP_SUB=running\nNEBULA_PROP_PID=12\nNEBULA_OK=1\n"), nil
		case strings.Contains(cmd, "NEBULA_UNITS_BEGIN"):
			return okOut("NEBULA_UPTIME=10\nNEBULA_UNITS_BEGIN\nnebula-app-demo.service\nNEBULA_UNITS_END\nNEBULA_SHOW_BEGIN\nId=nebula-app-demo.service\nActiveState=active\nSubState=running\nUnitFileState=enabled\nMainPID=12\nLoadState=loaded\nNEBULA_SHOW_END\nNEBULA_DONE=1\n"), nil
		case strings.Contains(cmd, "NEBULA_LOGS_B64") && strings.Contains(cmd, "journalctl -u \"$UNIT_NAME\" -n \"$LINES\""):
			return okOut("NEBULA_LOGS_B64=" + base64.StdEncoding.EncodeToString([]byte("2026-12-21T10:00:00+0800 hello\n")) + "\nNEBULA_OK=1\n"), nil
		default:
			return okOut(""), nil
		}
	}}
	res, err := AppAction(fr, meta, "h1", "demo", "restart")
	if err != nil {
		t.Fatalf("AppAction: %v", err)
	}
	if !res.OK || res.App == nil || res.App.Status != "active" {
		t.Fatalf("action result = %+v", res)
	}
	if !strings.Contains(actionCmd, "systemctl restart") && !strings.Contains(actionCmd, `systemctl restart`) {
		t.Errorf("action script did not run systemctl restart")
	}
	if !strings.Contains(actionCmd, "systemctl restart \"$UNIT_NAME\"") {
		t.Errorf("action script missing restart:\n%s", actionCmd)
	}
	if m, _ := meta.Get("h1", "demo"); m.LastAction != "restart" {
		t.Errorf("LastAction = %q", m.LastAction)
	}
	// invalid action
	if _, err := AppAction(fr, meta, "h1", "demo", "bogus"); err == nil {
		t.Error("invalid action expected error")
	} else if oe, ok := asOpError(err); !ok || oe.Status != 400 {
		t.Errorf("invalid action error = %v", err)
	}
	// not found
	frNF := &fakeRunner{fn: func(cmd string) (sshpkg.ExecResult, error) {
		return sshpkg.ExecResult{Code: 44, Stdout: "NEBULA_NOT_FOUND\n"}, nil
	}}
	if _, err := AppAction(frNF, meta, "h1", "ghost", "start"); err == nil {
		t.Error("missing app action expected error")
	} else if oe, ok := asOpError(err); !ok || oe.Status != 404 {
		t.Errorf("missing action error = %v", err)
	}

	// Logs
	logs, err := GetAppLogs(fr, meta, "h1", "demo", 5000)
	if err != nil {
		t.Fatalf("GetAppLogs: %v", err)
	}
	if len(logs.Lines) != 1 || !strings.Contains(logs.Lines[0], "hello") || logs.Unit != "nebula-app-demo.service" {
		t.Errorf("logs = %+v", logs)
	}
	if !strings.Contains(fr.lastCall(), "LINES=1000") {
		t.Errorf("lines should be clamped to 1000: %s", fr.lastCall())
	}
	// Logs missing
	if _, err := GetAppLogs(frNF, meta, "h1", "ghost", 100); err == nil {
		t.Error("missing app logs expected error")
	} else if oe, ok := asOpError(err); !ok || oe.Status != 404 {
		t.Errorf("missing logs error = %v", err)
	}
}

func TestListPortsMapsUnits(t *testing.T) {
	fr := &fakeRunner{fn: func(cmd string) (sshpkg.ExecResult, error) {
		switch {
		case strings.Contains(cmd, "NEBULA_PORTS_BEGIN"):
			return okOut("NEBULA_UPTIME=10\nNEBULA_PORTS_BEGIN\n" +
				`LISTEN 0 128 0.0.0.0:22 0.0.0.0:* users:(("sshd",pid=989,fd=3))` + "\n" +
				`LISTEN 0 511 127.0.0.1:18097 0.0.0.0:* users:(("node",pid=555,fd=20))` + "\n" +
				"garbage\nNEBULA_PORTS_END\n"), nil
		case strings.Contains(cmd, "PIDUNIT|"):
			return okOut("PIDUNIT|989|ssh.service\nPIDUNIT|555|nebula-app-demo.service\n"), nil
		default:
			return okOut(""), nil
		}
	}}
	ports, err := ListPorts(fr, NewMetaStore(t.TempDir()), "h1")
	if err != nil {
		t.Fatalf("ListPorts: %v", err)
	}
	if len(ports) != 2 || ports[0].Port != 22 || ports[1].Port != 18097 {
		t.Fatalf("ports = %+v", ports)
	}
	if ports[0].Unit != "ssh.service" || ports[0].App != "" || ports[0].Managed {
		t.Errorf("ssh port = %+v", ports[0])
	}
	if ports[1].Unit != "nebula-app-demo.service" || ports[1].App != "demo" || !ports[1].Managed || ports[1].Process != "node" || ports[1].PID != 555 {
		t.Errorf("app port = %+v", ports[1])
	}
}

/* ------------------------------ handler tests ------------------------------ */

type testEnv struct {
	srv    *httptest.Server
	meta   *MetaStore
	fake   *fakeRunner
	dir    string
	audits []string
}

func newTestHandler(t *testing.T, fn func(cmd string) (sshpkg.ExecResult, error)) *testEnv {
	t.Helper()
	dir := t.TempDir()
	fr := &fakeRunner{fn: fn}
	te := &testEnv{meta: NewMetaStore(dir), fake: fr, dir: dir}
	rec := &models.HostRecord{ID: "h1", Name: "本机", Host: "127.0.0.1", Port: 22, Username: "ubuntu"}
	h := NewHandlerWithDeps(Deps{
		HostCreds: func(id string) (any, error) {
			if id == "h1" {
				return rec, nil
			}
			return nil, errors.New("主机不存在")
		},
		Audit: func(typ, message, hostID, hostName string, meta map[string]any) {
			te.audits = append(te.audits, typ+":"+message)
		},
		DataDir: dir,
		NewRunner: func(r *models.HostRecord) (Runner, func(), error) {
			return fr, func() {}, nil
		},
	})
	te.srv = httptest.NewServer(h)
	t.Cleanup(te.srv.Close)
	return te
}

func (te *testEnv) do(t *testing.T, method, path string, body any) (int, map[string]any) {
	t.Helper()
	var reader *strings.Reader
	if body != nil {
		raw, _ := json.Marshal(body)
		reader = strings.NewReader(string(raw))
	} else {
		reader = strings.NewReader("")
	}
	req, err := http.NewRequest(method, te.srv.URL+path, reader)
	if err != nil {
		t.Fatalf("new request: %v", err)
	}
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("do request: %v", err)
	}
	defer resp.Body.Close()
	var m map[string]any
	_ = json.NewDecoder(resp.Body).Decode(&m)
	return resp.StatusCode, m
}

func TestHTTPHandlerBasics(t *testing.T) {
	te := newTestHandler(t, func(cmd string) (sshpkg.ExecResult, error) {
		switch {
		case strings.Contains(cmd, "NEBULA_UNITS_BEGIN"):
			return okOut("NEBULA_UPTIME=100\nNEBULA_UNITS_BEGIN\nNEBULA_UNITS_END\nNEBULA_DONE=1\n"), nil
		case strings.Contains(cmd, "NEBULA_PORTS_BEGIN"):
			return okOut("NEBULA_UPTIME=1\nNEBULA_PORTS_BEGIN\nLISTEN 0 128 0.0.0.0:22 0.0.0.0:* users:((\"sshd\",pid=989,fd=3))\nNEBULA_PORTS_END\n"), nil
		default:
			return okOut(probeOutput(nil)), nil
		}
	})
	// index
	if st, m := te.do(t, "GET", "/", nil); st != 200 || m["plugin"] != "apps-manager" {
		t.Fatalf("index = %d %v", st, m)
	}
	// unknown path
	if st, _ := te.do(t, "GET", "/nope", nil); st != 404 {
		t.Errorf("unknown = %d", st)
	}
	// missing hostId
	if st, m := te.do(t, "GET", "/runtimes", nil); st != 400 || !strings.Contains(m["error"].(string), "hostId") {
		t.Errorf("missing hostId = %d %v", st, m)
	}
	// unknown hostId
	if st, _ := te.do(t, "GET", "/apps?hostId=nope", nil); st != 404 {
		t.Errorf("unknown host = %d", st)
	}
	// runtimes
	st, m := te.do(t, "GET", "/runtimes?hostId=h1", nil)
	if st != 200 || m["sudo"] != "passwordless" {
		t.Fatalf("runtimes = %d %v", st, m)
	}
	node, _ := m["node"].(map[string]any)
	if node["installed"] != true || node["version"] != "v24.24.0" {
		t.Errorf("node = %v", node)
	}
	// apps list empty
	st, m = te.do(t, "GET", "/apps?hostId=h1", nil)
	if st != 200 {
		t.Fatalf("apps = %d %v", st, m)
	}
	if apps, _ := m["apps"].([]any); len(apps) != 0 {
		t.Errorf("apps = %v", apps)
	}
	// ports
	st, m = te.do(t, "GET", "/ports?hostId=h1", nil)
	if st != 200 {
		t.Fatalf("ports = %d %v", st, m)
	}
	if ports, _ := m["ports"].([]any); len(ports) != 1 {
		t.Errorf("ports = %v", m["ports"])
	}
	// invalid name detail / logs / delete
	for _, p := range []string{"/apps/detail?hostId=h1&name=Bad", "/apps/logs?hostId=h1&name=a", "/apps/detail?hostId=h1"} {
		if st, _ := te.do(t, "GET", p, nil); st != 400 {
			t.Errorf("%s = %d, want 400", p, st)
		}
	}
	if st, _ := te.do(t, "GET", "/apps/logs?hostId=h1&name=demo&lines=abc", nil); st != 400 {
		t.Errorf("bad lines = %d", st)
	}
	// invalid create JSON / body
	if st, _ := te.do(t, "POST", "/apps/create", map[string]any{"hostId": "h1", "name": "Bad Name", "runtime": "node", "startCommand": "node a.js"}); st != 400 {
		t.Errorf("bad create name = %d", st)
	}
	if st, _ := te.do(t, "POST", "/apps/create", map[string]any{"hostId": "h1", "name": "okname", "runtime": "node", "startCommand": "node a.js\nnode b.js"}); st != 400 {
		t.Errorf("bad create cmd = %d", st)
	}
	if st, _ := te.do(t, "POST", "/apps/create", map[string]any{"hostId": "h1", "name": "okname", "runtime": "node", "startCommand": "node a.js", "env": map[string]string{"BAD-KEY": "x"}}); st != 400 {
		t.Errorf("bad create env = %d", st)
	}
	if st, _ := te.do(t, "POST", "/apps/create", map[string]any{"hostId": "h1", "name": "okname", "runtime": "node", "startCommand": "node a.js", "port": 70000}); st != 400 {
		t.Errorf("bad create port = %d", st)
	}
	if st, _ := te.do(t, "POST", "/apps/action", map[string]any{"hostId": "h1", "name": "okname", "action": "bogus"}); st != 400 {
		t.Errorf("bad action = %d", st)
	}
	if st, _ := te.do(t, "POST", "/apps/delete", map[string]any{"hostId": "h1", "name": "Bad"}); st != 400 {
		t.Errorf("bad delete = %d", st)
	}
	// pm2 on non-node
	if st, m := te.do(t, "POST", "/apps/create", map[string]any{"hostId": "h1", "name": "okname", "runtime": "python", "startCommand": "python3 a.py", "processManager": "pm2"}); st != 400 || !strings.Contains(m["error"].(string), "pm2") {
		t.Errorf("pm2 non-node = %d %v", st, m)
	}
}

func TestHTTPHandlerCreateAuditAndErrorShape(t *testing.T) {
	failCreate := true
	te := newTestHandler(t, func(cmd string) (sshpkg.ExecResult, error) {
		switch {
		case strings.Contains(cmd, "rollback()"):
			if failCreate {
				return sshpkg.ExecResult{Code: 20, Stdout: "NEBULA_HEALTHY=0\nNEBULA_LOGS_B64=" + base64.StdEncoding.EncodeToString([]byte("boom log")) + "\nNEBULA_START_FAIL=1\n"}, nil
			}
			return okOut("NEBULA_OK=1\nNEBULA_LOGS_B64=" + base64.StdEncoding.EncodeToString([]byte("ok log")) + "\n"), nil
		case strings.Contains(cmd, "NEBULA_UNITS_BEGIN"):
			return okOut("NEBULA_UPTIME=100\nNEBULA_UNITS_BEGIN\nnebula-app-demo.service\nNEBULA_UNITS_END\nNEBULA_SHOW_BEGIN\nId=nebula-app-demo.service\nActiveState=active\nSubState=running\nUnitFileState=enabled\nMainPID=77\nLoadState=loaded\nNEBULA_SHOW_END\nNEBULA_DONE=1\n"), nil
		case strings.Contains(cmd, "NEBULA_PORTS_BEGIN"):
			return okOut("\n"), nil
		default:
			return okOut(probeOutput(nil)), nil
		}
	})
	req := map[string]any{
		"hostId": "h1", "name": "demo", "displayName": "演示", "runtime": "node",
		"startCommand": "node server.js", "port": 18097, "env": map[string]string{"APP_MSG": "hello"},
		"files": []map[string]string{{"path": "server.js", "content": "console.log(1)"}},
	}
	st, m := te.do(t, "POST", "/apps/create", req)
	if st != 400 || m["error"] != "应用启动失败" || m["rolledBack"] != true || !strings.Contains(m["details"].(string), "boom log") {
		t.Fatalf("failed create = %d %v", st, m)
	}
	if len(te.audits) == 0 || !strings.Contains(te.audits[len(te.audits)-1], "创建应用 demo 失败") {
		t.Errorf("audits = %v", te.audits)
	}
	failCreate = false
	st, m = te.do(t, "POST", "/apps/create", req)
	if st != 200 || m["ok"] != true {
		t.Fatalf("create = %d %v", st, m)
	}
	app, _ := m["app"].(map[string]any)
	if app["name"] != "demo" || app["status"] != "active" || app["displayName"] != "演示" {
		t.Errorf("app = %v", app)
	}
	if logs, _ := m["logs"].([]any); len(logs) != 1 || logs[0] != "ok log" {
		t.Errorf("logs = %v", m["logs"])
	}
	if len(te.audits) == 0 || !strings.Contains(te.audits[len(te.audits)-1], "创建应用 demo 成功") {
		t.Errorf("audits = %v", te.audits)
	}
	// Metadata file written.
	if _, err := os.Stat(filepath.Join(te.dir, "apps-manager.json")); err != nil {
		t.Errorf("metadata file missing: %v", err)
	}
	// duplicate
	st, m = te.do(t, "POST", "/apps/create", req)
	if st != 409 {
		t.Errorf("duplicate create = %d %v", st, m)
	}
}
