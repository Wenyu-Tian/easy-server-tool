// Package api contains the HTTP/WebSocket server for NEBULA Console (Go backend).
package api

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"log"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"time"

	"github.com/nebula-console/nebula/internal/auth"
	"github.com/nebula-console/nebula/internal/config"
	"github.com/nebula-console/nebula/internal/installer"
	"github.com/nebula-console/nebula/internal/models"
	"github.com/nebula-console/nebula/internal/obs"
	"github.com/nebula-console/nebula/internal/plugins"
	"github.com/nebula-console/nebula/internal/plugins/builtin"
	"github.com/nebula-console/nebula/internal/sshpkg"
	"github.com/nebula-console/nebula/internal/store"
)

// Server holds shared dependencies for all handlers.
type Server struct {
	Cfg     *config.Config
	DB      *store.Store
	WebFS   fs.FS
	Mux     *http.ServeMux
	started time.Time
	// extension state (forward, batch, storage)
	fwd     *forwardManager
	ops     *opsState
	storeS  *storageState
	wsHub   *terminalHub
	plugins *plugins.Manager
	// auth is non-nil only when authentication is enabled (cfg.AuthEnabled).
	auth *auth.Manager
	// sys holds the runtime snapshot of System Settings Center settings.
	sys *settingsCenterState
}

// New creates a Server and wires all routes.
func New(cfg *config.Config, db *store.Store, webFS fs.FS) *Server {
	s := &Server{Cfg: cfg, DB: db, WebFS: webFS, Mux: http.NewServeMux(), started: time.Now()}
	s.fwd = newForwardManager(s)
	s.ops = newOpsState(s)
	s.storeS = newStorageState(s)
	s.wsHub = newTerminalHub(s)
	s.initPlugins(cfg, db)
	s.wireObs(s)
	if cfg != nil && cfg.AuthEnabled {
		mgr, err := auth.New(db, auth.Options{
			User:         cfg.AuthUser,
			SessionTTL:   time.Duration(cfg.SessionTTLHours) * time.Hour,
			CookieSecure: cfg.CookieSecure,
			DataDir:      cfg.DataDir,
		})
		if err != nil {
			log.Printf("[nebula] 初始化鉴权失败，鉴权已禁用: %v", err)
		} else {
			s.auth = mgr
		}
	}
	s.initSettingsCenter()
	// Wire SSH host key TOFU storage/policy/audit into sshpkg (global hooks).
	sshpkg.SetHostKeyStore(storeHostKeyStore{s: s})
	if cfg != nil {
		sshpkg.SetDefaultHostKeyPolicy(cfg.SSHHostKeyPolicy)
	}
	sshpkg.SetAuditHook(func(typ, message, hostID, hostName string, meta map[string]any) {
		s.audit(typ, message, hostID, hostName, meta)
	})
	s.routes()
	if s.plugins != nil {
		s.plugins.StartAllAsync()
	}
	return s
}

// initPlugins wires the plugin manager, host services for built-in plugins and
// the Software Center external tool provider.
func (s *Server) initPlugins(cfg *config.Config, db *store.Store) {
	if cfg != nil {
		s.plugins = plugins.New(cfg.DataDir, db)
		apiBase := fmt.Sprintf("http://127.0.0.1:%d", cfg.Port)
		s.plugins.SetAPIBase(apiBase)
		builtin.SetDeps(builtin.Deps{
			HostCreds: func(id string) (any, error) {
				rec, err := s.hostCreds(id)
				if err != nil {
					return nil, err
				}
				return rec, nil
			},
			Audit:   s.audit,
			DataDir: cfg.DataDir,
			Version: cfg.Version,
			DB:      &builtinDB{s: s},
			BaseURL: apiBase,
		})
		s.plugins.SetReservedToolIDs(installer.AllToolIDs())
		installer.RegisterExternalToolSource(func() []installer.ExternalTool {
			return pluginToolsForInstaller(s.plugins)
		})
	}
}

