package api

import (
	"errors"
	"fmt"
	"net"
	"net/http"
	"os"
	"strconv"
	"strings"
	"time"

	"github.com/nebula-console/nebula/internal/auth"
)

const (
	sessionCookieName = "nebula_session"
	csrfHeaderName    = "X-Requested-With"
	csrfAltHeaderName = "X-Nebula-CSRF"
	apiTokenHeader    = "X-API-Token"
)

// authEnabled reports whether authentication is active on this server instance.
func (s *Server) authEnabled() bool { return s.auth != nil }

// currentAuth returns the auth context attached by authWrap, if any.
func currentAuth(r *http.Request) *authContext {
	if v, ok := r.Context().Value(authCtxKey{}).(*authContext); ok {
		return v
	}
	return nil
}

func userJSON(name string) map[string]any {
	return map[string]any{"name": name, "role": "admin"}
}

func (s *Server) sessionCookieSecure(r *http.Request) bool {
	if s.auth != nil && s.auth.CookieSecure() {
		return true
	}
	if r.TLS != nil {
		return true
	}
	if strings.EqualFold(strings.TrimSpace(r.Header.Get("X-Forwarded-Proto")), "https") {
		return true
	}
	v := strings.ToLower(strings.TrimSpace(os.Getenv("NEBULA_COOKIE_SECURE")))
	return v == "1" || v == "true"
}

func (s *Server) setSessionCookie(w http.ResponseWriter, r *http.Request, token string, ttl time.Duration) {
	c := &http.Cookie{
		Name:     sessionCookieName,
		Value:    token,
		Path:     "/",
		HttpOnly: true,
		SameSite: http.SameSiteLaxMode,
		MaxAge:   int(ttl.Seconds()),
		Secure:   s.sessionCookieSecure(r),
	}
	if ttl > 0 {
		c.Expires = time.Now().Add(ttl)
	}
	http.SetCookie(w, c)
}

func (s *Server) clearSessionCookie(w http.ResponseWriter, r *http.Request) {
	http.SetCookie(w, &http.Cookie{
		Name:     sessionCookieName,
		Value:    "",
		Path:     "/",
		HttpOnly: true,
		SameSite: http.SameSiteLaxMode,
		MaxAge:   -1,
		Expires:  time.Unix(0, 0),
		Secure:   s.sessionCookieSecure(r),
	})
}

// loginClientIP extracts the client IP without the port (for rate limiting/audit).
func loginClientIP(r *http.Request) string {
	if f := r.Header.Get("X-Forwarded-For"); f != "" {
		ip := strings.TrimSpace(strings.Split(f, ",")[0])
		if ip != "" {
			return ip
		}
	}
	if xr := strings.TrimSpace(r.Header.Get("X-Real-IP")); xr != "" {
		return xr
	}
	host, _, err := net.SplitHostPort(strings.TrimSpace(r.RemoteAddr))
	if err == nil && host != "" {
		return host
	}
	return strings.TrimSpace(r.RemoteAddr)
}

/* ---------------- public handlers ---------------- */

// handleAuthMe returns the current authentication status. Always 200.
func (s *Server) handleAuthMe(w http.ResponseWriter, r *http.Request) {
	if s.auth == nil {
		writeJSON(w, 200, map[string]any{
			"authenticated": true,
			"authEnabled":   false,
			"user":          userJSON(auth.DefaultUser),
		})
		return
	}
	resp := map[string]any{
		"authenticated": false,
		"authEnabled":   true,
	}
	if s.auth.FirstRunHint() {
		resp["firstRunHint"] = true
	}
	// Authenticate via cookie or API token so the SPA can also probe with a token.
	if ctx, ok := s.authenticateRequest(r); ok {
		resp["authenticated"] = true
		resp["user"] = userJSON(s.auth.User())
		if ctx.session != nil {
			resp["expiresAt"] = ctx.session.ExpiresAt.UTC().Format("2006-01-02T15:04:05.000Z")
		}
	}
	writeJSON(w, 200, resp)
}

