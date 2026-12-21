package nginxwiz

import (
	"encoding/json"
	"fmt"
	"sort"
	"strings"
)

// Valid wizard site types.
var validWizardTypes = map[string]bool{
	"static": true, "php": true, "node": true, "java": true, "go": true, "python": true, "proxy": true,
}

func isAppType(t string) bool {
	switch t {
	case "node", "java", "go", "python":
		return true
	}
	return false
}

// wizardSpec is the normalized, validated input for plan/create.
type wizardSpec struct {
	Type         string
	Name         string
	Scope        string
	Domains      []string
	ListenPort   int
	Root         string
	AppPort      int
	StartCommand string
	Cwd          string
	User         string
	Env          []EnvPair
	HealthPath   string
	PHPVersion   string
	PHPSock      string
	ProxyTarget  string
	CreateIndex  bool
	InstallPhp   bool
	ForceHTTPS   bool
	SSL          bool
	ServiceName  string
	AppDir       string
	rt           *RuntimesResult
}

func (s *wizardSpec) siteConfigPath() string {
	if s.Scope == scopeConfD {
		return confDDir + "/" + s.Name + ".conf"
	}
	return sitesAvailableDir + "/" + s.Name
}

func (s *wizardSpec) enabledLinkPath() string {
	return sitesEnabledDir + "/" + s.Name
}

func (s *wizardSpec) envFilePath() string {
	return appEnvDir + "/" + s.Name + ".env"
}

func (s *wizardSpec) unitPath() string {
	return systemdUnitDir + "/" + s.ServiceName + ".service"
}