// wireObs installs metrics gauge providers for this server instance.
func (s *Server) wireObs(srv *Server) {
	obs.SetTerminalSessionsFunc(func() int {
		if s.wsHub == nil {
			return 0
		}
		s.wsHub.mu.Lock()
		defer s.wsHub.mu.Unlock()
		return len(s.wsHub.sessions)
	})
	obs.SetForwardRunningFunc(func() int {
		if s.fwd == nil {
			return 0
		}
		n := 0
		for _, st := range s.fwd.listStatuses() {
			if st.Running {
				n++
			}
		}
		return n
	})
	obs.SetDBSizeFunc(func() (int64, int64) {
		var dbBytes, walBytes int64
		if s.DB != nil {
			if st, err := os.Stat(s.DB.Path); err == nil {
				dbBytes = st.Size()
			}
			if st, err := os.Stat(s.DB.Path + "-wal"); err == nil {
				walBytes = st.Size()
			}
		}
		return dbBytes, walBytes
	})
	obs.SetBackupCountFunc(func() (int, string) {
		if s.DB == nil {
			return 0, ""
		}
		list, _ := s.DB.ListBackups()
		return len(list), s.DB.LastBackupAt()
	})
}

// WithHostSSH borrows a pooled SSH connection for hostID, runs fn and returns
// the connection to the pool. It is intended for short-lived operations
// (exec-based checks, SFTP list/mutate). Long-lived streams (terminal shells,
// downloads/uploads, port forwards) must keep using dialHost for dedicated
// connections.
func (s *Server) WithHostSSH(hostID string, timeout time.Duration, fn func(conn *sshpkg.Conn) error) error {
	rec, err := s.hostCreds(hostID)
	if err != nil {
		return err
	}
	opts := sshpkg.DefaultOptions
	if timeout > 0 {
		opts.ConnectTimeout = timeout
	}
	if s.Cfg != nil && s.Cfg.SSHKeepAliveMs > 0 {
		opts.KeepAliveEvery = time.Duration(s.Cfg.SSHKeepAliveMs) * time.Millisecond
		opts.KeepAliveMax = s.Cfg.SSHKeepAliveCountMax
	}
	conn, release, err := sshpkg.DefaultPool().Get(rec, opts)
	if err != nil {
		return err
	}
	defer release()
	return fn(conn)
}

func (s *Server) Handler() http.Handler {
	base := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		setSecurityHeaders(w, r)
		if isPluginAssetRequest(r.URL.Path) {
			// Plugin iframe documents are independently authored and may use
			// inline <script>/<style>; host pages keep the strict CSP.
			w.Header().Set("Content-Security-Policy", pluginCSP)
		}
		applyBodyLimit(w, r)
		if strings.HasPrefix(r.URL.Path, "/api/") {
			s.Mux.ServeHTTP(&apiJSONWriter{ResponseWriter: w, isAPI: true}, r)
			return
		}
		s.Mux.ServeHTTP(w, r)
	})
	return s.authWrap(obs.Middleware(base))
}

/* ---------------- response helpers ---------------- */

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}

func writeErr(w http.ResponseWriter, status int, msg string) {
	writeJSON(w, status, map[string]any{"error": msg})
}

func writeErrWith(w http.ResponseWriter, status int, msg string, extra map[string]any) {
	m := map[string]any{"error": msg}
	for k, v := range extra {
		m[k] = v
	}
	writeJSON(w, status, m)
}

func readJSONBody(r *http.Request, dst any) error {
	if r.Body == nil {
		return errors.New("请求体为空")
	}
	defer r.Body.Close()
	data, err := io.ReadAll(r.Body)
	if err != nil {
		if msg, tooBig := isBodyTooLarge(err); tooBig {
			return errors.New(msg)
		}
		return err
	}
	if len(strings.TrimSpace(string(data))) == 0 {
		return errors.New("请求体为空")
	}
	if err := json.Unmarshal(data, dst); err != nil {
		if msg, tooBig := isBodyTooLarge(err); tooBig {
			return errors.New(msg)
		}
		return errors.New("请求体不是合法的 JSON")
	}
	return nil
}

func pathParam(r *http.Request, name string) string {
	return r.PathValue(name)
}

func queryStr(r *http.Request, key, def string) string {
	if v := r.URL.Query().Get(key); v != "" {
		return v
	}
	return def
}

