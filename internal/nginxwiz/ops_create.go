package nginxwiz

import (
	"fmt"
	"strconv"
	"strings"
	"time"

	"github.com/nebula-console/nebula/internal/sshpkg"
)

func runWithInput(r Runner, cmd string, stdin []byte, timeout time.Duration) (sshpkg.ExecResult, error) {
	if r == nil {
		return sshpkg.ExecResult{}, errBadGateway("SSH 连接不可用")
	}
	res, err := r.Run(cmd, stdin, timeout)
	if err != nil {
		return res, errBadGateway("SSH 执行失败：" + sshpkg.DescribeError(err))
	}
	if res.Code == 97 || strings.Contains(res.Stderr, "NEBULA_NEED_SUDO") {
		return res, &OpError{Status: 400, Msg: "需要免密 sudo 权限（sudo -n）：当前用户无法免密执行 sudo，请为远程用户配置 NOPASSWD 或使用 root 账号连接"}
	}
	return res, nil
}

// probeRuntimesRaw runs GetRuntimes returning error as-is.
func probeRuntimes(r Runner, hostID string) (*RuntimesResult, error) {
	return GetRuntimes(r, hostID)
}

// PlanWizard validates a request and computes the preview plan. It performs no
// remote side effects beyond reading host state (runtime detection + site scan).
func PlanWizard(r Runner, hostID string, req *WizardRequest, rt *RuntimesResult) (*WizardPlan, error) {
	if rt == nil {
		var err error
		rt, err = GetRuntimes(r, hostID)
		if err != nil {
			return nil, err
		}
	}
	spec, err := NormalizeWizardRequest(req, rt)
	if err != nil {
		return nil, errBad(err.Error())
	}
	return BuildPlan(spec, rt), nil
}

// parseSteps extracts NEBULA_STEP records from script output.
func parseSteps(markers []string) []StepResult {
	steps := []StepResult{}
	for _, m := range markers {
		if !strings.HasPrefix(m, "NEBULA_STEP|") {
			continue
		}
		parts := strings.SplitN(m, "|", 4)
		if len(parts) < 4 {
			continue
		}
		title, _ := decodeBase64(parts[2])
		out, _ := decodeBase64(parts[3])
		steps = append(steps, StepResult{Title: title, OK: parts[1] == "1", Output: out})
	}
	return steps
}

