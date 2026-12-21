package ngssl

import (
	"bytes"
	"encoding/base64"
	"errors"
	"fmt"
	"sort"
	"strconv"
	"strings"
	"time"

	"golang.org/x/crypto/ssh"

	"github.com/nebula-console/nebula/internal/sshpkg"
)

/* ------------------------------ runner abstraction ------------------------------ */

// Runner executes a shell command on the target host with optional stdin and
// returns its exit code and captured output.
type Runner interface {
	Run(command string, stdin []byte, timeout time.Duration) (sshpkg.ExecResult, error)
}

type sshRunner struct {
	conn *sshpkg.Conn
}

func (r *sshRunner) Run(command string, stdin []byte, timeout time.Duration) (sshpkg.ExecResult, error) {
	if r.conn == nil || r.conn.Client == nil {
		return sshpkg.ExecResult{}, errors.New("SSH 连接不可用")
	}
	if timeout <= 0 {
		timeout = 25 * time.Second
	}
	sess, err := r.conn.Client.NewSession()
	if err != nil {
		return sshpkg.ExecResult{}, errors.New(sshpkg.DescribeError(err))
	}
	defer sess.Close()
	const maxBytes = 8 << 20
	var outBuf, errBuf limitedBuf
	outBuf.max = maxBytes
	errBuf.max = maxBytes
	sess.Stdout = &outBuf
	sess.Stderr = &errBuf
	if len(stdin) > 0 {
		sess.Stdin = bytes.NewReader(stdin)
	} else {
		sess.Stdin = bytes.NewReader(nil)
	}
	done := make(chan error, 1)
	go func() { done <- sess.Run(command) }()
	select {
	case err := <-done:
		code := 0
		if err != nil {
			var ee *ssh.ExitError
			if errors.As(err, &ee) {
				code = ee.ExitStatus()
			} else {
				return sshpkg.ExecResult{Code: code, Stdout: outBuf.String(), Stderr: errBuf.String()}, err
			}
		}
		return sshpkg.ExecResult{Code: code, Stdout: outBuf.String(), Stderr: errBuf.String()}, nil
	case <-time.After(timeout):
		_ = sess.Close()
		return sshpkg.ExecResult{Stdout: outBuf.String(), Stderr: errBuf.String()}, errors.New("命令执行超时")
	}
}

type limitedBuf struct {
	bytes.Buffer
	max int
}

func (b *limitedBuf) Write(p []byte) (int, error) {
	if b.Len() < b.max {
		remain := b.max - b.Len()
		if len(p) > remain {
			_, _ = b.Buffer.Write(p[:remain])
		} else {
			_, _ = b.Buffer.Write(p)
		}
	}
	return len(p), nil
}

/* ------------------------------ errors ------------------------------ */

// OpError is a structured API error carrying an HTTP status, Chinese message,
// optional details (e.g. nginx -t output) and extra JSON fields.
type OpError struct {
	Status  int
	Msg     string
	Details string
	Extra   map[string]any
}

func (e *OpError) Error() string { return e.Msg }

func errBad(msg string) *OpError        { return &OpError{Status: 400, Msg: msg} }
func errNotFound(msg string) *OpError   { return &OpError{Status: 404, Msg: msg} }
func errBadGateway(msg string) *OpError { return &OpError{Status: 502, Msg: msg} }
func errTestFail(details string) *OpError {
	return &OpError{Status: 400, Msg: "配置校验失败，已回滚（nginx -t 未通过）", Details: strings.TrimSpace(details)}
}

func asOpError(err error) (*OpError, bool) {
	var oe *OpError
	if errors.As(err, &oe) {
		return oe, true
	}
	return nil, false
}

/* ------------------------------ helpers ------------------------------ */

func encodeBase64(s string) string {
	return base64.StdEncoding.EncodeToString([]byte(s))
}

func decodeBase64(s string) (string, error) {
	s = strings.TrimSpace(s)
	if s == "" {
		return "", nil
	}
	b, err := base64.StdEncoding.DecodeString(s)
	if err != nil {
		return "", err
	}
	return string(b), nil
}

func decodeB64Marker(markers map[string]string, key string) string {
	raw := strings.TrimSpace(markers[key])
	if raw == "" {
		return ""
	}
	s, err := decodeBase64(raw)
	if err != nil {
		return ""
	}
	return s
}

