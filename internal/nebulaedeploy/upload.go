package nebulaedeploy

// Chunked / resumable artifact upload, content-addressed artifact cache and
// cleanup policy (CONTRACT §2.7 + §14 v1 "分段/断点上传与大包" + 去重缓存).
//
// Storage layout (extension; everything lives below NEBULA_DEPLOY_ROOT):
//   /var/lib/nebula/deploy/uploads/<uploadId>/<index>.part   upload staging chunks
//   /var/lib/nebula/artifacts/sha256/<ab>/<sha256>.ndpack    content-addressed blobs
//   /var/lib/nebula/deploy/tmp/upload-verify-<id>/           temporary extraction/verify

import (
	"archive/tar"
	"compress/gzip"
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/nebula-console/nebula/internal/nebulaedeploy/bundlefmt"
)

const (
	uploadDefaultChunkSize = 4 << 20
	uploadMinChunkSize     = 64 << 10
	uploadMaxChunkSize     = 16 << 20
	uploadMaxChunks        = 20000
	uploadDefaultTTLMin    = 24 * 60
	artifactQuotaDefaultMB = 4096
	artifactRetentionDays  = 30
)

var (
	reSHA256Hex = regexp.MustCompile(`^[0-9a-f]{64}$`)

	// uploadLocks serializes state transitions per upload id.
	uploadLocks sync.Map // uploadID -> *sync.Mutex
	// artifactMu serializes the content-addressed blob commit path.
	artifactMu sync.Mutex
	// uploadSchemaState caches lazy schema creation per App + DB generation.
	uploadSchemaState sync.Map // *App -> uint64
)

var uploadSchemaStmts = []string{
	`CREATE TABLE IF NOT EXISTS nd_uploads (
  id TEXT PRIMARY KEY,
  user TEXT NOT NULL DEFAULT 'admin',
  token_id TEXT NOT NULL DEFAULT '',
  app_id TEXT NOT NULL DEFAULT '',
  file_name TEXT NOT NULL DEFAULT '',
  total_size INTEGER NOT NULL DEFAULT 0,
  chunk_size INTEGER NOT NULL DEFAULT 0,
  total_chunks INTEGER NOT NULL DEFAULT 0,
  sha256 TEXT NOT NULL DEFAULT '',
  bundle_id TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'open',
  received_chunks INTEGER NOT NULL DEFAULT 0,
  received_bytes INTEGER NOT NULL DEFAULT 0,
  dedupe INTEGER NOT NULL DEFAULT 0,
  artifact_sha256 TEXT NOT NULL DEFAULT '',
  error_code TEXT NOT NULL DEFAULT '',
  error_message TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  completed_at TEXT NOT NULL DEFAULT ''
)`,
	`CREATE INDEX IF NOT EXISTS ix_nd_uploads_user_sha ON nd_uploads(user, sha256, status)`,
	`CREATE INDEX IF NOT EXISTS ix_nd_uploads_status ON nd_uploads(status, expires_at)`,
	`CREATE TABLE IF NOT EXISTS nd_upload_chunks (
  upload_id TEXT NOT NULL,
  idx INTEGER NOT NULL,
  size INTEGER NOT NULL DEFAULT 0,
  sha256 TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  PRIMARY KEY(upload_id, idx)
)`,
	`CREATE TABLE IF NOT EXISTS nd_artifacts (
  sha256 TEXT PRIMARY KEY,
  bundle_id TEXT NOT NULL DEFAULT '',
  app_name TEXT NOT NULL DEFAULT '',
  stack TEXT NOT NULL DEFAULT '',
  size_bytes INTEGER NOT NULL DEFAULT 0,
  artifact_count INTEGER NOT NULL DEFAULT 0,
  migration_count INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  last_used_at TEXT NOT NULL,
  last_app_id TEXT NOT NULL DEFAULT '',
  last_version INTEGER NOT NULL DEFAULT 0,
  dedupe_hits INTEGER NOT NULL DEFAULT 0
)`,
	`CREATE TABLE IF NOT EXISTS nd_artifact_refs (
  sha256 TEXT NOT NULL,
  app_id TEXT NOT NULL,
  version INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY(sha256, app_id, version)
)`,
}

func (a *App) ensureUploadSchema(ctx context.Context) error {
	if ctx == nil {
		ctx = context.Background()
	}
	db := a.currentDB()
	if db == nil {
		return errDBNotReady
	}
	gen := db.Generation()
	if v, ok := uploadSchemaState.Load(a); ok {
		if g, ok2 := v.(uint64); ok2 && g == gen {
			return nil
		}
	}
	for _, stmt := range uploadSchemaStmts {
		if _, err := db.ExecContext(ctx, stmt); err != nil {
			return fmt.Errorf("初始化上传数据表失败: %w", err)
		}
	}
	uploadSchemaState.Store(a, gen)
	return nil
}

func (a *App) requireUploadSchema(w http.ResponseWriter, r *http.Request) bool {
	if err := a.ensureUploadSchema(r.Context()); err != nil {
		writeAPIError(w, newAPIError(503, "ND_E_DB_UNAVAILABLE", "初始化上传数据失败："+err.Error(), nil))
		return false
	}
	return true
}

/* ---------------- settings / paths / limits ---------------- */

func maxUploadBytes() int64 {
	if mb := envInt("NEBULA_DEPLOY_MAX_UPLOAD_MB", 0); mb > 0 {
		if mb > 4096 {
			mb = 4096
		}
		return int64(mb) << 20
	}
	return maxBundleBytes()
}

func artifactQuotaBytes() int64 {
	mb := envInt("NEBULA_DEPLOY_ARTIFACT_QUOTA_MB", artifactQuotaDefaultMB)
	if mb <= 0 {
		mb = artifactQuotaDefaultMB
	}
	return int64(mb) << 20
}

func uploadTTL() time.Duration {
	min := envInt("NEBULA_DEPLOY_UPLOAD_TTL_MIN", uploadDefaultTTLMin)
	if min <= 0 {
		min = uploadDefaultTTLMin
	}
	return time.Duration(min) * time.Minute
}

func artifactRetention() time.Duration {
	days := envInt("NEBULA_DEPLOY_ARTIFACT_RETENTION_DAYS", artifactRetentionDays)
	if days <= 0 {
		days = artifactRetentionDays
	}
	return time.Duration(days) * 24 * time.Hour
}

func (a *App) uploadsRoot() string   { return a.hostPath("/var/lib/nebula/deploy/uploads") }
func (a *App) artifactsRoot() string { return a.hostPath("/var/lib/nebula/artifacts") }
func (a *App) uploadDir(id string) string {
	return filepath.Join(a.uploadsRoot(), sanitizeSegment(id))
}

// artifactRelPath is the content-addressed relative path of a blob.
func artifactRelPath(sha string) string {
	return filepath.Join("sha256", sha[:2], sha+".ndpack")
}

func (a *App) artifactPath(sha string) string {
	return filepath.Join(a.artifactsRoot(), artifactRelPath(sha))
}

func uploadLock(id string) *sync.Mutex {
	m, _ := uploadLocks.LoadOrStore(id, &sync.Mutex{})
	return m.(*sync.Mutex)
}

func validSHA256(s string) string {
	s = strings.ToLower(strings.TrimSpace(s))
	if !reSHA256Hex.MatchString(s) {
		return ""
	}
	return s
}

/* ---------------- data model ---------------- */

type UploadSession struct {
	ID             string `json:"uploadId"`
	User           string `json:"-"`
	TokenID        string `json:"-"`
	AppID          string `json:"appId,omitempty"`
	FileName       string `json:"fileName,omitempty"`
	TotalSize      int64  `json:"sizeBytes"`
	ChunkSize      int64  `json:"chunkSize"`
	TotalChunks    int    `json:"totalChunks"`
	SHA256         string `json:"sha256"`
	BundleID       string `json:"bundleId,omitempty"`
	Status         string `json:"status"`
	ReceivedChunks int    `json:"receivedChunks"`
	ReceivedBytes  int64  `json:"receivedBytes"`
	Dedupe         bool   `json:"deduplicated,omitempty"`
	ArtifactSHA    string `json:"artifactId,omitempty"`
	ErrorCode      string `json:"errorCode,omitempty"`
	ErrorMessage   string `json:"errorMessage,omitempty"`
	CreatedAt      string `json:"createdAt"`
	UpdatedAt      string `json:"updatedAt"`
	ExpiresAt      string `json:"expiresAt"`
	CompletedAt    string `json:"completedAt,omitempty"`
}

type UploadChunkInfo struct {
	Index  int    `json:"index"`
	Size   int64  `json:"size"`
	SHA256 string `json:"sha256"`
}

type ArtifactRecord struct {
	SHA256         string `json:"sha256"`
	ArtifactID     string `json:"artifactId"`
	BundleID       string `json:"bundleId"`
	AppName        string `json:"appName,omitempty"`
	Stack          string `json:"stack,omitempty"`
	SizeBytes      int64  `json:"sizeBytes"`
	ArtifactCount  int    `json:"artifactCount,omitempty"`
	MigrationCount int    `json:"migrationCount,omitempty"`
	CreatedAt      string `json:"createdAt"`
	LastUsedAt     string `json:"lastUsedAt"`
	LastAppID      string `json:"lastAppId,omitempty"`
	LastVersion    int    `json:"lastVersion,omitempty"`
	DedupeHits     int64  `json:"dedupeHits"`
}

const uploadCols = `id,user,token_id,app_id,file_name,total_size,chunk_size,total_chunks,sha256,bundle_id,status,received_chunks,received_bytes,dedupe,artifact_sha256,error_code,error_message,created_at,updated_at,expires_at,completed_at`