// CreateWizard creates a site according to the wizard request, with full
// rollback on any failure.
func CreateWizard(r Runner, hostID string, req *WizardRequest) (*WizardCreateResult, error) {
	rt, err := GetRuntimes(r, hostID)
	if err != nil {
		return nil, err
	}
	spec, nerr := NormalizeWizardRequest(req, rt)
	if nerr != nil {
		return nil, errBad(nerr.Error())
	}
	if spec.Type == "php" && !rt.PHP.Installed && spec.InstallPhp {
		if !rt.Systemd {
			return nil, errBad("目标主机未检测到 systemd，无法自动安装 PHP-FPM")
		}
	}
	raw, lerr := listSitesInternal(r)
	if lerr != nil {
		return nil, lerr
	}
	// Existence conflict check (same name in scope).
	for _, f := range raw {
		if f.scope == spec.Scope && f.base == spec.Name {
			return nil, errConflict(fmt.Sprintf("同名站点已存在：%s（作用域 %s），请更换站点名称或在批量管理中先删除原站点", spec.Name, spec.Scope))
		}
	}
	// Port conflict check.
	if msg := portConflictMessage(raw, spec.ListenPort, spec.Scope, spec.Name); msg != "" {
		return nil, errBad(msg)
	}
	if spec.AppPort > 0 {
		for _, s := range []SiteSummary{} {
			_ = s
		}
		// Check that the app port is not already listened by an nginx site.
		for _, f := range raw {
			parsed := ParseConfig(f.content)
			for i := range parsed.Servers {
				for _, p := range parsed.Servers[i].ListenPorts {
					if p == spec.AppPort {
						return nil, errBad(fmt.Sprintf("应用端口 %d 已被站点 %s 的 Nginx 监听端口占用，请改用其他端口", spec.AppPort, f.base))
					}
				}
			}
		}
	}
	if spec.Type == "proxy" {
		if p := portFromProxyTarget(spec.ProxyTarget); p > 0 && p == spec.ListenPort {
			return nil, errBad(fmt.Sprintf("反向代理目标端口不能与 Nginx 监听端口相同（%d）", p))
		}
	}

	entries := buildCreateManifest(spec, rt)
	payload := buildManifestPayload(entries)
	script := buildWizardCreateScript(spec, rt)
	res, rerr := runWithInput(r, script, []byte(payload), 180*time.Second)
	if rerr != nil {
		return nil, rerr
	}
	body, markers := splitMarkers(res.Stdout)
	steps := parseSteps(markers)
	baseStep := StepResult{Title: "校验参数与运行环境", OK: true, Output: fmt.Sprintf("nginx %s · sudo=%s · 站点名 %s · 监听 %d", strings.TrimSpace(rt.Nginx.Version), rt.Sudo, spec.Name, spec.ListenPort)}
	// Prepend the validation step only when not a pure early conflict.
	if !hasMarker(markers, "NEBULA_EXISTS") {
		steps = append([]StepResult{baseStep}, steps...)
	}
	logLines := bodyTrimmed(body)

	if res.Code != 0 || !hasMarker(markers, "NEBULA_OK=1") {
		rolledBack := hasMarker(markers, "NEBULA_ROLLED_BACK")
		details := logLines
		status := 400
		msg := "创建站点失败，已回滚已做的变更"
		switch {
		case hasMarker(markers, "NEBULA_EXISTS"):
			status = 409
			msg = fmt.Sprintf("同名站点已存在：%s（作用域 %s）", spec.Name, spec.Scope)
		case hasMarker(markers, "NEBULA_NONginx"):
			msg = "目标主机未安装 Nginx，请先安装后重试"
		case strings.Contains(res.Stdout, "NEBULA_NOUSER:"):
			msg = "运行用户不存在：" + strings.TrimSpace(strings.TrimPrefix(extractMarkerValue(res.Stdout, "NEBULA_NOUSER:"), "NEBULA_NOUSER:"))
			rolledBack = false
		case hasMarker(markers, "NEBULA_PHP_INSTALL_FAIL"):
			msg = "安装 PHP-FPM 失败，未对 Nginx 做任何变更"
			rolledBack = false
		case hasMarker(markers, "NEBULA_PHP_SOCK_FAIL"):
			msg = "PHP-FPM 未生成预期 socket（/run/php/php<ver>-fpm.sock），创建失败"
		case hasMarker(markers, "NEBULA_TEST_FAIL"):
			msg = "Nginx 配置校验失败（nginx -t），已回滚已创建的站点与文件"
		case hasMarker(markers, "NEBULA_SVC_FAIL"):
			suffix := ""
			if v := extractMarkerValue(res.Stdout, "NEBULA_SVC_NOTACTIVE="); v != "" {
				suffix = "（服务状态：" + strings.TrimSpace(strings.TrimPrefix(v, "NEBULA_SVC_NOTACTIVE=")) + "）"
			}
			msg = "应用服务启动失败，已回滚已创建的 systemd 单元与站点配置" + suffix
		case hasMarker(markers, "NEBULA_RELOAD_FAIL"):
			msg = "Nginx 重载失败，已回滚已创建的配置"
		case hasMarker(markers, "NEBULA_LINK_FAIL"):
			msg = "创建 sites-enabled 软链接失败，已回滚"
		case strings.Contains(res.Stdout, "NEBULA_SITE_INSTALL_FAIL") || strings.Contains(res.Stdout, "NEBULA_INSTALL_FAIL"):
			msg = "写入站点配置或应用文件失败，已回滚"
		case strings.Contains(res.Stdout, "NEBULA_MKDIR_FAIL") || strings.Contains(res.Stdout, "NEBULA_TMP_FAIL"):
			msg = "创建目录或临时文件失败，已回滚"
		}
		if strings.TrimSpace(res.Stderr) != "" && details == "" {
			details = strings.TrimSpace(res.Stderr)
		}
		return nil, &OpError{
			Status: status, Msg: msg, Details: details,
			Extra: map[string]any{
				"rolledBack": rolledBack,
				"log":        logLines,
				"steps":      steps,
			},
		}
	}

	// Success: build response.
	out := &WizardCreateResult{
		OK: true,
		Site: CreatedSite{
			Name: spec.Name, Scope: spec.Scope, Path: spec.siteConfigPath(), Enabled: true,
			Domains: spec.Domains, ListenPort: spec.ListenPort, Type: spec.Type, AppPort: spec.AppPort,
		},
		Files: []string{},
		Steps: steps,
		URL:   fmt.Sprintf("http://%s:%d", spec.Domains[0], spec.ListenPort),
	}
	for _, e := range entries {
		out.Files = append(out.Files, e.path)
	}
	if isAppType(spec.Type) {
		act := "active"
		if v, ok := markerValue(markers, "NEBULA_SERVICE_ACTIVE"); ok && v != "" {
			act = v
		}
		out.Service = &ServiceStatus{Name: spec.ServiceName, Active: act == "active" || act == "activating", Status: act}
	}
	// For PHP with auto-install, report the resolved socket in the URL/site step output if available.
	return out, nil
}

func extractMarkerValue(stdout, prefix string) string {
	for _, line := range strings.Split(strings.ReplaceAll(stdout, "\r\n", "\n"), "\n") {
		if strings.HasPrefix(line, prefix) {
			return line
		}
	}
	return ""
}

var _ = strconv.Itoa
