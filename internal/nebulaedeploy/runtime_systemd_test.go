package nebulaedeploy

import (
	"os"
	"strings"
	"testing"

	"github.com/nebula-console/nebula/internal/nebulaedeploy/bundlefmt"
)

func TestRenderSystemdUnitHardening(t *testing.T) {
	u := RenderSystemdUnit(SystemdUnitParams{
		AppName: "demo", AppID: "app_1", User: "admin", Slug: "demo", Version: 2,
		WorkDir:    "/var/lib/nebula/users/admin/apps/demo/releases/v2/artifacts",
		ReleaseDir: "/var/lib/nebula/users/admin/apps/demo/releases/v2",
		DataDir:    "/var/lib/nebula/users/admin/apps/demo/data",
		LogDir:     "/var/lib/nebula/users/admin/apps/demo/logs",
		EnvFile:    "/etc/nebula/deploy/apps/admin/demo/v2.env",
		ExecStart:  []string{"node", "server.js"},
		MemoryMb:   256, CPU: 0.5, Pids: 64, Port: 21000,
	})
	for _, want := range []string{
		"[Unit]", "Description=NEBULA Deploy demo v2",
		"User=nd-admin-demo", "Group=nd-admin-demo",
		"NoNewPrivileges=yes", "ProtectSystem=strict", "ProtectHome=yes",
		"PrivateTmp=yes", "PrivateDevices=yes", "CapabilityBoundingSet=\n",
		"ReadOnlyPaths=/var/lib/nebula/users/admin/apps/demo/releases/v2",
		"ReadWritePaths=/var/lib/nebula/users/admin/apps/demo/data /var/lib/nebula/users/admin/apps/demo/logs",
		"EnvironmentFile=/etc/nebula/deploy/apps/admin/demo/v2.env",
		"ExecStart=node server.js",
		"MemoryMax=256M", "CPUQuota=50%", "TasksMax=64",
		"Restart=on-failure", "RestrictAddressFamilies=AF_INET AF_INET6 AF_UNIX",
		"[Install]\nWantedBy=multi-user.target",
	} {
		if !strings.Contains(u, want) {
			t.Errorf("unit missing %q:\n%s", want, u)
		}
	}
	if strings.Contains(u, "User=root") || strings.Contains(u, "Group=root") {
		t.Errorf("service must not run as root:\n%s", u)
	}
	if strings.Contains(u, "releases/v2/data") {
		t.Errorf("release tree must never be writable:\n%s", u)
	}
	if strings.Contains(u, "ProtectSystem=no") || strings.Contains(u, "NoNewPrivileges=no") {
		t.Errorf("hardening disabled:\n%s", u)
	}
	// dedupe writable paths and extra paths preserved
	u2 := RenderSystemdUnit(SystemdUnitParams{
		User: "admin", Slug: "demo", Version: 1, WorkDir: "/w", ReleaseDir: "/r",
		DataDir: "/d", LogDir: "/l", EnvFile: "/e", ExecStart: []string{"/r/artifacts/bin/app", "arg with space"},
		ReadWritePaths: []string{"/d", "/extra"},
	})
	if !strings.Contains(u2, "ReadWritePaths=/d /l /extra\n") {
		t.Errorf("ReadWritePaths wrong:\n%s", u2)
	}
	if !strings.Contains(u2, `ExecStart=/r/artifacts/bin/app "arg with space"`) {
		t.Errorf("ExecStart quoting wrong:\n%s", u2)
	}
}

func TestRenderSystemdEnvFile(t *testing.T) {
	env := map[string]string{
		"PORT": "21000", "DATABASE_URL": "postgres://u:p@127.0.0.1:25432/db",
		"NODE_ENV": "production", "MSG": `hello "world" \ ok`,
	}
	txt, err := RenderSystemdEnvFile(env)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(txt, "DATABASE_URL=postgres://u:p@127.0.0.1:25432/db\n") || !strings.Contains(txt, "PORT=21000\n") {
		t.Errorf("env file wrong:\n%s", txt)
	}
	if !strings.Contains(txt, `MSG="hello \"world\" \\ ok"`) {
		t.Errorf("env quoting wrong:\n%s", txt)
	}
	for _, bad := range []map[string]string{{"BAD-KEY": "x"}, {"X": "a\nY=evil"}, {"X": "a\x00b"}} {
		if _, err := RenderSystemdEnvFile(bad); err == nil {
			t.Errorf("expected rejection for %v", bad)
		}
	}
}

func TestSystemdNamingAndUser(t *testing.T) {
	if got := ndUser("admin", "my-app"); got != "nd-admin-my-app" {
		t.Errorf("ndUser wrong: %s", got)
	}
	long := ndUser("admin", strings.Repeat("a", 40))
	if len(long) > 32 || strings.HasSuffix(long, "-") {
		t.Errorf("ndUser too long or bad suffix: %q", long)
	}
	if got := unitName("admin", "my-app", 3); got != "nebula-deploy-admin-my-app-v3.service" {
		t.Errorf("unitName wrong: %s", got)
	}
	add := strings.Join(SystemdUserAddArgs("nd-admin-my-app"), " ")
	for _, want := range []string{"useradd", "--system", "--no-create-home", "--shell /usr/sbin/nologin", "nd-admin-my-app"} {
		if !strings.Contains(add, want) {
			t.Errorf("useradd args missing %q: %s", want, add)
		}
	}
}

func TestSystemdEnvMap(t *testing.T) {
	req := StartRequest{
		Port: 21003, DataDir: "/var/lib/nebula/users/admin/apps/demo/data",
		Bundle: &bundlefmt.Bundle{Runtime: bundlefmt.RuntimeSpec{Env: map[string]string{"NODE_ENV": "production"}}},
		Env:    map[string]string{"DATABASE_URL": "postgres://u:p@127.0.0.1:25432/db"},
	}
	env := systemdEnvMap(req)
	if env["PORT"] != "21003" || env["DATA_DIR"] != req.DataDir || env["HOST"] != "127.0.0.1" || env["DATABASE_URL"] == "" {
		t.Errorf("systemd env wrong: %v", env)
	}
	if _, ok := env["PATH"]; !ok {
		t.Errorf("PATH missing: %v", env)
	}
	_ = os.Geteuid()
}