// execChecked runs cmd and maps sudo / transport failures to OpErrors.
func execChecked(r Runner, cmd string, stdin []byte, timeout time.Duration) (sshpkg.ExecResult, error) {
	if r == nil {
		return sshpkg.ExecResult{}, errors.New("SSH 连接不可用")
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

func parseMarkers(out string) map[string]string {
	markers := map[string]string{}
	for _, line := range strings.Split(strings.ReplaceAll(out, "\r\n", "\n"), "\n") {
		if !strings.HasPrefix(line, "NEBULA_") {
			continue
		}
		if idx := strings.Index(line, "="); idx > 0 {
			markers[line[:idx]] = line[idx+1:]
		} else {
			markers[line] = "1"
		}
	}
	return markers
}

/* ------------------------------ site dump ------------------------------ */

type rawSiteFile struct {
	scope   string
	base    string
	path    string
	enabled bool
	size    int64
	mtime   int64
	content string
	trunc   bool
	isMain  bool
}

type rawSiteDump struct {
	links map[string]string
	files []rawSiteFile
}

func dumpSites(r Runner) (*rawSiteDump, error) {
	res, err := execChecked(r, overviewDumpScript, nil, 40*time.Second)
	if err != nil {
		return nil, err
	}
	d := &rawSiteDump{links: map[string]string{}}
	lines := strings.Split(strings.ReplaceAll(res.Stdout, "\r\n", "\n"), "\n")
	inLinks := false
	for i := 0; i < len(lines); i++ {
		line := lines[i]
		switch {
		case line == "NEBULA_LINKS_BEGIN":
			inLinks = true
			continue
		case line == "NEBULA_LINKS_END":
			inLinks = false
			continue
		case inLinks:
			if idx := strings.Index(line, "|"); idx > 0 {
				d.links[line[:idx]] = line[idx+1:]
			}
			continue
		case strings.HasPrefix(line, "NEBULA_FILE|"):
			parts := strings.SplitN(line, "|", 5)
			if len(parts) < 5 {
				continue
			}
			scope, bn := parts[1], parts[2]
			sz, _ := strconv.ParseInt(strings.TrimSpace(parts[3]), 10, 64)
			mt, _ := strconv.ParseInt(strings.TrimSpace(parts[4]), 10, 64)
			var b64 strings.Builder
			for i+1 < len(lines) && lines[i+1] != "NEBULA_FILE_END" {
				i++
				b64.WriteString(strings.TrimSpace(lines[i]))
			}
			if i+1 < len(lines) && lines[i+1] == "NEBULA_FILE_END" {
				i++
			}
			content, derr := decodeBase64(b64.String())
			trunc := false
			if derr != nil || sz > maxConfigBytes {
				content = ""
				trunc = true
			}
			f := rawSiteFile{scope: scope, size: sz, mtime: mt, content: content, trunc: trunc}
			switch scope {
			case scopeConfD:
				bn2 := bn
				f.enabled = true
				f.path = confDDir + "/" + bn
				if strings.HasSuffix(bn, ".conf.disabled") {
					f.base = strings.TrimSuffix(bn, ".conf.disabled")
					f.enabled = false
				} else if strings.HasSuffix(bn, ".conf") {
					f.base = strings.TrimSuffix(bn, ".conf")
				} else {
					f.base = bn
				}
				_ = bn2
			case "nginx.conf":
				f.base = "nginx.conf"
				f.path = nginxConfPath
				f.enabled = false
				f.isMain = true
			default:
				f.base = bn
				f.path = sitesAvailableDir + "/" + bn
				_, f.enabled = d.links[bn]
			}
			d.files = append(d.files, f)
		}
	}
	return d, nil
}

func findSiteFile(d *rawSiteDump, scope, base string) *rawSiteFile {
	for i := range d.files {
		f := &d.files[i]
		if f.isMain {
			continue
		}
		if f.scope == scope && f.base == base {
			return f
		}
	}
	return nil
}

/* ------------------------------ overview ------------------------------ */

// CertSummary is the certificate info shown in the overview.
type CertSummary struct {
	Subject     string   `json:"subject"`
	Issuer      string   `json:"issuer"`
	NotBefore   string   `json:"notBefore"`
	NotAfter    string   `json:"notAfter"`
	DaysLeft    int      `json:"daysLeft"`
	Serial      string   `json:"serial"`
	SANs        []string `json:"sans"`
	Fingerprint string   `json:"fingerprint,omitempty"`
	Status      string   `json:"status"`
	Error       string   `json:"error,omitempty"`
	PEMSummary  string   `json:"pemSummary,omitempty"`
}

// SiteSSLInfo is the ssl block of one site in GET /overview.
type SiteSSLInfo struct {
	Enabled     bool         `json:"enabled"`
	CertPath    string       `json:"certPath,omitempty"`
	KeyPath     string       `json:"keyPath,omitempty"`
	ForceHTTPS  bool         `json:"forceHttps"`
	Type        string       `json:"type,omitempty"`
	AutoRenew   bool         `json:"autoRenew"`
	LastIssueAt string       `json:"lastIssueAt,omitempty"`
	LastCheckAt string       `json:"lastCheckAt,omitempty"`
	Status      string       `json:"status,omitempty"`
	Error       string       `json:"error,omitempty"`
	Cert        *CertSummary `json:"cert,omitempty"`
}

// OverviewSite is one site entry in GET /overview.
type OverviewSite struct {
	Name        string      `json:"name"`
	Scope       string      `json:"scope"`
	Enabled     bool        `json:"enabled"`
	Path        string      `json:"path"`
	Domains     []string    `json:"domains"`
	SSL         SiteSSLInfo `json:"ssl"`
	ListenPorts []int       `json:"listenPorts,omitempty"`
	Webroot     string      `json:"webroot,omitempty"`
	MTime       int64       `json:"mtime,omitempty"`
	Truncated   bool        `json:"truncated,omitempty"`
}

// Summary counts for GET /overview.
type Summary struct {
	Total        int `json:"total"`
	HTTPSSites   int `json:"httpsSites"`
	ExpiringSoon int `json:"expiringSoon"`
	Expired      int `json:"expired"`
	NoSSL        int `json:"noSsl"`
	Errors       int `json:"errors"`
}

// CertbotStatus describes certbot on the target host.
type CertbotStatus struct {
	Installed      bool   `json:"installed"`
	Version        string `json:"version,omitempty"`
	AutoRenewTimer bool   `json:"autoRenewTimer"`
	TimerEnabled   string `json:"timerEnabled,omitempty"`
	TimerActive    string `json:"timerActive,omitempty"`
}

// OverviewResult is the response of GET /overview.
type OverviewResult struct {
	HostID        string         `json:"hostId"`
	Sites         []OverviewSite `json:"sites"`
	Summary       Summary        `json:"summary"`
	Certbot       CertbotStatus  `json:"certbot"`
	AcmeAvailable bool           `json:"acmeAvailable"`
	NginxTestOK   *bool          `json:"nginxTestOk,omitempty"`
	NginxTestOut  string         `json:"nginxTestOut,omitempty"`
	CheckedAt     string         `json:"checkedAt"`
	MetadataError string         `json:"metadataError,omitempty"`
}

// GetOverview scans the remote host's nginx config and certificate files.
func GetOverview(r Runner, store *MetaStore, hostID string) (*OverviewResult, error) {
	now := time.Now().UTC()
	dump, err := dumpSites(r)
	if err != nil {
		return nil, err
	}
	metaMap, _ := store.ListHost(hostID)

	// Pass 1: analyze configs, collect cert paths.
	type pending struct {
		site OverviewSite
		snap SiteSSLSnapshot
		meta *CertMeta
	}
	var items []pending
	seenCertPath := map[string]bool{}
	var certPaths []string
	for _, f := range dump.files {
		if f.isMain || f.trunc {
			if f.isMain && !f.trunc {
				snap := AnalyzeSite(f.content)
				if snap.CertPath != "" && ValidateCertPath(snap.CertPath) && !seenCertPath[snap.CertPath] {
					seenCertPath[snap.CertPath] = true
					certPaths = append(certPaths, snap.CertPath)
				}
			}
			continue
		}
		snap := AnalyzeSite(f.content)
		if snap.CertPath != "" && ValidateCertPath(snap.CertPath) && !seenCertPath[snap.CertPath] {
			seenCertPath[snap.CertPath] = true
			certPaths = append(certPaths, snap.CertPath)
		}
		domains := snap.Domains
		if domains == nil {
			domains = []string{}
		}
		site := OverviewSite{
			Name:        f.base,
			Scope:       f.scope,
			Enabled:     f.enabled,
			Path:        f.path,
			Domains:     domains,
			ListenPorts: snap.ListenPorts,
			Webroot:     snap.Webroot,
			MTime:       f.mtime,
			SSL: SiteSSLInfo{
				Enabled:    snap.SSLEnabled,
				CertPath:   snap.CertPath,
				KeyPath:    snap.KeyPath,
				ForceHTTPS: snap.ForceHTTPS,
			},
		}
		// Attach metadata.
		var meta *CertMeta
		if m := metaMap[metaKey(f.scope, f.base)]; m != nil {
			meta = m
			site.SSL.AutoRenew = m.AutoRenew
			site.SSL.LastIssueAt = m.LastIssueAt
			site.SSL.LastCheckAt = m.LastCheckAt
			site.SSL.Type = m.Type
			if snap.SSLEnabled && m.CertName != "" {
				site.SSL.Type = m.Type
			}
		}
		items = append(items, pending{site: site, snap: snap, meta: meta})
	}

	// Pass 2: inspect certs + nginx -t + certbot in one SSH round trip.
	inspectOut, ierr := execChecked(r, certInspectScript(certPaths), nil, 30*time.Second)
	certResults := map[string]struct {
		status string
		info   *CertInfo
		errMsg string
	}{}
	certbot := CertbotStatus{TimerEnabled: "unknown", TimerActive: "unknown"}
	acme := false
	var nginxTestOK *bool
	nginxTestOut := ""
	if ierr == nil {
		markers := parseMarkers(inspectOut.Stdout)
		for _, line := range strings.Split(inspectOut.Stdout, "\n") {
			line = strings.TrimRight(line, "\r")
			if !strings.HasPrefix(line, "NEBULA_CERT|") {
				continue
			}
			parts := strings.SplitN(line, "|", 4)
			if len(parts) < 3 {
				continue
			}
			path, st := parts[1], parts[2]
			if st == "OK" && len(parts) == 4 {
				txt, derr := decodeBase64(parts[3])
				if derr == nil {
					if pc, perr := ParseX509Output(txt); perr == nil {
						certResults[path] = struct {
							status string
							info   *CertInfo
							errMsg string
						}{status: "ok", info: BuildCertInfo(pc, now)}
						continue
					}
				}
				certResults[path] = struct {
					status string
					info   *CertInfo
					errMsg string
				}{status: "invalid", errMsg: "证书内容无法解析（可能不是合法 X.509 PEM）"}
			} else {
				switch st {
				case "MISSING":
					certResults[path] = struct {
						status string
						info   *CertInfo
						errMsg string
					}{status: st, errMsg: "证书文件不存在：" + path}
				case "UNREADABLE":
					certResults[path] = struct {
						status string
						info   *CertInfo
						errMsg string
					}{status: st, errMsg: "证书文件不可读（权限不足）：" + path}
				default:
					certResults[path] = struct {
						status string
						info   *CertInfo
						errMsg string
					}{status: "invalid", errMsg: "证书文件无效或无法解析：" + path}
				}
			}
		}
		if rc, ok := markers["NEBULA_TEST_RC"]; ok {
			b := rc == "0"
			nginxTestOK = &b
			nginxTestOut = strings.TrimSpace(decodeB64Marker(markers, "NEBULA_TEST_OUT_B64"))
		}
		certbot.Installed = markers["NEBULA_CERTBOT"] == "1"
		certbot.Version = strings.TrimSpace(decodeB64Marker(markers, "NEBULA_CERTBOT_VERSION_B64"))
		if v := strings.TrimSpace(decodeB64Marker(markers, "NEBULA_TIMER_ENABLED")); v != "" {
			certbot.TimerEnabled = v
		} else if v := markers["NEBULA_TIMER_ENABLED"]; v != "" {
			certbot.TimerEnabled = v
		}
		if v := markers["NEBULA_TIMER_ACTIVE"]; v != "" {
			certbot.TimerActive = v
		}
		certbot.AutoRenewTimer = certbot.TimerEnabled == "enabled" && (certbot.TimerActive == "active" || certbot.TimerActive == "waiting")
		acme = markers["NEBULA_ACME"] == "1"
	}

	// Pass 3: build response.
	res := &OverviewResult{
		HostID:        hostID,
		Sites:         []OverviewSite{},
		Certbot:       certbot,
		AcmeAvailable: acme,
		NginxTestOK:   nginxTestOK,
		NginxTestOut:  nginxTestOut,
		CheckedAt:     now.Format(time.RFC3339),
	}
	for _, it := range items {
		s := it.site
		// Determine SSL type and status.
		if !s.SSL.Enabled {
			s.SSL.Status = "no-ssl"
			if it.meta != nil && it.meta.Type != "" {
				s.SSL.Type = it.meta.Type
			}
		} else {
			cr, have := certResults[s.SSL.CertPath]
			if s.SSL.CertPath == "" {
				s.SSL.Status = StatusError
				s.SSL.Error = "已启用 SSL 但未找到 ssl_certificate 指令"
				s.SSL.Cert = &CertSummary{Status: StatusError, Error: s.SSL.Error, SANs: []string{}}
			} else if have && cr.status == "ok" && cr.info != nil {
				ci := cr.info
				s.SSL.Cert = certInfoToSummary(ci)
				s.SSL.Status = ci.Status
				// Type: metadata wins when it matches the file's nature; else classify.
				typ := CertTypeFromIssuer(ci.Issuer, ci.Subject)
				if it.meta != nil && it.meta.Type != "" {
					// If metadata says custom/self-signed but issuer changed to LE, prefer detection.
					switch it.meta.Type {
					case "letsencrypt":
						if typ == "letsencrypt" {
							typ = "letsencrypt"
						} else if it.meta.CertPath == s.SSL.CertPath {
							typ = "letsencrypt"
						}
					case "self-signed", "custom":
						if typ == "letsencrypt" {
							typ = "letsencrypt"
						} else if it.meta.CertPath == s.SSL.CertPath {
							typ = it.meta.Type
						}
					}
				}
				s.SSL.Type = typ
				if s.SSL.KeyPath == "" && it.meta != nil && it.meta.KeyPath != "" {
					s.SSL.KeyPath = it.meta.KeyPath
				}
				if s.SSL.KeyPath == "" && typ != "letsencrypt" {
					// Sibling key path fallback.
					s.SSL.KeyPath = guessKeyPath(s.SSL.CertPath)
				}
				if s.SSL.KeyPath == "" && it.meta != nil {
					s.SSL.KeyPath = it.meta.KeyPath
				}
			} else {
				msg := "证书文件不存在或无法读取：" + s.SSL.CertPath
				if have && cr.errMsg != "" {
					msg = cr.errMsg
				}
				s.SSL.Status = StatusError
				s.SSL.Error = msg
				s.SSL.Cert = &CertSummary{Subject: "", Issuer: "", Status: StatusError, Error: msg, SANs: []string{}}
				if it.meta != nil && it.meta.Type != "" {
					s.SSL.Type = it.meta.Type
				} else {
					s.SSL.Type = "unknown"
				}
			}
		}
		// Update metadata check timestamp/status (best-effort, only if meta exists).
		res.Sites = append(res.Sites, s)
		// Summary counters.
		res.Summary.Total++
		if !s.SSL.Enabled {
			res.Summary.NoSSL++
		} else {
			res.Summary.HTTPSSites++
			switch s.SSL.Status {
			case StatusExpiring:
				res.Summary.ExpiringSoon++
			case StatusExpired:
				res.Summary.Expired++
			case StatusError:
				res.Summary.Errors++
			}
		}
	}
	sort.SliceStable(res.Sites, func(i, j int) bool {
		if res.Sites[i].Scope != res.Sites[j].Scope {
			return res.Sites[i].Scope == scopeSitesAvailable
		}
		return res.Sites[i].Name < res.Sites[j].Name
	})
	return res, nil
}

func guessKeyPath(certPath string) string {
	switch {
	case strings.HasSuffix(certPath, "/fullchain.pem"):
		return strings.TrimSuffix(certPath, "/fullchain.pem") + "/privkey.pem"
	case strings.HasSuffix(certPath, "/cert.pem"):
		return strings.TrimSuffix(certPath, "/cert.pem") + "/privkey.pem"
	default:
		return ""
	}
}

func certInfoToSummary(ci *CertInfo) *CertSummary {
	if ci == nil {
		return nil
	}
	sans := ci.SANs
	if sans == nil {
		sans = []string{}
	}
	sum := &CertSummary{
		Subject:     ci.Subject,
		Issuer:      ci.Issuer,
		NotBefore:   ci.NotBefore,
		NotAfter:    ci.NotAfter,
		DaysLeft:    ci.DaysLeft,
		Serial:      ci.Serial,
		SANs:        sans,
		Fingerprint: ci.Fingerprint,
		Status:      ci.Status,
		Error:       ci.Error,
		PEMSummary:  fmt.Sprintf("SHA-256 指纹 %s · 序列号 %s", ci.Fingerprint, ci.Serial),
	}
	return sum
}

/* ------------------------------ shared site lookup ------------------------------ */

type siteTarget struct {
	scope string
	base  string
	file  *rawSiteFile
}

func resolveSite(r Runner, scopeRaw, nameRaw string) (*siteTarget, error) {
	scope, err := NormalizeScope(scopeRaw)
	if err != nil {
		return nil, errBad(err.Error())
	}
	base, err := ValidateSiteName(scope, nameRaw)
	if err != nil {
		return nil, errBad(err.Error())
	}
	dump, err := dumpSites(r)
	if err != nil {
		return nil, err
	}
	f := findSiteFile(dump, scope, base)
	if f == nil {
		return nil, errNotFound(fmt.Sprintf("站点不存在：%s（%s）", base, scope))
	}
	if f.trunc {
		return nil, errBad("站点配置文件过大，无法处理")
	}
	return &siteTarget{scope: scope, base: base, file: f}, nil
}

/* ------------------------------ issue: self-signed ------------------------------ */

// IssueRequest is the body of POST /issue.
type IssueRequest struct {
	HostID     string   `json:"hostId"`
	Name       string   `json:"name"`
	Scope      string   `json:"scope"`
	Domains    []string `json:"domains"`
	Email      string   `json:"email"`
	Method     string   `json:"method"` // webroot | self-signed | dns-manual
	Webroot    string   `json:"webroot"`
	Staging    bool     `json:"staging"`
	AgreeTos   bool     `json:"agreeTos"`
	ForceHTTPS *bool    `json:"forceHttps"`
	Days       int      `json:"days"`
}

// IssueResult is the response of POST /issue.
type IssueResult struct {
	OK       bool          `json:"ok"`
	Site     *OverviewSite `json:"site,omitempty"`
	Cert     *CertSummary  `json:"cert,omitempty"`
	Type     string        `json:"type"`
	Tested   bool          `json:"tested"`
	Reloaded bool          `json:"reloaded"`
	Backup   string        `json:"backup,omitempty"`
	Output   string        `json:"output,omitempty"`
	Message  string        `json:"message,omitempty"`
}

// IssueCertificate issues a self-signed or Let's Encrypt (webroot) cert and
// enables SSL on the site.
func IssueCertificate(r Runner, store *MetaStore, hostID string, req IssueRequest) (*IssueResult, error) {
	method := strings.ToLower(strings.TrimSpace(req.Method))
	if method == "" {
		method = "self-signed"
	}
	scope, err := NormalizeScope(req.Scope)
	if err != nil {
		return nil, errBad(err.Error())
	}
	base, err := ValidateSiteName(scope, req.Name)
	if err != nil {
		return nil, errBad(err.Error())
	}
	domains, err := ValidateDomains(req.Domains)
	if err != nil {
		return nil, errBad(err.Error())
	}
	switch method {
	case "self-signed":
		return issueSelfSigned(r, store, hostID, scope, base, domains, req)
	case "webroot":
		return issueWebroot(r, store, hostID, scope, base, domains, req)
	case "dns-manual":
		return nil, errBad("dns-manual 方式暂未实现：请使用 webroot（需公网域名 + 80 端口可达）或上传自定义证书")
	default:
		return nil, errBad("不支持的签发方式：" + method + "（支持 self-signed、webroot）")
	}
}

func issueSelfSigned(r Runner, store *MetaStore, hostID, scope, base string, domains []string, req IssueRequest) (*IssueResult, error) {
	site, err := resolveSite(r, scope, base)
	if err != nil {
		return nil, err
	}
	if strings.TrimSpace(site.file.content) == "" {
		return nil, errBad("站点配置文件为空，无法启用 SSL")
	}
	certName := SafeCertName(base)
	sslDir := sslRootDir + "/" + certName
	certPath := sslDir + "/cert.pem"
	keyPath := sslDir + "/privkey.pem"
	snap := AnalyzeSite(site.file.content)
	// Refuse to overwrite a Let's Encrypt managed cert directory.
	if strings.HasPrefix(snap.CertPath, letsencryptLive+"/") {
		return nil, errBad("该站点当前使用 Let's Encrypt 证书（" + snap.CertPath + "），如需切换自签请先移除现有 SSL 配置")
	}
	forceHTTPS := snap.ForceHTTPS
	if req.ForceHTTPS != nil {
		forceHTTPS = *req.ForceHTTPS
	}
	newConf, err := EnableSSLConfig(site.file.content, SSLConfigParams{CertPath: certPath, KeyPath: keyPath, ForceHTTPS: forceHTTPS})
	if err != nil {
		return nil, errBad(err.Error())
	}
	cn := domains[0]
	sans := make([]string, 0, len(domains))
	for _, d := range domains {
		sans = append(sans, "DNS:"+d)
	}
	days := req.Days
	if days <= 0 {
		days = 365
	}
	if days > 3650 {
		return nil, errBad("有效期天数过大（上限 3650 天）")
	}
	script := buildSelfSignedIssueScript(selfSignedParams{
		SitePath: site.file.path, SSLDir: sslDir, CertPath: certPath, KeyPath: keyPath,
		Subject: "/CN=" + cn, SAN: strings.Join(sans, ","), Days: days, Reload: true,
	})
	res, err := execChecked(r, script, []byte(newConf), 60*time.Second)
	if err != nil {
		return nil, err
	}
	markers := parseMarkers(res.Stdout)
	out := strings.TrimSpace(decodeB64Marker(markers, "NEBULA_OUT_B64"))
	switch {
	case res.Code == 10 || markers["NEBULA_SITE_MISSING"] == "1":
		return nil, errNotFound("站点配置文件不存在：" + site.file.path)
	case res.Code == 11 || markers["NEBULA_TEST_FAIL"] == "1":
		return nil, errTestFail(decodeB64Marker(markers, "NEBULA_TEST_OUT_B64"))
	case res.Code == 12 || markers["NEBULA_RELOAD_FAIL"] == "1":
		return nil, &OpError{Status: 400, Msg: "nginx 重载失败，已回滚", Details: out}
	case res.Code == 16 || markers["NEBULA_CERTGEN_FAIL"] == "1":
		return nil, &OpError{Status: 500, Msg: "生成自签证书失败", Details: out}
	case res.Code == 13 || markers["NEBULA_BACKUP_FAIL"] == "1" || markers["NEBULA_MKDIR_FAIL"] == "1":
		return nil, &OpError{Status: 500, Msg: "备份或创建目录失败，请检查磁盘与权限", Details: out}
	case res.Code != 0 || markers["NEBULA_OK"] != "1":
		return nil, &OpError{Status: 500, Msg: "签发自签证书失败", Details: out}
	}
	certInfoText := decodeB64Marker(markers, "NEBULA_CERT_INFO_B64")
	var summary *CertSummary
	if pc, perr := ParseX509Output(certInfoText); perr == nil {
		summary = certInfoToSummary(BuildCertInfo(pc, time.Now().UTC()))
	}
	nowStr := time.Now().UTC().Format(time.RFC3339)
	if store != nil {
		_, _ = store.Update(hostID, scope, base, func(m *CertMeta) {
			m.Domains = domains
			m.Type = "self-signed"
			m.AutoRenew = false
			m.LastIssueAt = nowStr
			m.LastCheckAt = nowStr
			m.CertPath = certPath
			m.KeyPath = keyPath
			m.Status = summaryStatus(summary)
			m.Error = ""
			if summary != nil {
				m.Issuer = summary.Issuer
				m.Subject = summary.Subject
				m.NotBefore = summary.NotBefore
				m.NotAfter = summary.NotAfter
				m.Fingerprint = summary.Fingerprint
			}
		})
	}
	reloaded := markers["NEBULA_RELOADED"] == "1"
	return &IssueResult{
		OK: true, Site: refreshSite(r, store, hostID, scope, base), Cert: summary,
		Type: "self-signed", Tested: true, Reloaded: reloaded,
		Backup: markers["NEBULA_BACKUP"], Message: "自签证书已签发并启用 HTTPS",
	}, nil
}

func summaryStatus(s *CertSummary) string {
	if s == nil {
		return StatusError
	}
	return s.Status
}

func issueWebroot(r Runner, store *MetaStore, hostID, scope, base string, domains []string, req IssueRequest) (*IssueResult, error) {
	if !req.AgreeTos {
		return nil, errBad("请先同意 Let's Encrypt 服务条款（agreeTos: true）")
	}
	email, err := ValidateEmail(req.Email)
	if err != nil {
		return nil, errBad(err.Error())
	}
	webroot, err := ValidateWebroot(req.Webroot)
	if err != nil {
		return nil, errBad(err.Error())
	}
	// Public-domain checks.
	for _, d := range domains {
		if IsReservedDomain(d) {
			return nil, &OpError{
				Status: 400,
				Msg: fmt.Sprintf("Let's Encrypt 需要公网可解析的域名（%s 为内网/保留域名）。"+
					"本机或内网环境无法通过 ACME HTTP-01 校验，请改用「自签证书」或「上传自定义证书」", d),
			}
		}
	}
	site, err := resolveSite(r, scope, base)
	if err != nil {
		return nil, err
	}
	// Probe certbot first.
	pr, perr := execChecked(r, certbotProbeScript, nil, 20*time.Second)
	if perr != nil {
		return nil, perr
	}
	pm := parseMarkers(pr.Stdout)
	if pm["NEBULA_CERTBOT"] != "1" {
		return nil, errBad("未安装 certbot，请先点击「一键安装 certbot」或调用 POST /certbot/install")
	}
	lineage := SafeCertName(domains[0])
	script := buildWebrootIssueScript(webrootParams{
		Email: email, Webroot: webroot, Domains: domains, Staging: req.Staging, CertName: lineage,
	})
	res, err := execChecked(r, script, nil, 300*time.Second)
	if err != nil {
		return nil, err
	}
	markers := parseMarkers(res.Stdout)
	output := strings.TrimSpace(decodeB64Marker(markers, "NEBULA_OUT_B64"))
	if res.Code == 32 || markers["NEBULA_CERTBOT_MISSING"] == "1" {
		return nil, errBad("未安装 certbot，请先点击「一键安装 certbot」")
	}
	if res.Code != 0 || markers["NEBULA_CERTBOT_FAIL"] == "1" {
		return nil, &OpError{Status: 400, Msg: friendlyCertbotError(output), Details: output}
	}
	certInfoText := decodeB64Marker(markers, "NEBULA_CERT_INFO_B64")
	var summary *CertSummary
	if pc, perr := ParseX509Output(certInfoText); perr == nil {
		summary = certInfoToSummary(BuildCertInfo(pc, time.Now().UTC()))
	}
	certPath := letsencryptLive + "/" + lineage + "/fullchain.pem"
	keyPath := letsencryptLive + "/" + lineage + "/privkey.pem"
	snap := AnalyzeSite(site.file.content)
	forceHTTPS := snap.ForceHTTPS
	if req.ForceHTTPS != nil {
		forceHTTPS = *req.ForceHTTPS
	}
	newConf, cerr := EnableSSLConfig(site.file.content, SSLConfigParams{CertPath: certPath, KeyPath: keyPath, ForceHTTPS: forceHTTPS})
	if cerr != nil {
		return nil, errBad("已签发证书但更新站点配置失败：" + cerr.Error())
	}
	applied, aerr := applySiteConfig(r, site.file.path, newConf, "", true)
	if aerr != nil {
		return nil, aerr
	}
	nowStr := time.Now().UTC().Format(time.RFC3339)
	if store != nil {
		_, _ = store.Update(hostID, scope, base, func(m *CertMeta) {
			m.Domains = domains
			m.Type = "letsencrypt"
			m.AutoRenew = true
			m.CertName = lineage
			m.LastIssueAt = nowStr
			m.LastCheckAt = nowStr
			m.CertPath = certPath
			m.KeyPath = keyPath
			m.Status = summaryStatus(summary)
			m.Error = ""
			if summary != nil {
				m.Issuer = summary.Issuer
				m.Subject = summary.Subject
				m.NotBefore = summary.NotBefore
				m.NotAfter = summary.NotAfter
				m.Fingerprint = summary.Fingerprint
			}
		})
	}
	return &IssueResult{
		OK: true, Site: refreshSite(r, store, hostID, scope, base), Cert: summary,
		Type: "letsencrypt", Tested: true, Reloaded: applied.reloaded,
		Backup: applied.backup, Output: output, Message: "Let's Encrypt 证书已签发并启用 HTTPS",
	}, nil
}

// friendlyCertbotError maps certbot stderr/stdout to a friendly Chinese hint.
func friendlyCertbotError(output string) string {
	low := strings.ToLower(output)
	switch {
	case strings.Contains(low, "rate limit") || strings.Contains(low, "too many"):
		return "Let's Encrypt 申请失败：已触发速率限制（rate limit），请稍后重试或使用 --staging 暂存环境测试"
	case strings.Contains(low, "nxdomain") || strings.Contains(low, "dns problem") || strings.Contains(low, "no valid a records") || strings.Contains(low, "failed authorization"):
		return "Let's Encrypt 申请失败：域名解析失败或 HTTP-01 校验未通过（请确认域名已解析到本机且 80 端口可从公网访问）"
	case strings.Contains(low, "connection refused") || strings.Contains(low, "timeout") || strings.Contains(low, "timed out"):
		return "Let's Encrypt 申请失败：ACME 服务器无法访问本机 80 端口（连接被拒绝或超时），请检查防火墙与安全组"
	case strings.Contains(low, "invalid email") || strings.Contains(low, "unable to register"):
		return "Let's Encrypt 申请失败：邮箱地址无效或账户注册失败，请检查邮箱后重试"
	case strings.Contains(low, "unauthorized"):
		return "Let's Encrypt 申请失败：验证未授权（请确认 webroot 目录可被 nginx 正常提供 /.well-known/acme-challenge/ 路径）"
	default:
		return "Let's Encrypt 申请失败：请检查域名解析、80 端口是否可达及 webroot 目录配置"
	}
}

type applyResult struct {
	backup   string
	reloaded bool
	removed  bool
}

func applySiteConfig(r Runner, sitePath, newConf, removeDir string, reload bool) (*applyResult, error) {
	script := buildApplyConfigScript(applyConfigParams{SitePath: sitePath, Reload: reload, RemoveDir: removeDir})
	res, err := execChecked(r, script, []byte(newConf), 45*time.Second)
	if err != nil {
		return nil, err
	}
	markers := parseMarkers(res.Stdout)
	out := strings.TrimSpace(decodeB64Marker(markers, "NEBULA_OUT_B64"))
	switch {
	case res.Code == 10 || markers["NEBULA_SITE_MISSING"] == "1":
		return nil, errNotFound("站点配置文件不存在：" + sitePath)
	case res.Code == 11 || markers["NEBULA_TEST_FAIL"] == "1":
		return nil, errTestFail(decodeB64Marker(markers, "NEBULA_TEST_OUT_B64"))
	case res.Code == 12 || markers["NEBULA_RELOAD_FAIL"] == "1":
		return nil, &OpError{Status: 400, Msg: "nginx 重载失败，已回滚", Details: out}
	case res.Code != 0 || markers["NEBULA_OK"] != "1":
		return nil, &OpError{Status: 500, Msg: "写入站点配置失败", Details: out}
	}
	return &applyResult{backup: markers["NEBULA_BACKUP"], reloaded: markers["NEBULA_RELOADED"] == "1", removed: markers["NEBULA_DIR_REMOVED"] == "1"}, nil
}

func refreshSite(r Runner, store *MetaStore, hostID, scope, base string) *OverviewSite {
	ov, err := GetOverview(r, store, hostID)
	if err != nil || ov == nil {
		return nil
	}
	for i := range ov.Sites {
		if ov.Sites[i].Scope == scope && ov.Sites[i].Name == base {
			return &ov.Sites[i]
		}
	}
	return nil
}

/* ------------------------------ upload custom cert ------------------------------ */

// UploadCertRequest is the body of POST /cert. Private key material is never
// persisted server-side or written to audit logs.
type UploadCertRequest struct {
	HostID   string `json:"hostId"`
	Name     string `json:"name"`
	Scope    string `json:"scope"`
	CertPEM  string `json:"certPem"`
	KeyPEM   string `json:"keyPem"`
	ChainPEM string `json:"chainPem"`
}

// UploadCert validates and installs a custom certificate pair on a site.
func UploadCert(r Runner, store *MetaStore, hostID string, req UploadCertRequest) (*IssueResult, error) {
	scope, err := NormalizeScope(req.Scope)
	if err != nil {
		return nil, errBad(err.Error())
	}
	base, err := ValidateSiteName(scope, req.Name)
	if err != nil {
		return nil, errBad(err.Error())
	}
	certPEM := NormalizePEM(req.CertPEM)
	keyPEM := NormalizePEM(req.KeyPEM)
	chainPEM := NormalizePEM(req.ChainPEM)
	if err := ValidateCertPEM(certPEM); err != nil {
		return nil, errBad(err.Error())
	}
	if err := ValidateKeyPEM(keyPEM); err != nil {
		return nil, errBad(err.Error())
	}
	if err := ValidateChainPEM(chainPEM); err != nil {
		return nil, errBad(err.Error())
	}
	if len(certPEM)+len(chainPEM) > maxPEMBytes*2 {
		return nil, errBad("证书与证书链总大小超过上限（128 KB）")
	}
	site, err := resolveSite(r, scope, base)
	if err != nil {
		return nil, err
	}
	certName := SafeCertName(base)
	sslDir := sslRootDir + "/" + certName
	certPath := sslDir + "/fullchain.pem"
	keyPath := sslDir + "/privkey.pem"
	snap := AnalyzeSite(site.file.content)
	if strings.HasPrefix(snap.CertPath, letsencryptLive+"/") {
		return nil, errBad("该站点当前使用 Let's Encrypt 证书（" + snap.CertPath + "），无法覆盖上传；请先移除现有 SSL 配置")
	}
	newConf, cerr := EnableSSLConfig(site.file.content, SSLConfigParams{
		CertPath: certPath, KeyPath: keyPath, ForceHTTPS: snap.ForceHTTPS,
	})
	if cerr != nil {
		return nil, errBad(cerr.Error())
	}
	fullchain := CombineFullchain(certPEM, chainPEM)
	// Remote script re-validates PEM with openssl, checks key match, writes
	// files (key 0600), backs up config, nginx -t + rollback + reload.
	stdin := encodeBase64(fullchain) + "\n" + encodeBase64(keyPEM) + "\n" + encodeBase64(newConf) + "\n"
	script := buildUploadCertScript(uploadCertParams{
		SitePath: site.file.path, SSLDir: sslDir, CertPath: certPath, KeyPath: keyPath, Reload: true,
	})
	res, err := execChecked(r, script, []byte(stdin), 60*time.Second)
	if err != nil {
		return nil, err
	}
	markers := parseMarkers(res.Stdout)
	out := strings.TrimSpace(decodeB64Marker(markers, "NEBULA_OUT_B64"))
	switch {
	case res.Code == 10 || markers["NEBULA_SITE_MISSING"] == "1":
		return nil, errNotFound("站点配置文件不存在：" + site.file.path)
	case res.Code == 20 || markers["NEBULA_BAD_CERT"] == "1":
		return nil, &OpError{Status: 400, Msg: "证书 PEM 格式不合法（openssl 无法解析）", Details: out}
	case res.Code == 21 || markers["NEBULA_BAD_KEY"] == "1":
		return nil, &OpError{Status: 400, Msg: "私钥 PEM 格式不合法（openssl 无法解析，或不支持加密私钥）", Details: out}
	case res.Code == 22 || markers["NEBULA_KEY_MISMATCH"] == "1":
		return nil, errBad("证书与私钥不匹配：请确认上传的私钥对应此证书")
	case res.Code == 11 || markers["NEBULA_TEST_FAIL"] == "1":
		return nil, errTestFail(decodeB64Marker(markers, "NEBULA_TEST_OUT_B64"))
	case res.Code == 12 || markers["NEBULA_RELOAD_FAIL"] == "1":
		return nil, &OpError{Status: 400, Msg: "nginx 重载失败，已回滚", Details: out}
	case res.Code != 0 || markers["NEBULA_OK"] != "1":
		return nil, &OpError{Status: 500, Msg: "写入证书或配置失败，已回滚", Details: out}
	}
	certInfoText := decodeB64Marker(markers, "NEBULA_CERT_INFO_B64")
	var summary *CertSummary
	var domains []string
	if pc, perr := ParseX509Output(certInfoText); perr == nil {
		summary = certInfoToSummary(BuildCertInfo(pc, time.Now().UTC()))
		domains = ExtractDomainsForCert(summaryToInfo(summary))
	}
	if len(domains) == 0 {
		domains = snap.Domains
	}
	if domains == nil {
		domains = []string{}
	}
	nowStr := time.Now().UTC().Format(time.RFC3339)
	if store != nil {
		_, _ = store.Update(hostID, scope, base, func(m *CertMeta) {
			m.Domains = domains
			m.AutoRenew = false
			m.CertName = ""
			m.LastIssueAt = nowStr
			m.LastCheckAt = nowStr
			m.CertPath = certPath
			m.KeyPath = keyPath
			m.Status = summaryStatus(summary)
			m.Error = ""
			if summary != nil {
				m.Issuer = summary.Issuer
				m.Subject = summary.Subject
				m.NotBefore = summary.NotBefore
				m.NotAfter = summary.NotAfter
				m.Fingerprint = summary.Fingerprint
			}
			// Custom uploaded self-signed certs are still "custom" per upload intent.
			m.Type = "custom"
		})
	}
	reloaded := markers["NEBULA_RELOADED"] == "1"
	return &IssueResult{
		OK: true, Site: refreshSite(r, store, hostID, scope, base), Cert: summary,
		Type: "custom", Tested: true, Reloaded: reloaded,
		Backup: markers["NEBULA_BACKUP"], Message: "自定义证书已上传并启用 HTTPS",
	}, nil
}

func summaryToInfo(s *CertSummary) *CertInfo {
	if s == nil {
		return nil
	}
	return &CertInfo{Subject: s.Subject, Issuer: s.Issuer, SANs: s.SANs, Status: s.Status}
}

/* ------------------------------ force HTTPS ------------------------------ */

// ForceHTTPSRequest is the body of POST /force-https (and enable/disable).
type ForceHTTPSRequest struct {
	HostID  string `json:"hostId"`
	Name    string `json:"name"`
	Scope   string `json:"scope"`
	Enabled *bool  `json:"enabled"`
}

// SiteToggleResult is the response of force-https / enable / disable.
type SiteToggleResult struct {
	OK         bool          `json:"ok"`
	Site       *OverviewSite `json:"site,omitempty"`
	ForceHTTPS bool          `json:"forceHttps"`
	Tested     bool          `json:"tested"`
	Reloaded   bool          `json:"reloaded"`
	Backup     string        `json:"backup,omitempty"`
	Message    string        `json:"message"`
}

// SetForceHTTPS enables or disables the forced HTTPS redirect for a site.
func SetForceHTTPS(r Runner, store *MetaStore, hostID string, req ForceHTTPSRequest) (*SiteToggleResult, error) {
	if req.Enabled == nil {
		return nil, errBad("缺少 enabled 参数")
	}
	scope, err := NormalizeScope(req.Scope)
	if err != nil {
		return nil, errBad(err.Error())
	}
	base, err := ValidateSiteName(scope, req.Name)
	if err != nil {
		return nil, errBad(err.Error())
	}
	site, err := resolveSite(r, scope, base)
	if err != nil {
		return nil, err
	}
	snap := AnalyzeSite(site.file.content)
	if !snap.SSLEnabled {
		return nil, errBad("站点尚未启用 SSL，请先申请或上传证书")
	}
	newConf, cerr := SetForceHTTPSConfig(site.file.content, *req.Enabled)
	if cerr != nil {
		return nil, errBad(cerr.Error())
	}
	applied, aerr := applySiteConfig(r, site.file.path, newConf, "", true)
	if aerr != nil {
		return nil, aerr
	}
	msg := "已关闭强制 HTTPS 跳转"
	if *req.Enabled {
		msg = "已启用强制 HTTPS 跳转"
	}
	return &SiteToggleResult{
		OK: true, Site: refreshSite(r, store, hostID, scope, base), ForceHTTPS: *req.Enabled,
		Tested: true, Reloaded: applied.reloaded, Backup: applied.backup, Message: msg,
	}, nil
}

/* ------------------------------ remove SSL ------------------------------ */

// RemoveRequest is the body of POST /remove.
type RemoveRequest struct {
	HostID      string `json:"hostId"`
	Name        string `json:"name"`
	Scope       string `json:"scope"`
	DeleteFiles bool   `json:"deleteFiles"`
}

// RemoveResult is the response of POST /remove.
type RemoveResult struct {
	OK         bool          `json:"ok"`
	Removed    string        `json:"removed"`
	FilesDir   string        `json:"filesDir,omitempty"`
	DirRemoved bool          `json:"dirRemoved"`
	Tested     bool          `json:"tested"`
	Reloaded   bool          `json:"reloaded"`
	Backup     string        `json:"backup,omitempty"`
	Site       *OverviewSite `json:"site,omitempty"`
	Message    string        `json:"message"`
}

// RemoveSSL strips SSL configuration from a site, deletes its metadata and
// optionally removes /etc/nginx/ssl/<name>/.
func RemoveSSL(r Runner, store *MetaStore, hostID string, req RemoveRequest) (*RemoveResult, error) {
	scope, err := NormalizeScope(req.Scope)
	if err != nil {
		return nil, errBad(err.Error())
	}
	base, err := ValidateSiteName(scope, req.Name)
	if err != nil {
		return nil, errBad(err.Error())
	}
	site, err := resolveSite(r, scope, base)
	if err != nil {
		return nil, err
	}
	snap := AnalyzeSite(site.file.content)
	if !snap.SSLEnabled {
		// Still clean metadata if present.
		if store != nil {
			_ = store.Delete(hostID, scope, base)
		}
		return nil, errBad("站点未启用 SSL，无需移除")
	}
	newConf, cerr := RemoveSSLConfig(site.file.content)
	if cerr != nil {
		return nil, errBad(cerr.Error())
	}
	certName := SafeCertName(base)
	sslDir := sslRootDir + "/" + certName
	// Only delete our managed directory; never touch /etc/letsencrypt.
	removeDir := ""
	if req.DeleteFiles && strings.HasPrefix(snap.CertPath, sslRootDir+"/") && !strings.HasPrefix(snap.CertPath, letsencryptLive) {
		// Delete the directory containing the configured cert if it lives under
		// /etc/nginx/ssl/<something> (may differ from site name if site was renamed).
		rel := strings.TrimPrefix(snap.CertPath, sslRootDir+"/")
		if idx := strings.Index(rel, "/"); idx > 0 {
			cand := rel[:idx]
			if _, verr := ValidateSiteName(scopeSitesAvailable, cand); verr == nil {
				removeDir = sslRootDir + "/" + cand
			}
		}
	}
	if removeDir == "" && req.DeleteFiles {
		removeDir = sslDir
	}
	applied, aerr := applySiteConfig(r, site.file.path, newConf, removeDir, true)
	if aerr != nil {
		return nil, aerr
	}
	if store != nil {
		_ = store.Delete(hostID, scope, base)
	}
	return &RemoveResult{
		OK: true, Removed: base, FilesDir: removeDir, DirRemoved: applied.removed,
		Tested: true, Reloaded: applied.reloaded, Backup: applied.backup,
		Site: refreshSite(r, store, hostID, scope, base), Message: "已移除站点 SSL 配置",
	}, nil
}

/* ------------------------------ renew / auto-renew ------------------------------ */

// RenewRequest is the body of POST /renew.
type RenewRequest struct {
	HostID string `json:"hostId"`
	Name   string `json:"name"`
	Scope  string `json:"scope"`
	All    bool   `json:"all"`
}

// RenewResult is the response of POST /renew.
type RenewResult struct {
	OK      bool     `json:"ok"`
	Type    string   `json:"type,omitempty"`
	Renewed []string `json:"renewed"`
	Output  string   `json:"output,omitempty"`
	Message string   `json:"message"`
}

// RenewCertificates renews Let's Encrypt certificates for a site or all sites.
func RenewCertificates(r Runner, store *MetaStore, hostID string, req RenewRequest) (*RenewResult, error) {
	// Validate site when not "all".
	scope, base := "", ""
	if !req.All {
		var err error
		scope, err = NormalizeScope(req.Scope)
		if err != nil {
			return nil, errBad(err.Error())
		}
		base, err = ValidateSiteName(scope, req.Name)
		if err != nil {
			return nil, errBad(err.Error())
		}
	}
	ov, err := GetOverview(r, store, hostID)
	if err != nil {
		return nil, err
	}
	var targets []OverviewSite
	for _, s := range ov.Sites {
		if !s.SSL.Enabled {
			continue
		}
		if req.All {
			if s.SSL.Type == "letsencrypt" {
				targets = append(targets, s)
			}
			continue
		}
		if s.Scope == scope && s.Name == base {
			targets = append(targets, s)
		}
	}
	if !req.All {
		if len(targets) == 0 {
			return nil, errNotFound(fmt.Sprintf("站点不存在：%s（%s）", base, scope))
		}
		s := targets[0]
		if !s.SSL.Enabled {
			return nil, errBad("站点未启用 SSL，无法续期")
		}
		if s.SSL.Type != "letsencrypt" {
			return nil, errBad("自签/自定义证书不支持自动续期，请重新签发或上传")
		}
	} else if len(targets) == 0 {
		// Nothing to renew: still check certbot installed and return empty result.
		pr, perr := execChecked(r, certbotProbeScript, nil, 20*time.Second)
		if perr != nil {
			return nil, perr
		}
		pm := parseMarkers(pr.Stdout)
		if pm["NEBULA_CERTBOT"] != "1" {
			return nil, errBad("未安装 certbot，无法续期 Let's Encrypt 证书，请先安装 certbot")
		}
		return &RenewResult{OK: true, Renewed: []string{}, Message: "当前没有使用 Let's Encrypt 证书的站点，无需续期"}, nil
	}

	if !ov.Certbot.Installed {
		return nil, errBad("未安装 certbot，无法续期 Let's Encrypt 证书，请先安装 certbot")
	}
	var out strings.Builder
	renewed := []string{}
	nowStr := time.Now().UTC().Format(time.RFC3339)
	if req.All {
		res, err := execChecked(r, buildCertbotRenewScript(""), nil, 300*time.Second)
		if err != nil {
			return nil, err
		}
		markers := parseMarkers(res.Stdout)
		output := strings.TrimSpace(decodeB64Marker(markers, "NEBULA_OUT_B64"))
		if res.Code == 32 || markers["NEBULA_CERTBOT_MISSING"] == "1" {
			return nil, errBad("未安装 certbot，无法续期 Let's Encrypt 证书，请先安装 certbot")
		}
		if res.Code != 0 || markers["NEBULA_CERTBOT_FAIL"] == "1" {
			return nil, &OpError{Status: 400, Msg: friendlyCertbotError(output), Details: output}
		}
		out.WriteString(output)
		for _, s := range targets {
			renewed = append(renewed, s.Name)
			if store != nil {
				_, _ = store.Update(hostID, s.Scope, s.Name, func(m *CertMeta) {
					m.LastRenewAt = nowStr
					m.LastRenewResult = "ok"
				})
			}
		}
		return &RenewResult{OK: true, Type: "letsencrypt", Renewed: renewed, Output: strings.TrimSpace(out.String()), Message: "已执行全部 Let's Encrypt 证书续期检查"}, nil
	}
	// Single site: use metadata CertName (or first domain) as lineage.
	s := targets[0]
	lineage := ""
	if m, _ := store.Get(hostID, s.Scope, s.Name); m != nil {
		lineage = m.CertName
	}
	if lineage == "" && len(s.SSL.Cert.SANs) > 0 {
		lineage = SafeCertName(s.SSL.Cert.SANs[0])
	}
	res, err := execChecked(r, buildCertbotRenewScript(lineage), nil, 300*time.Second)
	if err != nil {
		return nil, err
	}
	markers := parseMarkers(res.Stdout)
	output := strings.TrimSpace(decodeB64Marker(markers, "NEBULA_OUT_B64"))
	if res.Code == 32 || markers["NEBULA_CERTBOT_MISSING"] == "1" {
		return nil, errBad("未安装 certbot，无法续期 Let's Encrypt 证书，请先安装 certbot")
	}
	if res.Code != 0 || markers["NEBULA_CERTBOT_FAIL"] == "1" {
		if store != nil {
			_, _ = store.Update(hostID, s.Scope, s.Name, func(m *CertMeta) {
				m.LastRenewAt = nowStr
				m.LastRenewResult = "failed"
			})
		}
		return nil, &OpError{Status: 400, Msg: friendlyCertbotError(output), Details: output}
	}
	renewed = append(renewed, s.Name)
	if store != nil {
		_, _ = store.Update(hostID, s.Scope, s.Name, func(m *CertMeta) {
			m.LastRenewAt = nowStr
			m.LastRenewResult = "ok"
		})
	}
	return &RenewResult{OK: true, Type: "letsencrypt", Renewed: renewed, Output: output, Message: "已执行 Let's Encrypt 证书续期检查"}, nil
}

// AutoRenewRequest is the body of POST /auto-renew.
type AutoRenewRequest struct {
	HostID  string `json:"hostId"`
	Name    string `json:"name"`
	Scope   string `json:"scope"`
	Enabled *bool  `json:"enabled"`
}

// AutoRenewResult is the response of POST /auto-renew.
type AutoRenewResult struct {
	OK           bool          `json:"ok"`
	Enabled      bool          `json:"enabled"`
	TimerEnabled string        `json:"timerEnabled,omitempty"`
	TimerActive  string        `json:"timerActive,omitempty"`
	Output       string        `json:"output,omitempty"`
	Message      string        `json:"message"`
	Site         *OverviewSite `json:"site,omitempty"`
}

// SetAutoRenew records the autoRenew flag for the site and enables/disables
// the certbot.timer systemd unit on the target host.
func SetAutoRenew(r Runner, store *MetaStore, hostID string, req AutoRenewRequest) (*AutoRenewResult, error) {
	if req.Enabled == nil {
		return nil, errBad("缺少 enabled 参数")
	}
	scope, err := NormalizeScope(req.Scope)
	if err != nil {
		return nil, errBad(err.Error())
	}
	base, err := ValidateSiteName(scope, req.Name)
	if err != nil {
		return nil, errBad(err.Error())
	}
	site, err := resolveSite(r, scope, base)
	if err != nil {
		return nil, err
	}
	snap := AnalyzeSite(site.file.content)
	if !snap.SSLEnabled {
		return nil, errBad("站点尚未启用 SSL，请先申请或上传证书")
	}
	res, err := execChecked(r, buildAutoRenewScript(*req.Enabled), nil, 30*time.Second)
	if err != nil {
		return nil, err
	}
	markers := parseMarkers(res.Stdout)
	out := strings.TrimSpace(decodeB64Marker(markers, "NEBULA_OUT_B64"))
	if res.Code == 32 || markers["NEBULA_CERTBOT_MISSING"] == "1" {
		return nil, errBad("未安装 certbot，无法设置自动续期，请先点击「一键安装 certbot」")
	}
	if res.Code != 0 || markers["NEBULA_TIMER_FAIL"] == "1" {
		return nil, &OpError{Status: 400, Msg: "设置 certbot.timer 自动续期失败", Details: out}
	}
	nowStr := time.Now().UTC().Format(time.RFC3339)
	if store != nil {
		_, _ = store.Update(hostID, scope, base, func(m *CertMeta) {
			m.AutoRenew = *req.Enabled
			m.LastCheckAt = nowStr
		})
	}
	msg := "已关闭自动续期（并停用 certbot.timer）"
	if *req.Enabled {
		msg = "已启用自动续期（certbot.timer 已启动）"
	}
	return &AutoRenewResult{
		OK: true, Enabled: *req.Enabled,
		TimerEnabled: strings.TrimSpace(markers["NEBULA_TIMER_ENABLED"]),
		TimerActive:  strings.TrimSpace(markers["NEBULA_TIMER_ACTIVE"]),
		Output:       out, Message: msg,
		Site: refreshSite(r, store, hostID, scope, base),
	}, nil
}

/* ------------------------------ certbot install ------------------------------ */

// CertbotInstallResult is the response of POST /certbot/install.
type CertbotInstallResult struct {
	OK          bool   `json:"ok"`
	Installed   bool   `json:"installed"`
	Version     string `json:"version,omitempty"`
	AlreadyHave bool   `json:"alreadyInstalled"`
	Output      string `json:"output,omitempty"`
	Message     string `json:"message"`
}

// InstallCertbot installs certbot via apt-get on the target host.
func InstallCertbot(r Runner) (*CertbotInstallResult, error) {
	res, err := execChecked(r, certbotInstallScript, nil, 240*time.Second)
	if err != nil {
		return nil, err
	}
	markers := parseMarkers(res.Stdout)
	out := strings.TrimSpace(decodeB64Marker(markers, "NEBULA_OUT_B64"))
	version := strings.TrimSpace(decodeB64Marker(markers, "NEBULA_CERTBOT_VERSION_B64"))
	if res.Code != 0 || markers["NEBULA_CERTBOT"] != "1" {
		return nil, &OpError{Status: 400, Msg: "安装 certbot 失败（apt-get install -y certbot 返回错误），请检查目标主机网络与软件源", Details: out}
	}
	already := markers["NEBULA_ALREADY"] == "1"
	msg := "certbot 安装成功"
	if already {
		msg = "certbot 已安装"
	}
	return &CertbotInstallResult{OK: true, Installed: true, Version: version, AlreadyHave: already, Output: out, Message: msg}, nil
}

// ProbeCertbot checks whether certbot is installed on the target host.
func ProbeCertbot(r Runner) (*CertbotStatus, error) {
	res, err := execChecked(r, certbotProbeScript, nil, 20*time.Second)
	if err != nil {
		return nil, err
	}
	m := parseMarkers(res.Stdout)
	return &CertbotStatus{
		Installed: m["NEBULA_CERTBOT"] == "1",
		Version:   strings.TrimSpace(decodeB64Marker(m, "NEBULA_CERTBOT_VERSION_B64")),
	}, nil
}
