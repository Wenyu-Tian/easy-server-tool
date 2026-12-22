package nebulaedeploy

import (
	"os"
	"strings"
	"testing"

	"github.com/nebula-console/nebula/internal/nebulaedeploy/bundlefmt"
)

func argValue(args []string, flag string) (string, bool) {
	for i := 0; i < len(args)-1; i++ {
		if args[i] == flag {
			return args[i+1], true
		}
	}
	return "", false
}

func hasArg(args []string, want string) bool {
	for _, a := range args {
		if a == want {
			return true
		}
	}
	return false
}

func TestBuildDockerRunArgsHardening(t *testing.T) {
	args := buildDockerRunArgs(dockerRunSpec{
		Name: "nebula-deploy-admin-demo-v3", Network: "nebula-deploy-admin",
		Labels:   map[string]string{"nebula.deploy": "1", "nebula.app": "app_1"},
		MemoryMb: 256, CPU: 0.5, Pids: 64, UID: 1000, GID: 1000, Port: 21000,
		ReleaseDir: "/srv/rel/v3", DataDir: "/srv/data", WorkDir: "/app/artifacts",
		EnvFile: "/tmp/env-123", Image: "node:24-alpine",
	})
	joined := strings.Join(args, " ")
	for _, want := range []string{
		"--read-only", "--cap-drop ALL", "--security-opt no-new-privileges",
		"--memory 256m", "--cpus 0.50", "--pids-limit 64",
		"--user 1000:1000", "--restart=no", "--pull never",
		"--network nebula-deploy-admin", "-v /srv/rel/v3:/app:ro", "-v /srv/data:/data:rw",
		"-p 127.0.0.1:21000:21000", "-w /app/artifacts", "--env-file /tmp/env-123",
	} {
		if !strings.Contains(joined, want) {
			t.Errorf("missing %q in args: %s", want, joined)
		}
	}
	if hasArg(args, "--privileged") || strings.Contains(joined, "docker.sock") {
		t.Errorf("container must never be privileged or mount docker socket: %s", joined)
	}
	if v, ok := argValue(args, "--tmpfs"); !ok || !strings.HasPrefix(v, "/tmp:rw") || !strings.Contains(v, "nosuid") || !strings.Contains(v, "nodev") || !strings.Contains(v, "size=") {
		t.Errorf("tmpfs flags not hardened: %q", v)
	}
	if args[len(args)-1] != "node:24-alpine" {
		t.Errorf("image must be last positional before command: %v", args[len(args)-2:])
	}
	// Extra read-only mounts are honored.
	args2 := buildDockerRunArgs(dockerRunSpec{Name: "n", Image: "nginx:alpine", ExtraMounts: []dockerMount{{Source: "/conf/nginx.conf", Target: "/etc/nginx/nginx.conf", ReadOnly: true}}})
	if !strings.Contains(strings.Join(args2, " "), "-v /conf/nginx.conf:/etc/nginx/nginx.conf:ro") {
		t.Errorf("extra mount missing: %v", args2)
	}
}

func TestContainerCommandRerootsIntoRelease(t *testing.T) {
	out, work, err := containerCommand([]string{"/srv/rel/v2/artifacts/bin/app", "--listen", "/srv/rel/v2/artifacts/conf.yaml", "/etc/hosts"}, "/srv/rel/v2", "/srv/rel/v2/artifacts/sub")
	if err != nil {
		t.Fatal(err)
	}
	if out[0] != "/app/artifacts/bin/app" || out[2] != "/app/artifacts/conf.yaml" || out[3] != "/etc/hosts" {
		t.Errorf("unexpected command mapping: %v", out)
	}
	if work != "/app/artifacts/sub" {
		t.Errorf("unexpected workdir: %s", work)
	}
	if _, _, err := containerCommand([]string{"/usr/bin/evil"}, "/srv/rel/v2", "/srv/rel/v2/artifacts"); err == nil {
		t.Errorf("executable outside release must be rejected")
	}
	out2, work2, err := containerCommand([]string{"node", "server.js"}, "/srv/rel/v1", "/srv/rel/v1/artifacts")
	if err != nil || out2[0] != "node" || work2 != "/app/artifacts" {
		t.Errorf("interpreter command mapping wrong: %v %s %v", out2, work2, err)
	}
}