func scanUpload(row interface{ Scan(...any) error }) (*UploadSession, error) {
	var u UploadSession
	var dedupe int
	err := row.Scan(&u.ID, &u.User, &u.TokenID, &u.AppID, &u.FileName, &u.TotalSize, &u.ChunkSize, &u.TotalChunks,
		&u.SHA256, &u.BundleID, &u.Status, &u.ReceivedChunks, &u.ReceivedBytes, &dedupe, &u.ArtifactSHA,
		&u.ErrorCode, &u.ErrorMessage, &u.CreatedAt, &u.UpdatedAt, &u.ExpiresAt, &u.CompletedAt)
	if err != nil {
		return nil, err
	}
	u.Dedupe = dedupe != 0
	return &u, nil
}

func (a *App) getUpload(ctx context.Context, id string) (*UploadSession, error) {
	db := a.currentDB()
	if db == nil {
		return nil, errDBNotReady
	}
	u, err := scanUpload(queryRowContext(ctx, db, `SELECT `+uploadCols+` FROM nd_uploads WHERE id=?`, id))
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil
	}
	return u, err
}

func (a *App) insertUpload(ctx context.Context, u *UploadSession) error {
	db := a.currentDB()
	_, err := db.ExecContext(ctx, `INSERT INTO nd_uploads(id,user,token_id,app_id,file_name,total_size,chunk_size,total_chunks,sha256,bundle_id,status,received_chunks,received_bytes,dedupe,artifact_sha256,error_code,error_message,created_at,updated_at,expires_at,completed_at)
VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
		u.ID, canonicalUser(u.User), u.TokenID, u.AppID, u.FileName, u.TotalSize, u.ChunkSize, u.TotalChunks, u.SHA256, u.BundleID,
		u.Status, u.ReceivedChunks, u.ReceivedBytes, boolInt(u.Dedupe), u.ArtifactSHA, u.ErrorCode, u.ErrorMessage,
		u.CreatedAt, u.UpdatedAt, u.ExpiresAt, u.CompletedAt)
	return err
}

const artifactCols = `sha256,bundle_id,app_name,stack,size_bytes,artifact_count,migration_count,created_at,last_used_at,last_app_id,last_version,dedupe_hits`

func scanArtifact(row interface{ Scan(...any) error }) (*ArtifactRecord, error) {
	var r ArtifactRecord
	err := row.Scan(&r.SHA256, &r.BundleID, &r.AppName, &r.Stack, &r.SizeBytes, &r.ArtifactCount, &r.MigrationCount,
		&r.CreatedAt, &r.LastUsedAt, &r.LastAppID, &r.LastVersion, &r.DedupeHits)
	if err != nil {
		return nil, err
	}
	r.ArtifactID = r.SHA256
	return &r, nil
}

func (a *App) getArtifact(ctx context.Context, sha string) (*ArtifactRecord, error) {
	db := a.currentDB()
	if db == nil {
		return nil, errDBNotReady
	}
	r, err := scanArtifact(queryRowContext(ctx, db, `SELECT `+artifactCols+` FROM nd_artifacts WHERE sha256=?`, sha))
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil
	}
	return r, err
}

// artifactAvailable returns the artifact record only when its blob exists on disk.
func (a *App) artifactAvailable(ctx context.Context, sha string) *ArtifactRecord {
	r, err := a.getArtifact(ctx, sha)
	if err != nil || r == nil {
		return nil
	}
	st, serr := os.Stat(a.artifactPath(r.SHA256))
	if serr != nil || !st.Mode().IsRegular() || st.Size() != r.SizeBytes {
		return nil
	}
	return r
}

func (a *App) uploadStorageUsed(ctx context.Context) int64 {
	db := a.currentDB()
	if db == nil {
		return 0
	}
	var artifacts int64
	_ = queryRowContext(ctx, db, `SELECT COALESCE(SUM(size_bytes),0) FROM nd_artifacts`).Scan(&artifacts)
	var pending int64
	_ = queryRowContext(ctx, db, `SELECT COALESCE(SUM(received_bytes),0) FROM nd_uploads WHERE status='open'`).Scan(&pending)
	return artifacts + pending
}

func (a *App) quotaError(ctx context.Context, extra int64) *apiError {
	quota := artifactQuotaBytes()
	used := a.uploadStorageUsed(ctx)
	if used+extra > quota {
		return newAPIError(413, "ND_E_QUOTA", "产物仓库磁盘配额不足", map[string]any{
			"scope": "artifacts", "quotaMb": quota >> 20, "usedBytes": used, "requestedBytes": extra,
			"hint": "可运行清理或配置更大的 NEBULA_DEPLOY_ARTIFACT_QUOTA_MB",
		})
	}
	return nil
}

func (a *App) diskSpaceError(path string, need int64) *apiError {
	free, ok := diskFreeBytes(path)
	if !ok {
		return nil
	}
	const reserve = 32 << 20
	if free < need+reserve {
		return newAPIError(413, "ND_E_QUOTA", "服务器磁盘剩余空间不足", map[string]any{
			"scope": "disk", "freeBytes": free, "requiredBytes": need + reserve,
		})
	}
	return nil
}

/* ---------------- agent routes ---------------- */

func (a *App) registerUploadAgent(mux *http.ServeMux) {
	mux.HandleFunc("POST /agent/uploads/init", a.agentHandlerWith(a.handleUploadInit))
	mux.HandleFunc("PUT /agent/uploads/{uploadId}/chunks/{index}", a.agentHandlerWith(a.handleUploadPutChunk))
	mux.HandleFunc("POST /agent/uploads/{uploadId}/chunks/{index}", a.agentHandlerWith(a.handleUploadPutChunk))
	mux.HandleFunc("GET /agent/uploads/{uploadId}", a.agentHandlerWith(a.handleUploadStatus))
	mux.HandleFunc("POST /agent/uploads/{uploadId}/complete", a.agentHandlerWith(a.handleUploadComplete))
	mux.HandleFunc("POST /agent/uploads/{uploadId}/abort", a.agentHandlerWith(a.handleUploadAbort))
	mux.HandleFunc("GET /agent/artifacts/{sha256}", a.agentHandlerWith(a.handleArtifactQuery))
}

func (a *App) registerUploadConsole(mux *http.ServeMux) {
	mux.HandleFunc("GET /console/artifacts", a.handleConsoleArtifacts)
	mux.HandleFunc("GET /console/uploads", a.handleConsoleUploads)
	mux.HandleFunc("POST /console/uploads/cleanup", a.handleConsoleUploadCleanup)
}

// requireUploadAccess enforces ownership + token app scope on an upload session.
func (a *App) requireUploadAccess(ac *AgentContext, u *UploadSession) *apiError {
	if u == nil {
		return newAPIError(404, "ND_E_UPLOAD_NOT_FOUND", "上传会话不存在或已清理", nil)
	}
	if u.User != ac.User {
		return newAPIError(403, "ND_E_TOKEN_SCOPE", "令牌无权访问该上传会话", nil)
	}
	if u.AppID != "" && !a.tokenAllowsApp(ac.Token, u.AppID) {
		return newAPIError(403, "ND_E_TOKEN_SCOPE", "令牌作用域不包含该上传所属应用", map[string]any{"appId": u.AppID})
	}
	return nil
}

func (a *App) handleUploadInit(w http.ResponseWriter, r *http.Request, ac *AgentContext) {
	if apiErr := a.requireTier(ac, tierDeployer); apiErr != nil {
		writeAPIError(w, apiErr)
		return
	}
	if !a.requireUploadSchema(w, r) {
		return
	}
	var body struct {
		AppID       string `json:"appId"`
		FileName    string `json:"fileName"`
		Size        int64  `json:"size"`
		SHA256      string `json:"sha256"`
		ChunkSize   int64  `json:"chunkSize"`
		BundleID    string `json:"bundleId"`
		ForceUpload bool   `json:"forceUpload"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeDecodeErr(w, err)
		return
	}
	sha := validSHA256(body.SHA256)
	if sha == "" {
		writeAPIError(w, newAPIError(400, "ND_E_VALIDATION", "sha256 必须为 64 位十六进制字符串", map[string]any{"field": "sha256"}))
		return
	}
	if body.Size <= 0 {
		writeAPIError(w, newAPIError(400, "ND_E_VALIDATION", "size 必须大于 0", map[string]any{"field": "size"}))
		return
	}
	if limit := maxUploadBytes(); body.Size > limit {
		writeAPIError(w, newAPIError(413, "ND_E_TOO_LARGE", "上传包超过大小上限（"+strconv.FormatInt(limit>>20, 10)+"MB）", map[string]any{
			"limitBytes": limit, "requestedBytes": body.Size,
		}))
		return
	}
	if body.AppID != "" {
		if _, apiErr := a.requireAppAccess(r, ac, body.AppID); apiErr != nil {
			writeAPIError(w, apiErr)
			return
		}
	}
	chunkSize := body.ChunkSize
	if chunkSize == 0 {
		chunkSize = uploadDefaultChunkSize
	}
	if chunkSize < uploadMinChunkSize || chunkSize > uploadMaxChunkSize {
		writeAPIError(w, newAPIError(400, "ND_E_VALIDATION", "chunkSize 必须在 64KB 到 16MB 之间", map[string]any{"field": "chunkSize", "min": uploadMinChunkSize, "max": uploadMaxChunkSize}))
		return
	}
	totalChunks := int((body.Size + chunkSize - 1) / chunkSize)
	if totalChunks <= 0 || totalChunks > uploadMaxChunks {
		writeAPIError(w, newAPIError(400, "ND_E_VALIDATION", "总分块数过多（上限 "+strconv.Itoa(uploadMaxChunks)+"），请增大 chunkSize", map[string]any{"field": "chunkSize", "totalChunks": totalChunks, "maxChunks": uploadMaxChunks}))
		return
	}
	ctx := r.Context()
	now := time.Now().UTC()

	// 1) Dedupe: same content hash already stored -> client can skip upload.
	if !body.ForceUpload {
		if art := a.artifactAvailable(ctx, sha); art != nil {
			_, _ = a.currentDB().ExecContext(ctx, `UPDATE nd_artifacts SET last_used_at=?, dedupe_hits=dedupe_hits+1 WHERE sha256=?`, nowISO(), sha)
			art.DedupeHits++
			art.LastUsedAt = nowISO()
			writeJSON(w, 200, map[string]any{
				"ok": true, "alreadyExists": true, "dedupe": true, "uploadId": "", "sha256": sha,
				"artifactId": sha, "bundleId": art.BundleID, "sizeBytes": art.SizeBytes,
				"chunkSize": 0, "totalChunks": 0, "artifact": art,
				"message": "相同内容哈希的产物已存在，可直接使用 artifactId 发布（跳过上传）",
			})
			return
		}
		// 2) Resume: reuse an open, non-expired session for the same content.
		var existing *UploadSession
		row := queryRowContext(ctx, a.currentDB(), `SELECT `+uploadCols+` FROM nd_uploads WHERE user=? AND sha256=? AND total_size=? AND app_id=? AND status='open' AND expires_at>? ORDER BY created_at DESC LIMIT 1`, ac.User, sha, body.Size, body.AppID, now.Format("2006-01-02T15:04:05.000Z"))
		if u, err := scanUpload(row); err == nil && u != nil {
			existing = u
		}
		if existing != nil {
			writeJSON(w, 200, map[string]any{
				"ok": true, "uploadId": existing.ID, "chunkSize": existing.ChunkSize, "totalChunks": existing.TotalChunks,
				"resumed": true, "alreadyExists": false, "sha256": existing.SHA256, "sizeBytes": existing.TotalSize,
				"receivedChunks": existing.ReceivedChunks, "receivedBytes": existing.ReceivedBytes, "expiresAt": existing.ExpiresAt,
				"uploadUrl": "/api/plugins/nebula-deploy/api/agent/uploads/" + existing.ID,
			})
			return
		}
	}

	// 3) Quota + free-space checks.
	if apiErr := a.quotaError(ctx, body.Size); apiErr != nil {
		writeAPIError(w, apiErr)
		return
	}
	if err := os.MkdirAll(a.artifactsRoot(), 0o755); err != nil {
		writeAPIError(w, newAPIError(500, "ND_E_INTERNAL", "创建产物仓库目录失败", nil))
		return
	}
	if apiErr := a.diskSpaceError(a.artifactsRoot(), body.Size*2); apiErr != nil {
		writeAPIError(w, apiErr)
		return
	}

	id := newID("upl")
	nowS := now.Format("2006-01-02T15:04:05.000Z")
	u := &UploadSession{
		ID: id, User: ac.User, TokenID: ac.Token.ID, AppID: body.AppID, FileName: sanitizeFileName(body.FileName),
		TotalSize: body.Size, ChunkSize: chunkSize, TotalChunks: totalChunks, SHA256: sha, BundleID: body.BundleID,
		Status: "open", CreatedAt: nowS, UpdatedAt: nowS, ExpiresAt: now.Add(uploadTTL()).Format("2006-01-02T15:04:05.000Z"),
	}
	if err := a.insertUpload(ctx, u); err != nil {
		writeAPIError(w, newAPIError(500, "ND_E_INTERNAL", "创建上传会话失败", nil))
		return
	}
	if err := os.MkdirAll(a.uploadDir(id), 0o700); err != nil {
		_, _ = a.currentDB().ExecContext(ctx, `DELETE FROM nd_uploads WHERE id=?`, id)
		writeAPIError(w, newAPIError(500, "ND_E_INTERNAL", "创建上传临时目录失败", nil))
		return
	}
	writeJSON(w, 201, map[string]any{
		"ok": true, "uploadId": id, "chunkSize": chunkSize, "totalChunks": totalChunks, "sizeBytes": body.Size,
		"sha256": sha, "expiresAt": u.ExpiresAt, "status": "open", "alreadyExists": false, "resumed": false,
		"uploadUrl": "/api/plugins/nebula-deploy/api/agent/uploads/" + id,
		"chunksUrl": "/api/plugins/nebula-deploy/api/agent/uploads/" + id + "/chunks/{index}",
	})
}

