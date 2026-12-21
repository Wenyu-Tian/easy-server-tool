package servershield

import (
	"net/http"
	"net/url"
	"strings"
)

// registerSSH mounts the SSH management routes (contract §3.2) on mux:
//
//	GET    /ssh/service
//	POST   /ssh/service
//	GET    /ssh/config
//	PUT    /ssh/config
//	GET    /ssh/accounts
//	POST   /ssh/accounts
//	PATCH  /ssh/accounts/{user}
//	DELETE /ssh/accounts/{user}
//	GET    /ssh/accounts/{user}/keys
//	POST   /ssh/accounts/{user}/keys
//	DELETE /ssh/accounts/{user}/keys/{id}
//	PATCH  /ssh/accounts/{user}/keys/{id}
//	GET    /ssh/logs
//	GET    /ssh/stats
//	GET    /ssh/blocks
//	POST   /ssh/block
//	POST   /ssh/block/release
//	GET    /ssh/sessions
//	POST   /ssh/kick
func (a *App) registerSSH(mux *http.ServeMux) {
	mux.HandleFunc("/ssh/service", func(w http.ResponseWriter, r *http.Request) {
		switch r.Method {
		case http.MethodGet:
			a.handleSSHServiceGet(w, r)
		case http.MethodPost:
			a.handleSSHServicePost(w, r)
		default:
			writeErr(w, http.StatusMethodNotAllowed, "不支持的请求方法")
		}
	})
	mux.HandleFunc("/ssh/config", func(w http.ResponseWriter, r *http.Request) {
		switch r.Method {
		case http.MethodGet:
			a.handleSSHConfigGet(w, r)
		case http.MethodPut, http.MethodPost:
			if r.Method == http.MethodPost && !strings.HasSuffix(r.URL.Path, "/preview") {
				// Be lenient: POST behaves like PUT for clients that cannot send PUT.
			}
			a.handleSSHConfigPut(w, r)
		default:
			writeErr(w, http.StatusMethodNotAllowed, "不支持的请求方法")
		}
	})
	mux.HandleFunc("/ssh/accounts", func(w http.ResponseWriter, r *http.Request) {
		switch r.Method {
		case http.MethodGet:
			a.handleAccountsList(w, r)
		case http.MethodPost:
			a.handleAccountCreate(w, r)
		default:
			writeErr(w, http.StatusMethodNotAllowed, "不支持的请求方法")
		}
	})
	mux.HandleFunc("/ssh/accounts/", func(w http.ResponseWriter, r *http.Request) {
		a.routeSSHAccountSub(w, r)
	})
	mux.HandleFunc("/ssh/logs", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet {
			writeErr(w, http.StatusMethodNotAllowed, "不支持的请求方法")
			return
		}
		a.handleSSHLogsGet(w, r)
	})
	mux.HandleFunc("/ssh/stats", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet {
			writeErr(w, http.StatusMethodNotAllowed, "不支持的请求方法")
			return
		}
		a.handleSSHStatsGet(w, r)
	})
	mux.HandleFunc("/ssh/blocks", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet {
			writeErr(w, http.StatusMethodNotAllowed, "不支持的请求方法")
			return
		}
		a.handleSSHBlocksList(w, r)
	})
	mux.HandleFunc("/ssh/block", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			writeErr(w, http.StatusMethodNotAllowed, "不支持的请求方法")
			return
		}
		a.handleSSHBlock(w, r)
	})
	mux.HandleFunc("/ssh/block/release", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			writeErr(w, http.StatusMethodNotAllowed, "不支持的请求方法")
			return
		}
		a.handleSSHBlockRelease(w, r)
	})
	mux.HandleFunc("/ssh/sessions", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet {
			writeErr(w, http.StatusMethodNotAllowed, "不支持的请求方法")
			return
		}
		a.handleSSHSessionsGet(w, r)
	})
	mux.HandleFunc("/ssh/kick", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			writeErr(w, http.StatusMethodNotAllowed, "不支持的请求方法")
			return
		}
		a.handleSSHKick(w, r)
	})
}

// routeSSHAccountSub dispatches /ssh/accounts/{user}[...] paths. Users may contain
// only [a-zA-Z0-9_-] per passwd; URL-escaped segments are decoded individually.
func (a *App) routeSSHAccountSub(w http.ResponseWriter, r *http.Request) {
	rest := strings.TrimPrefix(r.URL.Path, "/ssh/accounts/")
	rest = strings.Trim(rest, "/")
	if rest == "" {
		writeErr(w, http.StatusNotFound, "未找到用户")
		return
	}
	parts := strings.Split(rest, "/")
	decoded := make([]string, len(parts))
	for i, p := range parts {
		d, err := url.PathUnescape(p)
		if err != nil {
			writeErr(w, http.StatusBadRequest, "路径编码无效")
			return
		}
		decoded[i] = d
	}
	user := decoded[0]
	if user == "" || strings.ContainsAny(user, "/\\") || strings.Contains(user, "..") {
		writeErr(w, http.StatusBadRequest, "用户名无效")
		return
	}
	switch len(decoded) {
	case 1:
		switch r.Method {
		case http.MethodPatch, http.MethodPut:
			a.handleAccountPatch(w, r, user)
		case http.MethodDelete:
			a.handleAccountDelete(w, r, user)
		case http.MethodGet:
			// Convenience: return the account detail.
			a.handleAccountGet(w, r, user)
		default:
			writeErr(w, http.StatusMethodNotAllowed, "不支持的请求方法")
		}
	case 2:
		if decoded[1] != "keys" {
			writeErr(w, http.StatusNotFound, "未找到接口")
			return
		}
		switch r.Method {
		case http.MethodGet:
			a.handleKeysList(w, r, user)
		case http.MethodPost:
			a.handleKeyAdd(w, r, user)
		default:
			writeErr(w, http.StatusMethodNotAllowed, "不支持的请求方法")
		}
	case 3:
		if decoded[1] != "keys" || decoded[2] == "" {
			writeErr(w, http.StatusNotFound, "未找到接口")
			return
		}
		keyID := decoded[2]
		switch r.Method {
		case http.MethodDelete:
			a.handleKeyDelete(w, r, user, keyID)
		case http.MethodPatch, http.MethodPut:
			a.handleKeyPatch(w, r, user, keyID)
		default:
			writeErr(w, http.StatusMethodNotAllowed, "不支持的请求方法")
		}
	default:
		writeErr(w, http.StatusNotFound, "未找到接口")
	}
}

func (a *App) handleAccountGet(w http.ResponseWriter, r *http.Request, user string) {
	ctx := r.Context()
	c := a.loadAccountContext(ctx)
	accounts := a.accountsWithNotes(ctx, c)
	for i := range accounts {
		if accounts[i].User == user {
			writeJSON(w, http.StatusOK, map[string]any{"account": accounts[i]})
			return
		}
	}
	writeErr(w, http.StatusNotFound, "用户不存在: "+user)
}
