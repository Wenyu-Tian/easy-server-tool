package nginxwiz

import (
	"encoding/base64"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/nebula-console/nebula/internal/models"
	"github.com/nebula-console/nebula/internal/sshpkg"
)

/* ------------------------------ fake runner ------------------------------ */

type fakeRunner struct {
	calls   []string
	inputs  [][]byte
	handler func(cmd string, stdin []byte) (sshpkg.ExecResult, error)
}

func (f *fakeRunner) Run(command string, stdin []byte, timeout time.Duration) (sshpkg.ExecResult, error) {
	f.calls = append(f.calls, command)
	f.inputs = append(f.inputs, append([]byte(nil), stdin...))
	if f.handler != nil {
		return f.handler(command, stdin)
	}
	return sshpkg.ExecResult{Code: 0}, nil
}

func boolPtr(b bool) *bool { return &b }

func sampleRuntimes() *RuntimesResult {
	rt := &RuntimesResult{OS: "ubuntu", Distro: "Ubuntu 22.04", Systemd: true, Sudo: "passwordless"}
	rt.Nginx = NginxRuntime{Installed: true, Version: "nginx/1.18.0", Running: true}
	rt.Node = RuntimeBin{Installed: true, Version: "v24.24.0", BinPath: "/usr/local/bin/node"}
	rt.Python3 = RuntimeBin{Installed: true, Version: "Python 3.10.12", BinPath: "/usr/bin/python3"}
	rt.Go = RuntimeBin{Installed: true, Version: "go version go1.27", BinPath: "/usr/local/go/bin/go"}
	rt.Java = RuntimeBin{Installed: true, Version: "openjdk 17", BinPath: "/usr/bin/java"}
	rt.PHP = PHPRuntime{Installed: true, Version: "8.1", FPMService: "php8.1-fpm.service", FPMSock: "/run/php/php8.1-fpm.sock"}
	var rt2 RuntimesResult
	rt2 = *rt
	return &rt2
}

/* ------------------------------ validation ------------------------------ */

func TestValidateSiteName(t *testing.T) {
	good := []string{"wiz-static", "a", "A1_b-c", "site123"}
	for _, n := range good {
		if got, err := ValidateSiteName(n); err != nil || got != n {
			t.Fatalf("ValidateSiteName(%q) = %q, %v", n, got, err)
		}
	}
	bad := []string{"", " ", "-abc", "_abc", "a b", "a;b", "a/b", "../evil", "a.b", "a$b", strings.Repeat("a", 42), "站点"}
	for _, n := range bad {
		if _, err := ValidateSiteName(n); err == nil {
			t.Fatalf("ValidateSiteName(%q) 应失败", n)
		}
	}
}

func TestNormalizeDomains(t *testing.T) {
	got, err := NormalizeDomains([]string{" Example.COM ", "example.com", "*.Example.com", "127.0.0.1", "www.example.com,api.example.com"})
	if err != nil {
		t.Fatalf("unexpected err: %v", err)
	}
	want := []string{"example.com", "*.example.com", "127.0.0.1", "www.example.com", "api.example.com"}
	if strings.Join(got, ",") != strings.Join(want, ",") {
		t.Fatalf("got %v want %v", got, want)
	}
	// comma-separated string
	got2, err := NormalizeDomains([]string{"a.local, b.local"})
	if err != nil || len(got2) != 2 {
		t.Fatalf("comma domains = %v, %v", got2, err)
	}
	bad := [][]string{{}, {" "}, {"bad domain"}, {"evil.com;rm"}, {"a*b.com"}, {"*"}, {".."}, {"foo..bar"}}
	for _, in := range bad {
		if _, err := NormalizeDomains(in); err == nil {
			t.Fatalf("NormalizeDomains(%v) 应失败", in)
		}
	}
}

func TestValidatePortsAndScope(t *testing.T) {
	if p, err := ValidateListenPort(0); err != nil || p != 80 {
		t.Fatalf("default port = %d, %v", p, err)
	}
	if p, err := ValidateListenPort(8080); err != nil || p != 8080 {
		t.Fatalf("port = %d, %v", p, err)
	}
	for _, p := range []int{-1, 65536, 70000} {
		if _, err := ValidateListenPort(p); err == nil {
			t.Fatalf("port %d 应失败", p)
		}
	}
	for _, s := range []string{"", "sites-available", "conf.d"} {
		if _, err := NormalizeScope(s); err != nil {
			t.Fatalf("scope %q 应合法: %v", s, err)
		}
	}
	for _, s := range []string{"../etc", "other"} {
		if _, err := NormalizeScope(s); err == nil {
			t.Fatalf("scope %q 应失败", s)
		}
	}
}

func TestNormalizeEnv(t *testing.T) {
	env, err := NormalizeEnv([]EnvPair{{Key: "NODE_ENV", Value: "production"}, {Key: "", Value: ""}, {Key: "_X1", Value: "a b"}})
	if err != nil || len(env) != 2 {
		t.Fatalf("env=%v err=%v", env, err)
	}
	bad := [][]EnvPair{
		{{Key: "1BAD", Value: "x"}},
		{{Key: "BAD-KEY", Value: "x"}},
		{{Key: "A;rm", Value: "x"}},
		{{Key: "A", Value: "x\ny"}},
		{{Key: "A", Value: "1"}, {Key: "A", Value: "2"}},
	}
	for _, in := range bad {
		if _, err := NormalizeEnv(in); err == nil {
			t.Fatalf("NormalizeEnv(%v) 应失败", in)
		}
	}
}

func TestValidateStartCommand(t *testing.T) {
	good := `node -e "require('http').createServer((q,s)=>s.end('ok')).listen(18092)"`
	if _, err := ValidateStartCommand(good); err != nil {
		t.Fatalf("good command rejected: %v", err)
	}
	if _, err := ValidateStartCommand("java -jar app.jar"); err != nil {
		t.Fatalf("java cmd rejected: %v", err)
	}
	bad := []string{
		"", "node a.js;rm -rf /", "node a.js && rm -rf /", "node a.js || rm", "node a.js | sh",
		"node `id`", "node $(id)", "node ${HOME}", "node a.js\nrm -rf /", "echo x > /etc/passwd", "cat < /etc/passwd",
	}
	for _, c := range bad {
		if _, err := ValidateStartCommand(c); err == nil {
			t.Fatalf("command %q 应被拒绝", c)
		}
	}
}