func clientIP(r *http.Request) string {
	if f := r.Header.Get("X-Forwarded-For"); f != "" {
		return strings.TrimSpace(strings.Split(f, ",")[0])
	}
	return r.RemoteAddr
}

/* ---------------- audit helper ---------------- */

func (s *Server) audit(typ, message, hostID, hostName string, meta map[string]any) {
	s.DB.AppendAudit(models.AuditEventInput{Type: typ, Message: message, HostID: hostID, HostName: hostName, Meta: meta})
}

/* ---------------- host credential helper ---------------- */

func (s *Server) hostCreds(id string) (*models.HostRecord, error) {
	rec, err := s.DB.GetHostCredentials(id)
	if err != nil {
		return nil, err
	}
	if rec == nil {
		return nil, errors.New("主机不存在")
	}
	return rec, nil
}

func (s *Server) dialHost(id string, timeout time.Duration) (*sshpkg.Conn, *models.HostRecord, error) {
	rec, err := s.hostCreds(id)
	if err != nil {
		return nil, nil, err
	}
	opts := sshpkg.DefaultOptions
	opts.HostKeyPolicy = s.hostKeyPolicy()
	opts.HostKeyRecorder = func(rec models.HostKeyInfo) {
		// Keep the host's lastError in sync when a mismatch is observed.
		if rec.Status == sshpkg.HostKeyStatusMismatch {
			_, _ = s.DB.UpdateHostStatus(rec.HostID, "offline", sshpkg.HostKeyMismatchMessage(rec.Fingerprint, rec.ActualFingerprint))
		}
	}
	if timeout > 0 {
		opts.ConnectTimeout = timeout
	}
	if s.Cfg != nil && s.Cfg.SSHKeepAliveMs > 0 {
		opts.KeepAliveEvery = time.Duration(s.Cfg.SSHKeepAliveMs) * time.Millisecond
		opts.KeepAliveMax = s.Cfg.SSHKeepAliveCountMax
	}
	c, err := sshpkg.Dial(rec, opts)
	if err != nil {
		return nil, rec, err
	}
	return c, rec, nil
}

/* ---------------- routing ---------------- */