func TestRenderDockerEnvFile(t *testing.T) {
	txt, err := renderDockerEnvFile(map[string]string{"PORT": "21000", "DATABASE_URL": "postgres://u:p@127.0.0.1:25432/db", "DATA_DIR": "/data", "B": "2", "A": "1"})
	if err != nil {
		t.Fatal(err)
	}
	lines := strings.Split(strings.TrimRight(txt, "\n"), "\n")
	if lines[0] != "A=1" || lines[1] != "B=2" || lines[2] != "DATABASE_URL=postgres://u:p@127.0.0.1:25432/db" || lines[3] != "DATA_DIR=/data" {
		t.Errorf("env file not sorted/rendered correctly: %q", lines)
	}
	if strings.Contains(txt, "/srv/") {
		t.Errorf("host paths must not appear in container env")
	}
	for _, bad := range []map[string]string{{"BAD KEY": "x"}, {"X": "a\nY=evil"}, {"X": "a\x00b"}} {
		if _, err := renderDockerEnvFile(bad); err == nil {
			t.Errorf("expected rejection for %v", bad)
		}
	}
}

func TestDockerEnvMapUsesContainerPaths(t *testing.T) {
	req := StartRequest{
		Port: 21001, DataDir: "/var/lib/nebula/users/admin/apps/demo/data",
		Bundle: &bundlefmt.Bundle{Runtime: bundlefmt.RuntimeSpec{Env: map[string]string{"NODE_ENV": "production", "HOST": "evil.example"}}},
		Env:    map[string]string{"DATABASE_URL": "postgres://u:p@127.0.0.1:25432/db"},
	}
	env, err := dockerEnvMap(req)
	if err != nil {
		t.Fatal(err)
	}
	if env["DATA_DIR"] != "/data" || env["HOME"] != "/tmp" || env["PORT"] != "21001" || env["HOST"] != "0.0.0.0" {
		t.Errorf("unexpected container env: %v", env)
	}
	if env["DATABASE_URL"] == "" || env["NODE_ENV"] != "production" {
		t.Errorf("bundle/injected env missing: %v", env)
	}
	for k, v := range env {
		if strings.Contains(v, "/var/lib/nebula") {
			t.Errorf("host path leaked into container env %s=%s", k, v)
		}
	}
}

func TestStaticNginxConfigAndRoot(t *testing.T) {
	cfg := staticNginxConfig(21002, "/app/artifacts/dist")
	for _, want := range []string{"listen 21002;", "root /app/artifacts/dist;", "try_files $uri $uri/ /index.html;", "client_body_temp_path /tmp/client_temp;", "pid /tmp/nginx.pid;"} {
		if !strings.Contains(cfg, want) {
			t.Errorf("nginx config missing %q: %s", want, cfg)
		}
	}
	b := &bundlefmt.Bundle{Runtime: bundlefmt.RuntimeSpec{Static: &bundlefmt.StaticSpec{Root: "artifacts/dist"}}}
	root, err := staticContainerRoot(b)
	if err != nil || root != "/app/artifacts/dist" {
		t.Errorf("root wrong: %q %v", root, err)
	}
	b2 := &bundlefmt.Bundle{Runtime: bundlefmt.RuntimeSpec{Static: &bundlefmt.StaticSpec{Root: "/etc"}}}
	if _, err := staticContainerRoot(b2); err == nil {
		t.Errorf("absolute static root must be rejected")
	}
}

func TestAppContainerUID(t *testing.T) {
	req := StartRequest{UID: 1234, GID: 5678}
	uid, gid := appContainerUID(req)
	if uid == 0 && gid == 0 && os.Geteuid() != 0 {
		t.Errorf("non-root containers must not run as root: %d:%d", uid, gid)
	}
	t.Setenv("NEBULA_DEPLOY_APP_UID", "2000")
	t.Setenv("NEBULA_DEPLOY_APP_GID", "2001")
	uid, gid = appContainerUID(req)
	if uid != 2000 || gid != 2001 {
		t.Errorf("env override ignored: %d:%d", uid, gid)
	}
}