// NormalizeWizardRequest validates and normalizes a wizard request. rt may be
// nil (unit tests / plan without runtime probing); when non-nil, runtime
// requirements (php/node/java/go/python) are checked.
func NormalizeWizardRequest(req *WizardRequest, rt *RuntimesResult) (*wizardSpec, error) {
	if req == nil {
		return nil, fmt.Errorf("请求体为空")
	}
	typ := strings.ToLower(strings.TrimSpace(req.Type))
	if typ == "" {
		return nil, fmt.Errorf("缺少站点类型 type")
	}
	if !validWizardTypes[typ] {
		return nil, fmt.Errorf("不支持的站点类型：%s（支持 static/php/node/java/go/python/proxy）", req.Type)
	}
	name, err := ValidateSiteName(req.Name)
	if err != nil {
		return nil, err
	}
	scope, err := NormalizeScope(req.Scope)
	if err != nil {
		return nil, err
	}
	domains, err := NormalizeDomains(req.Domains)
	if err != nil {
		return nil, err
	}
	listenPort, err := ValidateListenPort(req.ListenPort)
	if err != nil {
		return nil, err
	}
	s := &wizardSpec{
		Type: typ, Name: name, Scope: scope, Domains: domains, ListenPort: listenPort,
		SSL: req.SSL, ForceHTTPS: req.ForceHTTPS,
	}

	// nginx root / app cwd
	root, err := ValidateAbsDir(req.Root, "站点根目录")
	if err != nil {
		return nil, err
	}
	s.Root = root
	if s.Root == "" && (typ == "static" || typ == "php") {
		s.Root = "/var/www/" + name
	}

	var app *AppSpec
	if req.App != nil {
		app = req.App
	}
	// createIndex default: true for static/php when omitted.
	createIndex := typ == "static" || typ == "php"
	if req.CreateIndex != nil {
		createIndex = *req.CreateIndex
	}
	s.CreateIndex = createIndex

	switch typ {
	case "static", "php":
		if req.App != nil && req.App.Port != 0 {
			return nil, fmt.Errorf("静态/PHP 站点不支持 app.port")
		}
	case "proxy":
		target, perr := ValidateProxyTarget(req.ProxyTarget)
		if perr != nil {
			return nil, perr
		}
		s.ProxyTarget = target
	case "node", "java", "go", "python":
		if app == nil {
			return nil, fmt.Errorf("应用类站点需要提供 app 配置（至少包含监听端口 port 与启动命令 startCommand）")
		}
		if err := ValidatePort(app.Port, "应用端口"); err != nil {
			return nil, err
		}
		if app.Port == listenPort {
			return nil, fmt.Errorf("应用端口不能与 Nginx 监听端口相同（%d）", listenPort)
		}
		s.AppPort = app.Port
		cwd, cerr := ValidateAbsDir(app.Cwd, "运行目录")
		if cerr != nil {
			return nil, cerr
		}
		s.AppDir = appBaseDir + "/" + name
		s.Cwd = cwd
		if s.Cwd == "" {
			s.Cwd = s.AppDir
		}
		user, uerr := ValidateUnixUser(app.User)
		if uerr != nil {
			return nil, uerr
		}
		s.User = user
		env, eerr := NormalizeEnv(app.Env)
		if eerr != nil {
			return nil, eerr
		}
		s.Env = env
		hp, herr := ValidateHealthPath(app.HealthPath)
		if herr != nil {
			return nil, herr
		}
		s.HealthPath = hp
		start := strings.TrimSpace(app.StartCommand)
		if start == "" {
			switch typ {
			case "node":
				start = "node index.js"
			case "java":
				start = "java -jar app.jar"
			case "go":
				start = s.Cwd + "/app"
			case "python":
				start = fmt.Sprintf("gunicorn -b 127.0.0.1:%d app:app", app.Port)
			}
		}
		cmd, cerr2 := ValidateStartCommand(start)
		if cerr2 != nil {
			return nil, cerr2
		}
		s.StartCommand = cmd
		s.ServiceName = "nebula-" + name
	}

	if typ == "php" {
		if strings.TrimSpace(req.PHPVersion) != "" {
			v := strings.TrimSpace(req.PHPVersion)
			if !phpVersionRe.MatchString(v) {
				return nil, fmt.Errorf("PHP 版本格式不合法：%s（例如 8.1）", req.PHPVersion)
			}
			s.PHPVersion = v
		}
		s.InstallPhp = req.InstallPhp
		if rt != nil {
			if !rt.PHP.Installed && !req.InstallPhp {
				return nil, fmt.Errorf("目标主机未安装 PHP-FPM，无法创建 PHP 站点。请在软件中心安装 php-fpm，或运行 apt-get install -y php-fpm，或在向导中勾选“自动安装 PHP-FPM”后重试")
			}
			if rt.PHP.Installed {
				if s.PHPVersion == "" {
					s.PHPVersion = rt.PHP.Version
				}
				s.PHPSock = rt.PHP.FPMSock
			}
		}
		if s.PHPSock == "" && s.PHPVersion != "" {
			s.PHPSock = "/run/php/php" + s.PHPVersion + "-fpm.sock"
		}
		if s.PHPSock == "" && !s.InstallPhp {
			return nil, fmt.Errorf("无法确定 PHP-FPM socket，请指定 phpVersion（例如 8.1）")
		}
	}

	// Runtime checks for application types.
	if rt != nil && isAppType(typ) {
		var ok bool
		var label string
		switch typ {
		case "node":
			ok, label = rt.Node.Installed, "Node.js"
		case "java":
			ok, label = rt.Java.Installed, "Java (JDK/JRE)"
		case "go":
			ok, label = rt.Go.Installed, "Go"
		case "python":
			ok, label = rt.Python3.Installed, "Python3"
		}
		if !ok {
			hint := map[string]string{"node": "nodejs", "java": "openjdk", "go": "golang", "python": "python3"}[typ]
			return nil, fmt.Errorf("目标主机未安装 %s，无法创建该类型站点。请在软件中心安装 %s，或运行 apt-get install -y %s 后重试", label, label, hint)
		}
	}
	s.rt = rt
	if rt != nil {
		if !rt.Nginx.Installed {
			return nil, fmt.Errorf("目标主机未安装 Nginx，请先在软件中心或 Nginx 面板安装")
		}
		if rt.Sudo == "none" {
			return nil, fmt.Errorf("需要免密 sudo 权限（sudo -n）：当前用户无法免密执行 sudo，请为远程用户配置 NOPASSWD 或使用 root 账号连接")
		}
	}
	return s, nil
}