// handleAuthLogin verifies credentials, applies rate limiting and issues a session cookie.
func (s *Server) handleAuthLogin(w http.ResponseWriter, r *http.Request) {
	if s.auth == nil {
		writeJSON(w, 200, map[string]any{"ok": true, "user": userJSON(auth.DefaultUser), "authEnabled": false})
		return
	}
	ip := loginClientIP(r)
	if allowed, retry := s.auth.Limiter().Check(ip); !allowed {
		w.Header().Set("Retry-After", strconv.Itoa(retry))
		writeErr(w, 429, fmt.Sprintf("尝试次数过多，请 %d 秒后再试", retry))
		return
	}
	var body struct {
		Username string `json:"username"`
		Password string `json:"password"`
	}
	if err := readJSONBody(r, &body); err != nil {
		writeErr(w, 400, "请求体不是合法的 JSON")
		return
	}
	username := strings.TrimSpace(body.Username)
	if username == "" {
		username = s.auth.User()
	}
	if !s.auth.VerifyPassword(username, body.Password) {
		s.auth.Limiter().RecordFailure(ip)
		s.audit("auth", "登录失败：用户名或密码错误", "", "", map[string]any{
			"action": "login_failed", "ip": ip, "username": username, "ua": truncateUA(r.UserAgent()),
		})
		writeErr(w, 401, "用户名或密码错误")
		return
	}
	s.auth.Limiter().Reset(ip)
	sess, raw, err := s.auth.CreateSession(ip, r.UserAgent())
	if err != nil {
		writeErr(w, 500, "创建会话失败")
		return
	}
	s.setSessionCookie(w, r, raw, s.auth.SessionTTL())
	s.audit("auth", "登录成功", "", "", map[string]any{
		"action": "login", "ip": ip, "sessionId": sess.ID, "ua": truncateUA(r.UserAgent()),
	})
	writeJSON(w, 200, map[string]any{
		"ok":        true,
		"user":      userJSON(s.auth.User()),
		"expiresAt": sess.ExpiresAt.UTC().Format("2006-01-02T15:04:05.000Z"),
	})
}

// handleAuthLogout revokes the current session and clears the cookie.
func (s *Server) handleAuthLogout(w http.ResponseWriter, r *http.Request) {
	if s.auth == nil {
		writeJSON(w, 200, map[string]any{"ok": true})
		return
	}
	ctx := currentAuth(r)
	if ctx != nil && ctx.session != nil {
		s.auth.DeleteSession(ctx.session.ID)
		s.audit("auth", "退出登录", "", "", map[string]any{
			"action": "logout", "ip": loginClientIP(r), "sessionId": ctx.session.ID,
		})
	}
	s.clearSessionCookie(w, r)
	writeJSON(w, 200, map[string]any{"ok": true})
}

// handleAuthPassword changes the admin password (requires authentication).
func (s *Server) handleAuthPassword(w http.ResponseWriter, r *http.Request) {
	if s.auth == nil {
		writeJSON(w, 200, map[string]any{"ok": true})
		return
	}
	var body struct {
		CurrentPassword string `json:"currentPassword"`
		NewPassword     string `json:"newPassword"`
	}
	if err := readJSONBody(r, &body); err != nil {
		writeErr(w, 400, "请求体不是合法的 JSON")
		return
	}
	if err := auth.ValidatePassword(body.NewPassword); err != nil {
		writeErr(w, 400, err.Error())
		return
	}
	if err := s.auth.ChangePassword(body.CurrentPassword, body.NewPassword); err != nil {
		if errors.Is(err, auth.ErrCurrentPasswordIncorrect) {
			s.audit("auth", "修改密码失败：当前密码错误", "", "", map[string]any{
				"action": "password_change_failed", "ip": loginClientIP(r),
			})
			writeErr(w, 400, err.Error())
			return
		}
		writeErr(w, 400, err.Error())
		return
	}
	s.audit("auth", "修改管理员密码成功", "", "", map[string]any{
		"action": "password_change", "ip": loginClientIP(r),
	})
	writeJSON(w, 200, map[string]any{"ok": true})
}