func TestValidatePathsUsersProxy(t *testing.T) {
	if p, err := ValidateAbsDir("/var/www/demo", "根目录"); err != nil || p != "/var/www/demo" {
		t.Fatalf("absdir = %q, %v", p, err)
	}
	for _, p := range []string{"relative/path", "/var/../etc", "/var/www/a b", "/var/www/$(id)"} {
		if _, err := ValidateAbsDir(p, "根目录"); err == nil {
			t.Fatalf("absdir %q 应失败", p)
		}
	}
	if u, err := ValidateUnixUser(""); err != nil || u != "ubuntu" {
		t.Fatalf("default user = %q, %v", u, err)
	}
	for _, u := range []string{"root;rm", "Ubuntu", "bad user", "-x"} {
		if _, err := ValidateUnixUser(u); err == nil {
			t.Fatalf("user %q 应失败", u)
		}
	}
	targets := map[string]string{
		"http://127.0.0.1:8080":      "http://127.0.0.1:8080",
		"127.0.0.1:9000":             "http://127.0.0.1:9000",
		"https://app.example.com":    "https://app.example.com",
		"http://127.0.0.1:8080/api/": "http://127.0.0.1:8080/api",
	}
	for in, want := range targets {
		if got, err := ValidateProxyTarget(in); err != nil || got != want {
			t.Fatalf("proxy %q = %q, %v (want %q)", in, got, err, want)
		}
	}
	for _, in := range []string{"", "ftp://127.0.0.1:21", "http://127.0.0.1:8080;rm -rf /", "http://127.0.0.1:99999", "http://bad host", "http://127.0.0.1:8080?x=1", "http://127.0.0.1:8080/../etc"} {
		if _, err := ValidateProxyTarget(in); err == nil {
			t.Fatalf("proxy %q 应失败", in)
		}
	}
	if id, err := ValidateBackupID("20261221T053300Z-1"); err != nil || id == "" {
		t.Fatalf("backup id = %q, %v", id, err)
	}
	for _, id := range []string{"../etc", "20261221T053300Z;rm", "", "abc"} {
		if _, err := ValidateBackupID(id); err == nil {
			t.Fatalf("backup id %q 应失败", id)
		}
	}
}

/* ------------------------------ templates ------------------------------ */

func baseReq(typ, name string) *WizardRequest {
	return &WizardRequest{
		HostID: "h1", Type: typ, Name: name, Domains: []string{name + ".local"}, ListenPort: 18091,
	}
}

func TestTemplatesStaticAndPHP(t *testing.T) {
	rt := sampleRuntimes()
	req := baseReq("static", "demo")
	req.Root = "/var/www/demo"
	spec, err := NormalizeWizardRequest(req, rt)
	if err != nil {
		t.Fatalf("normalize static: %v", err)
	}
	conf := spec.NginxConfig()
	for _, want := range []string{"listen 18091;", "server_name demo.local;", "root /var/www/demo;", "index index.html index.htm;", "try_files $uri $uri/ =404;", "/var/log/nginx/demo.access.log;"} {
		if !strings.Contains(conf, want) {
			t.Fatalf("static conf 缺少 %q:\n%s", want, conf)
		}
	}
	if !strings.Contains(spec.IndexHTML(), "<h1>demo</h1>") {
		t.Fatalf("index html 不含站点名")
	}

	// default listen port 80
	req80 := baseReq("static", "demo80")
	req80.ListenPort = 0
	spec80, _ := NormalizeWizardRequest(req80, rt)
	if !strings.Contains(spec80.NginxConfig(), "listen 80;") || spec80.Root != "/var/www/demo80" {
		t.Fatalf("default port/root 错误:\n%s", spec80.NginxConfig())
	}

	// php
	preq := baseReq("php", "phpdemo")
	pspec, err := NormalizeWizardRequest(preq, rt)
	if err != nil {
		t.Fatalf("normalize php: %v", err)
	}
	pconf := pspec.NginxConfig()
	for _, want := range []string{"include snippets/fastcgi-php.conf;", "fastcgi_pass unix:/run/php/php8.1-fpm.sock;", "index index.php index.html index.htm;"} {
		if !strings.Contains(pconf, want) {
			t.Fatalf("php conf 缺少 %q:\n%s", want, pconf)
		}
	}
	if !strings.Contains(pspec.IndexPHP(), "<?php") {
		t.Fatalf("index.php 模板异常")
	}

	// php not installed -> error
	rtNoPHP := sampleRuntimes()
	rtNoPHP.PHP = PHPRuntime{}
	if _, err := NormalizeWizardRequest(preq, rtNoPHP); err == nil || !strings.Contains(err.Error(), "PHP-FPM") {
		t.Fatalf("未安装 php 应返回中文提示，实际 %v", err)
	}
	// php not installed + installPhp -> allowed; explicit version
	preq2 := baseReq("php", "phpdemo2")
	preq2.InstallPhp = true
	preq2.PHPVersion = "8.2"
	pspec2, err := NormalizeWizardRequest(preq2, rtNoPHP)
	if err != nil {
		t.Fatalf("installPhp 应允许: %v", err)
	}
	if !strings.Contains(pspec2.NginxConfig(), "fastcgi_pass unix:/run/php/php8.2-fpm.sock;") {
		t.Fatalf("php version socket 错误:\n%s", pspec2.NginxConfig())
	}
	preq3 := baseReq("php", "phpdemo3")
	preq3.PHPVersion = "8.1;rm"
	if _, err := NormalizeWizardRequest(preq3, rt); err == nil {
		t.Fatalf("非法 phpVersion 应失败")
	}
}

