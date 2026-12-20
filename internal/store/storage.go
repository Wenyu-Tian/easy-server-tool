package store

import (
	"database/sql"
	"encoding/json"
	"errors"
	"net/url"
	"os"
	"regexp"
	"sort"
	"strings"
	"time"

	"github.com/nebula-console/nebula/internal/crypto"
)

/* ========================================================================== */
/*                              连接管理                                       */
/* ========================================================================== */

var storageProviders = map[string]bool{
	"aws": true, "r2": true, "minio": true, "aliyun": true, "tencent": true, "custom": true,
}

var providerDefaultRegion = map[string]string{
	"aws": "us-east-1", "r2": "auto", "minio": "us-east-1",
	"aliyun": "oss-cn-hangzhou", "tencent": "ap-guangzhou", "custom": "us-east-1",
}

var providerDefaultColor = map[string]string{
	"aws": "#fbbf24", "r2": "#a78bfa", "minio": "#f472b6",
	"aliyun": "#fb923c", "tencent": "#60a5fa", "custom": "#22d3ee",
}

var storageColorRe = regexp.MustCompile(`^#[0-9a-fA-F]{3,8}$`)

// StorageCodedError carries a user-facing Chinese message and an HTTP status.
type StorageCodedError struct {
	Message string
	Status  int
}

func (e *StorageCodedError) Error() string { return e.Message }

// StorageConnectionRecord is the raw (encrypted secret) database row.
type StorageConnectionRecord struct {
	ID              string
	Name            string
	Provider        string
	Endpoint        string
	Region          string
	AccessKeyID     string
	SecretAccessKey string // "enc:v1:..." ciphertext
	Bucket          string
	Prefix          string
	ForcePathStyle  bool
	Notes           string
	Color           string
	LastStatus      string
	LastCheckedAt   string
	LastError       string
	CreatedAt       string
	UpdatedAt       string
}

// StorageConnectionPublic is the safe browser view (never contains the secret).
type StorageConnectionPublic struct {
	ID             string `json:"id"`
	Name           string `json:"name"`
	Provider       string `json:"provider"`
	Endpoint       string `json:"endpoint"`
	Region         string `json:"region"`
	AccessKeyID    string `json:"accessKeyId"`
	HasSecret      bool   `json:"hasSecret"`
	Bucket         string `json:"bucket"`
	Prefix         string `json:"prefix"`
	ForcePathStyle bool   `json:"forcePathStyle"`
	Notes          string `json:"notes"`
	Color          string `json:"color"`
	CreatedAt      string `json:"createdAt"`
	UpdatedAt      string `json:"updatedAt"`
	LastStatus     string `json:"lastStatus"`
	LastCheckedAt  string `json:"lastCheckedAt,omitempty"`
	LastError      string `json:"lastError,omitempty"`
}

// StorageConnectionCreds is the server-side view including plaintext secret.
type StorageConnectionCreds struct {
	StorageConnectionPublic
	SecretAccessKey string `json:"secretAccessKey"`
}

func toPublicConnection(rec StorageConnectionRecord) StorageConnectionPublic {
	provider := rec.Provider
	if provider == "" {
		provider = "custom"
	}
	region := rec.Region
	if region == "" {
		region = "us-east-1"
	}
	color := rec.Color
	if color == "" {
		color = "#22d3ee"
	}
	lastStatus := rec.LastStatus
	if lastStatus == "" {
		lastStatus = "unknown"
	}
	return StorageConnectionPublic{
		ID: rec.ID, Name: rec.Name, Provider: provider, Endpoint: rec.Endpoint, Region: region,
		AccessKeyID: rec.AccessKeyID, HasSecret: rec.SecretAccessKey != "", Bucket: rec.Bucket,
		Prefix: rec.Prefix, ForcePathStyle: rec.ForcePathStyle, Notes: rec.Notes, Color: color,
		CreatedAt: rec.CreatedAt, UpdatedAt: rec.UpdatedAt, LastStatus: lastStatus,
		LastCheckedAt: rec.LastCheckedAt, LastError: rec.LastError,
	}
}

// StorageConnectionInput holds create/partial-update payloads.
type StorageConnectionInput struct {
	Name            *string `json:"name"`
	Provider        *string `json:"provider"`
	Endpoint        *string `json:"endpoint"`
	Region          *string `json:"region"`
	AccessKeyID     *string `json:"accessKeyId"`
	SecretAccessKey *string `json:"secretAccessKey"`
	KeepSecret      *bool   `json:"keepSecret"`
	Bucket          *string `json:"bucket"`
	Prefix          *string `json:"prefix"`
	ForcePathStyle  *bool   `json:"forcePathStyle"`
	Notes           *string `json:"notes"`
	Color           *string `json:"color"`
}

const connCols = `id,name,provider,endpoint,region,access_key_id,secret_access_key,bucket,prefix,force_path_style,notes,color,last_status,last_checked_at,last_error,created_at,updated_at`

