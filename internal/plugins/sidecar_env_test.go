package plugins

import (
	"strings"
	"testing"
)

func TestSidecarEnvFiltersSecretsAndKeepsRuntimeVars(t *testing.T) {
	base := []string{
		// Allowed runtime environment.
		"PATH=/usr/local/bin:/usr/bin:/bin",
		"HOME=/home/test",
		"USER=test",
		"LOGNAME=test",
		"SHELL=/bin/bash",
		"LANG=zh_CN.UTF-8",
		"LC_ALL=C.UTF-8",
		"LC_CTYPE=UTF-8",
		"TERM=xterm-256color",
		"TZ=Asia/Shanghai",
		"TMPDIR=/tmp",
		"TEMP=/tmp",
		"TMP=/tmp",
		"SystemRoot=C:\\Windows",
		"windir=C:\\Windows",
		// Secrets and host configuration that must never leak.
		"CONSOLE_ENCRYPTION_KEY=master-key-material",
		"NEBULA_AUTH_PASSWORD=hunter2",
		"NEBULA_AUTH_USER=admin",
		"NEBULA_PLUGIN_ALLOW_PRIVATE_URL=1",
		"NEBULA_TEST_HOOKS=1",
		"AWS_ACCESS_KEY_ID=AKIAEXAMPLE",
		"AWS_SECRET_ACCESS_KEY=aws-secret",
		"AWS_REGION=us-east-1",
		"ANTHROPIC_API_KEY=sk-ant-xxx",
		"OPENAI_API_KEY=sk-openai-xxx",
		"CLAUDE_CODE_OAUTH_TOKEN=claude-token",
		"CLAUDE_CODE_SSE_PORT=1234",
		"CLAUDECODE=1",
		"GH_TOKEN=ghp_xxx",
		"GITHUB_TOKEN=ghp_yyy",
		"MY_API_KEY=abc",
		"DB_PASSWORD=pw",
		"SESSION_SECRET=sec",
		"PRIVATE_TOKEN=tok",
		"NODE_OPTIONS=--require=/evil.js",
		// Malformed entry is ignored.
		"NO_EQUALS_SIGN",
	}
	got := sidecarEnv(base)
	gotMap := map[string]string{}
	for _, kv := range got {
		k, v, _ := strings.Cut(kv, "=")
		gotMap[k] = v
	}
	wantKept := map[string]string{
		"PATH": "/usr/local/bin:/usr/bin:/bin",
		"HOME": "/home/test",
		"USER": "test", "LOGNAME": "test", "SHELL": "/bin/bash",
		"LANG": "zh_CN.UTF-8", "LC_ALL": "C.UTF-8", "LC_CTYPE": "UTF-8",
		"TERM": "xterm-256color", "TZ": "Asia/Shanghai",
		"TMPDIR": "/tmp", "TEMP": "/tmp", "TMP": "/tmp",
		"SystemRoot": "C:\\Windows", "windir": "C:\\Windows",
	}
	for k, v := range wantKept {
		if gotMap[k] != v {
			t.Errorf("sidecarEnv missing %s=%q (got %q)", k, v, gotMap[k])
		}
	}
	if len(gotMap) != len(wantKept) {
		t.Errorf("sidecarEnv kept unexpected variables: %v", gotMap)
	}
	for k := range gotMap {
		if _, ok := wantKept[k]; ok {
			continue
		}
		t.Errorf("sidecarEnv must drop %q", k)
	}
	for _, kv := range got {
		if strings.Contains(kv, "master-key-material") || strings.Contains(kv, "hunter2") ||
			strings.Contains(kv, "ghp_") || strings.Contains(kv, "sk-ant") {
			t.Errorf("sidecarEnv leaked secret value: %q", kv)
		}
	}
	if len(sidecarEnv(nil)) != 0 {
		t.Error("sidecarEnv(nil) should be empty")
	}
}