func TestTemplatesAppTypes(t *testing.T) {
	rt := sampleRuntimes()
	cases := []struct {
		typ     string
		cmd     string
		wantCmd string
	}{
		{"node", `node -e "require('http').createServer((q,s)=>s.end('wiznodeok')).listen(18092)"`, "/usr/local/bin/node -e"},
		{"java", "java -jar app.jar", "/usr/bin/java -jar app.jar"},
		{"go", "/opt/nebula-apps/app/main", "/opt/nebula-apps/app/main"},
		{"python", "gunicorn -b 127.0.0.1:18092 app:app", "gunicorn -b 127.0.0.1:18092 app:app"},
	}
	for _, c := range cases {
		req := baseReq(c.typ, "app-"+c.typ)
		req.ListenPort = 18093
		req.App = &AppSpec{Port: 18092, StartCommand: c.cmd, User: "ubuntu", Env: []EnvPair{{Key: "NODE_ENV", Value: "production"}, {Key: "MSG", Value: "hello world"}}}
		spec, err := NormalizeWizardRequest(req, rt)
		if err != nil {
			t.Fatalf("%s normalize: %v", c.typ, err)
		}
		conf := spec.NginxConfig()
		for _, want := range []string{"proxy_pass http://127.0.0.1:18092;", "proxy_http_version 1.1;", `proxy_set_header Upgrade $http_upgrade;`, `proxy_set_header Connection "upgrade";`, "proxy_set_header Host $host;", "proxy_set_header X-Real-IP $remote_addr;", "proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;", "proxy_set_header X-Forwarded-Proto $scheme;"} {
			if !strings.Contains(conf, want) {
				t.Fatalf("%s conf 缺少 %q:\n%s", c.typ, want, conf)
			}
		}
		unit := spec.SystemdUnit()
		if !strings.Contains(unit, "WorkingDirectory=/opt/nebula-apps/app-"+c.typ) {
			t.Fatalf("%s unit WorkingDirectory 错误:\n%s", c.typ, unit)
		}
		if !strings.Contains(unit, "ExecStart="+c.wantCmd) {
			t.Fatalf("%s unit ExecStart 期望含 %q:\n%s", c.typ, c.wantCmd, unit)
		}
		for _, want := range []string{"EnvironmentFile=-/etc/nebula-apps/app-" + c.typ + ".env", "Restart=always", "User=ubuntu"} {
			if !strings.Contains(unit, want) {
				t.Fatalf("%s unit 缺少 %q:\n%s", c.typ, want, unit)
			}
		}
		env := spec.EnvFileContent()
		if !strings.Contains(env, "NODE_ENV=production\n") || !strings.Contains(env, `MSG="hello world"`) {
			t.Fatalf("%s env 文件异常:\n%s", c.typ, env)
		}
	}

	// missing runtime
	rtNoNode := sampleRuntimes()
	rtNoNode.Node.Installed = false
	req := baseReq("node", "x")
	req.App = &AppSpec{Port: 18092, StartCommand: "node index.js"}
	if _, err := NormalizeWizardRequest(req, rtNoNode); err == nil || !strings.Contains(err.Error(), "Node.js") {
		t.Fatalf("未安装 node 应报错: %v", err)
	}
	// missing app config
	req2 := baseReq("node", "x")
	if _, err := NormalizeWizardRequest(req2, rt); err == nil {
		t.Fatalf("缺少 app 应报错")
	}
	// app port == listen port
	req3 := baseReq("node", "x")
	req3.ListenPort = 18092
	req3.App = &AppSpec{Port: 18092, StartCommand: "node index.js"}
	if _, err := NormalizeWizardRequest(req3, rt); err == nil {
		t.Fatalf("app.port 与 listenPort 相同应报错")
	}
	// node package.json
	spec, _ := NormalizeWizardRequest(&WizardRequest{HostID: "h", Type: "node", Name: "x", Domains: []string{"x.local"}, App: &AppSpec{Port: 3000, StartCommand: "node index.js"}}, rt)
	var pkg map[string]any
	if err := json.Unmarshal([]byte(spec.PackageJSON()), &pkg); err != nil || pkg["name"] != "x" {
		t.Fatalf("package.json 异常: %v %s", err, spec.PackageJSON())
	}
}

func TestTemplateProxy(t *testing.T) {
	rt := sampleRuntimes()
	req := baseReq("proxy", "px")
	req.ProxyTarget = "http://127.0.0.1:8080"
	spec, err := NormalizeWizardRequest(req, rt)
	if err != nil {
		t.Fatalf("proxy normalize: %v", err)
	}
	if !strings.Contains(spec.NginxConfig(), "proxy_pass http://127.0.0.1:8080;") {
		t.Fatalf("proxy conf:\n%s", spec.NginxConfig())
	}
	reqBad := baseReq("proxy", "px")
	reqBad.ProxyTarget = "http://127.0.0.1:8080;evil"
	if _, err := NormalizeWizardRequest(reqBad, rt); err == nil {
		t.Fatalf("非法 proxyTarget 应失败")
	}
}

func TestBuildPlanHasNoSideEffects(t *testing.T) {
	rt := sampleRuntimes()
	req := baseReq("node", "app")
	req.ListenPort = 18093
	req.App = &AppSpec{Port: 18092, StartCommand: "node index.js", Env: []EnvPair{{Key: "A", Value: "1"}}}
	spec, err := NormalizeWizardRequest(req, rt)
	if err != nil {
		t.Fatal(err)
	}
	plan := BuildPlan(spec, rt)
	if !plan.OK || plan.Name != "app" || plan.Type != "node" {
		t.Fatalf("plan=%+v", plan)
	}
	paths := []string{}
	for _, f := range plan.Files {
		paths = append(paths, f.Path)
	}
	joined := strings.Join(paths, ",")
	for _, want := range []string{"/etc/nginx/sites-available/app", "/etc/systemd/system/nebula-app.service", "/etc/nebula-apps/app.env", "/opt/nebula-apps/app/package.json"} {
		if !strings.Contains(joined, want) {
			t.Fatalf("plan files 缺少 %s: %s", want, joined)
		}
	}
	if len(plan.Commands) == 0 || plan.AppSpec == nil || plan.AppSpec.Port != 18092 {
		t.Fatalf("plan commands/appSpec 异常: %+v", plan)
	}
	if len(plan.Ports) != 2 || plan.URL != "http://app.local:18093" {
		t.Fatalf("plan ports/url: %v %s", plan.Ports, plan.URL)
	}
	// no runner calls performed by BuildPlan (it takes spec only)
	fr := &fakeRunner{}
	if _, err := PlanWizard(fr, "h1", req, rt); err != nil {
		t.Fatalf("PlanWizard: %v", err)
	}
	if len(fr.calls) != 0 {
		t.Fatalf("PlanWizard with provided rt 不应执行远程命令: %v", fr.calls)
	}
	// warnings for SSL reserved
	reqSSL := baseReq("static", "s")
	reqSSL.SSL = true
	specSSL, _ := NormalizeWizardRequest(reqSSL, rt)
	if len(BuildPlan(specSSL, rt).Warnings) == 0 {
		t.Fatalf("ssl 应给出预留警告")
	}
}

/* ------------------------------ runtime parsing ------------------------------ */