func sanitizeFileName(s string) string {
	s = filepath.Base(strings.TrimSpace(strings.ReplaceAll(s, "\\", "/")))
	if s == "." || s == "/" || s == "" {
		return "package.ndpack"
	}
	if len(s) > 128 {
		s = s[:128]
	}
	return s
}

func expectedChunkSize(u *UploadSession, idx int) int64 {
	if idx == u.TotalChunks-1 {
		last := u.TotalSize - u.ChunkSize*int64(u.TotalChunks-1)
		return last
	}
	return u.ChunkSize
}

// expireUpload lazily marks an open session expired and cleans its chunks.
func (a *App) expireUploadIfNeeded(ctx context.Context, u *UploadSession) bool {
	if u == nil || u.Status != "open" {
		return false
	}
	exp, ok := parseISO(u.ExpiresAt)
	if !ok || !time.Now().UTC().After(exp) {
		return false
	}
	lock := uploadLock(u.ID)
	lock.Lock()
	defer lock.Unlock()
	fresh, _ := a.getUpload(ctx, u.ID)
	if fresh == nil || fresh.Status != "open" {
		return fresh != nil && fresh.Status == "expired"
	}
	db := a.currentDB()
	_, _ = db.ExecContext(ctx, `UPDATE nd_uploads SET status='expired', updated_at=?, error_code=?, error_message='' WHERE id=?`, nowISO(), "ND_E_UPLOAD_EXPIRED", fresh.ID)
	_, _ = db.ExecContext(ctx, `DELETE FROM nd_upload_chunks WHERE upload_id=?`, fresh.ID)
	_ = os.RemoveAll(a.uploadDir(fresh.ID))
	u.Status = "expired"
	u.ErrorCode = "ND_E_UPLOAD_EXPIRED"
	return true
}

