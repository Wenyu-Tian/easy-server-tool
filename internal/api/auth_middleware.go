package api

import (
	"context"
	"net/http"
	"net/url"
	"strings"
	"time"

	"github.com/nebula-console/nebula/internal/auth"
	"github.com/nebula-console/nebula/internal/plugins/builtin"
)

type authCtxKey struct{}

// authContext describes how a request was authenticated.
type authContext struct {
	session *auth.Session
	token   *auth.APIToken
}

func (a *authContext) viaToken() bool { return a != nil && a.token != nil && a.session == nil }

// bearerToken extracts an API token from Authorization: Bearer or X-API-Token.
func bearerToken(r *http.Request) string {
	if h := strings.TrimSpace(r.Header.Get("Authorization")); h != "" {
		if len(h) > 7 && strings.EqualFold(h[:7], "Bearer ") {
			return strings.TrimSpace(h[7:])
		}
	}
	if h := strings.TrimSpace(r.Header.Get(apiTokenHeader)); h != "" {
		return h
	}
	return ""
}

// authenticateRequest resolves the session cookie / API token for a request.
// Priority: valid session cookie first, then API token headers.
func (s *Server) authenticateRequest(r *http.Request) (*authContext, bool) {
	if s.auth == nil {
		return &authContext{}, true
	}
	if c, err := r.Cookie(sessionCookieName); err == nil && c.Value != "" {
		if sess, ok := s.auth.AuthenticateSession(c.Value); ok {
			return &authContext{session: sess}, true
		}
	}
	if tok := bearerToken(r); tok != "" {
		if t, ok := s.auth.AuthenticateToken(tok); ok {
			return &authContext{token: t}, true
		}
	}
	return nil, false
}

// authenticatedWithToken checks a bearer token only (used for /api/auth/me probing
// and WebSocket ?token=).
func (s *Server) authenticateTokenString(raw string) (*auth.APIToken, bool) {
	if s.auth == nil {
		return nil, true
	}
	return s.auth.AuthenticateToken(raw)
}

// sameOrigin reports whether the request Origin header matches the request host.
func sameOrigin(r *http.Request) (present bool, same bool) {
	origin := strings.TrimSpace(r.Header.Get("Origin"))
	if origin == "" {
		return false, false
	}
	u, err := url.Parse(origin)
	if err != nil || u.Host == "" {
		return true, false
	}
	host := r.Host
	if fh := strings.TrimSpace(r.Header.Get("X-Forwarded-Host")); fh != "" {
		host = strings.Split(fh, ",")[0]
	}
	return true, strings.EqualFold(u.Host, strings.TrimSpace(host))
}

// csrfOK validates CSRF protection for cookie-authenticated unsafe requests.
func csrfOK(r *http.Request) bool {
	if r.Method == http.MethodGet || r.Method == http.MethodHead || r.Method == http.MethodOptions {
		return true
	}
	if h := strings.TrimSpace(r.Header.Get(csrfHeaderName)); h != "" {
		return true
	}
	if strings.TrimSpace(r.Header.Get(csrfAltHeaderName)) == "1" {
		return true
	}
	if present, same := sameOrigin(r); present {
		return same
	}
	return false
}

// isStaticPath reports whether p is a non-API, non-WebSocket path served by the SPA.
func isStaticPath(p string) bool {
	if p == "/api" || strings.HasPrefix(p, "/api/") {
		return false
	}
	if p == "/ws" || strings.HasPrefix(p, "/ws/") {
		return false
	}
	return true
}

// authWrap is the outermost HTTP middleware enforcing authentication when enabled.
// When auth is disabled (s.auth == nil) every request passes through untouched.
func (s *Server) authWrap(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if s.auth == nil {
			next.ServeHTTP(w, r)
			return
		}
		p := r.URL.Path

		// 1. Static frontend resources (/ , /assets/*, favicon, SPA routes) are public
		//    so the login page can load.
		if isStaticPath(p) {
			next.ServeHTTP(w, r)
			return
		}

		// 2. Public auth endpoints.
		if p == "/api/auth/login" && r.Method == http.MethodPost {
			next.ServeHTTP(w, r)
			return
		}
		if p == "/api/auth/me" && (r.Method == http.MethodGet || r.Method == http.MethodHead) {
			next.ServeHTTP(w, r)
			return
		}
		// Health endpoint: public but reduced to minimal info when auth is enabled.
		if p == "/api/health" && (r.Method == http.MethodGet || r.Method == http.MethodHead) {
			writeJSON(w, 200, map[string]any{
				"ok":          true,
				"version":     s.Cfg.Version,
				"authEnabled": true,
			})
			return
		}

		// 3. WebSocket upgrade: session cookie (automatic in browsers) or ?token=<api token>.
		if p == "/ws/terminal" || p == "/ws" || strings.HasPrefix(p, "/ws/") {
			ctx, ok := s.authenticateRequest(r)
			if !ok {
				if qt := strings.TrimSpace(r.URL.Query().Get("token")); qt != "" {
					if t, ok2 := s.authenticateTokenString(qt); ok2 {
						ctx, ok = &authContext{token: t}, true
					}
				}
			}
			if !ok {
				writeErr(w, 401, "未登录或会话已过期")
				return
			}
			next.ServeHTTP(w, r.WithContext(context.WithValue(r.Context(), authCtxKey{}, ctx)))
			return
		}

		// 4a. Registered public plugin API prefixes (e.g. local worker callbacks):
		//     the guard checks a dedicated capability header and the plugin handler
		//     authenticates the worker token itself.
		if _, ok := builtin.PublicAPIAllowed(r); ok {
			next.ServeHTTP(w, r)
			return
		}

		// 4. All other /api/* endpoints require a valid session or API token.
		ctx, ok := s.authenticateRequest(r)
		if !ok {
			writeErr(w, 401, "未登录或会话已过期")
			return
		}
		// 5. CSRF protection only applies to cookie sessions; API tokens are exempt.
		if !ctx.viaToken() && !csrfOK(r) {
			writeErr(w, 403, "CSRF 校验失败：缺少同源来源或 X-Requested-With 请求头")
			return
		}
		next.ServeHTTP(w, r.WithContext(context.WithValue(r.Context(), authCtxKey{}, ctx)))
	})
}

// touchSession is a small helper for tests / future use.
func (s *Server) sessionTTL() time.Duration {
	if s.auth != nil {
		return s.auth.SessionTTL()
	}
	return auth.DefaultSessionTTL
}