/* ------------------------------ nginx config templates ------------------------------ */

// phpSocketFor returns the socket path; during create the PHP version is
// resolved from the runtime.
func (s *wizardSpec) phpSocket() string {
	if s.PHPSock != "" {
		return s.PHPSock
	}
	if s.PHPVersion != "" {
		return "/run/php/php" + s.PHPVersion + "-fpm.sock"
	}
	return "/run/php/php8.1-fpm.sock"
}

func (s *wizardSpec) listenDirective() string {
	return fmt.Sprintf("listen %d;", s.ListenPort)
}

// NginxConfig renders the server block for the wizard site.
func (s *wizardSpec) NginxConfig() string {
	var b strings.Builder
	fmt.Fprintf(&b, "# 由 Nebula 建站向导生成\n# 站点：%s · 类型：%s\n", s.Name, s.Type)
	fmt.Fprintf(&b, "server {\n")
	fmt.Fprintf(&b, "    %s\n", s.listenDirective())
	fmt.Fprintf(&b, "    server_name %s;\n", strings.Join(s.Domains, " "))
	fmt.Fprintf(&b, "\n")
	fmt.Fprintf(&b, "    access_log /var/log/nginx/%s.access.log;\n", s.Name)
	fmt.Fprintf(&b, "    error_log /var/log/nginx/%s.error.log;\n", s.Name)
	switch s.Type {
	case "static":
		fmt.Fprintf(&b, "\n    root %s;\n", s.Root)
		b.WriteString("    index index.html index.htm;\n\n")
		b.WriteString("    location / {\n        try_files $uri $uri/ =404;\n    }\n")
	case "php":
		fmt.Fprintf(&b, "\n    root %s;\n", s.Root)
		b.WriteString("    index index.php index.html index.htm;\n\n")
		b.WriteString("    location / {\n        try_files $uri $uri/ =404;\n    }\n\n")
		b.WriteString("    location ~ \\.php$ {\n")
		b.WriteString("        include snippets/fastcgi-php.conf;\n")
		fmt.Fprintf(&b, "        fastcgi_pass unix:%s;\n", s.phpSocket())
		b.WriteString("    }\n\n")
		b.WriteString("    location ~ /\\.ht {\n        deny all;\n    }\n")
	case "proxy":
		fmt.Fprintf(&b, "\n    location / {\n        proxy_pass %s;\n", s.ProxyTarget)
		b.WriteString(proxyDirectiveBlock())
		b.WriteString("    }\n")
	default: // app types
		fmt.Fprintf(&b, "\n    location / {\n        proxy_pass http://127.0.0.1:%d;\n", s.AppPort)
		b.WriteString(proxyDirectiveBlock())
		b.WriteString("    }\n")
		if s.HealthPath != "" {
			fmt.Fprintf(&b, "\n    location = %s {\n        proxy_pass http://127.0.0.1:%d%s;\n        access_log off;\n    }\n", s.HealthPath, s.AppPort, s.HealthPath)
		}
	}
	b.WriteString("}\n")
	return b.String()
}

func proxyDirectiveBlock() string {
	return "        proxy_http_version 1.1;\n" +
		"        proxy_set_header Upgrade $http_upgrade;\n" +
		"        proxy_set_header Connection \"upgrade\";\n" +
		"        proxy_set_header Host $host;\n" +
		"        proxy_set_header X-Real-IP $remote_addr;\n" +
		"        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;\n" +
		"        proxy_set_header X-Forwarded-Proto $scheme;\n"
}