func (a *App) handleUploadPutChunk(w http.ResponseWriter, r *http.Request, ac *AgentContext) {
	if apiErr := a.requireTier(ac, tierDeployer); apiErr != nil {
		writeAPIError(w, apiErr)
		return
	}
	if !a.requireUploadSchema(w, r) {
		return
	}
	ctx := r.Context()
	id := r.PathValue("uploadId")
	u, err := a.getUpload(ctx, id)
	if err != nil {
		writeAPIError(w, newAPIError(500, "ND_E_INTERNAL", "查询上传会话失败", nil))
		return
	}
	if apiErr := a.requireUploadAccess(ac, u); apiErr != nil {
		writeAPIError(w, apiErr)
		return
	}
	if a.expireUploadIfNeeded(ctx, u) {
		writeAPIError(w, newAPIError(410, "ND_E_UPLOAD_EXPIRED", "上传会话已过期，请重新 init", map[string]any{"uploadId": id, "expiresAt": u.ExpiresAt}))
		return
	}
	switch u.Status {
	case "open":
	case "aborted":
		writeAPIError(w, newAPIError(409, "ND_E_UPLOAD_ABORTED", "上传会话已中止", map[string]any{"uploadId": id}))
		return
	case "expired":
		writeAPIError(w, newAPIError(410, "ND_E_UPLOAD_EXPIRED", "上传会话已过期，请重新 init", map[string]any{"uploadId": id, "expiresAt": u.ExpiresAt}))
		return
	case "completed":
		writeAPIError(w, newAPIError(409, "ND_E_UPLOAD_STATUS", "上传会话已完成，不能继续写入分块", map[string]any{"uploadId": id, "status": u.Status}))
		return
	default:
		writeAPIError(w, newAPIError(409, "ND_E_UPLOAD_STATUS", "上传会话状态不允许写入分块："+u.Status, map[string]any{"uploadId": id, "status": u.Status, "errorCode": u.ErrorCode}))
		return
	}
	idx, perr := strconv.Atoi(r.PathValue("index"))
	if perr != nil || idx < 0 || idx >= u.TotalChunks {
		writeAPIError(w, newAPIError(400, "ND_E_VALIDATION", "分块序号非法", map[string]any{"field": "index", "index": r.PathValue("index"), "totalChunks": u.TotalChunks}))
		return
	}
	expected := expectedChunkSize(u, idx)
	if expected <= 0 {
		writeAPIError(w, newAPIError(400, "ND_E_VALIDATION", "分块大小异常", map[string]any{"index": idx, "expected": expected}))
		return
	}
	declaredHash := strings.ToLower(strings.TrimSpace(r.Header.Get("X-Chunk-Sha256")))
	if declaredHash == "" {
		declaredHash = strings.ToLower(strings.TrimSpace(r.URL.Query().Get("sha256")))
	}
	if declaredHash != "" && !reSHA256Hex.MatchString(declaredHash) {
		writeAPIError(w, newAPIError(400, "ND_E_VALIDATION", "X-Chunk-Sha256 必须为 64 位十六进制字符串", map[string]any{"field": "X-Chunk-Sha256"}))
		return
	}

	dir := a.uploadDir(u.ID)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		writeAPIError(w, newAPIError(500, "ND_E_INTERNAL", "创建分块目录失败", nil))
		return
	}
	tmpPath := filepath.Join(dir, fmt.Sprintf(".chunk-%d-%s.tmp", idx, randomHex(8)))
	out, err := os.OpenFile(tmpPath, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o600)
	if err != nil {
		writeAPIError(w, newAPIError(500, "ND_E_INTERNAL", "保存分块失败", nil))
		return
	}
	h := sha256.New()
	// Stream the chunk straight to disk (bounded by expected+1); never buffer the body in memory.
	n, copyErr := io.Copy(io.MultiWriter(out, h), io.LimitReader(r.Body, expected+1))
	closeErr := out.Close()
	if copyErr != nil {
		_ = os.Remove(tmpPath)
		if isDiskFullErr(copyErr) {
			writeAPIError(w, newAPIError(413, "ND_E_QUOTA", "服务器磁盘空间不足，写入分块失败", nil))
			return
		}
		writeAPIError(w, newAPIError(400, "ND_E_BAD_REQUEST", "读取分块请求体失败（连接可能中断，可直接重试该分块）", map[string]any{"index": idx}))
		return
	}
	if closeErr != nil {
		_ = os.Remove(tmpPath)
		if isDiskFullErr(closeErr) {
			writeAPIError(w, newAPIError(413, "ND_E_QUOTA", "服务器磁盘空间不足，写入分块失败", nil))
			return
		}
		writeAPIError(w, newAPIError(500, "ND_E_INTERNAL", "写入分块失败", nil))
		return
	}
	if n > expected {
		_ = os.Remove(tmpPath)
		writeAPIError(w, newAPIError(413, "ND_E_TOO_LARGE", "分块大小超过预期", map[string]any{"index": idx, "expected": expected, "limit": "chunk"}))
		return
	}
	if n != expected {
		_ = os.Remove(tmpPath)
		writeAPIError(w, newAPIError(400, "ND_E_UPLOAD_CHUNK_SIZE", "分块大小与预期不符", map[string]any{"index": idx, "expected": expected, "actual": n}))
		return
	}
	sum := hex.EncodeToString(h.Sum(nil))
	if declaredHash != "" && declaredHash != sum {
		_ = os.Remove(tmpPath)
		writeAPIError(w, newAPIError(422, "ND_E_UPLOAD_CHUNK_HASH", "分块哈希与声明不符", map[string]any{"index": idx, "declared": declaredHash, "actual": sum}))
		return
	}

	lock := uploadLock(u.ID)
	lock.Lock()
	defer lock.Unlock()
	// Re-check status under the per-upload lock.
	fresh, ferr := a.getUpload(ctx, u.ID)
	if ferr != nil || fresh == nil {
		_ = os.Remove(tmpPath)
		writeAPIError(w, newAPIError(404, "ND_E_UPLOAD_NOT_FOUND", "上传会话不存在或已清理", nil))
		return
	}
	if fresh.Status != "open" {
		_ = os.Remove(tmpPath)
		if fresh.Status == "aborted" {
			writeAPIError(w, newAPIError(409, "ND_E_UPLOAD_ABORTED", "上传会话已中止", map[string]any{"uploadId": id}))
		} else if fresh.Status == "expired" {
			writeAPIError(w, newAPIError(410, "ND_E_UPLOAD_EXPIRED", "上传会话已过期，请重新 init", map[string]any{"uploadId": id, "expiresAt": fresh.ExpiresAt}))
		} else {
			writeAPIError(w, newAPIError(409, "ND_E_UPLOAD_STATUS", "上传会话状态不允许写入分块："+fresh.Status, map[string]any{"uploadId": id, "status": fresh.Status}))
		}
		return
	}
	db := a.currentDB()
	var prevSize int64
	var prevSHA string
	prevErr := queryRowContext(ctx, db, `SELECT size,sha256 FROM nd_upload_chunks WHERE upload_id=? AND idx=?`, u.ID, idx).Scan(&prevSize, &prevSHA)
	if prevErr == nil {
		_ = os.Remove(tmpPath)
		if prevSHA != sum {
			writeAPIError(w, newAPIError(409, "ND_E_UPLOAD_CHUNK_CONFLICT", "该分块已存在且内容不同，不能覆盖", map[string]any{"index": idx, "existingSha256": prevSHA, "newSha256": sum}))
			return
		}
		// Idempotent duplicate PUT: return current progress.
		writeJSON(w, 200, uploadChunkResponse(fresh, idx, prevSize, prevSHA, true))
		return
	}
	// Defense-in-depth quota check while receiving bytes.
	if apiErr := a.quotaErrorForUpload(ctx, fresh, n); apiErr != nil {
		_ = os.Remove(tmpPath)
		writeAPIError(w, apiErr)
		return
	}
	finalChunk := filepath.Join(dir, fmt.Sprintf("%d.part", idx))
	if err := os.Rename(tmpPath, finalChunk); err != nil {
		_ = os.Remove(tmpPath)
		writeAPIError(w, newAPIError(500, "ND_E_INTERNAL", "保存分块失败", nil))
		return
	}
	nowS := nowISO()
	if _, err := db.ExecContext(ctx, `INSERT INTO nd_upload_chunks(upload_id,idx,size,sha256,created_at) VALUES(?,?,?,?,?)`, u.ID, idx, n, sum, nowS); err != nil {
		if isUniqueErr(err) {
			// Concurrent duplicate: compare with the winner.
			var ws int64
			var wsha string
			_ = queryRowContext(ctx, db, `SELECT size,sha256 FROM nd_upload_chunks WHERE upload_id=? AND idx=?`, u.ID, idx).Scan(&ws, &wsha)
			_ = os.Remove(tmpPath)
			_ = os.Remove(finalChunk)
			if wsha == sum {
				writeJSON(w, 200, uploadChunkResponse(fresh, idx, ws, wsha, true))
				return
			}
			writeAPIError(w, newAPIError(409, "ND_E_UPLOAD_CHUNK_CONFLICT", "该分块已存在且内容不同，不能覆盖", map[string]any{"index": idx}))
			return
		}
		_ = os.Remove(finalChunk)
		writeAPIError(w, newAPIError(500, "ND_E_INTERNAL", "记录分块失败", nil))
		return
	}
	var cnt int
	var bytes int64
	_ = queryRowContext(ctx, db, `SELECT COUNT(1), COALESCE(SUM(size),0) FROM nd_upload_chunks WHERE upload_id=?`, u.ID).Scan(&cnt, &bytes)
	_, _ = db.ExecContext(ctx, `UPDATE nd_uploads SET received_chunks=?, received_bytes=?, updated_at=? WHERE id=?`, cnt, bytes, nowS, u.ID)
	fresh.ReceivedChunks = cnt
	fresh.ReceivedBytes = bytes
	fresh.UpdatedAt = nowS
	writeJSON(w, 200, uploadChunkResponse(fresh, idx, n, sum, false))
}

// quotaErrorForUpload checks quota counting this upload's current received bytes
// once (not double counted by uploadStorageUsed) plus the new chunk.
func (a *App) quotaErrorForUpload(ctx context.Context, u *UploadSession, chunkLen int64) *apiError {
	quota := artifactQuotaBytes()
	db := a.currentDB()
	var artifacts int64
	_ = queryRowContext(ctx, db, `SELECT COALESCE(SUM(size_bytes),0) FROM nd_artifacts`).Scan(&artifacts)
	var otherPending int64
	_ = queryRowContext(ctx, db, `SELECT COALESCE(SUM(received_bytes),0) FROM nd_uploads WHERE status='open' AND id<>?`, u.ID).Scan(&otherPending)
	used := artifacts + otherPending + u.ReceivedBytes + chunkLen
	if used > quota {
		return newAPIError(413, "ND_E_QUOTA", "产物仓库磁盘配额不足", map[string]any{
			"scope": "artifacts", "quotaMb": quota >> 20, "usedBytes": used,
		})
	}
	return nil
}

func uploadChunkResponse(u *UploadSession, idx int, size int64, sum string, deduplicated bool) map[string]any {
	return map[string]any{
		"ok": true, "uploadId": u.ID, "index": idx, "size": size, "sha256": sum,
		"receivedChunks": u.ReceivedChunks, "totalChunks": u.TotalChunks,
		"receivedBytes": u.ReceivedBytes, "totalSize": u.TotalSize, "deduplicated": deduplicated,
	}
}

