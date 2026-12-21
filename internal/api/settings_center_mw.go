package api

import (
	"crypto/subtle"
	"encoding/base64"
	"fmt"
	"net"
	"net/http"
	"strings"
)

// isPanelAssetPath reports whether p is a static asset (always reachable without safe entry).
func isPanelAssetPath(p string) bool {
	if strings.HasPrefix(p, "/assets/") {
		return true
	}
	switch p {
	case "/favicon.ico", "/favicon.svg", "/favicon.png", "/icon.svg", "/manifest.webmanifest", "/robots.txt":
		return true
	}
	return false
}

// enforceSafeEntry hides the panel unless the request path carries the configured
// security entry prefix. API, WebSocket and static assets are never affected.
// Returns true when the request may proceed.
func (s *Server) enforceSafeEntry(w http.ResponseWriter, r *http.Request, rt sysRuntime) bool {
	entry := strings.TrimSpace(rt.settings.General.SafeEntry)
	if entry == "" {
		return true
	}
	p := r.URL.Path
	if p == "/api" || strings.HasPrefix(p, "/api/") || p == "/ws" || strings.HasPrefix(p, "/ws/") {
		return true
	}
	if isPanelAssetPath(p) {
		return true
	}
	if p == entry || strings.HasPrefix(p, entry+"/") {
		return true
	}
	// Hide panel fingerprint: generic 404.
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.WriteHeader(404)
	_, _ = w.Write([]byte("<!doctype html><html lang=\"zh-CN\"><head><meta charset=\"utf-8\"><title>404 Not Found</title></head><body><h1>404 Not Found</h1></body></html>"))
	return false
}

// panelHostAllowed enforces the bind-domain setting (and the optional local IP debug toggle).
func panelHostAllowed(r *http.Request, g GeneralSettings) bool {
	domain := strings.ToLower(strings.TrimSpace(g.BindDomain))
	if domain == "" {
		return true
	}
	host := strings.TrimSpace(r.Host)
	if fh := strings.TrimSpace(r.Header.Get("X-Forwarded-Host")); fh != "" && isTrustedProxy(r) {
		host = strings.TrimSpace(strings.Split(fh, ",")[0])
	}
	hostLower := strings.ToLower(host)
	if hostLower == domain {
		return true
	}
	hostOnly := hostLower
	if h, _, err := net.SplitHostPort(hostLower); err == nil {
		hostOnly = h
	} else if strings.HasPrefix(hostLower, "[") && strings.HasSuffix(hostLower, "]") {
		hostOnly = strings.Trim(hostLower, "[]")
	}
	if !strings.Contains(domain, ":") && hostOnly == domain {
		return true
	}
	if g.AllowIPAccess {
		if hostOnly == "localhost" || net.ParseIP(hostOnly) != nil {
			return true
		}
		if sip := strings.TrimSpace(g.ServerIP); sip != "" && strings.EqualFold(hostOnly, strings.ToLower(sip)) {
			return true
		}
	}
	return false
}

func isTrustedProxy(r *http.Request) bool {
	host := r.RemoteAddr
	if h, _, err := net.SplitHostPort(host); err == nil {
		host = h
	}
	ip := net.ParseIP(strings.TrimSpace(host))
	return ip != nil && ip.IsLoopback()
}

// panelClientIP returns the effective client IP, honoring X-Forwarded-For only
// when the request arrives from a loopback/trusted proxy.
func panelClientIP(r *http.Request) string {
	remote := r.RemoteAddr
	if h, _, err := net.SplitHostPort(remote); err == nil {
		remote = h
	}
	remote = strings.Trim(strings.TrimSpace(remote), "[]")
	if isTrustedProxy(r) {
		if f := strings.TrimSpace(r.Header.Get("X-Forwarded-For")); f != "" {
			if first := strings.TrimSpace(strings.Split(f, ",")[0]); first != "" {
				return first
			}
		}
		if xr := strings.TrimSpace(r.Header.Get("X-Real-IP")); xr != "" {
			return xr
		}
	}
	return remote
}

func isLoopbackIP(ip net.IP) bool {
	return ip != nil && ip.IsLoopback()
}