// SystemdUnit renders the application systemd unit.
func (s *wizardSpec) SystemdUnit() string {
	var b strings.Builder
	fmt.Fprintf(&b, "[Unit]\nDescription=Nebula App %s\nAfter=network.target\n\n", s.Name)
	b.WriteString("[Service]\n")
	b.WriteString("Type=simple\n")
	fmt.Fprintf(&b, "WorkingDirectory=%s\n", s.Cwd)
	fmt.Fprintf(&b, "ExecStart=%s\n", s.ExecStartLine())
	fmt.Fprintf(&b, "EnvironmentFile=-%s\n", s.envFilePath())
	b.WriteString("Restart=always\nRestartSec=3\n")
	fmt.Fprintf(&b, "User=%s\n", s.User)
	b.WriteString("\n[Install]\nWantedBy=multi-user.target\n")
	return b.String()
}

// ExecStartLine resolves a leading bare runtime binary ("node", "java", ...)
// to its absolute path so systemd (minimal PATH) can find it.
func (s *wizardSpec) ExecStartLine() string {
	cmd := s.StartCommand
	head, rest := cmd, ""
	if idx := strings.Index(cmd, " "); idx >= 0 {
		head, rest = cmd[:idx], cmd[idx:]
	}
	if s.rt == nil {
		return cmd
	}
	switch head {
	case "node":
		if s.rt.Node.BinPath != "" {
			return s.rt.Node.BinPath + rest
		}
	case "java":
		if s.rt.Java.BinPath != "" {
			return s.rt.Java.BinPath + rest
		}
	case "go":
		if s.rt.Go.BinPath != "" {
			return s.rt.Go.BinPath + rest
		}
	case "python3", "python":
		if s.rt.Python3.BinPath != "" {
			return s.rt.Python3.BinPath + rest
		}
	}
	return cmd
}