func TestParseRuntimesOutput(t *testing.T) {
	out := strings.Join([]string{
		"NEBULA_RT|os|ubuntu",
		"NEBULA_RT|distro|Ubuntu 22.04.3 LTS",
		"NEBULA_RT|sudo|passwordless",
		"NEBULA_RT|systemd|1",
		"NEBULA_RT|nginx_installed|1",
		"NEBULA_RT|nginx_version|nginx version: nginx/1.18.0 (Ubuntu)",
		"NEBULA_RT|nginx_active|active",
		"NEBULA_RT|node_installed|1",
		"NEBULA_RT|node_bin|/usr/local/bin/node",
		"NEBULA_RT|node_version|v24.24.0",
		"NEBULA_RT|java_installed|0",
		"NEBULA_RT|go_installed|1",
		"NEBULA_RT|go_bin|/usr/local/bin/go",
		"NEBULA_RT|go_version|go version go1.27.5 linux/amd64",
		"NEBULA_RT|python3_installed|1",
		"NEBULA_RT|python3_bin|/usr/bin/python3",
		"NEBULA_RT|python3_version|Python 3.10.12",
		"NEBULA_RT|pm2_installed|0",
		"NEBULA_RT|php_installed|0",
		"NEBULA_RT|sites_count|3",
		"NEBULA_RT_END",
	}, "\n")
	rt := ParseRuntimesOutput(out)
	if rt.OS != "ubuntu" || rt.Sudo != "passwordless" || !rt.Systemd {
		t.Fatalf("os/sudo/systemd: %+v", rt)
	}
	if !rt.Nginx.Installed || !rt.Nginx.Running || rt.Nginx.Version != "nginx version: nginx/1.18.0 (Ubuntu)" {
		t.Fatalf("nginx: %+v", rt.Nginx)
	}
	if !rt.Node.Installed || rt.Node.Version != "v24.24.0" || rt.Node.BinPath != "/usr/local/bin/node" {
		t.Fatalf("node: %+v", rt.Node)
	}
	if rt.Java.Installed || rt.PM2.Installed || rt.PHP.Installed {
		t.Fatalf("java/pm2/php: %+v %+v %+v", rt.Java, rt.PM2, rt.PHP)
	}
	if !rt.Python3.Installed || rt.Python3.Version != "Python 3.10.12" || rt.Sites.Count != 3 {
		t.Fatalf("python/sites: %+v %+v", rt.Python3, rt.Sites)
	}
	// php installed variant
	out2 := "NEBULA_RT|php_installed|1\nNEBULA_RT|php_version|8.2\nNEBULA_RT|php_service|php8.2-fpm.service\nNEBULA_RT|php_sock|/run/php/php8.2-fpm.sock\nNEBULA_RT|sudo|root\nNEBULA_RT_END"
	rt2 := ParseRuntimesOutput(out2)
	if !rt2.PHP.Installed || rt2.PHP.Version != "8.2" || rt2.PHP.FPMSock != "/run/php/php8.2-fpm.sock" || rt2.PHP.FPMService != "php8.2-fpm.service" || rt2.Sudo != "root" {
		t.Fatalf("php runtime: %+v", rt2)
	}
}

/* ------------------------------ create / rollback logic ------------------------------ */

func TestCreateWizardFlowAndOutput(t *testing.T) {
	rtOut := "NEBULA_RT|os|ubuntu\nNEBULA_RT|sudo|passwordless\nNEBULA_RT|systemd|1\nNEBULA_RT|nginx_installed|1\nNEBULA_RT|nginx_version|nginx/1.18.0\nNEBULA_RT|nginx_active|active\nNEBULA_RT|node_installed|1\nNEBULA_RT|node_bin|/usr/local/bin/node\nNEBULA_RT|node_version|v24\nNEBULA_RT|sites_count|0\nNEBULA_RT_END"
	var createScript string
	var createPayload []byte
	fr := &fakeRunner{handler: func(cmd string, stdin []byte) (sshpkg.ExecResult, error) {
		switch {
		case strings.Contains(cmd, "NEBULA_RT_END"):
			return sshpkg.ExecResult{Code: 0, Stdout: rtOut}, nil
		case strings.Contains(cmd, "NEBULA_DUMP_END"):
			return sshpkg.ExecResult{Code: 0, Stdout: "NEBULA_LINKS_BEGIN\nNEBULA_LINKS_END\nNEBULA_DUMP_END\n"}, nil
		case strings.Contains(cmd, "NEBULA_OK=1") && strings.Contains(cmd, "emit_step"):
			createScript = cmd
			createPayload = stdin
			step1 := "NEBULA_STEP|1|" + base64.StdEncoding.EncodeToString([]byte("校验 Nginx 配置 (nginx -t)")) + "|" + base64.StdEncoding.EncodeToString([]byte("ok"))
			step2 := "NEBULA_STEP|1|" + base64.StdEncoding.EncodeToString([]byte("启动应用服务")) + "|"
			step3 := "NEBULA_STEP|1|" + base64.StdEncoding.EncodeToString([]byte("重载 Nginx")) + "|"
			return sshpkg.ExecResult{Code: 0, Stdout: step1 + "\n" + step2 + "\nNEBULA_SERVICE_ACTIVE=active\n" + step3 + "\nNEBULA_OK=1\n"}, nil
		}
		return sshpkg.ExecResult{}, nil
	}}
	req := baseReq("node", "app1")
	req.ListenPort = 18093
	req.App = &AppSpec{Port: 18092, StartCommand: `node -e "console.log(1)"`, User: "ubuntu", Env: []EnvPair{{Key: "A", Value: "1"}}}
	res, err := CreateWizard(fr, "h1", req)
	if err != nil {
		t.Fatalf("CreateWizard: %v", err)
	}
	if !res.OK || res.Site.Name != "app1" || res.Site.AppPort != 18092 || res.Site.Enabled != true {
		t.Fatalf("res=%+v", res)
	}
	if res.Service == nil || res.Service.Name != "nebula-app1" || !res.Service.Active {
		t.Fatalf("service=%+v", res.Service)
	}
	if len(res.Steps) != 4 || !res.Steps[0].OK || res.Steps[0].Title != "校验参数与运行环境" {
		t.Fatalf("steps=%+v", res.Steps)
	}
	if res.URL != "http://app1.local:18093" {
		t.Fatalf("url=%s", res.URL)
	}
	// payload contains all files and no raw newline injection in paths
	pl := string(createPayload)
	for _, want := range []string{"site|/etc/nginx/sites-available/app1|", "always|/etc/systemd/system/nebula-app1.service|", "always|/etc/nebula-apps/app1.env|", "ifmissing|/opt/nebula-apps/app1/package.json|"} {
		if !strings.Contains(pl, want) {
			t.Fatalf("payload 缺少 %q:\n%s", want, pl)
		}
	}
	if !strings.Contains(createScript, "rollback()") || !strings.Contains(createScript, "systemctl disable --now") {
		t.Fatalf("create 脚本缺少回滚逻辑")
	}
	// Script must never embed raw user content.
	if strings.Contains(createScript, "console.log(1)") || strings.Contains(createScript, "app1.local") {
		t.Fatalf("create 脚本不应内联用户内容/域名")
	}
}