func (s *Server) routes() {
	m := s.Mux
	s.registerObsRoutes(m)
	// health / meta
	m.HandleFunc("GET /api/health", func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, 200, map[string]any{"ok": true, "version": s.Cfg.Version, "godVersion": runtime.Version(), "uptimeSec": int(time.Since(s.started).Seconds()), "dataDir": s.Cfg.DataDir, "dbPath": s.DB.Path})
	})
	// settings
	m.HandleFunc("GET /api/settings", s.handleGetSettings)
	m.HandleFunc("PATCH /api/settings", s.handleUpdateSettings)
	m.HandleFunc("PUT /api/settings", s.handleUpdateSettings)
	s.registerSettingsCenterRoutes(m)

	m.HandleFunc("GET /api/hosts", s.handleListHosts)
	m.HandleFunc("POST /api/hosts", s.handleCreateHost)
	m.HandleFunc("GET /api/hosts/{id}", s.handleGetHost)
	m.HandleFunc("PATCH /api/hosts/{id}", s.handleUpdateHost)
	m.HandleFunc("PUT /api/hosts/{id}", s.handleUpdateHost)
	m.HandleFunc("DELETE /api/hosts/{id}", s.handleDeleteHost)
	m.HandleFunc("POST /api/hosts/test-draft", s.handleTestHostDraft)
	m.HandleFunc("POST /api/hosts/{id}/test", s.handleTestHost)
	// SSH host key (TOFU) management
	m.HandleFunc("GET /api/hosts/{id}/hostkey", s.handleGetHostKey)
	m.HandleFunc("POST /api/hosts/{id}/hostkey/trust", s.handleTrustHostKey)
	m.HandleFunc("DELETE /api/hosts/{id}/hostkey", s.handleResetHostKey)
	// Test-only hooks (disabled unless NEBULA_TEST_HOOKS=1)
	m.HandleFunc("POST /api/_test/hosts/{id}/hostkey/tamper", s.handleTestTamperHostKey)
	// W4 UX: SSH config 解析 / 批量导入 / 导出与备份导入
	m.HandleFunc("POST /api/hosts/import", s.handleHostsImport)
	m.HandleFunc("POST /api/hosts/parse-ssh-config", s.handleHostsParseSSHConfig)
	m.HandleFunc("GET /api/hosts/ssh-config-local", s.handleHostsSSHConfigLocal)
	m.HandleFunc("GET /api/hosts/export", s.handleHostsExportGet)
	m.HandleFunc("POST /api/hosts/export", s.handleHostsExportPost)
	m.HandleFunc("POST /api/hosts/import-backup", s.handleHostsImportBackup)

	m.HandleFunc("GET /api/snippets", s.handleListSnippets)
	m.HandleFunc("POST /api/snippets", s.handleCreateSnippet)
	m.HandleFunc("POST /api/snippets/seed", s.handleSeedSnippets)
	m.HandleFunc("GET /api/snippets/{id}", s.handleGetSnippet)
	m.HandleFunc("PUT /api/snippets/{id}", s.handleUpdateSnippet)
	m.HandleFunc("PATCH /api/snippets/{id}", s.handleUpdateSnippet)
	m.HandleFunc("DELETE /api/snippets/{id}", s.handleDeleteSnippet)

	m.HandleFunc("GET /api/audit", s.handleListAudit)
	m.HandleFunc("POST /api/audit", s.handleCreateAudit)
	m.HandleFunc("DELETE /api/audit", s.handleClearAudit)

	m.HandleFunc("GET /api/sessions", s.handleListSessions)
	m.HandleFunc("DELETE /api/sessions/{id}", s.handleDeleteSession)
	m.HandleFunc("GET /api/sessions/{id}/log", s.handleSessionLog)

	m.HandleFunc("GET /api/dashboard/overview", s.handleDashboardOverview)
	m.HandleFunc("POST /api/dashboard/host-stats", s.handleHostStats)

	// files (SFTP)
	m.HandleFunc("GET /api/files/list", s.handleFilesList)
	m.HandleFunc("GET /api/files/download", s.handleFilesDownload)
	m.HandleFunc("POST /api/files/upload", s.handleFilesUpload)
	m.HandleFunc("POST /api/files/mkdir", s.handleFilesMkdir)
	m.HandleFunc("POST /api/files/rename", s.handleFilesRename)
	m.HandleFunc("POST /api/files/delete", s.handleFilesDelete)
	m.HandleFunc("GET /api/files/zip", s.handleFilesZip)
	// W4 UX: 在线编辑 / 预览 / chmod / 压缩解压
	m.HandleFunc("GET /api/files/read", s.handleFilesRead)
	m.HandleFunc("POST /api/files/write", s.handleFilesWrite)
	m.HandleFunc("POST /api/files/chmod", s.handleFilesChmod)
	m.HandleFunc("POST /api/files/compress", s.handleFilesCompress)
	m.HandleFunc("POST /api/files/extract", s.handleFilesExtract)
	m.HandleFunc("POST /api/files/copy", s.handleFilesCopy)

	// software center
	m.HandleFunc("GET /api/install/tools", s.handleInstallTools)
	m.HandleFunc("GET /api/install/check", s.handleInstallCheck)
	m.HandleFunc("POST /api/install/check", s.handleInstallCheck)
	m.HandleFunc("POST /api/install/run", s.handleInstallRun)
	m.HandleFunc("GET /api/install/versions", s.handleInstallVersions)

	// forwards
	m.HandleFunc("GET /api/forward/rules", s.handleForwardListRules)
	m.HandleFunc("POST /api/forward/rules", s.handleForwardCreateRule)
	m.HandleFunc("GET /api/forward/rules/{id}", s.handleForwardGetRule)
	m.HandleFunc("PATCH /api/forward/rules/{id}", s.handleForwardUpdateRule)
	m.HandleFunc("PUT /api/forward/rules/{id}", s.handleForwardUpdateRule)
	m.HandleFunc("DELETE /api/forward/rules/{id}", s.handleForwardDeleteRule)
	m.HandleFunc("POST /api/forward/rules/{id}/start", s.handleForwardStart)
	m.HandleFunc("POST /api/forward/rules/{id}/stop", s.handleForwardStop)
	m.HandleFunc("POST /api/forward/rules/{id}/restart", s.handleForwardRestart)
	m.HandleFunc("GET /api/forward/status", s.handleForwardStatus)

	// batch
	m.HandleFunc("POST /api/batch/run", s.handleBatchRun)
	m.HandleFunc("GET /api/batch/executions", s.handleBatchList)
	m.HandleFunc("GET /api/batch/executions/{id}", s.handleBatchGet)
	m.HandleFunc("POST /api/batch/executions/{id}/cancel", s.handleBatchCancel)

	// storage
	m.HandleFunc("GET /api/storage/connections", s.handleStorageListConns)
	m.HandleFunc("POST /api/storage/connections", s.handleStorageCreateConn)
	m.HandleFunc("POST /api/storage/connections/test", s.handleStorageTestDraft)
	m.HandleFunc("GET /api/storage/connections/{id}", s.handleStorageGetConn)
	m.HandleFunc("PATCH /api/storage/connections/{id}", s.handleStorageUpdateConn)
	m.HandleFunc("PUT /api/storage/connections/{id}", s.handleStorageUpdateConn)
	m.HandleFunc("DELETE /api/storage/connections/{id}", s.handleStorageDeleteConn)
	m.HandleFunc("POST /api/storage/connections/{id}/test", s.handleStorageTestConn)
	m.HandleFunc("GET /api/storage/connections/{id}/browse", s.handleStorageBrowse)
	m.HandleFunc("GET /api/storage/connections/{id}/buckets", s.handleStorageBuckets)
	m.HandleFunc("POST /api/storage/connections/{id}/upload", s.handleStorageUpload)
	m.HandleFunc("GET /api/storage/connections/{id}/download", s.handleStorageDownload)
	m.HandleFunc("POST /api/storage/connections/{id}/mkdir", s.handleStorageMkdir)
	m.HandleFunc("POST /api/storage/connections/{id}/rename", s.handleStorageRename)
	m.HandleFunc("POST /api/storage/connections/{id}/delete", s.handleStorageDelete)
	m.HandleFunc("POST /api/storage/connections/{id}/presign", s.handleStoragePresign)
	m.HandleFunc("GET /api/storage/remote/list", s.handleStorageRemoteList)
	m.HandleFunc("GET /api/storage/transfer", s.handleStorageTransferList)
	m.HandleFunc("POST /api/storage/transfer", s.handleStorageTransferCreate)
	m.HandleFunc("GET /api/storage/transfer/{jobId}", s.handleStorageTransferGet)
	m.HandleFunc("POST /api/storage/transfer/{jobId}/cancel", s.handleStorageTransferCancel)
	m.HandleFunc("GET /api/storage/backups", s.handleStorageListBackups)
	m.HandleFunc("POST /api/storage/backups", s.handleStorageCreateBackup)
	m.HandleFunc("GET /api/storage/backups/{id}", s.handleStorageGetBackup)
	m.HandleFunc("PATCH /api/storage/backups/{id}", s.handleStorageUpdateBackup)
	m.HandleFunc("PUT /api/storage/backups/{id}", s.handleStorageUpdateBackup)
	m.HandleFunc("DELETE /api/storage/backups/{id}", s.handleStorageDeleteBackup)
	m.HandleFunc("POST /api/storage/backups/{id}/run", s.handleStorageRunBackup)

	// tmux quick actions
	m.HandleFunc("GET /api/tmux/session", s.handleTmuxSession)
	m.HandleFunc("GET /api/tmux/status", s.handleTmuxSession)
	m.HandleFunc("POST /api/tmux/sessions", s.handleTmuxCreateSession)
	m.HandleFunc("POST /api/tmux/kill", s.handleTmuxKillSession)

	// authentication (login/me are public; the rest are protected by authWrap)
	m.HandleFunc("POST /api/auth/login", s.handleAuthLogin)
	m.HandleFunc("GET /api/auth/me", s.handleAuthMe)
	m.HandleFunc("POST /api/auth/logout", s.handleAuthLogout)
	m.HandleFunc("POST /api/auth/logout-all", s.handleAuthLogoutAll)
	m.HandleFunc("POST /api/auth/password", s.handleAuthPassword)
	m.HandleFunc("GET /api/auth/sessions", s.handleAuthListSessions)
	m.HandleFunc("DELETE /api/auth/sessions/{id}", s.handleAuthDeleteSession)
	m.HandleFunc("GET /api/auth/tokens", s.handleAuthListTokens)
	m.HandleFunc("POST /api/auth/tokens", s.handleAuthCreateToken)
	m.HandleFunc("DELETE /api/auth/tokens/{id}", s.handleAuthRevokeToken)
	// TOTP two-factor authentication
	m.HandleFunc("GET /api/auth/totp/status", s.handleTotpStatus)
	m.HandleFunc("GET /api/auth/totp/setup", s.handleTotpSetup)
	m.HandleFunc("POST /api/auth/totp/setup", s.handleTotpSetup)
	m.HandleFunc("POST /api/auth/totp/enable", s.handleTotpEnable)
	m.HandleFunc("POST /api/auth/totp/disable", s.handleTotpDisable)
	// temporary access tokens
	m.HandleFunc("GET /api/auth/temp-tokens", s.handleListTempTokens)
	m.HandleFunc("POST /api/auth/temp-tokens", s.handleCreateTempToken)
	m.HandleFunc("DELETE /api/auth/temp-tokens/{id}", s.handleRevokeTempToken)
	m.HandleFunc("GET /api/auth/temp/{token}", s.handleRedeemTempToken)
	m.HandleFunc("POST /api/auth/temp/redeem", s.handleRedeemTempToken)

	// plugins (manager, assets, backend proxy, contributions)
	s.registerPluginRoutes(m)

	// terminal WebSocket
	m.HandleFunc("/ws/terminal", s.handleTerminalWS)

	// unknown API -> JSON 404
	m.HandleFunc("/api/", func(w http.ResponseWriter, r *http.Request) {
		writeErr(w, 404, "接口不存在")
	})

	// static web UI (SPA)
	if s.WebFS != nil {
		fileServer := http.FileServer(http.FS(s.WebFS))
		m.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
			if r.Method != http.MethodGet && r.Method != http.MethodHead {
				http.Error(w, "method not allowed", 405)
				return
			}
			p := strings.TrimPrefix(filepath.ToSlash(r.URL.Path), "/")
			if p == "" {
				p = "index.html"
			}
			if f, err := s.WebFS.Open(p); err == nil {
				st, _ := f.Stat()
				f.Close()
				if st != nil && !st.IsDir() {
					// cache hashed assets
					if strings.HasPrefix(p, "assets/") {
						w.Header().Set("Cache-Control", "public, max-age=31536000, immutable")
					}
					fileServer.ServeHTTP(w, r)
					return
				}
			}
			// SPA fallback -> index.html
			data, err := fs.ReadFile(s.WebFS, "index.html")
			if err != nil {
				http.NotFound(w, r)
				return
			}
			w.Header().Set("Content-Type", "text/html; charset=utf-8")
			w.Header().Set("Cache-Control", "no-cache")
			_, _ = w.Write(data)
		})
	}
}

// resolveWebFS locates the static frontend directory.
// Order: NEBULA_WEB_DIR env, embedded FS (if provided), ./dist/web next to cwd, next to executable.
func ResolveWebDir() string {
	if d := strings.TrimSpace(os.Getenv("NEBULA_WEB_DIR")); d != "" {
		return d
	}
	cwd, _ := os.Getwd()
	cands := []string{filepath.Join(cwd, "dist", "web")}
	if exe, err := os.Executable(); err == nil {
		exeDir := filepath.Dir(exe)
		cands = append(cands, filepath.Join(exeDir, "web"), filepath.Join(exeDir, "dist", "web"), filepath.Join(exeDir, "..", "Resources", "web"))
	}
	for _, c := range cands {
		if st, err := os.Stat(c); err == nil && st.IsDir() {
			return c
		}
	}
	return ""
}

var _ = log.Printf