// EnvFileContent renders the systemd EnvironmentFile (alphabetical keys).
func (s *wizardSpec) EnvFileContent() string {
	if len(s.Env) == 0 {
		return ""
	}
	env := append([]EnvPair(nil), s.Env...)
	sort.Slice(env, func(i, j int) bool { return env[i].Key < env[j].Key })
	var b strings.Builder
	for _, kv := range env {
		v := kv.Value
		needQuote := v == "" || strings.ContainsAny(v, " \t\"'\\#;$")
		if needQuote {
			v = `"` + strings.NewReplacer(`\`, `\\`, `"`, `\"`).Replace(v) + `"`
		}
		fmt.Fprintf(&b, "%s=%s\n", kv.Key, v)
	}
	return b.String()
}

// IndexHTML renders the default static index page.
func (s *wizardSpec) IndexHTML() string {
	return fmt.Sprintf("<!DOCTYPE html>\n<html lang=\"zh-CN\">\n<head>\n  <meta charset=\"utf-8\" />\n  <meta name=\"viewport\" content=\"width=device-width, initial-scale=1\" />\n  <title>%s</title>\n  <style>body{font-family:system-ui,-apple-system,sans-serif;background:#0b1224;color:#e2e8f0;display:flex;min-height:100vh;align-items:center;justify-content:center;margin:0}main{text-align:center;padding:2rem}h1{color:#34d399;margin:0 0 .5rem}p{color:#94a3b8;margin:.25rem 0}</style>\n</head>\n<body>\n  <main>\n    <h1>%s</h1>\n    <p>站点已通过 Nebula 建站向导创建成功。</p>\n    <p>请将您的网站文件上传到 <code>%s</code> 目录以替换此页面。</p>\n  </main>\n</body>\n</html>\n", s.Name, s.Name, s.Root)
}

// IndexPHP renders the default PHP test page.
func (s *wizardSpec) IndexPHP() string {
	return fmt.Sprintf("<?php\necho \"<h1>%s</h1>\";\necho \"<p>PHP 站点已通过 Nebula 建站向导创建成功。</p>\";\necho \"<p>PHP 版本：\" . PHP_VERSION . \"</p>\";\n", s.Name)
}

// PackageJSON renders a minimal package.json for Node.js apps.
func (s *wizardSpec) PackageJSON() string {
	obj := map[string]any{
		"name":    strings.ToLower(strings.ReplaceAll(s.Name, "_", "-")),
		"version": "1.0.0",
		"private": true,
		"main":    "index.js",
		"scripts": map[string]string{"start": s.StartCommand},
	}
	b, _ := json.MarshalIndent(obj, "", "  ")
	return string(b) + "\n"
}

/* ------------------------------ plan ------------------------------ */

// BuildPlan computes the files/commands/warnings for a normalized spec and
// runtime snapshot without performing any remote side effects.
func BuildPlan(s *wizardSpec, rt *RuntimesResult) *WizardPlan {
	plan := &WizardPlan{
		OK: true, Type: s.Type, Name: s.Name,
		Files: []PlanFile{}, Commands: []PlanCommand{}, Warnings: []string{}, Ports: []int{},
		Domain: s.Domains,
	}
	plan.Ports = appendUniqueInt(plan.Ports, s.ListenPort)
	if s.Type == "proxy" {
		if p := portFromProxyTarget(s.ProxyTarget); p > 0 {
			plan.Ports = appendUniqueInt(plan.Ports, p)
		}
	}
	if s.AppPort > 0 {
		plan.Ports = appendUniqueInt(plan.Ports, s.AppPort)
	}

	// nginx site config
	desc := "Nginx 站点配置（" + s.Type + "）"
	if s.Scope == scopeSitesAvailable {
		desc += "，并创建 sites-enabled 软链接"
	} else {
		desc += "（conf.d 自动启用）"
	}
	plan.Files = append(plan.Files, PlanFile{Path: s.siteConfigPath(), Content: s.NginxConfig(), Description: desc, Mode: "0644"})

	switch s.Type {
	case "static":
		if s.CreateIndex {
			plan.Files = append(plan.Files, PlanFile{Path: s.Root + "/index.html", Content: s.IndexHTML(), Description: "默认首页（若不存在）", Mode: "0644"})
		}
	case "php":
		if s.InstallPhp && (rt == nil || !rt.PHP.Installed) {
			plan.InstallPackages = append(plan.InstallPackages, "php-fpm")
			plan.Commands = append(plan.Commands, PlanCommand{Description: "安装 PHP-FPM", Command: "DEBIAN_FRONTEND=noninteractive apt-get install -y php-fpm"})
		}
		if s.CreateIndex {
			plan.Files = append(plan.Files, PlanFile{Path: s.Root + "/index.php", Content: s.IndexPHP(), Description: "PHP 测试页（若不存在）", Mode: "0644"})
		}
	case "node", "java", "go", "python":
		plan.AppSpec = &AppSpec{Port: s.AppPort, StartCommand: s.StartCommand, Cwd: s.Cwd, User: s.User, Env: s.Env, HealthPath: s.HealthPath}
		plan.Service = s.ServiceName
		plan.Files = append(plan.Files, PlanFile{Path: s.envFilePath(), Content: s.EnvFileContent(), Description: "应用环境变量文件（权限 0600，归属运行用户）", Mode: "0600"})
		if s.Type == "node" {
			plan.Files = append(plan.Files, PlanFile{Path: s.Cwd + "/package.json", Content: s.PackageJSON(), Description: "Node.js 项目清单（若不存在）", Mode: "0644"})
		}
		plan.Files = append(plan.Files, PlanFile{Path: s.unitPath(), Content: s.SystemdUnit(), Description: "systemd 服务单元", Mode: "0644"})
		plan.Commands = append(plan.Commands,
			PlanCommand{Description: "创建应用目录并设置归属", Command: fmt.Sprintf("mkdir -p %s && chown %s %s", s.Cwd, s.User, s.Cwd)},
			PlanCommand{Description: "校验 Nginx 配置", Command: "nginx -t"},
			PlanCommand{Description: "重载 systemd 并启动应用服务", Command: "systemctl daemon-reload && systemctl enable --now " + s.ServiceName},
			PlanCommand{Description: "重载 Nginx", Command: "systemctl reload nginx"},
		)
	case "proxy":
		plan.Commands = append(plan.Commands, PlanCommand{Description: "校验 Nginx 配置", Command: "nginx -t"}, PlanCommand{Description: "重载 Nginx", Command: "systemctl reload nginx"})
	}
	if s.Type == "static" || s.Type == "php" {
		plan.Commands = append(plan.Commands,
			PlanCommand{Description: "校验 Nginx 配置", Command: "nginx -t"},
			PlanCommand{Description: "重载 Nginx", Command: "systemctl reload nginx"},
		)
	}

	// Warnings
	if s.SSL {
		plan.Warnings = append(plan.Warnings, "SSL 为向导预留选项：本次不会生成 HTTPS 证书配置，请稍后在「SSL 证书管理」中申请并启用 HTTPS")
	}
	if s.ForceHTTPS && !s.SSL {
		plan.Warnings = append(plan.Warnings, "未启用 SSL，强制 HTTPS 已忽略（HTTP 优先）")
	}
	if rt != nil {
		if s.Type == "php" && !rt.PHP.Installed && s.InstallPhp {
			plan.Warnings = append(plan.Warnings, "目标主机未安装 PHP-FPM：创建时将执行 apt-get install -y php-fpm（需要网络与 sudo 权限）")
		}
		if s.Type == "php" && rt.PHP.Installed && rt.PHP.FPMSock == "" {
			plan.Warnings = append(plan.Warnings, "未在 /run/php/ 下检测到 php-fpm socket，请确认 PHP-FPM 服务已启动（systemctl start php"+s.PHPVersion+"-fpm）")
		}
		if isAppType(s.Type) && !rt.Systemd {
			plan.Warnings = append(plan.Warnings, "目标主机未检测到 systemd，应用服务可能无法通过 systemctl 启动")
		}
		if isAppType(s.Type) && s.AppPort > 0 {
			plan.Warnings = append(plan.Warnings, fmt.Sprintf("请确保应用监听 127.0.0.1:%d（或在 0.0.0.0:%d），否则反向代理将返回 502", s.AppPort, s.AppPort))
		}
		if s.Scope == scopeConfD && strings.HasPrefix(s.Name, "default") {
			plan.Warnings = append(plan.Warnings, "conf.d 中的站点名以 default 开头可能与默认站点混淆")
		}
	}
	plan.URL = fmt.Sprintf("http://%s:%d", s.Domains[0], s.ListenPort)
	return plan
}

func portFromProxyTarget(t string) int {
	afterScheme := t
	if idx := strings.Index(afterScheme, "://"); idx >= 0 {
		afterScheme = afterScheme[idx+3:]
	}
	if idx := strings.Index(afterScheme, "/"); idx >= 0 {
		afterScheme = afterScheme[:idx]
	}
	if strings.HasPrefix(afterScheme, "[") {
		if idx := strings.LastIndex(afterScheme, "]:"); idx >= 0 {
			afterScheme = afterScheme[idx+2:]
		} else {
			return 80
		}
	} else if idx := strings.LastIndex(afterScheme, ":"); idx >= 0 {
		afterScheme = afterScheme[idx+1:]
	} else {
		if strings.HasPrefix(t, "https://") {
			return 443
		}
		return 80
	}
	n := 0
	if _, err := fmt.Sscanf(afterScheme, "%d", &n); err != nil {
		return 0
	}
	return n
}

/* ------------------------------ site summaries ------------------------------ */

// SummaryForSite builds a Chinese one-line summary for a site.
func SummaryForSite(s *SiteSummary) string {
	parts := []string{}
	if s.HasSSL {
		parts = append(parts, "HTTPS")
	}
	if len(s.Listens) > 0 {
		parts = append(parts, "监听 "+strings.Join(s.Listens, ", "))
	}
	if len(s.Domains) > 0 {
		parts = append(parts, strings.Join(s.Domains, ", "))
	}
	if s.HasApp && s.AppType != "" {
		parts = append(parts, "应用类型 "+s.AppType)
	}
	return strings.Join(parts, " · ")
}