func TestCreateWizardRollbackOnSvcFail(t *testing.T) {
	rtOut := "NEBULA_RT|sudo|passwordless\nNEBULA_RT|systemd|1\nNEBULA_RT|nginx_installed|1\nNEBULA_RT|nginx_active|active\nNEBULA_RT|node_installed|1\nNEBULA_RT|node_bin|/usr/local/bin/node\nNEBULA_RT_END"
	fr := &fakeRunner{handler: func(cmd string, stdin []byte) (sshpkg.ExecResult, error) {
		switch {
		case strings.Contains(cmd, "NEBULA_RT_END"):
			return sshpkg.ExecResult{Stdout: rtOut}, nil
		case strings.Contains(cmd, "NEBULA_DUMP_END"):
			return sshpkg.ExecResult{Stdout: "NEBULA_LINKS_BEGIN\nNEBULA_LINKS_END\nNEBULA_DUMP_END\n"}, nil
		default:
			return sshpkg.ExecResult{Code: 14, Stdout: "Failed to start\nNEBULA_ROLLED_BACK\nNEBULA_SVC_NOTACTIVE=failed\nNEBULA_SVC_FAIL\n"}, nil
		}
	}}
	req := baseReq("node", "failapp")
	req.ListenPort = 18093
	req.App = &AppSpec{Port: 18092, StartCommand: "node index.js"}
	_, err := CreateWizard(fr, "h1", req)
	oe, ok := asOpError(err)
	if !ok || oe.Status != 400 {
		t.Fatalf("期望 400 OpError，实际 %v", err)
	}
	if !strings.Contains(oe.Msg, "应用服务启动失败") || !strings.Contains(oe.Msg, "回滚") {
		t.Fatalf("msg=%s", oe.Msg)
	}
	if oe.Details == "" || !strings.Contains(oe.Details, "Failed to start") {
		t.Fatalf("details=%q", oe.Details)
	}
	rb, _ := oe.Extra["rolledBack"].(bool)
	if !rb {
		t.Fatalf("rolledBack 应为 true: %+v", oe.Extra)
	}
	if !strings.Contains(oe.Msg, "failed") {
		t.Fatalf("msg 应含服务状态 failed: %s", oe.Msg)
	}
}

func TestCreateWizardConflictAndPortConflict(t *testing.T) {
	rtOut := "NEBULA_RT|sudo|passwordless\nNEBULA_RT|systemd|1\nNEBULA_RT|nginx_installed|1\nNEBULA_RT|sites_count|0\nNEBULA_RT_END"
	conf := "server {\n  listen 18091;\n  server_name other.local;\n}\n"
	dump := "NEBULA_LINKS_BEGIN\nother|/etc/nginx/sites-available/other\nNEBULA_LINKS_END\nNEBULA_FILE|sites-available|other|" + func() string { return "" }()
	_ = dump
	b64 := base64.StdEncoding.EncodeToString([]byte(conf))
	dumpOut := "NEBULA_LINKS_BEGIN\nother|/etc/nginx/sites-available/other\nNEBULA_LINKS_END\nNEBULA_FILE|sites-available|other|" + itoa(len(conf)) + "|1700000000\n" + b64 + "\nNEBULA_FILE_END\nNEBULA_DUMP_END\n"
	fr := &fakeRunner{handler: func(cmd string, stdin []byte) (sshpkg.ExecResult, error) {
		if strings.Contains(cmd, "NEBULA_RT_END") {
			return sshpkg.ExecResult{Stdout: rtOut}, nil
		}
		if strings.Contains(cmd, "NEBULA_DUMP_END") {
			return sshpkg.ExecResult{Stdout: dumpOut}, nil
		}
		return sshpkg.ExecResult{}, nil
	}}
	req := baseReq("static", "other")
	_, err := CreateWizard(fr, "h1", req)
	if oe, ok := asOpError(err); !ok || oe.Status != 409 {
		t.Fatalf("同名期望 409，实际 %v", err)
	}
	req2 := baseReq("static", "fresh")
	req2.ListenPort = 18091
	_, err = CreateWizard(fr, "h1", req2)
	if oe, ok := asOpError(err); !ok || oe.Status != 400 || !strings.Contains(oe.Msg, "占用") {
		t.Fatalf("端口冲突期望 400 占用，实际 %v", err)
	}
}

func itoa(n int) string {
	if n == 0 {
		return "0"
	}
	s := ""
	for n > 0 {
		s = string(rune('0'+n%10)) + s
		n /= 10
	}
	return s
}

/* ------------------------------ sites / batch ------------------------------ */

func TestParseSitesDumpAndSummary(t *testing.T) {
	confA := "server {\n    listen 127.0.0.1:18091;\n    listen 443 ssl;\n    server_name a.local www.a.local;\n    ssl_certificate /etc/ssl/a.crt;\n    location ~ \\.php$ { fastcgi_pass unix:/run/php/php8.1-fpm.sock; }\n}\n"
	confB := "server {\n    listen 80;\n    server_name b.local;\n    location / { proxy_pass http://127.0.0.1:3000; }\n}\n"
	confC := "server { listen 8080; server_name c.local; root /var/www/c; }\n"
	out := "NEBULA_LINKS_BEGIN\na|/etc/nginx/sites-available/a\nNEBULA_LINKS_END\n" +
		"NEBULA_FILE|sites-available|a|" + itoa(len(confA)) + "|1700000001\n" + base64.StdEncoding.EncodeToString([]byte(confA)) + "\nNEBULA_FILE_END\n" +
		"NEBULA_FILE|conf.d|b.conf|" + itoa(len(confB)) + "|1700000002\n" + base64.StdEncoding.EncodeToString([]byte(confB)) + "\nNEBULA_FILE_END\n" +
		"NEBULA_FILE|conf.d|c.conf.disabled|" + itoa(len(confC)) + "|1700000003\n" + base64.StdEncoding.EncodeToString([]byte(confC)) + "\nNEBULA_FILE_END\n" +
		"NEBULA_DUMP_END\n"
	raw := ParseSitesDump(out)
	if len(raw) != 3 {
		t.Fatalf("raw=%d", len(raw))
	}
	a := BuildSiteSummary(raw[0])
	if a.Name != "a" || a.Scope != "sites-available" || !a.Enabled || !a.HasSSL || a.Status != "ok" {
		t.Fatalf("a=%+v", a)
	}
	if strings.Join(a.Domains, ",") != "a.local,www.a.local" || !strings.Contains(strings.Join(a.Listens, "|"), "127.0.0.1:18091") {
		t.Fatalf("a domains/listens=%v %v", a.Domains, a.Listens)
	}
	if !a.HasApp || a.AppType != "php" {
		t.Fatalf("a app=%v/%s", a.HasApp, a.AppType)
	}
	b := BuildSiteSummary(raw[1])
	if b.Name != "b" || b.Scope != "conf.d" || !b.Enabled || !b.HasApp || b.AppType != "proxy" {
		t.Fatalf("b=%+v", b)
	}
	c := BuildSiteSummary(raw[2])
	if c.Name != "c" || c.Scope != "conf.d" || c.Enabled || c.Status != "disabled" {
		t.Fatalf("c=%+v", c)
	}
	byPort := listeningPortsBySite(raw)
	if len(byPort[18091]) != 1 || len(byPort[8080]) != 0 {
		t.Fatalf("listeningPortsBySite=%v", byPort)
	}
	if msg := portConflictMessage(raw, 18091, "sites-available", "new"); !strings.Contains(msg, "占用") || !strings.Contains(msg, "a") {
		t.Fatalf("conflict msg=%q", msg)
	}
	if msg := portConflictMessage(raw, 18091, "sites-available", "a"); msg != "" {
		t.Fatalf("self port should not conflict: %q", msg)
	}
}