func (a *App) uploadChunkList(ctx context.Context, uploadID string) ([]UploadChunkInfo, error) {
	db := a.currentDB()
	rows, err := db.QueryContext(ctx, `SELECT idx,size,sha256 FROM nd_upload_chunks WHERE upload_id=? ORDER BY idx`, uploadID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []UploadChunkInfo{}
	for rows.Next() {
		var c UploadChunkInfo
		if err := rows.Scan(&c.Index, &c.Size, &c.SHA256); err != nil {
			return nil, err
		}
		out = append(out, c)
	}
	return out, rows.Err()
}

func chunkMissing(total int, have []UploadChunkInfo) []int {
	seen := make([]bool, total)
	for _, c := range have {
		if c.Index >= 0 && c.Index < total {
			seen[c.Index] = true
		}
	}
	missing := []int{}
	for i := 0; i < total; i++ {
		if !seen[i] {
			missing = append(missing, i)
		}
	}
	return missing
}

func (a *App) handleUploadStatus(w http.ResponseWriter, r *http.Request, ac *AgentContext) {
	if !a.requireUploadSchema(w, r) {
		return
	}
	ctx := r.Context()
	id := r.PathValue("uploadId")
	u, err := a.getUpload(ctx, id)
	if err != nil {
		writeAPIError(w, newAPIError(500, "ND_E_INTERNAL", "查询上传会话失败", nil))
		return
	}
	if apiErr := a.requireUploadAccess(ac, u); apiErr != nil {
		writeAPIError(w, apiErr)
		return
	}
	if a.expireUploadIfNeeded(ctx, u) || u.Status == "expired" {
		writeAPIError(w, newAPIError(410, "ND_E_UPLOAD_EXPIRED", "上传会话已过期，请重新 init", map[string]any{"uploadId": id, "expiresAt": u.ExpiresAt}))
		return
	}
	chunks := []UploadChunkInfo{}
	if u.Status == "open" {
		chunks, _ = a.uploadChunkList(ctx, id)
	}
	resp := map[string]any{
		"ok": true, "uploadId": u.ID, "status": u.Status, "appId": u.AppID, "fileName": u.FileName,
		"sizeBytes": u.TotalSize, "chunkSize": u.ChunkSize, "totalChunks": u.TotalChunks,
		"receivedChunks": u.ReceivedChunks, "receivedBytes": u.ReceivedBytes,
		"sha256": u.SHA256, "bundleId": u.BundleID, "createdAt": u.CreatedAt, "updatedAt": u.UpdatedAt,
		"expiresAt": u.ExpiresAt, "deduplicated": u.Dedupe, "artifactId": u.ArtifactSHA,
		"errorCode": u.ErrorCode, "errorMessage": u.ErrorMessage,
	}
	if u.Status == "open" {
		resp["missing"] = chunkMissing(u.TotalChunks, chunks)
		resp["received"] = chunks
	}
	if u.CompletedAt != "" {
		resp["completedAt"] = u.CompletedAt
	}
	writeJSON(w, 200, resp)
}

func (a *App) handleUploadAbort(w http.ResponseWriter, r *http.Request, ac *AgentContext) {
	if apiErr := a.requireTier(ac, tierDeployer); apiErr != nil {
		writeAPIError(w, apiErr)
		return
	}
	if !a.requireUploadSchema(w, r) {
		return
	}
	ctx := r.Context()
	id := r.PathValue("uploadId")
	u, err := a.getUpload(ctx, id)
	if err != nil {
		writeAPIError(w, newAPIError(500, "ND_E_INTERNAL", "查询上传会话失败", nil))
		return
	}
	if apiErr := a.requireUploadAccess(ac, u); apiErr != nil {
		writeAPIError(w, apiErr)
		return
	}
	if a.expireUploadIfNeeded(ctx, u) || u.Status == "expired" {
		writeAPIError(w, newAPIError(410, "ND_E_UPLOAD_EXPIRED", "上传会话已过期", map[string]any{"uploadId": id}))
		return
	}
	lock := uploadLock(id)
	lock.Lock()
	defer lock.Unlock()
	fresh, ferr := a.getUpload(ctx, id)
	if ferr != nil || fresh == nil {
		writeAPIError(w, newAPIError(404, "ND_E_UPLOAD_NOT_FOUND", "上传会话不存在或已清理", nil))
		return
	}
	if fresh.Status == "aborted" {
		writeJSON(w, 200, map[string]any{"ok": true, "uploadId": id, "status": "aborted", "alreadyAborted": true})
		return
	}
	if fresh.Status == "completed" {
		writeAPIError(w, newAPIError(409, "ND_E_UPLOAD_STATUS", "上传会话已完成，不能中止", map[string]any{"uploadId": id, "status": fresh.Status, "artifactId": fresh.ArtifactSHA}))
		return
	}
	db := a.currentDB()
	_, _ = db.ExecContext(ctx, `UPDATE nd_uploads SET status='aborted', updated_at=?, error_code='ND_E_UPLOAD_ABORTED', error_message='客户端中止上传' WHERE id=?`, nowISO(), id)
	_, _ = db.ExecContext(ctx, `DELETE FROM nd_upload_chunks WHERE upload_id=?`, id)
	_ = os.RemoveAll(a.uploadDir(id))
	a.audit(ctx, "agent", ac.Token.ID, fresh.AppID, "upload_abort", RiskAuto, true, "中止分段上传 "+id, map[string]any{"uploadId": id, "sizeBytes": fresh.TotalSize})
	writeJSON(w, 200, map[string]any{"ok": true, "uploadId": id, "status": "aborted"})
}

func (a *App) handleUploadComplete(w http.ResponseWriter, r *http.Request, ac *AgentContext) {
	if apiErr := a.requireTier(ac, tierDeployer); apiErr != nil {
		writeAPIError(w, apiErr)
		return
	}
	if !a.requireUploadSchema(w, r) {
		return
	}
	ctx := r.Context()
	id := r.PathValue("uploadId")
	u, err := a.getUpload(ctx, id)
	if err != nil {
		writeAPIError(w, newAPIError(500, "ND_E_INTERNAL", "查询上传会话失败", nil))
		return
	}
	if apiErr := a.requireUploadAccess(ac, u); apiErr != nil {
		writeAPIError(w, apiErr)
		return
	}
	if a.expireUploadIfNeeded(ctx, u) {
		writeAPIError(w, newAPIError(410, "ND_E_UPLOAD_EXPIRED", "上传会话已过期，请重新 init", map[string]any{"uploadId": id}))
		return
	}
	lock := uploadLock(id)
	lock.Lock()
	defer lock.Unlock()
	fresh, ferr := a.getUpload(ctx, id)
	if ferr != nil || fresh == nil {
		writeAPIError(w, newAPIError(404, "ND_E_UPLOAD_NOT_FOUND", "上传会话不存在或已清理", nil))
		return
	}
	switch fresh.Status {
	case "completed":
		// Idempotent repeat complete returns the stored result.
		resp := uploadCompleteResponse(fresh, nil, true, true, 0)
		resp["idempotent"] = true
		writeJSON(w, 200, resp)
		return
	case "aborted":
		writeAPIError(w, newAPIError(409, "ND_E_UPLOAD_ABORTED", "上传会话已中止", map[string]any{"uploadId": id}))
		return
	case "expired":
		writeAPIError(w, newAPIError(410, "ND_E_UPLOAD_EXPIRED", "上传会话已过期，请重新 init", map[string]any{"uploadId": id}))
		return
	case "failed":
		code := fresh.ErrorCode
		if code == "" {
			code = "ND_E_UPLOAD_STATUS"
		}
		writeAPIError(w, newAPIError(409, "ND_E_UPLOAD_STATUS", "上传会话已失败："+fresh.ErrorMessage, map[string]any{"uploadId": id, "status": "failed", "errorCode": code}))
		return
	case "open":
	default:
		writeAPIError(w, newAPIError(409, "ND_E_UPLOAD_STATUS", "上传会话状态不允许完成："+fresh.Status, map[string]any{"uploadId": id}))
		return
	}
	chunks, cerr := a.uploadChunkList(ctx, id)
	if cerr != nil {
		writeAPIError(w, newAPIError(500, "ND_E_INTERNAL", "查询分块失败", nil))
		return
	}
	missing := chunkMissing(fresh.TotalChunks, chunks)
	if len(missing) > 0 {
		writeAPIError(w, newAPIError(409, "ND_E_UPLOAD_INCOMPLETE", "分块尚未全部上传完成", map[string]any{
			"uploadId": id, "missing": missing, "receivedChunks": len(chunks), "totalChunks": fresh.TotalChunks,
		}))
		return
	}

	// Disk quota + free-space check before merging.
	quota := artifactQuotaBytes()
	var existingArtifact *ArtifactRecord
	if art := a.artifactAvailable(ctx, fresh.SHA256); art != nil {
		existingArtifact = art
	}
	if existingArtifact == nil {
		var used int64
		_ = queryRowContext(ctx, a.currentDB(), `SELECT COALESCE(SUM(size_bytes),0) FROM nd_artifacts`).Scan(&used)
		var pendingOther int64
		_ = queryRowContext(ctx, a.currentDB(), `SELECT COALESCE(SUM(received_bytes),0) FROM nd_uploads WHERE status='open' AND id<>?`, id).Scan(&pendingOther)
		if used+pendingOther+fresh.TotalSize > quota {
			writeAPIError(w, newAPIError(413, "ND_E_QUOTA", "产物仓库磁盘配额不足", map[string]any{
				"scope": "artifacts", "quotaMb": quota >> 20, "usedBytes": used + pendingOther + fresh.TotalSize, "requestedBytes": fresh.TotalSize,
			}))
			return
		}
	}
	if err := os.MkdirAll(a.artifactsRoot(), 0o755); err != nil {
		writeAPIError(w, newAPIError(500, "ND_E_INTERNAL", "创建产物仓库目录失败", nil))
		return
	}
	if apiErr := a.diskSpaceError(a.artifactsRoot(), fresh.TotalSize*2); apiErr != nil {
		writeAPIError(w, apiErr)
		return
	}
	mergedTmp := filepath.Join(a.artifactsRoot(), fmt.Sprintf(".tmp-merge-%s-%s.ndpack", fresh.ID, randomHex(8)))
	out, err := os.OpenFile(mergedTmp, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o600)
	if err != nil {
		writeAPIError(w, newAPIError(500, "ND_E_INTERNAL", "创建合并临时文件失败", nil))
		return
	}
	cleanupMerged := true
	defer func() {
		if cleanupMerged {
			_ = os.Remove(mergedTmp)
		}
	}()
	hasher := sha256.New()
	mw := io.MultiWriter(out, hasher)
	dir := a.uploadDir(id)
	var written int64
	var mergeErr error
	buf := make([]byte, 256<<10)
	for i := 0; i < fresh.TotalChunks; i++ {
		var csize int64
		var csha string
		if qerr := queryRowContext(ctx, a.currentDB(), `SELECT size,sha256 FROM nd_upload_chunks WHERE upload_id=? AND idx=?`, id, i).Scan(&csize, &csha); qerr != nil {
			mergeErr = fmt.Errorf("缺少分块 %d", i)
			break
		}
		cp := filepath.Join(dir, fmt.Sprintf("%d.part", i))
		cf, oerr := os.Open(cp)
		if oerr != nil {
			mergeErr = fmt.Errorf("缺少分块文件 %d", i)
			break
		}
		ch := sha256.New()
		n, cerr2 := io.CopyBuffer(io.MultiWriter(mw, ch), cf, buf)
		_ = cf.Close()
		if cerr2 != nil {
			mergeErr = cerr2
			break
		}
		if n != csize || n != expectedChunkSize(fresh, i) {
			mergeErr = fmt.Errorf("分块 %d 大小异常", i)
			break
		}
		if hex.EncodeToString(ch.Sum(nil)) != csha {
			mergeErr = fmt.Errorf("分块 %d 内容与记录哈希不符", i)
			break
		}
		written += n
	}
	closeErr := out.Close()
	if mergeErr == nil && closeErr != nil {
		mergeErr = closeErr
	}
	if mergeErr != nil {
		if isDiskFullErr(mergeErr) {
			writeAPIError(w, newAPIError(413, "ND_E_QUOTA", "服务器磁盘空间不足，合并分块失败", nil))
			return
		}
		if written != fresh.TotalSize && closeErr == nil {
			// Missing/corrupt chunk on disk: mark upload failed and clean staging.
			a.failUpload(ctx, fresh, "ND_E_UPLOAD_CORRUPT", "合并分块失败："+mergeErr.Error())
			writeAPIError(w, newAPIError(422, "ND_E_UPLOAD_CORRUPT", "合并分块失败："+mergeErr.Error(), map[string]any{"uploadId": id}))
			return
		}
		writeAPIError(w, newAPIError(500, "ND_E_INTERNAL", "合并分块失败", nil))
		return
	}
	if written != fresh.TotalSize {
		a.failUpload(ctx, fresh, "ND_E_UPLOAD_CORRUPT", "合并后大小与声明不符")
		writeAPIError(w, newAPIError(422, "ND_E_BUNDLE_HASH_MISMATCH", "合并后大小与声明不符", map[string]any{"expected": fresh.TotalSize, "actual": written}))
		return
	}
	actualSHA := hex.EncodeToString(hasher.Sum(nil))
	if actualSHA != fresh.SHA256 {
		_ = os.Remove(mergedTmp)
		cleanupMerged = false
		a.failUpload(ctx, fresh, "ND_E_BUNDLE_HASH_MISMATCH", "整体 sha256 校验失败")
		writeAPIError(w, newAPIError(422, "ND_E_BUNDLE_HASH_MISMATCH", "整体 sha256 校验失败：上传内容与 init 声明不一致", map[string]any{
			"scope": "artifact", "expectedSha256": fresh.SHA256, "actualSha256": actualSHA,
		}))
		return
	}

	// Extract + verify bundle (skipped when the same content hash is already verified/stored).
	var bundle *bundlefmt.Bundle
	var dedupe bool
	var storedBytes int64
	if existingArtifact != nil {
		// Already verified and stored earlier: reuse metadata, discard the merged copy.
		if existingArtifact.BundleID != "" {
			fresh.BundleID = existingArtifact.BundleID
		}
		dedupe = true
		_ = os.Remove(mergedTmp)
		cleanupMerged = false
		_, _ = a.currentDB().ExecContext(ctx, `UPDATE nd_artifacts SET last_used_at=?, dedupe_hits=dedupe_hits+1 WHERE sha256=?`, nowISO(), fresh.SHA256)
	} else {
		verifyDir := filepath.Join(a.hostPath("/var/lib/nebula/deploy/tmp"), "upload-verify-"+fresh.ID+"-"+randomHex(6))
		if err := os.MkdirAll(verifyDir, 0o700); err != nil {
			writeAPIError(w, newAPIError(500, "ND_E_INTERNAL", "创建校验目录失败", nil))
			return
		}
		bundleBytes, _, xerr := extractPackage(mergedTmp, verifyDir, maxBundleBytes())
		if xerr != nil {
			_ = os.RemoveAll(verifyDir)
			a.failUpload(ctx, fresh, xerr.Code, xerr.Message)
			writeAPIError(w, xerr)
			return
		}
		b2, perr := parseBundleJSON(bundleBytes)
		if perr != nil {
			_ = os.RemoveAll(verifyDir)
			a.failUpload(ctx, fresh, perr.Code, perr.Message)
			writeAPIError(w, perr)
			return
		}
		if verr := validateBundle(b2); verr != nil {
			_ = os.RemoveAll(verifyDir)
			a.failUpload(ctx, fresh, verr.Code, verr.Message)
			writeAPIError(w, verr)
			return
		}
		if verr := verifyExtractedFiles(b2, verifyDir); verr != nil {
			_ = os.RemoveAll(verifyDir)
			a.failUpload(ctx, fresh, verr.Code, verr.Message)
			writeAPIError(w, verr)
			return
		}
		_ = os.RemoveAll(verifyDir)
		computedBundleID := bundlefmt.ComputeBundleID(b2)
		if computedBundleID != b2.BundleID {
			a.failUpload(ctx, fresh, "ND_E_BUNDLE_HASH_MISMATCH", "bundleId 与内容不符")
			writeAPIError(w, newAPIError(422, "ND_E_BUNDLE_HASH_MISMATCH", "bundleId 与内容不符", nil))
			return
		}
		bundle = b2
		fresh.BundleID = computedBundleID

		// Commit blob into the content-addressed artifact store.
		artifactMu.Lock()
		if art := a.artifactAvailable(ctx, fresh.SHA256); art != nil {
			// Lost a race with another upload of the same content.
			dedupe = true
			fresh.BundleID = nonBlankOr(art.BundleID, fresh.BundleID)
			_ = os.Remove(mergedTmp)
			cleanupMerged = false
			_, _ = a.currentDB().ExecContext(ctx, `UPDATE nd_artifacts SET last_used_at=?, dedupe_hits=dedupe_hits+1 WHERE sha256=?`, nowISO(), fresh.SHA256)
		} else {
			finalPath := a.artifactPath(fresh.SHA256)
			if err := os.MkdirAll(filepath.Dir(finalPath), 0o755); err != nil {
				artifactMu.Unlock()
				writeAPIError(w, newAPIError(500, "ND_E_INTERNAL", "创建产物目录失败", nil))
				return
			}
			if err := os.Rename(mergedTmp, finalPath); err != nil {
				artifactMu.Unlock()
				writeAPIError(w, newAPIError(500, "ND_E_INTERNAL", "写入产物仓库失败", nil))
				return
			}
			cleanupMerged = false
			_ = os.Chmod(finalPath, 0o444)
			nowS := nowISO()
			if _, ierr := a.currentDB().ExecContext(ctx, `INSERT INTO nd_artifacts(sha256,bundle_id,app_name,stack,size_bytes,artifact_count,migration_count,created_at,last_used_at)
VALUES(?,?,?,?,?,?,?,?,?)
ON CONFLICT(sha256) DO UPDATE SET last_used_at=excluded.last_used_at, dedupe_hits=nd_artifacts.dedupe_hits+1`,
				fresh.SHA256, fresh.BundleID, b2.App.Name, b2.Stack, fresh.TotalSize, len(b2.Artifacts), len(b2.Migrations), nowS, nowS); ierr != nil {
				artifactMu.Unlock()
				_ = os.Remove(finalPath)
				writeAPIError(w, newAPIError(500, "ND_E_INTERNAL", "记录产物元数据失败", nil))
				return
			}
			storedBytes = fresh.TotalSize
			artifactMu.Unlock()
		}
	}

	nowS := nowISO()
	_, _ = a.currentDB().ExecContext(ctx, `UPDATE nd_uploads SET status='completed', bundle_id=?, artifact_sha256=?, dedupe=?, received_chunks=?, received_bytes=?, updated_at=?, completed_at=?, error_code='', error_message='' WHERE id=?`,
		fresh.BundleID, fresh.SHA256, boolInt(dedupe), fresh.TotalChunks, fresh.TotalSize, nowS, nowS, id)
	_, _ = a.currentDB().ExecContext(ctx, `DELETE FROM nd_upload_chunks WHERE upload_id=?`, id)
	_ = os.RemoveAll(a.uploadDir(id))
	fresh.Status = "completed"
	fresh.Dedupe = dedupe
	fresh.ArtifactSHA = fresh.SHA256
	fresh.CompletedAt = nowS
	fresh.UpdatedAt = nowS
	fresh.ReceivedChunks = fresh.TotalChunks
	fresh.ReceivedBytes = fresh.TotalSize
	a.audit(ctx, "agent", ac.Token.ID, fresh.AppID, "upload_complete", RiskAuto, true, "完成分段上传 "+id+"（"+strconv.FormatInt(fresh.TotalSize, 10)+" 字节）", map[string]any{
		"uploadId": id, "sha256": fresh.SHA256, "bundleId": fresh.BundleID, "deduplicated": dedupe, "sizeBytes": fresh.TotalSize,
	})
	writeJSON(w, 200, uploadCompleteResponse(fresh, bundle, dedupe, false, storedBytes))
}

func (a *App) failUpload(ctx context.Context, u *UploadSession, code, msg string) {
	nowS := nowISO()
	_, _ = a.currentDB().ExecContext(ctx, `UPDATE nd_uploads SET status='failed', error_code=?, error_message=?, updated_at=? WHERE id=?`, code, msg, nowS, u.ID)
	_, _ = a.currentDB().ExecContext(ctx, `DELETE FROM nd_upload_chunks WHERE upload_id=?`, u.ID)
	_ = os.RemoveAll(a.uploadDir(u.ID))
	u.Status = "failed"
	u.ErrorCode = code
	u.ErrorMessage = msg
	u.UpdatedAt = nowS
}

func uploadCompleteResponse(u *UploadSession, b *bundlefmt.Bundle, dedupe, idempotent bool, storedBytes int64) map[string]any {
	resp := map[string]any{
		"ok": true, "uploadId": u.ID, "status": "completed", "sha256": u.SHA256, "artifactId": u.ArtifactSHA,
		"bundleId": u.BundleID, "sizeBytes": u.TotalSize, "deduplicated": dedupe, "verified": true,
		"storedBytes": storedBytes, "idempotent": idempotent, "chunks": u.TotalChunks,
	}
	if b != nil {
		resp["bundle"] = map[string]any{
			"name": b.App.Name, "appId": b.App.AppID, "stack": b.Stack, "artifacts": len(b.Artifacts),
			"migrations": len(b.Migrations), "hashes": b.Hashes,
		}
	}
	return resp
}

func (a *App) handleArtifactQuery(w http.ResponseWriter, r *http.Request, ac *AgentContext) {
	if !a.requireUploadSchema(w, r) {
		return
	}
	sha := validSHA256(r.PathValue("sha256"))
	if sha == "" {
		writeAPIError(w, newAPIError(400, "ND_E_VALIDATION", "sha256 必须为 64 位十六进制字符串", map[string]any{"field": "sha256"}))
		return
	}
	art := a.artifactAvailable(r.Context(), sha)
	if art == nil {
		writeJSON(w, 200, map[string]any{"ok": true, "exists": false, "sha256": sha})
		return
	}
	writeJSON(w, 200, map[string]any{
		"ok": true, "exists": true, "sha256": sha, "artifactId": sha, "bundleId": art.BundleID,
		"sizeBytes": art.SizeBytes, "appName": art.AppName, "stack": art.Stack,
		"createdAt": art.CreatedAt, "lastUsedAt": art.LastUsedAt, "dedupeHits": art.DedupeHits,
		"artifact": art,
	})
}

/* ---------------- deploy from stored artifact ---------------- */

// handleAgentDeployArtifact handles JSON deploy requests referencing a stored
// artifact (from chunked upload or dedupe lookup) instead of re-uploading bytes.
func (a *App) handleAgentDeployArtifact(w http.ResponseWriter, r *http.Request, ac *AgentContext, app *AppModel) {
	if err := a.ensureUploadSchema(r.Context()); err != nil {
		writeAPIError(w, newAPIError(503, "ND_E_DB_UNAVAILABLE", "初始化上传数据失败", nil))
		return
	}
	var body struct {
		ArtifactID string `json:"artifactId"`
		SHA256     string `json:"sha256"`
		UploadID   string `json:"uploadId"`
		Force      bool   `json:"force"`
		Snapshot   bool   `json:"snapshot"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeDecodeErr(w, err)
		return
	}
	ctx := r.Context()
	sha := ""
	if body.UploadID != "" {
		u, uerr := a.getUpload(ctx, body.UploadID)
		if uerr != nil {
			writeAPIError(w, newAPIError(500, "ND_E_INTERNAL", "查询上传会话失败", nil))
			return
		}
		if apiErr := a.requireUploadAccess(ac, u); apiErr != nil {
			writeAPIError(w, apiErr)
			return
		}
		if u.Status != "completed" {
			writeAPIError(w, newAPIError(409, "ND_E_UPLOAD_STATUS", "上传尚未完成（status="+u.Status+"）", map[string]any{"uploadId": u.ID, "status": u.Status}))
			return
		}
		if u.AppID != "" && u.AppID != app.ID {
			writeAPIError(w, newAPIError(422, "ND_E_VALIDATION", "上传会话属于其他应用", map[string]any{"uploadAppId": u.AppID, "appId": app.ID}))
			return
		}
		sha = u.ArtifactSHA
	} else {
		raw := body.ArtifactID
		if raw == "" {
			raw = body.SHA256
		}
		sha = validSHA256(strings.TrimPrefix(strings.TrimPrefix(raw, "core:"), "sha256:"))
		if sha == "" {
			writeAPIError(w, newAPIError(400, "ND_E_VALIDATION", "artifactId/sha256 必须为 64 位十六进制内容哈希（或提供 uploadId）", map[string]any{"field": "artifactId"}))
			return
		}
	}
	art := a.artifactAvailable(ctx, sha)
	if art == nil {
		writeAPIError(w, newAPIError(404, "ND_E_ARTIFACT_NOT_FOUND", "产物仓库中不存在该产物，请重新上传", map[string]any{"artifactId": sha, "hint": "可先 GET /agent/artifacts/{sha256} 查询或分段上传后重试"}))
		return
	}
	pkgPath := a.artifactPath(sha)
	bundleRaw, berr := readBundleJSONFromPackage(pkgPath)
	if berr != nil {
		writeAPIError(w, newAPIError(422, "ND_E_BUNDLE_INVALID", "无法从产物包读取 bundle.json："+berr.Error(), nil))
		return
	}
	force := body.Force || r.URL.Query().Get("force") == "1" || r.URL.Query().Get("force") == "true"
	snapshot := body.Snapshot || r.URL.Query().Get("snapshot") == "1" || r.URL.Query().Get("snapshot") == "true"
	res, apiErr2 := a.Deploy(ctx, DeployInput{
		AppID: app.ID, PkgPath: pkgPath, BundleRaw: bundleRaw, Force: force, Snapshot: snapshot,
		Actor: "agent", TokenID: ac.Token.ID, ArtifactSHA: sha,
	})
	if apiErr2 != nil {
		writeAPIError(w, apiErr2)
		return
	}
	if res.Version == 1 && res.Status == "succeeded" {
		res.Created = ptrBool(true)
	}
	writeJSON(w, 200, res)
}

// readBundleJSONFromPackage streams a tar.gz package and returns its root
// bundle.json (without extracting anything else).
func readBundleJSONFromPackage(pkgPath string) ([]byte, error) {
	f, err := os.Open(pkgPath)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	gz, err := gzip.NewReader(f)
	if err != nil {
		return nil, errors.New("不是合法的 tar.gz")
	}
	defer gz.Close()
	tr := tar.NewReader(gz)
	for {
		hdr, nerr := tr.Next()
		if errors.Is(nerr, io.EOF) {
			break
		}
		if nerr != nil {
			return nil, nerr
		}
		name := strings.TrimPrefix(hdr.Name, "./")
		if name != "bundle.json" || hdr.Typeflag != tar.TypeReg {
			continue
		}
		if hdr.Size > 4<<20 {
			return nil, errors.New("bundle.json 过大")
		}
		raw, rerr := io.ReadAll(io.LimitReader(tr, 4<<20+1))
		if rerr != nil {
			return nil, rerr
		}
		if len(raw) > 4<<20 {
			return nil, errors.New("bundle.json 过大")
		}
		return raw, nil
	}
	return nil, errors.New("产物包根目录缺少 bundle.json")
}

// recordArtifactUse updates usage metadata / refs when deploying from an artifact.
func (a *App) recordArtifactUse(ctx context.Context, sha, appID string, version int, created bool) {
	if sha == "" {
		return
	}
	if err := a.ensureUploadSchema(ctx); err != nil {
		return
	}
	db := a.currentDB()
	if db == nil {
		return
	}
	nowS := nowISO()
	if version > 0 {
		_, _ = db.ExecContext(ctx, `INSERT INTO nd_artifact_refs(sha256,app_id,version,created_at) VALUES(?,?,?,?)
ON CONFLICT(sha256,app_id,version) DO NOTHING`, sha, appID, version, nowS)
		_, _ = db.ExecContext(ctx, `UPDATE nd_artifacts SET last_used_at=?, last_app_id=?, last_version=? WHERE sha256=?`, nowS, appID, version, sha)
	} else {
		_, _ = db.ExecContext(ctx, `UPDATE nd_artifacts SET last_used_at=? WHERE sha256=?`, nowS, sha)
	}
	_ = created
}

/* ---------------- cleanup policy ---------------- */

// cleanupUploadsAndArtifacts expires stale upload sessions, removes orphaned
// chunk dirs / temp files and prunes old unreferenced artifacts.
func (a *App) cleanupUploadsAndArtifacts(ctx context.Context) map[string]any {
	res := map[string]any{
		"expiredUploads": 0, "removedChunkDirs": 0, "removedTempFiles": 0,
		"removedOrphanBlobs": 0, "removedStaleUploadDirs": 0, "removedArtifacts": 0, "removedBrokenRows": 0,
	}
	if ctx == nil {
		ctx = context.Background()
	}
	if a.currentDB() == nil {
		return res
	}
	if err := a.ensureUploadSchema(ctx); err != nil {
		return res
	}
	db := a.currentDB()
	now := time.Now().UTC()
	nowS := now.Format("2006-01-02T15:04:05.000Z")

	// 1) Open uploads past expiry -> expired.
	rows, err := db.QueryContext(ctx, `SELECT id, expires_at FROM nd_uploads WHERE status='open'`)
	openIDs := map[string]bool{}
	expiredIDs := []string{}
	if err == nil {
		for rows.Next() {
			var id, exp string
			if rows.Scan(&id, &exp) == nil {
				openIDs[id] = true
				if t, ok := parseISO(exp); ok && now.After(t) {
					expiredIDs = append(expiredIDs, id)
				}
			}
		}
		rows.Close()
	}
	for _, id := range expiredIDs {
		lock := uploadLock(id)
		lock.Lock()
		_, _ = db.ExecContext(ctx, `UPDATE nd_uploads SET status='expired', updated_at=?, error_code='ND_E_UPLOAD_EXPIRED', error_message='上传会话超时过期' WHERE id=? AND status='open'`, nowS, id)
		_, _ = db.ExecContext(ctx, `DELETE FROM nd_upload_chunks WHERE upload_id=?`, id)
		_ = os.RemoveAll(a.uploadDir(id))
		delete(openIDs, id)
		lock.Unlock()
		res["expiredUploads"] = res["expiredUploads"].(int) + 1
	}

	// 2) Non-open sessions must not keep chunk dirs. Collect first, then mutate
	// (never issue writes while a sqlite result set is still open).
	nonOpen := map[string]string{} // uploadID -> status
	type uploadRow struct{ id, status string }
	var allUploads []uploadRow
	if rows2, e2 := db.QueryContext(ctx, `SELECT id,status FROM nd_uploads`); e2 == nil {
		for rows2.Next() {
			var r uploadRow
			if rows2.Scan(&r.id, &r.status) == nil {
				allUploads = append(allUploads, r)
			}
		}
		rows2.Close()
	}
	for _, r := range allUploads {
		if r.status == "open" {
			continue
		}
		nonOpen[r.id] = r.status
		if dir := a.uploadDir(r.id); pathExists(dir) {
			_ = os.RemoveAll(dir)
			res["removedChunkDirs"] = res["removedChunkDirs"].(int) + 1
		}
		_, _ = db.ExecContext(ctx, `DELETE FROM nd_upload_chunks WHERE upload_id=?`, r.id)
	}

	// 3) Orphan dirs under uploads root (no DB row) older than 1h.
	if ents, e3 := os.ReadDir(a.uploadsRoot()); e3 == nil {
		for _, e := range ents {
			if !e.IsDir() {
				continue
			}
			if _, known := nonOpen[e.Name()]; known || openIDs[e.Name()] {
				continue
			}
			// Check if row exists at all.
			var one int
			rowExists := queryRowContext(ctx, db, `SELECT 1 FROM nd_uploads WHERE id=?`, e.Name()).Scan(&one) == nil
			if rowExists {
				continue
			}
			full := filepath.Join(a.uploadsRoot(), e.Name())
			if olderThan(full, now.Add(-time.Hour)) {
				_ = os.RemoveAll(full)
				res["removedStaleUploadDirs"] = res["removedStaleUploadDirs"].(int) + 1
			}
		}
	}

	// 4) Temp files/dirs under artifacts root older than 1h.
	if ents, e4 := os.ReadDir(a.artifactsRoot()); e4 == nil {
		for _, e := range ents {
			if !strings.HasPrefix(e.Name(), ".tmp-") {
				continue
			}
			full := filepath.Join(a.artifactsRoot(), e.Name())
			if olderThan(full, now.Add(-time.Hour)) {
				if os.RemoveAll(full) == nil {
					res["removedTempFiles"] = res["removedTempFiles"].(int) + 1
				}
			}
		}
	}
	// Also stale verification dirs.
	tmpRoot := a.hostPath("/var/lib/nebula/deploy/tmp")
	if ents, e5 := os.ReadDir(tmpRoot); e5 == nil {
		for _, e := range ents {
			if !strings.HasPrefix(e.Name(), "upload-verify-") {
				continue
			}
			full := filepath.Join(tmpRoot, e.Name())
			if olderThan(full, now.Add(-time.Hour)) {
				_ = os.RemoveAll(full)
				res["removedTempFiles"] = res["removedTempFiles"].(int) + 1
			}
		}
	}

	// 5) Artifacts: broken rows, orphan blobs, retention expiry.
	knownArtifacts := map[string]*ArtifactRecord{}
	if arows, e6 := db.QueryContext(ctx, `SELECT `+artifactCols+` FROM nd_artifacts`); e6 == nil {
		for arows.Next() {
			if rec, serr := scanArtifact(arows); serr == nil && rec != nil {
				knownArtifacts[rec.SHA256] = rec
			}
		}
		arows.Close()
	}
	retentionCutoff := now.Add(-artifactRetention())
	var toDelete []*ArtifactRecord
	for _, rec := range knownArtifacts {
		full := a.artifactPath(rec.SHA256)
		st, serr := os.Stat(full)
		if serr != nil || !st.Mode().IsRegular() {
			_, _ = db.ExecContext(ctx, `DELETE FROM nd_artifacts WHERE sha256=?`, rec.SHA256)
			_, _ = db.ExecContext(ctx, `DELETE FROM nd_artifact_refs WHERE sha256=?`, rec.SHA256)
			delete(knownArtifacts, rec.SHA256)
			res["removedBrokenRows"] = res["removedBrokenRows"].(int) + 1
			continue
		}
		// Retention: only artifacts with no refs to still-active releases? Keep
		// referenced ones as long as the release exists; otherwise expire by last_used_at.
		lastUsed, ok := parseISO(rec.LastUsedAt)
		if ok && lastUsed.Before(retentionCutoff) {
			var refs int
			_ = queryRowContext(ctx, db, `SELECT COUNT(1) FROM nd_artifact_refs r JOIN nd_apps a ON a.id=r.app_id WHERE r.sha256=? AND a.deleted_at=''`, rec.SHA256).Scan(&refs)
			if refs == 0 {
				toDelete = append(toDelete, rec)
			}
		}
	}
	for _, rec := range toDelete {
		_ = os.Remove(a.artifactPath(rec.SHA256))
		_, _ = db.ExecContext(ctx, `DELETE FROM nd_artifacts WHERE sha256=?`, rec.SHA256)
		_, _ = db.ExecContext(ctx, `DELETE FROM nd_artifact_refs WHERE sha256=?`, rec.SHA256)
		delete(knownArtifacts, rec.SHA256)
		res["removedArtifacts"] = res["removedArtifacts"].(int) + 1
	}
	// Orphan blobs on disk without DB row (older than 1h).
	shaRoot := filepath.Join(a.artifactsRoot(), "sha256")
	if prefixes, e7 := os.ReadDir(shaRoot); e7 == nil {
		for _, p := range prefixes {
			if !p.IsDir() {
				continue
			}
			pdir := filepath.Join(shaRoot, p.Name())
			files, e8 := os.ReadDir(pdir)
			if e8 != nil {
				continue
			}
			for _, f := range files {
				if !strings.HasSuffix(f.Name(), ".ndpack") {
					continue
				}
				sha := strings.TrimSuffix(f.Name(), ".ndpack")
				if _, ok := knownArtifacts[sha]; ok {
					continue
				}
				full := filepath.Join(pdir, f.Name())
				if olderThan(full, now.Add(-time.Hour)) {
					_ = os.Remove(full)
					res["removedOrphanBlobs"] = res["removedOrphanBlobs"].(int) + 1
				}
			}
			// Prune empty prefix dirs.
			if rem, _ := os.ReadDir(pdir); len(rem) == 0 {
				_ = os.Remove(pdir)
			}
		}
	}
	return res
}

func pathExists(p string) bool {
	_, err := os.Stat(p)
	return err == nil
}

func olderThan(p string, cutoff time.Time) bool {
	st, err := os.Stat(p)
	if err != nil {
		return false
	}
	return st.ModTime().Before(cutoff)
}

/* ---------------- console endpoints ---------------- */

func (a *App) handleConsoleArtifacts(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	if err := a.ensureUploadSchema(ctx); err != nil {
		writeAPIError(w, newAPIError(503, "ND_E_DB_UNAVAILABLE", "初始化上传数据失败", nil))
		return
	}
	db := a.currentDB()
	items := []ArtifactRecord{}
	totalBytes := int64(0)
	if rows, err := db.QueryContext(ctx, `SELECT `+artifactCols+` FROM nd_artifacts ORDER BY last_used_at DESC LIMIT 500`); err == nil {
		for rows.Next() {
			if rec, serr := scanArtifact(rows); serr == nil && rec != nil {
				items = append(items, *rec)
			}
		}
		rows.Close()
	}
	for _, it := range items {
		totalBytes += it.SizeBytes
	}
	var activeUploads int
	var pendingBytes int64
	_ = queryRowContext(ctx, db, `SELECT COUNT(1), COALESCE(SUM(received_bytes),0) FROM nd_uploads WHERE status='open'`).Scan(&activeUploads, &pendingBytes)
	writeJSON(w, 200, map[string]any{
		"items": items, "artifacts": items, "total": len(items),
		"stats": map[string]any{
			"artifactCount": len(items), "totalBytes": totalBytes, "quotaBytes": artifactQuotaBytes(),
			"activeUploads": activeUploads, "pendingUploadBytes": pendingBytes,
			"storeDirBytes": dirSize(a.artifactsRoot()),
		},
	})
}

func (a *App) handleConsoleUploads(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	if err := a.ensureUploadSchema(ctx); err != nil {
		writeAPIError(w, newAPIError(503, "ND_E_DB_UNAVAILABLE", "初始化上传数据失败", nil))
		return
	}
	db := a.currentDB()
	items := []map[string]any{}
	if rows, err := db.QueryContext(ctx, `SELECT `+uploadCols+` FROM nd_uploads ORDER BY created_at DESC LIMIT 200`); err == nil {
		for rows.Next() {
			if u, serr := scanUpload(rows); serr == nil && u != nil {
				items = append(items, map[string]any{
					"uploadId": u.ID, "appId": u.AppID, "fileName": u.FileName, "status": u.Status,
					"sizeBytes": u.TotalSize, "chunkSize": u.ChunkSize, "totalChunks": u.TotalChunks,
					"receivedChunks": u.ReceivedChunks, "receivedBytes": u.ReceivedBytes,
					"sha256": u.SHA256, "artifactId": u.ArtifactSHA, "bundleId": u.BundleID,
					"deduplicated": u.Dedupe, "errorCode": u.ErrorCode, "errorMessage": u.ErrorMessage,
					"createdAt": u.CreatedAt, "updatedAt": u.UpdatedAt, "expiresAt": u.ExpiresAt, "completedAt": u.CompletedAt,
				})
			}
		}
		rows.Close()
	}
	writeJSON(w, 200, map[string]any{"items": items, "uploads": items, "total": len(items)})
}

func (a *App) handleConsoleUploadCleanup(w http.ResponseWriter, r *http.Request) {
	res := a.cleanupUploadsAndArtifacts(r.Context())
	a.audit(r.Context(), "console", "", "", "upload_cleanup", RiskAuto, true, "清理过期上传与孤儿产物", res)
	writeJSON(w, 200, map[string]any{"ok": true, "result": res})
}

var _ = json.Marshal