func scanConn(sc interface{ Scan(...any) error }) (StorageConnectionRecord, error) {
	var r StorageConnectionRecord
	var fps int
	err := sc.Scan(&r.ID, &r.Name, &r.Provider, &r.Endpoint, &r.Region, &r.AccessKeyID, &r.SecretAccessKey,
		&r.Bucket, &r.Prefix, &fps, &r.Notes, &r.Color, &r.LastStatus, &r.LastCheckedAt, &r.LastError, &r.CreatedAt, &r.UpdatedAt)
	r.ForcePathStyle = fps != 0
	return r, err
}

func normalizeStorageEndpoint(provider, raw string) (string, bool) {
	ep := strings.TrimSpace(raw)
	if ep == "" {
		if provider == "aws" {
			return "", true
		}
		return "", false
	}
	lower := strings.ToLower(ep)
	if !strings.HasPrefix(lower, "http://") && !strings.HasPrefix(lower, "https://") {
		ep = "https://" + ep
	}
	ep = strings.TrimRight(ep, "/")
	u, err := url.Parse(ep)
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Hostname() == "" {
		return "", false
	}
	if len(ep) > 500 {
		return "", false
	}
	return ep, true
}

func normalizeStorageColor(provider, raw string) string {
	v := strings.TrimSpace(raw)
	if v != "" && storageColorRe.MatchString(v) {
		return v
	}
	if c, ok := providerDefaultColor[provider]; ok {
		return c
	}
	return "#22d3ee"
}

// NormalizeS3Prefix trims slashes/duplicate segments and rejects "..".
func NormalizeS3Prefix(input string) (string, error) {
	raw := strings.ReplaceAll(input, "\\", "/")
	raw = strings.TrimSpace(raw)
	if strings.ContainsRune(raw, 0) {
		return "", errors.New("前缀包含非法字符")
	}
	if len([]rune(raw)) > 1024 {
		return "", errors.New("前缀过长")
	}
	parts := []string{}
	for _, seg := range strings.Split(raw, "/") {
		if seg == "" || seg == "." {
			continue
		}
		if seg == ".." {
			return "", errors.New("前缀不能包含 ..")
		}
		parts = append(parts, seg)
	}
	return strings.Join(parts, "/"), nil
}

func strOf(p *string) string {
	if p == nil {
		return ""
	}
	return strings.TrimSpace(*p)
}

type connValues struct {
	hasName, hasProvider, hasEndpoint, hasRegion, hasAccessKey, hasBucket, hasPrefix, hasForcePathStyle, hasNotes, hasColor bool
	hasSecretBlock                                                                                                          bool
	values                                                                                                                  map[string]any
	secretChanged                                                                                                           bool
	secretCipher                                                                                                            string
}

func validateConnection(in StorageConnectionInput, partial bool, existing *StorageConnectionRecord) ([]string, connValues) {
	errs := []string{}
	v := connValues{values: map[string]any{}}
	provExisting := "custom"
	if existing != nil && existing.Provider != "" {
		provExisting = existing.Provider
	}
	provider := provExisting
	if !partial || in.Provider != nil {
		p := strOf(in.Provider)
		if p == "" {
			p = "custom"
		}
		if !storageProviders[p] {
			errs = append(errs, "不支持的服务商类型")
		}
		v.values["provider"] = p
		v.hasProvider = true
		provider = p
	}
	if !partial || in.Name != nil {
		name := strOf(in.Name)
		if name == "" {
			errs = append(errs, "连接名称不能为空")
		} else if len([]rune(name)) > 60 {
			errs = append(errs, "连接名称不能超过 60 个字符")
		}
		v.values["name"] = name
		v.hasName = true
	}
	if !partial || in.Endpoint != nil {
		raw := ""
		if in.Endpoint != nil {
			raw = *in.Endpoint
		}
		ep, ok := normalizeStorageEndpoint(provider, raw)
		if !ok {
			errs = append(errs, "Endpoint 格式无效（需为 http:// 或 https:// 开头的地址；AWS S3 可留空）")
		} else {
			v.values["endpoint"] = ep
			v.hasEndpoint = true
		}
	} else if in.Provider != nil && existing != nil && existing.Endpoint != "" {
		ep, ok := normalizeStorageEndpoint(provider, existing.Endpoint)
		if !ok {
			ep = ""
		}
		v.values["endpoint"] = ep
		v.hasEndpoint = true
	}
	if !partial || in.Region != nil {
		region := strOf(in.Region)
		if region == "" {
			if def, ok := providerDefaultRegion[provider]; ok {
				region = def
			} else {
				region = "us-east-1"
			}
		}
		if len([]rune(region)) > 64 || strings.ContainsAny(region, " \t\r\n") {
			errs = append(errs, "Region 格式无效")
		}
		v.values["region"] = region
		v.hasRegion = true
	}
	if !partial || in.AccessKeyID != nil {
		ak := strOf(in.AccessKeyID)
		if !partial && ak == "" {
			errs = append(errs, "Access Key ID 不能为空")
		} else if len([]rune(ak)) > 200 {
			errs = append(errs, "Access Key ID 过长")
		} else if ak != "" || existing == nil {
			v.values["accessKeyId"] = ak
			v.hasAccessKey = true
		}
	}
	if !partial || in.SecretAccessKey != nil || in.KeepSecret != nil {
		v.hasSecretBlock = true
		secretRaw := strOf(in.SecretAccessKey)
		keep := existing != nil && ((in.KeepSecret != nil && *in.KeepSecret) || secretRaw == "")
		if !keep {
			if secretRaw == "" {
				if existing == nil {
					errs = append(errs, "Secret Access Key 不能为空")
				}
			} else if len([]rune(secretRaw)) > 500 {
				errs = append(errs, "Secret Access Key 过长")
			} else {
				enc, err := crypto.EncryptSecret(secretRaw)
				if err != nil {
					errs = append(errs, "加密 Secret Access Key 失败")
				} else {
					v.secretCipher = enc
					v.secretChanged = true
				}
			}
		}
	}
	if in.Bucket != nil {
		bucket := strings.Trim(strOf(in.Bucket), "/")
		if len([]rune(bucket)) > 128 {
			errs = append(errs, "Bucket 名称过长")
		} else if strings.ContainsAny(bucket, " \t\r\n") {
			errs = append(errs, "Bucket 名称不能包含空格")
		} else {
			v.values["bucket"] = bucket
			v.hasBucket = true
		}
	}
	if in.Prefix != nil {
		p, err := NormalizeS3Prefix(*in.Prefix)
		if err != nil {
			errs = append(errs, err.Error())
		} else {
			v.values["prefix"] = p
			v.hasPrefix = true
		}
	}
	if in.ForcePathStyle != nil {
		v.values["forcePathStyle"] = *in.ForcePathStyle
		v.hasForcePathStyle = true
	}
	if in.Notes != nil {
		notes := strings.TrimSpace(*in.Notes)
		if len([]rune(notes)) > 500 {
			errs = append(errs, "备注不能超过 500 个字符")
		}
		v.values["notes"] = notes
		v.hasNotes = true
	}
	if in.Color != nil {
		c := strings.TrimSpace(*in.Color)
		if c != "" && !storageColorRe.MatchString(c) {
			errs = append(errs, "颜色格式无效")
		} else {
			v.values["color"] = normalizeStorageColor(provider, c)
			v.hasColor = true
		}
	}
	return errs, v
}