func TestBatchScriptGenerationAndParse(t *testing.T) {
	for _, action := range []string{"enable", "disable", "delete", "reload"} {
		script := buildBatchScript(action)
		if !strings.Contains(script, "ACTION='"+action+"'") {
			t.Fatalf("%s 脚本 ACTION 缺失", action)
		}
		if !strings.Contains(script, "nginx -t") || !strings.Contains(script, "rollback") {
			t.Fatalf("%s 脚本缺少校验/回滚", action)
		}
		if !strings.Contains(script, "NEBULA_ROLLED_BACK") {
			t.Fatalf("%s 脚本缺少回滚标记", action)
		}
	}
	// parseBatchItems / parseMissing
	encErr := base64.StdEncoding.EncodeToString([]byte("创建软链接失败"))
	markers := []string{
		"NEBULA_ITEM|1|disable|sites-available|a|",
		"NEBULA_ITEM|0|enable|conf.d|b|" + encErr,
	}
	items := parseBatchItems(markers, "enable")
	if len(items) != 2 || !items[0].OK || items[0].Action != "disable" || items[0].Name != "a" {
		t.Fatalf("items=%+v", items)
	}
	if items[1].OK || items[1].Error != "创建软链接失败" || items[1].Scope != "conf.d" {
		t.Fatalf("items[1]=%+v", items[1])
	}
	missing := parseMissing([]string{"NEBULA_MISSING|sites-available|no1", "NEBULA_MISSING|conf.d|no2"})
	if len(missing) != 2 || missing[0].Name != "no1" || missing[1].Scope != "conf.d" {
		t.Fatalf("missing=%+v", missing)
	}
}

func TestBatchSitesFlowAndRollback(t *testing.T) {
	var gotPayload string
	fr := &fakeRunner{handler: func(cmd string, stdin []byte) (sshpkg.ExecResult, error) {
		gotPayload = string(stdin)
		return sshpkg.ExecResult{Code: 0, Stdout: "NEBULA_ITEM|1|disable|sites-available|a|\nNEBULA_ITEM|1|disable|conf.d|b|\nNEBULA_RELOADED=1\nNEBULA_OK=1\n"}, nil
	}}
	req := &BatchRequest{HostID: "h1", Action: "disable", Names: []SiteRef{{Name: "a", Scope: "sites-available"}, {Name: "b.conf", Scope: "conf.d"}, {Name: "a", Scope: "sites-available"}}}
	res, err := BatchSites(fr, req)
	if err != nil {
		t.Fatalf("BatchSites: %v", err)
	}
	if !res.OK || !res.Reloaded || len(res.Results) != 2 {
		t.Fatalf("res=%+v", res)
	}
	if gotPayload != "sites-available\ta\nconf.d\tb\n" {
		t.Fatalf("payload=%q", gotPayload)
	}
	// reload with empty names allowed
	fr2 := &fakeRunner{handler: func(cmd string, stdin []byte) (sshpkg.ExecResult, error) {
		if len(stdin) != 0 {
			t.Fatalf("reload payload 应为空: %q", stdin)
		}
		return sshpkg.ExecResult{Stdout: "NEBULA_RELOADED=1\nNEBULA_OK=1\n"}, nil
	}}
	if res2, err := BatchSites(fr2, &BatchRequest{HostID: "h", Action: "reload"}); err != nil || !res2.Reloaded || len(res2.Results) != 0 {
		t.Fatalf("reload res=%+v err=%v", res2, err)
	}
	// invalid inputs
	for _, bad := range []*BatchRequest{
		{HostID: "h", Action: "explode", Names: []SiteRef{{Name: "a"}}},
		{HostID: "h", Action: "delete"},
		{HostID: "h", Action: "delete", Names: []SiteRef{{Name: "../x"}}},
	} {
		if _, err := BatchSites(fr, bad); err == nil {
			t.Fatalf("bad batch %+v 应失败", bad)
		}
	}
	// missing -> 404
	frMiss := &fakeRunner{handler: func(cmd string, stdin []byte) (sshpkg.ExecResult, error) {
		return sshpkg.ExecResult{Code: 10, Stdout: "NEBULA_MISSING|sites-available|gone\n"}, nil
	}}
	_, err = BatchSites(frMiss, &BatchRequest{HostID: "h", Action: "delete", Names: []SiteRef{{Name: "gone"}}})
	if oe, ok := asOpError(err); !ok || oe.Status != 404 {
		t.Fatalf("missing 应 404，实际 %v", err)
	}
	// nginx -t fail -> 400 + rolledBack + details
	encStep := base64.StdEncoding.EncodeToString([]byte("nginx: [emerg] invalid"))
	frFail := &fakeRunner{handler: func(cmd string, stdin []byte) (sshpkg.ExecResult, error) {
		return sshpkg.ExecResult{Code: 11, Stdout: "NEBULA_ITEM|1|enable|sites-available|a|\nnginx: [emerg] invalid\nNEBULA_ROLLED_BACK\nNEBULA_TEST_FAIL\n"}, nil
	}}
	_, err = BatchSites(frFail, &BatchRequest{HostID: "h", Action: "enable", Names: []SiteRef{{Name: "a"}}})
	oe, ok := asOpError(err)
	if !ok || oe.Status != 400 || !strings.Contains(oe.Msg, "回滚") || !strings.Contains(oe.Details, "invalid") {
		t.Fatalf("test fail err=%v details=%q", err, oeDetails(err))
	}
	if rb, _ := oe.Extra["rolledBack"].(bool); !rb {
		t.Fatalf("rolledBack 应为 true")
	}
	_ = encStep
}

func oeDetails(err error) string {
	if oe, ok := asOpError(err); ok {
		return oe.Details
	}
	return ""
}

/* ------------------------------ backups ------------------------------ */