// handleAuthListSessions lists active sessions, marking the current one.
func (s *Server) handleAuthListSessions(w http.ResponseWriter, r *http.Request) {
	if s.auth == nil {
		writeJSON(w, 200, map[string]any{"sessions": []any{}})
		return
	}
	ctx := currentAuth(r)
	curID := ""
	if ctx != nil && ctx.session != nil {
		curID = ctx.session.ID
	}
	writeJSON(w, 200, map[string]any{"sessions": s.auth.ListSessions(curID)})
}

// handleAuthDeleteSession revokes one session by ID.
func (s *Server) handleAuthDeleteSession(w http.ResponseWriter, r *http.Request) {
	if s.auth == nil {
		writeJSON(w, 200, map[string]any{"ok": true})
		return
	}
	id := pathParam(r, "id")
	if !s.auth.DeleteSession(id) {
		writeErr(w, 404, "会话不存在或已失效")
		return
	}
	s.audit("auth", "踢下线会话", "", "", map[string]any{
		"action": "session_revoke", "ip": loginClientIP(r), "sessionId": id,
	})
	writeJSON(w, 200, map[string]any{"ok": true})
}

// handleAuthLogoutAll revokes every session (including the current one).
func (s *Server) handleAuthLogoutAll(w http.ResponseWriter, r *http.Request) {
	if s.auth == nil {
		writeJSON(w, 200, map[string]any{"ok": true})
		return
	}
	n := s.auth.DeleteAllSessions()
	s.clearSessionCookie(w, r)
	s.audit("auth", "注销全部会话", "", "", map[string]any{
		"action": "logout_all", "ip": loginClientIP(r), "count": n,
	})
	writeJSON(w, 200, map[string]any{"ok": true, "revoked": n})
}

// handleAuthListTokens lists API tokens without hashes or plaintext.
func (s *Server) handleAuthListTokens(w http.ResponseWriter, r *http.Request) {
	if s.auth == nil {
		writeJSON(w, 200, map[string]any{"tokens": []any{}})
		return
	}
	writeJSON(w, 200, map[string]any{"tokens": s.auth.ListTokens()})
}

// handleAuthCreateToken creates a new API token; plaintext is returned once.
func (s *Server) handleAuthCreateToken(w http.ResponseWriter, r *http.Request) {
	if s.auth == nil {
		writeErr(w, 400, "鉴权未启用")
		return
	}
	var body struct {
		Name          string `json:"name"`
		ExpiresInDays int    `json:"expiresInDays"`
	}
	if err := readJSONBody(r, &body); err != nil {
		writeErr(w, 400, "请求体不是合法的 JSON")
		return
	}
	raw, view, err := s.auth.CreateToken(body.Name, body.ExpiresInDays)
	if err != nil {
		writeErr(w, 400, err.Error())
		return
	}
	s.audit("auth", "创建 API 令牌："+view.Name, "", "", map[string]any{
		"action": "token_create", "ip": loginClientIP(r), "tokenId": view.ID, "name": view.Name, "prefix": view.Prefix,
	})
	writeJSON(w, 201, map[string]any{"token": raw, "item": view})
}

// handleAuthRevokeToken revokes an API token by ID.
func (s *Server) handleAuthRevokeToken(w http.ResponseWriter, r *http.Request) {
	if s.auth == nil {
		writeJSON(w, 200, map[string]any{"ok": true})
		return
	}
	id := pathParam(r, "id")
	if !s.auth.RevokeToken(id) {
		writeErr(w, 404, "令牌不存在")
		return
	}
	s.audit("auth", "撤销 API 令牌", "", "", map[string]any{
		"action": "token_revoke", "ip": loginClientIP(r), "tokenId": id,
	})
	writeJSON(w, 200, map[string]any{"ok": true})
}

func truncateUA(ua string) string {
	r := []rune(strings.TrimSpace(ua))
	if len(r) > 160 {
		return string(r[:160])
	}
	return string(r)
}