// ListStorageConnections returns public views sorted by name.
func (s *Store) ListStorageConnections() ([]StorageConnectionPublic, error) {
	rows, err := s.DB.Query(`SELECT ` + connCols + ` FROM storage_connections`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []StorageConnectionPublic{}
	for rows.Next() {
		rec, err := scanConn(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, toPublicConnection(rec))
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	sort.SliceStable(out, func(i, j int) bool {
		a, b := strings.ToLower(out[i].Name), strings.ToLower(out[j].Name)
		if a != b {
			return a < b
		}
		return out[i].Name < out[j].Name
	})
	return out, nil
}

// GetStorageConnectionPublic returns the safe view or nil when missing.
func (s *Store) GetStorageConnectionPublic(id string) (*StorageConnectionPublic, error) {
	rec, err := s.GetStorageConnectionRecord(id)
	if err != nil || rec == nil {
		return nil, err
	}
	p := toPublicConnection(*rec)
	return &p, nil
}

// GetStorageConnectionRecord returns the raw record (encrypted secret) or nil.
func (s *Store) GetStorageConnectionRecord(id string) (*StorageConnectionRecord, error) {
	var rec StorageConnectionRecord
	var fps int
	err := s.DB.QueryRow(`SELECT `+connCols+` FROM storage_connections WHERE id=?`, id).Scan(
		&rec.ID, &rec.Name, &rec.Provider, &rec.Endpoint, &rec.Region, &rec.AccessKeyID, &rec.SecretAccessKey,
		&rec.Bucket, &rec.Prefix, &fps, &rec.Notes, &rec.Color, &rec.LastStatus, &rec.LastCheckedAt, &rec.LastError, &rec.CreatedAt, &rec.UpdatedAt)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	rec.ForcePathStyle = fps != 0
	return &rec, nil
}

// GetStorageConnectionCredentials returns the connection with a plaintext secret.
func (s *Store) GetStorageConnectionCredentials(id string) (*StorageConnectionCreds, error) {
	rec, err := s.GetStorageConnectionRecord(id)
	if err != nil {
		return nil, err
	}
	if rec == nil {
		return nil, &StorageCodedError{Message: "对象存储连接不存在", Status: 404}
	}
	out := &StorageConnectionCreds{StorageConnectionPublic: toPublicConnection(*rec)}
	if rec.SecretAccessKey != "" {
		plain, derr := crypto.DecryptSecret(rec.SecretAccessKey)
		if derr != nil {
			return nil, &StorageCodedError{
				Message: "无法解密连接「" + rec.Name + "」的 Secret Access Key：" + derr.Error(),
				Status:  500,
			}
		}
		out.SecretAccessKey = plain
	}
	return out, nil
}

// CreateStorageConnection validates and inserts a new connection.
func (s *Store) CreateStorageConnection(in StorageConnectionInput) (*StorageConnectionPublic, string, []string, error) {
	errs, v := validateConnection(in, false, nil)
	if len(errs) > 0 {
		return nil, errs[0], errs, nil
	}
	ts := NowISO()
	provider, _ := v.values["provider"].(string)
	if provider == "" {
		provider = "custom"
	}
	rec := StorageConnectionRecord{
		ID: NewID("scn"), Name: valueStr(v.values["name"]), Provider: provider,
		Endpoint: valueStr(v.values["endpoint"]), Region: valueStr(v.values["region"]),
		AccessKeyID: valueStr(v.values["accessKeyId"]), SecretAccessKey: v.secretCipher,
		Bucket: valueStr(v.values["bucket"]), Prefix: valueStr(v.values["prefix"]),
		ForcePathStyle: false, Notes: valueStr(v.values["notes"]), Color: normalizeStorageColor(provider, ""),
		LastStatus: "unknown", CreatedAt: ts, UpdatedAt: ts,
	}
	// Default color: explicit provider default unless color given.
	rec.Color = normalizeStorageColor(provider, valueStr(v.values["color"]))
	// forcePathStyle: explicit value, otherwise minio/custom default true.
	if v.hasForcePathStyle {
		if b, ok := v.values["forcePathStyle"].(bool); ok {
			rec.ForcePathStyle = b
		}
	} else if provider == "minio" || provider == "custom" {
		rec.ForcePathStyle = true
	}
	fps := 0
	if rec.ForcePathStyle {
		fps = 1
	}
	_, err := s.DB.Exec(`INSERT INTO storage_connections(`+connCols+`) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
		rec.ID, rec.Name, rec.Provider, rec.Endpoint, rec.Region, rec.AccessKeyID, rec.SecretAccessKey,
		rec.Bucket, rec.Prefix, fps, rec.Notes, rec.Color, rec.LastStatus, rec.LastCheckedAt, rec.LastError, rec.CreatedAt, rec.UpdatedAt)
	if err != nil {
		return nil, "保存连接失败", nil, err
	}
	p := toPublicConnection(rec)
	return &p, "", nil, nil
}

func valueStr(v any) string {
	if v == nil {
		return ""
	}
	if s, ok := v.(string); ok {
		return s
	}
	return ""
}

// UpdateStorageConnection partially updates a connection (supports keepSecret).
func (s *Store) UpdateStorageConnection(id string, in StorageConnectionInput) (*StorageConnectionPublic, string, []string, int, error) {
	s.Lock()
	defer s.Unlock()
	cur, err := s.GetStorageConnectionRecord(id)
	if err != nil {
		return nil, "读取连接失败", nil, 500, err
	}
	if cur == nil {
		return nil, "对象存储连接不存在", nil, 404, nil
	}
	errs, v := validateConnection(in, true, cur)
	if len(errs) > 0 {
		return nil, errs[0], errs, 400, nil
	}
	next := *cur
	connectionChanged := false
	if v.hasProvider {
		provider := valueStr(v.values["provider"])
		if provider != cur.Provider {
			connectionChanged = true
		}
		next.Provider = provider
	}
	if v.hasEndpoint {
		if ep := valueStr(v.values["endpoint"]); ep != cur.Endpoint {
			connectionChanged = true
		}
		next.Endpoint = valueStr(v.values["endpoint"])
	}
	if v.hasRegion {
		if rg := valueStr(v.values["region"]); rg != cur.Region {
			connectionChanged = true
		}
		next.Region = valueStr(v.values["region"])
	}
	if v.hasAccessKey {
		if ak := valueStr(v.values["accessKeyId"]); ak != cur.AccessKeyID {
			connectionChanged = true
		}
		next.AccessKeyID = valueStr(v.values["accessKeyId"])
	}
	if v.hasBucket {
		if b := valueStr(v.values["bucket"]); b != cur.Bucket {
			connectionChanged = true
		}
		next.Bucket = valueStr(v.values["bucket"])
	}
	if v.hasPrefix {
		next.Prefix = valueStr(v.values["prefix"])
	}
	if v.hasForcePathStyle {
		b, _ := v.values["forcePathStyle"].(bool)
		if b != cur.ForcePathStyle {
			connectionChanged = true
		}
		next.ForcePathStyle = b
	}
	if v.secretChanged {
		connectionChanged = true
		next.SecretAccessKey = v.secretCipher
	}
	if v.hasName {
		next.Name = valueStr(v.values["name"])
	}
	if v.hasNotes {
		next.Notes = valueStr(v.values["notes"])
	}
	if v.hasColor {
		next.Color = valueStr(v.values["color"])
	}
	if v.hasProvider && !v.hasColor {
		next.Color = normalizeStorageColor(next.Provider, next.Color)
	}
	if next.Endpoint == "" && next.Provider != "aws" {
		next.Endpoint = ""
	}
	next.UpdatedAt = NowISO()
	if connectionChanged {
		next.LastStatus = "unknown"
		next.LastCheckedAt = ""
		next.LastError = ""
	}
	fps := 0
	if next.ForcePathStyle {
		fps = 1
	}
	_, err = s.DB.Exec(`UPDATE storage_connections SET name=?,provider=?,endpoint=?,region=?,access_key_id=?,secret_access_key=?,bucket=?,prefix=?,force_path_style=?,notes=?,color=?,last_status=?,last_checked_at=?,last_error=?,updated_at=? WHERE id=?`,
		next.Name, next.Provider, next.Endpoint, next.Region, next.AccessKeyID, next.SecretAccessKey, next.Bucket, next.Prefix, fps,
		next.Notes, next.Color, next.LastStatus, next.LastCheckedAt, next.LastError, next.UpdatedAt, id)
	if err != nil {
		return nil, "更新连接失败", nil, 500, err
	}
	p := toPublicConnection(next)
	return &p, "", nil, 200, nil
}

// DeleteStorageConnection removes a connection (does not cascade to backups, matching old store).
func (s *Store) DeleteStorageConnection(id string) (*StorageConnectionPublic, string, int, error) {
	s.Lock()
	defer s.Unlock()
	rec, err := s.GetStorageConnectionRecord(id)
	if err != nil {
		return nil, "删除连接失败", 500, err
	}
	if rec == nil {
		return nil, "对象存储连接不存在", 404, nil
	}
	if _, err := s.DB.Exec(`DELETE FROM storage_connections WHERE id=?`, id); err != nil {
		return nil, "删除连接失败", 500, err
	}
	p := toPublicConnection(*rec)
	return &p, "", 200, nil
}

// UpdateStorageConnectionStatus persists the result of a connectivity test.
func (s *Store) UpdateStorageConnectionStatus(id, status, lastErr string) (*StorageConnectionPublic, error) {
	s.Lock()
	defer s.Unlock()
	rec, err := s.GetStorageConnectionRecord(id)
	if err != nil || rec == nil {
		return nil, err
	}
	ls := "offline"
	if status == "online" {
		ls = "online"
		lastErr = ""
	} else if lastErr == "" {
		lastErr = "连接失败"
	}
	now := NowISO()
	if _, err := s.DB.Exec(`UPDATE storage_connections SET last_status=?,last_checked_at=?,last_error=? WHERE id=?`, ls, now, lastErr, id); err != nil {
		return nil, err
	}
	rec.LastStatus, rec.LastCheckedAt, rec.LastError = ls, now, lastErr
	p := toPublicConnection(*rec)
	return &p, nil
}

/* ========================================================================== */
/*                              定时备份                                       */
/* ========================================================================== */

// StorageBackupRecord is the raw backup row.
type StorageBackupRecord struct {
	ID              string
	Name            string
	Enabled         bool
	ConnectionID    string
	HostID          string
	RemotePath      string
	Prefix          string
	IntervalMinutes int
	LastRunAt       string
	LastStatus      string
	LastMessage     string
	NextRunAt       string // "" means null
	CreatedAt       string
	UpdatedAt       string
}

// StorageBackup is the public JSON view.
type StorageBackup struct {
	ID              string  `json:"id"`
	Name            string  `json:"name"`
	Enabled         bool    `json:"enabled"`
	ConnectionID    string  `json:"connectionId"`
	HostID          string  `json:"hostId"`
	RemotePath      string  `json:"remotePath"`
	Prefix          string  `json:"prefix"`
	IntervalMinutes int     `json:"intervalMinutes"`
	LastRunAt       string  `json:"lastRunAt,omitempty"`
	LastStatus      string  `json:"lastStatus"`
	LastMessage     string  `json:"lastMessage"`
	NextRunAt       *string `json:"nextRunAt"`
	CreatedAt       string  `json:"createdAt"`
	UpdatedAt       string  `json:"updatedAt"`
}

// StorageBackupInput holds create/partial-update payloads.
type StorageBackupInput struct {
	Name            *string      `json:"name"`
	Enabled         *bool        `json:"enabled"`
	ConnectionID    *string      `json:"connectionId"`
	HostID          *string      `json:"hostId"`
	RemotePath      *string      `json:"remotePath"`
	Prefix          *string      `json:"prefix"`
	IntervalMinutes *json.Number `json:"intervalMinutes"`
}

// MinStorageBackupIntervalMinutes returns the minimum allowed interval.
func MinStorageBackupIntervalMinutes() int {
	if strings.TrimSpace(os.Getenv("NEBULA_STORAGE_TEST_MODE")) == "1" {
		return 1
	}
	return 5
}

func toBackupPublic(rec StorageBackupRecord) StorageBackup {
	lastStatus := rec.LastStatus
	if lastStatus == "" {
		lastStatus = "idle"
	}
	interval := rec.IntervalMinutes
	if interval <= 0 {
		interval = 60
	}
	var next *string
	if rec.NextRunAt != "" {
		v := rec.NextRunAt
		next = &v
	}
	return StorageBackup{
		ID: rec.ID, Name: rec.Name, Enabled: rec.Enabled, ConnectionID: rec.ConnectionID,
		HostID: rec.HostID, RemotePath: rec.RemotePath, Prefix: rec.Prefix, IntervalMinutes: interval,
		LastRunAt: rec.LastRunAt, LastStatus: lastStatus, LastMessage: rec.LastMessage,
		NextRunAt: next, CreatedAt: rec.CreatedAt, UpdatedAt: rec.UpdatedAt,
	}
}

const backupCols = `id,name,enabled,connection_id,host_id,remote_path,prefix,interval_minutes,last_run_at,last_status,last_message,next_run_at,created_at,updated_at`

func scanBackup(sc interface{ Scan(...any) error }) (StorageBackupRecord, error) {
	var r StorageBackupRecord
	var enabled int
	err := sc.Scan(&r.ID, &r.Name, &enabled, &r.ConnectionID, &r.HostID, &r.RemotePath, &r.Prefix, &r.IntervalMinutes,
		&r.LastRunAt, &r.LastStatus, &r.LastMessage, &r.NextRunAt, &r.CreatedAt, &r.UpdatedAt)
	r.Enabled = enabled != 0
	return r, err
}

// ListStorageBackupRecords returns raw records sorted by createdAt desc.
func (s *Store) ListStorageBackupRecords() ([]StorageBackupRecord, error) {
	rows, err := s.DB.Query(`SELECT ` + backupCols + ` FROM storage_backups`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []StorageBackupRecord{}
	for rows.Next() {
		r, err := scanBackup(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, r)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	sort.SliceStable(out, func(i, j int) bool {
		if out[i].CreatedAt != out[j].CreatedAt {
			return out[i].CreatedAt > out[j].CreatedAt
		}
		return out[i].ID > out[j].ID
	})
	return out, nil
}

// ListStorageBackups returns public views sorted by createdAt desc.
func (s *Store) ListStorageBackups() ([]StorageBackup, error) {
	recs, err := s.ListStorageBackupRecords()
	if err != nil {
		return nil, err
	}
	out := make([]StorageBackup, 0, len(recs))
	for _, r := range recs {
		out = append(out, toBackupPublic(r))
	}
	return out, nil
}

// GetStorageBackupRecord returns the raw record or nil.
func (s *Store) GetStorageBackupRecord(id string) (*StorageBackupRecord, error) {
	var r StorageBackupRecord
	var enabled int
	err := s.DB.QueryRow(`SELECT `+backupCols+` FROM storage_backups WHERE id=?`, id).Scan(
		&r.ID, &r.Name, &enabled, &r.ConnectionID, &r.HostID, &r.RemotePath, &r.Prefix, &r.IntervalMinutes,
		&r.LastRunAt, &r.LastStatus, &r.LastMessage, &r.NextRunAt, &r.CreatedAt, &r.UpdatedAt)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	r.Enabled = enabled != 0
	return &r, nil
}

// GetStorageBackup returns the public view or nil.
func (s *Store) GetStorageBackup(id string) (*StorageBackup, error) {
	rec, err := s.GetStorageBackupRecord(id)
	if err != nil || rec == nil {
		return nil, err
	}
	p := toBackupPublic(*rec)
	return &p, nil
}

func normalizeRemotePathInput(raw string) (string, bool) {
	value := strings.ReplaceAll(strings.TrimSpace(raw), "\\", "/")
	if value == "" || strings.ContainsRune(value, 0) || len([]rune(value)) > 1024 {
		return "", false
	}
	if !strings.HasPrefix(value, "/") {
		value = "/" + value
	}
	parts := []string{}
	for _, seg := range strings.Split(value, "/") {
		if seg == "" || seg == "." {
			continue
		}
		if seg == ".." {
			if len(parts) > 0 {
				parts = parts[:len(parts)-1]
			}
		} else {
			parts = append(parts, seg)
		}
	}
	return "/" + strings.Join(parts, "/"), true
}

func parseIntervalNumber(n *json.Number) (int, bool) {
	if n == nil {
		return 0, false
	}
	s := strings.TrimSpace(string(*n))
	if s == "" {
		return 0, false
	}
	if i, err := n.Int64(); err == nil {
		return int(i), true
	}
	// accept "10.0" style integers, reject fractions
	if f, err := n.Float64(); err == nil {
		if f == float64(int64(f)) {
			return int(f), true
		}
	}
	return 0, false
}

func validateBackupInput(in StorageBackupInput, partial bool, existing *StorageBackupRecord) ([]string, map[string]any) {
	errs := []string{}
	values := map[string]any{}
	if !partial || in.Name != nil {
		name := strOf(in.Name)
		if name == "" {
			errs = append(errs, "备份任务名称不能为空")
		} else if len([]rune(name)) > 80 {
			errs = append(errs, "备份任务名称不能超过 80 个字符")
		}
		values["name"] = name
	}
	if !partial || in.ConnectionID != nil {
		cid := strOf(in.ConnectionID)
		if cid == "" {
			errs = append(errs, "请选择对象存储连接")
		}
		values["connectionId"] = cid
	}
	if !partial || in.HostID != nil {
		hid := strOf(in.HostID)
		if hid == "" {
			errs = append(errs, "请选择远程主机")
		}
		values["hostId"] = hid
	}
	if !partial || in.RemotePath != nil {
		raw := ""
		if in.RemotePath != nil {
			raw = *in.RemotePath
		}
		rp, ok := normalizeRemotePathInput(raw)
		if !ok {
			errs = append(errs, "远程路径不能为空或格式无效")
		} else {
			values["remotePath"] = rp
		}
	}
	if in.Prefix != nil {
		p, err := NormalizeS3Prefix(*in.Prefix)
		if err != nil {
			errs = append(errs, err.Error())
		} else {
			values["prefix"] = p
		}
	} else if !partial {
		values["prefix"] = ""
	}
	if !partial || in.IntervalMinutes != nil {
		min := MinStorageBackupIntervalMinutes()
		n, ok := parseIntervalNumber(in.IntervalMinutes)
		if !ok || n < min {
			errs = append(errs, "备份间隔不能少于 "+itoa(min)+" 分钟")
		} else if n > 43200 {
			errs = append(errs, "备份间隔不能超过 30 天（43200 分钟）")
		}
		values["intervalMinutes"] = n
	}
	if in.Enabled != nil {
		values["enabled"] = *in.Enabled
	} else if !partial {
		values["enabled"] = true
	}
	return errs, values
}

func itoa(n int) string {
	if n == 0 {
		return "0"
	}
	neg := n < 0
	if neg {
		n = -n
	}
	buf := make([]byte, 0, 8)
	for n > 0 {
		buf = append([]byte{byte('0' + n%10)}, buf...)
		n /= 10
	}
	if neg {
		return "-" + string(buf)
	}
	return string(buf)
}

func nextRunFor(intervalMinutes int, from time.Time) string {
	if intervalMinutes < 1 {
		intervalMinutes = 60
	}
	return from.Add(time.Duration(intervalMinutes) * time.Minute).UTC().Format("2006-01-02T15:04:05.000Z")
}

// CreateStorageBackup validates and inserts a backup task.
func (s *Store) CreateStorageBackup(in StorageBackupInput) (*StorageBackup, string, []string, error) {
	errs, values := validateBackupInput(in, false, nil)
	if len(errs) == 0 {
		cid, _ := values["connectionId"].(string)
		if rec, _ := s.GetStorageConnectionRecord(cid); rec == nil {
			errs = append(errs, "所选的对象存储连接不存在")
		}
		hid, _ := values["hostId"].(string)
		if host, _ := s.GetHostPublic(hid); host == nil {
			errs = append(errs, "所选的主机不存在")
		}
	}
	if len(errs) > 0 {
		return nil, errs[0], errs, nil
	}
	ts := NowISO()
	enabled, _ := values["enabled"].(bool)
	interval, _ := values["intervalMinutes"].(int)
	rec := StorageBackupRecord{
		ID: NewID("bkp"), Name: valueStr(values["name"]), Enabled: enabled,
		ConnectionID: valueStr(values["connectionId"]), HostID: valueStr(values["hostId"]),
		RemotePath: valueStr(values["remotePath"]), Prefix: valueStr(values["prefix"]),
		IntervalMinutes: interval, LastStatus: "idle", LastMessage: "",
		CreatedAt: ts, UpdatedAt: ts,
	}
	if enabled {
		rec.NextRunAt = nextRunFor(interval, time.Now())
	}
	en := 0
	if rec.Enabled {
		en = 1
	}
	_, err := s.DB.Exec(`INSERT INTO storage_backups(`+backupCols+`) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
		rec.ID, rec.Name, en, rec.ConnectionID, rec.HostID, rec.RemotePath, rec.Prefix, rec.IntervalMinutes,
		rec.LastRunAt, rec.LastStatus, rec.LastMessage, rec.NextRunAt, rec.CreatedAt, rec.UpdatedAt)
	if err != nil {
		return nil, "保存备份任务失败", nil, err
	}
	p := toBackupPublic(rec)
	return &p, "", nil, nil
}

// UpdateStorageBackup partially updates a backup task.
func (s *Store) UpdateStorageBackup(id string, in StorageBackupInput) (*StorageBackup, string, []string, int, error) {
	s.Lock()
	defer s.Unlock()
	cur, err := s.GetStorageBackupRecord(id)
	if err != nil {
		return nil, "读取备份任务失败", nil, 500, err
	}
	if cur == nil {
		return nil, "定时备份任务不存在", nil, 404, nil
	}
	errs, values := validateBackupInput(in, true, cur)
	if len(errs) == 0 {
		if in.ConnectionID != nil {
			cid, _ := values["connectionId"].(string)
			if rec, _ := s.GetStorageConnectionRecord(cid); rec == nil {
				errs = append(errs, "所选的对象存储连接不存在")
			}
		}
		if in.HostID != nil {
			hid, _ := values["hostId"].(string)
			if host, _ := s.GetHostPublic(hid); host == nil {
				errs = append(errs, "所选的主机不存在")
			}
		}
	}
	if len(errs) > 0 {
		return nil, errs[0], errs, 400, nil
	}
	next := *cur
	wasEnabled := cur.Enabled
	prevInterval := cur.IntervalMinutes
	if in.Name != nil {
		next.Name = valueStr(values["name"])
	}
	if in.ConnectionID != nil {
		next.ConnectionID = valueStr(values["connectionId"])
	}
	if in.HostID != nil {
		next.HostID = valueStr(values["hostId"])
	}
	if in.RemotePath != nil {
		next.RemotePath = valueStr(values["remotePath"])
	}
	if in.Prefix != nil {
		next.Prefix = valueStr(values["prefix"])
	}
	if in.IntervalMinutes != nil {
		if n, ok := values["intervalMinutes"].(int); ok {
			next.IntervalMinutes = n
		}
	}
	if in.Enabled != nil {
		next.Enabled = *in.Enabled
	}
	nowT := time.Now()
	if !next.Enabled {
		next.NextRunAt = ""
	} else if !wasEnabled || prevInterval != next.IntervalMinutes || next.NextRunAt == "" {
		next.NextRunAt = nextRunFor(next.IntervalMinutes, nowT)
	}
	next.UpdatedAt = NowISO()
	en := 0
	if next.Enabled {
		en = 1
	}
	_, err = s.DB.Exec(`UPDATE storage_backups SET name=?,enabled=?,connection_id=?,host_id=?,remote_path=?,prefix=?,interval_minutes=?,last_run_at=?,last_status=?,last_message=?,next_run_at=?,updated_at=? WHERE id=?`,
		next.Name, en, next.ConnectionID, next.HostID, next.RemotePath, next.Prefix, next.IntervalMinutes,
		next.LastRunAt, next.LastStatus, next.LastMessage, next.NextRunAt, next.UpdatedAt, id)
	if err != nil {
		return nil, "更新备份任务失败", nil, 500, err
	}
	p := toBackupPublic(next)
	return &p, "", nil, 200, nil
}

// DeleteStorageBackup removes a backup task.
func (s *Store) DeleteStorageBackup(id string) (*StorageBackup, string, int, error) {
	s.Lock()
	defer s.Unlock()
	rec, err := s.GetStorageBackupRecord(id)
	if err != nil {
		return nil, "删除备份任务失败", 500, err
	}
	if rec == nil {
		return nil, "定时备份任务不存在", 404, nil
	}
	if _, err := s.DB.Exec(`DELETE FROM storage_backups WHERE id=?`, id); err != nil {
		return nil, "删除备份任务失败", 500, err
	}
	p := toBackupPublic(*rec)
	return &p, "", 200, nil
}

// StorageBackupRunPatch updates runtime fields without recomputing nextRunAt.
type StorageBackupRunPatch struct {
	LastRunAt   *string
	LastStatus  *string
	LastMessage *string
	NextRunAt   *string // non-nil pointer to "" sets NULL
}

// UpdateStorageBackupRun updates run-state fields.
func (s *Store) UpdateStorageBackupRun(id string, patch StorageBackupRunPatch) (*StorageBackup, error) {
	s.Lock()
	defer s.Unlock()
	rec, err := s.GetStorageBackupRecord(id)
	if err != nil || rec == nil {
		return nil, err
	}
	if patch.LastRunAt != nil {
		rec.LastRunAt = *patch.LastRunAt
	}
	if patch.LastStatus != nil {
		rec.LastStatus = *patch.LastStatus
	}
	if patch.LastMessage != nil {
		rec.LastMessage = *patch.LastMessage
	}
	if patch.NextRunAt != nil {
		rec.NextRunAt = *patch.NextRunAt
	}
	_, err = s.DB.Exec(`UPDATE storage_backups SET last_run_at=?,last_status=?,last_message=?,next_run_at=? WHERE id=?`,
		rec.LastRunAt, rec.LastStatus, rec.LastMessage, rec.NextRunAt, id)
	if err != nil {
		return nil, err
	}
	p := toBackupPublic(*rec)
	return &p, nil
}

/* ========================================================================== */
/*                        传输 / 备份任务记录（jobs）                           */
/* ========================================================================== */

const MaxStorageJobs = 100

// SaveStorageJob upserts a job payload and trims the table to the newest 100 rows.
func (s *Store) SaveStorageJob(id, createdAt, payload string) error {
	if s == nil || s.DB == nil {
		return errors.New("数据库未初始化")
	}
	s.Lock()
	defer s.Unlock()
	if _, err := s.DB.Exec(
		`INSERT INTO storage_jobs(id,created_at,payload) VALUES(?,?,?)
		 ON CONFLICT(id) DO UPDATE SET created_at=excluded.created_at, payload=excluded.payload`,
		id, createdAt, payload,
	); err != nil {
		return err
	}
	_, err := s.DB.Exec(`DELETE FROM storage_jobs WHERE seq NOT IN (SELECT seq FROM storage_jobs ORDER BY seq DESC LIMIT ?)`, MaxStorageJobs)
	return err
}

// LoadStorageJobs returns job payloads newest first.
func (s *Store) LoadStorageJobs() ([]string, error) {
	if s == nil || s.DB == nil {
		return nil, nil
	}
	rows, err := s.DB.Query(`SELECT payload FROM storage_jobs ORDER BY created_at DESC, seq DESC`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []string{}
	for rows.Next() {
		var p string
		if err := rows.Scan(&p); err != nil {
			return nil, err
		}
		out = append(out, p)
	}
	return out, rows.Err()
}