func TestParseBackupsListAndManifest(t *testing.T) {
	m1 := `{"id":"20261221T053300Z","createdAt":"2026-12-21T05:33:00Z","note":"全量","sites":[{"name":"a","scope":"sites-available","enabled":true,"path":"/etc/nginx/sites-available/a","file":"files/sites-available/a","size":120},{"name":"b","scope":"conf.d","enabled":false,"path":"/etc/nginx/conf.d/b.conf.disabled","file":"files/conf.d/b.conf.disabled","size":80}]}`
	m2 := `{"id":"20261221T053301Z","createdAt":"2026-12-21T05:33:01Z","note":"","sites":[]}`
	out := "NEBULA_LIST_BEGIN\nNEBULA_ENTRY|20261221T053301Z\n" + base64.StdEncoding.EncodeToString([]byte(m2)) + "\nNEBULA_ENTRY|20261221T053300Z\n" + base64.StdEncoding.EncodeToString([]byte(m1)) + "\nNEBULA_LIST_END\nNEBULA_OK=1\n"
	list := parseBackupsList(out)
	if len(list) != 2 {
		t.Fatalf("list len=%d", len(list))
	}
	first := list[1]
	if first.ID != "20261221T053300Z" || first.Note != "全量" || len(first.Sites) != 2 || first.SizeBytes != 200 {
		t.Fatalf("first=%+v", first)
	}
	if first.Sites[1].Enabled || first.Sites[1].Scope != "conf.d" {
		t.Fatalf("site[1]=%+v", first.Sites[1])
	}
}

func TestBackupCreateRestoreDeleteFlow(t *testing.T) {
	manifest := `{"id":"20261221T053300Z","createdAt":"2026-12-21T05:33:00Z","note":"n","sites":[{"name":"a","scope":"sites-available","enabled":true,"path":"/etc/nginx/sites-available/a","file":"files/sites-available/a","size":10},{"name":"b","scope":"conf.d","enabled":false,"path":"/etc/nginx/conf.d/b.conf.disabled","file":"files/conf.d/b.conf.disabled","size":5}]}`
	var restorePayload string
	fr := &fakeRunner{handler: func(cmd string, stdin []byte) (sshpkg.ExecResult, error) {
		switch {
		case strings.Contains(cmd, "ROOT=/var/backups/nebula-nginx") && strings.Contains(cmd, "NEBULA_MANIFEST_BEGIN") && strings.Contains(cmd, "NEBULA_BACKUP_ID") && !strings.Contains(cmd, "MODE="):
			return sshpkg.ExecResult{Stdout: "NEBULA_BACKUP_ID=20261221T053300Z\nNEBULA_BACKUP_SIZE=1234\nNEBULA_MANIFEST_BEGIN\n" + manifest + "\nNEBULA_MANIFEST_END\nNEBULA_OK=1\n"}, nil
		case strings.Contains(cmd, "MODE="):
			restorePayload = string(stdin)
			return sshpkg.ExecResult{Stdout: "NEBULA_SKIP|sites-available|a|\nNEBULA_RESTORED|conf.d|b|b.conf.disabled\nNEBULA_RELOADED=1\nNEBULA_OK=1\n"}, nil
		case strings.Contains(cmd, "NEBULA_MANIFEST_BEGIN") && !strings.Contains(cmd, "NEBULA_LIST"):
			return sshpkg.ExecResult{Stdout: "NEBULA_MANIFEST_BEGIN\n" + manifest + "\nNEBULA_MANIFEST_END\nNEBULA_OK=1\n"}, nil
		case strings.Contains(cmd, "rm -rf -- \"$DEST\""):
			return sshpkg.ExecResult{Stdout: "NEBULA_OK=1\n"}, nil
		}
		return sshpkg.ExecResult{}, nil
	}}
	cr, err := CreateBackup(fr, &BackupsCreateRequest{HostID: "h", Note: "全量备份"})
	if err != nil {
		t.Fatalf("CreateBackup: %v", err)
	}
	if !cr.OK || cr.Backup.ID != "20261221T053300Z" || cr.Backup.SizeBytes != 1234 || len(cr.Backup.Sites) != 2 {
		t.Fatalf("create=%+v", cr)
	}
	// note is base64 in payload
	in := string(fr.inputs[0])
	if !strings.HasPrefix(in, base64.StdEncoding.EncodeToString([]byte("全量备份"))+"\n") {
		t.Fatalf("create payload=%q", in)
	}
	rr, err := RestoreBackup(fr, &BackupsRestoreRequest{HostID: "h", ID: "20261221T053300Z", Mode: "skip-existing"})
	if err != nil {
		t.Fatalf("RestoreBackup: %v", err)
	}
	if !rr.OK || !rr.Reloaded || strings.Join(rr.Restored, ",") != "b" || strings.Join(rr.Skipped, ",") != "a" || rr.BackupID != "20261221T053300Z" {
		t.Fatalf("restore=%+v", rr)
	}
	if restorePayload != "sites-available\ta\ta\ttrue\nconf.d\tb.conf.disabled\tb\tfalse\n" {
		t.Fatalf("restore payload=%q", restorePayload)
	}
	// restore with nginx -t fail -> 400 rollback
	frFail := &fakeRunner{handler: func(cmd string, stdin []byte) (sshpkg.ExecResult, error) {
		if strings.Contains(cmd, "MODE=") {
			return sshpkg.ExecResult{Code: 11, Stdout: "broken config\nNEBULA_ROLLED_BACK\nNEBULA_TEST_FAIL\n"}, nil
		}
		return sshpkg.ExecResult{Stdout: "NEBULA_MANIFEST_BEGIN\n" + manifest + "\nNEBULA_MANIFEST_END\nNEBULA_OK=1\n"}, nil
	}}
	_, err = RestoreBackup(frFail, &BackupsRestoreRequest{HostID: "h", ID: "20261221T053300Z"})
	oe, ok := asOpError(err)
	if !ok || oe.Status != 400 || !strings.Contains(oe.Msg, "回滚") || !strings.Contains(oe.Details, "broken") {
		t.Fatalf("restore fail err=%v", err)
	}
	if rb, _ := oe.Extra["rolledBack"].(bool); !rb {
		t.Fatalf("rolledBack should be true")
	}
	if err := DeleteBackup(fr, "20261221T053300Z"); err != nil {
		t.Fatalf("DeleteBackup: %v", err)
	}
	if err := DeleteBackup(fr, "../etc"); err == nil {
		t.Fatalf("非法备份 ID 删除应失败")
	}
	// invalid restores
	if _, err := RestoreBackup(fr, &BackupsRestoreRequest{HostID: "h", ID: "20261221T053300Z", Mode: "bogus"}); err == nil {
		t.Fatalf("非法 mode 应失败")
	}
	if _, err := RestoreBackup(fr, &BackupsRestoreRequest{HostID: "h", ID: "../x"}); err == nil {
		t.Fatalf("非法 id 应失败")
	}
	// restore script has rollback
	script := buildBackupRestoreScript("20261221T053300Z", "overwrite")
	if !strings.Contains(script, "rollback()") || !strings.Contains(script, "nginx -t") {
		t.Fatalf("restore 脚本缺少回滚/校验")
	}
}