// panelAccessAllowed enforces bind domain, authorized IPs and User-Agent rules.
func (s *Server) panelAccessAllowed(w http.ResponseWriter, r *http.Request, rt sysRuntime) bool {
	isAPI := strings.HasPrefix(r.URL.Path, "/api/")
	deny := func(status int, msg string) bool {
		if isAPI {
			writeErr(w, status, msg)
		} else {
			w.Header().Set("Content-Type", "text/plain; charset=utf-8")
			w.Header().Set("Cache-Control", "no-store")
			w.WriteHeader(status)
			_, _ = w.Write([]byte(msg))
		}
		return false
	}
	g := rt.settings.General
	if !panelHostAllowed(r, g) {
		s.audit("security", "拒绝访问：Host 不在绑定域名白名单内（"+r.Host+"）", "", "", map[string]any{"action": "bind_domain_block", "host": r.Host, "ip": panelClientIP(r)})
		return deny(403, "当前域名不允许访问面板")
	}
	// Authorized IPs (only meaningful when login auth is enabled).
	if s.auth != nil && len(rt.allowedIPs) > 0 {
		ipStr := panelClientIP(r)
		ip := net.ParseIP(strings.TrimSpace(ipStr))
		allowed := isLoopbackIP(ip)
		if !allowed && ip != nil {
			for _, m := range rt.allowedIPs {
				if m.matches(ip) {
					allowed = true
					break
				}
			}
		}
		if !allowed {
			s.audit("security", "拒绝访问：当前 IP 不在授权列表内（"+ipStr+"）", "", "", map[string]any{"action": "allowed_ip_block", "ip": ipStr})
			s.fireSystemEvent("security_alert", "授权 IP 拦截：未授权 IP "+ipStr+" 尝试访问面板", map[string]any{"ip": ipStr})
			return deny(403, "当前 IP 不允许访问面板")
		}
	}
	// User-Agent restriction.
	sec := rt.settings.Security
	if sec.UserAgentMode != "off" && len(sec.UserAgentList) > 0 {
		ua := strings.ToLower(r.UserAgent())
		matched := false
		for _, rule := range sec.UserAgentList {
			ruleL := strings.ToLower(strings.TrimSpace(rule))
			if ruleL == "" {
				continue
			}
			if strings.Contains(ua, ruleL) {
				matched = true
				break
			}
		}
		blocked := (sec.UserAgentMode == "blacklist" && matched) || (sec.UserAgentMode == "whitelist" && !matched)
		if blocked {
			s.audit("security", "拒绝访问：User-Agent 被限制策略拦截", "", "", map[string]any{"action": "ua_block", "ip": panelClientIP(r), "ua": truncateUA(r.UserAgent())})
			return deny(403, "当前 User-Agent 不允许访问面板")
		}
	}
	return true
}

// checkBasicAuth enforces HTTP Basic authentication on panel pages (when enabled).
func (s *Server) checkBasicAuth(w http.ResponseWriter, r *http.Request, rt sysRuntime) bool {
	if !rt.settings.Security.BasicAuthEnabled {
		return true
	}
	user := rt.settings.Security.BasicAuthUser
	pass := rt.basicPass
	if user == "" || pass == "" {
		return true
	}
	hdr := strings.TrimSpace(r.Header.Get("Authorization"))
	if strings.HasPrefix(strings.ToLower(hdr), "basic ") {
		raw, err := base64.StdEncoding.DecodeString(strings.TrimSpace(hdr[6:]))
		if err == nil {
			parts := strings.SplitN(string(raw), ":", 2)
			if len(parts) == 2 {
				uOK := subtle.ConstantTimeCompare([]byte(parts[0]), []byte(user)) == 1
				pOK := subtle.ConstantTimeCompare([]byte(parts[1]), []byte(pass)) == 1
				if uOK && pOK {
					return true
				}
			}
		}
	}
	w.Header().Set("WWW-Authenticate", `Basic realm="NEBULA Console", charset="UTF-8"`)
	w.Header().Set("Cache-Control", "no-store")
	if strings.HasPrefix(r.URL.Path, "/api/") {
		writeErr(w, 401, "需要 BasicAuth 认证")
	} else {
		w.Header().Set("Content-Type", "text/plain; charset=utf-8")
		w.WriteHeader(401)
		_, _ = w.Write([]byte("需要 BasicAuth 认证"))
	}
	return false
}

// apiInterfaceBlocked reports whether the API toggle should reject this request.
// When API access is disabled, API-token callers (Bearer / X-API-Token) are denied
// with 403 for every /api/* path except /api/auth/* and /api/health; cookie-based
// web console access is unaffected.
func apiInterfaceBlocked(r *http.Request, rt sysRuntime) bool {
	if rt.settings.General.APIEnabled {
		return false
	}
	p := r.URL.Path
	if !strings.HasPrefix(p, "/api/") {
		return false
	}
	if strings.HasPrefix(p, "/api/auth/") || p == "/api/health" {
		return false
	}
	return bearerToken(r) != ""
}

// writeUnauthenticated writes the configured unauthenticated response status (JSON).
func (s *Server) writeUnauthenticated(w http.ResponseWriter, status int) {
	w.Header().Set("X-Nebula-Auth-Required", "1")
	switch status {
	case 404:
		writeErrWith(w, 404, "页面不存在", map[string]any{"authRequired": true})
	case 403:
		writeErrWith(w, 403, "未登录或会话已过期", map[string]any{"authRequired": true})
	default:
		writeErrWith(w, 401, "未登录或会话已过期", map[string]any{"authRequired": true})
	}
}

func fmtDenyLog(format string, args ...any) string { return fmt.Sprintf(format, args...) }