func TestListBackupsAndDownload(t *testing.T) {
	m1 := `{"id":"20261221T053300Z","createdAt":"2026-12-21T05:33:00Z","note":"a","sites":[]}`
	fr := &fakeRunner{handler: func(cmd string, stdin []byte) (sshpkg.ExecResult, error) {
		if strings.Contains(cmd, "NEBULA_LIST_BEGIN") {
			return sshpkg.ExecResult{Stdout: "NEBULA_LIST_BEGIN\nNEBULA_ENTRY|20261221T053300Z\n" + base64.StdEncoding.EncodeToString([]byte(m1)) + "\nNEBULA_LIST_END\nNEBULA_OK=1\n"}, nil
		}
		if strings.Contains(cmd, "NEBULA_TAR_BEGIN") {
			raw := []byte{0x1f, 0x8b, 0x08, 0x00, 1, 2, 3}
			return sshpkg.ExecResult{Stdout: "NEBULA_TAR_BEGIN\n" + base64.StdEncoding.EncodeToString(raw) + "\nNEBULA_TAR_END\n"}, nil
		}
		return sshpkg.ExecResult{}, nil
	}}
	res, err := ListBackups(fr)
	if err != nil || len(res.Backups) != 1 || res.Backups[0].ID != "20261221T053300Z" {
		t.Fatalf("list=%+v err=%v", res, err)
	}
	data, name, err := DownloadBackup(fr, "20261221T053300Z")
	if err != nil || len(data) != 7 || data[0] != 0x1f || name != "nebula-nginx-sites-20261221T053300Z.tar.gz" {
		t.Fatalf("download len=%d name=%q err=%v", len(data), name, err)
	}
	if _, _, err := DownloadBackup(fr, "bad"); err == nil {
		t.Fatalf("非法 id 下载应失败")
	}
}

/* ------------------------------ handler tests ------------------------------ */

func TestHandlerEndpoints(t *testing.T) {
	rtOut := "NEBULA_RT|os|ubuntu\nNEBULA_RT|sudo|passwordless\nNEBULA_RT|systemd|1\nNEBULA_RT|nginx_installed|1\nNEBULA_RT|nginx_version|nginx/1.18.0\nNEBULA_RT|nginx_active|active\nNEBULA_RT|sites_count|0\nNEBULA_RT_END"
	fr := &fakeRunner{handler: func(cmd string, stdin []byte) (sshpkg.ExecResult, error) {
		switch {
		case strings.Contains(cmd, "NEBULA_RT_END"):
			return sshpkg.ExecResult{Stdout: rtOut}, nil
		case strings.Contains(cmd, "NEBULA_DUMP_END"):
			return sshpkg.ExecResult{Stdout: "NEBULA_LINKS_BEGIN\nNEBULA_LINKS_END\nNEBULA_DUMP_END\n"}, nil
		case strings.Contains(cmd, "NEBULA_LIST_BEGIN"):
			return sshpkg.ExecResult{Stdout: "NEBULA_LIST_BEGIN\nNEBULA_LIST_END\nNEBULA_OK=1\n"}, nil
		}
		return sshpkg.ExecResult{}, nil
	}}
	var audits []string
	h := NewHandlerWithDeps(Deps{
		HostCreds: func(id string) (any, error) {
			if id == "h1" {
				return &models.HostRecord{ID: "h1", Name: "测试主机"}, nil
			}
			return nil, errNotFound("主机不存在")
		},
		Audit: func(typ, msg, hostID, hostName string, meta map[string]any) { audits = append(audits, msg) },
		NewRunner: func(rec *models.HostRecord) (Runner, func(), error) {
			return fr, func() {}, nil
		},
	})
	srv := httptest.NewServer(h)
	defer srv.Close()

	do := func(method, path, body string) (int, map[string]any) {
		var rdr *strings.Reader
		if body != "" {
			rdr = strings.NewReader(body)
		} else {
			rdr = strings.NewReader("")
		}
		req, _ := http.NewRequest(method, srv.URL+path, rdr)
		res, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatalf("%s %s: %v", method, path, err)
		}
		defer res.Body.Close()
		if res.Header.Get("Cache-Control") != "no-store" || res.Header.Get("X-Content-Type-Options") != "nosniff" {
			t.Fatalf("缺少安全响应头: %v", res.Header)
		}
		var m map[string]any
		_ = json.NewDecoder(res.Body).Decode(&m)
		return res.StatusCode, m
	}

	if code, _ := do("GET", "/", ""); code != 200 {
		t.Fatalf("index=%d", code)
	}
	if code, m := do("GET", "/nope", ""); code != 404 || m["error"] == nil {
		t.Fatalf("404=%d %v", code, m)
	}
	if code, m := do("GET", "/runtimes", ""); code != 400 || m["error"] == nil {
		t.Fatalf("missing hostId=%d %v", code, m)
	}
	if code, _ := do("GET", "/runtimes?hostId=missing", ""); code != 404 {
		t.Fatalf("missing host=%d", code)
	}
	if code, m := do("GET", "/runtimes?hostId=h1", ""); code != 200 || m["os"] != "ubuntu" {
		t.Fatalf("runtimes=%d %v", code, m)
	}
	if code, m := do("POST", "/wizard/plan", `{"hostId":"h1","type":"static","name":"demo","domains":["demo.local"],"listenPort":18091}`); code != 200 || m["ok"] != true {
		t.Fatalf("plan=%d %v", code, m)
	}
	if code, m := do("POST", "/wizard/plan", `{"hostId":"h1","type":"static","name":"bad;name","domains":["demo.local"]}`); code != 400 || m["error"] == nil {
		t.Fatalf("plan bad=%d %v", code, m)
	}
	if code, _ := do("POST", "/wizard/plan", `not json`); code != 400 {
		t.Fatalf("bad json=%d", code)
	}
	if code, m := do("GET", "/sites?hostId=h1", ""); code != 200 || m["sites"] == nil {
		t.Fatalf("sites=%d %v", code, m)
	}
	if code, _ := do("GET", "/sites/detail?hostId=h1", ""); code != 400 {
		t.Fatalf("detail no name=%d", code)
	}
	if code, m := do("GET", "/backups?hostId=h1", ""); code != 200 || m["backups"] == nil {
		t.Fatalf("backups=%d %v", code, m)
	}
	if code, _ := do("POST", "/sites/batch", `{"hostId":"h1","action":"explode","names":[]}`); code != 400 {
		t.Fatalf("batch bad action=%d", code)
	}
	if code, _ := do("POST", "/backups/delete", `{"hostId":"h1","id":"bad"}`); code != 400 {
		t.Fatalf("backup delete bad=%d", code)
	}
	if code, _ := do("GET", "/backups/download?hostId=h1&id=bad", ""); code != 400 {
		t.Fatalf("backup download bad=%d", code)
	}
	_ = audits
}
