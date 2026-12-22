package nebulaedeploy

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"strings"
	"time"
)

func marshalJSON(v any) string {
	b, err := json.Marshal(v)
	if err != nil {
		return "null"
	}
	return string(b)
}

func unmarshalJSON(raw string, dst any) {
	if strings.TrimSpace(raw) == "" {
		return
	}
	_ = json.Unmarshal([]byte(raw), dst)
}

func isUniqueErr(err error) bool {
	if err == nil {
		return false
	}
	msg := strings.ToLower(err.Error())
	return strings.Contains(msg, "unique constraint") || strings.Contains(msg, "constraint failed") || strings.Contains(msg, "unique")
}

/* ---------------- settings ---------------- */

func (a *App) serverIdentity(ctx context.Context) (string, error) {
	db := a.currentDB()
	if db == nil {
		return "", errDBNotReady
	}
	var id string
	err := queryRowContext(ctx, db, `SELECT value FROM nd_settings WHERE key='serverId'`).Scan(&id)
	if err == nil && strings.TrimSpace(id) != "" {
		a.mu.Lock()
		a.serverID = id
		a.mu.Unlock()
		return id, nil
	}
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return "", err
	}
	id = newID("srv")
	if _, err := db.ExecContext(ctx, `INSERT INTO nd_settings(key,value,updated_at) VALUES('serverId',?,?)
ON CONFLICT(key) DO NOTHING`, id, nowISO()); err != nil {
		return "", err
	}
	// Re-read to win concurrent creation.
	_ = queryRowContext(ctx, db, `SELECT value FROM nd_settings WHERE key='serverId'`).Scan(&id)
	a.mu.Lock()
	a.serverID = id
	a.mu.Unlock()
	return id, nil
}

func (a *App) ServerID() string {
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.serverID
}

func defaultSettings() Settings {
	serverIP := strings.TrimSpace(envVar("NEBULA_DEPLOY_SERVER_IP", ""))
	if serverIP == "" {
		serverIP = detectServerIPFn()
	}
	dnsMode := defaultDNSMode()
	if strings.TrimSpace(envVar("NEBULA_DEPLOY_DNS_MODE", "")) != "" {
		dnsMode = strings.ToLower(strings.TrimSpace(envVar("NEBULA_DEPLOY_DNS_MODE", "")))
	}
	return Settings{
		ACMEEmail:                "",
		ServerIP:                 serverIP,
		AutoHTTPS:                true,
		ProxyPort:                envInt("NEBULA_DEPLOY_PROXY_PORT", defaultProxyPort),
		DNSCheckMode:             dnsMode,
		DNSOnline:                true,
		SnapshotRetentionCount:   5,
		SnapshotRetentionDays:    14,
		PreRecoverRetentionCount: 3,
		BackupRetentionDays:      7,
		AllowExternalMigrations:  false,
		ConfirmTTLMinutes:        30,
		VersionRetentionCount:    10,
		Images:                   defaultImagesMap(),
	}
}

// loadSettings returns the cached plugin settings, loading from nd_settings if needed.
func (a *App) loadSettings(ctx context.Context) (*Settings, error) {
	a.settingsMu.Lock()
	defer a.settingsMu.Unlock()
	if a.settings != nil {
		cp := *a.settings
		return &cp, nil
	}
	db := a.currentDB()
	if db == nil {
		return nil, errDBNotReady
	}
	s := defaultSettings()
	var raw string
	if err := queryRowContext(ctx, db, `SELECT value FROM nd_settings WHERE key='settings'`).Scan(&raw); err == nil && raw != "" {
		_ = json.Unmarshal([]byte(raw), &s)
	}
	// environment overrides for serverIp/proxyPort
	if v := strings.TrimSpace(envVar("NEBULA_DEPLOY_SERVER_IP", "")); v != "" {
		s.ServerIP = v
	}
	if s.ProxyPort <= 0 {
		s.ProxyPort = defaultProxyPort
	}
	if strings.TrimSpace(s.ServerIP) == "" {
		s.ServerIP = detectServerIPFn()
	}
	if strings.TrimSpace(s.DNSCheckMode) == "" {
		s.DNSCheckMode = defaultDNSMode()
	}
	// Backfill the runtime image table for settings saved before it existed.
	if s.Images == nil {
		s.Images = defaultImagesMap()
	} else {
		for k, def := range stackImageDefaults {
			if strings.TrimSpace(s.Images[k]) == "" {
				s.Images[k] = def
			}
		}
	}
	a.settings = &s
	cp := s
	return &cp, nil
}

func (a *App) saveSettings(ctx context.Context, s Settings) error {
	db := a.currentDB()
	if db == nil {
		return errDBNotReady
	}
	if _, err := db.ExecContext(ctx, `INSERT INTO nd_settings(key,value,updated_at) VALUES('settings',?,?)
ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at`, marshalJSON(s), nowISO()); err != nil {
		return err
	}
	a.settingsMu.Lock()
	a.settings = &s
	a.settingsMu.Unlock()
	return nil
}

/* ---------------- tokens ---------------- */

func (a *App) insertToken(ctx context.Context, t *Token) error {
	db := a.currentDB()
	if db == nil {
		return errDBNotReady
	}
	_, err := db.ExecContext(ctx, `INSERT INTO nd_tokens(id,user,name,tier,scopes_json,prefix,token_hash,expires_at,revoked_at,last_used_at,created_at)
VALUES(?,?,?,?,?,?,?,?,?,?,?)`, t.ID, t.User, t.Name, t.Tier, marshalJSON(t.Scopes), t.Prefix, t.TokenHash, t.ExpiresAt, t.RevokedAt, t.LastUsedAt, t.CreatedAt)
	return err
}

func scanToken(row interface{ Scan(...any) error }) (*Token, error) {
	var t Token
	var scopes string
	err := row.Scan(&t.ID, &t.User, &t.Name, &t.Tier, &scopes, &t.Prefix, &t.TokenHash, &t.ExpiresAt, &t.RevokedAt, &t.LastUsedAt, &t.CreatedAt)
	if err != nil {
		return nil, err
	}
	unmarshalJSON(scopes, &t.Scopes)
	if t.Scopes.Applications == nil {
		t.Scopes.Applications = []string{}
	}
	if t.ExpiresAt != "" {
		if exp, ok := parseISO(t.ExpiresAt); ok && time.Now().UTC().After(exp) {
			t.Expired = true
		}
	}
	t.Revoked = t.RevokedAt != ""
	return &t, nil
}

const tokenCols = `id,user,name,tier,scopes_json,prefix,token_hash,expires_at,revoked_at,last_used_at,created_at`

func (a *App) getTokenByID(ctx context.Context, id string) (*Token, error) {
	db := a.currentDB()
	if db == nil {
		return nil, errDBNotReady
	}
	row := queryRowContext(ctx, db, `SELECT `+tokenCols+` FROM nd_tokens WHERE id=?`, id)
	return scanToken(row)
}

func (a *App) getTokenByHash(ctx context.Context, hash string) (*Token, error) {
	db := a.currentDB()
	if db == nil {
		return nil, errDBNotReady
	}
	row := queryRowContext(ctx, db, `SELECT `+tokenCols+` FROM nd_tokens WHERE token_hash=?`, hash)
	return scanToken(row)
}

func (a *App) listTokens(ctx context.Context) ([]Token, error) {
	db := a.currentDB()
	if db == nil {
		return nil, errDBNotReady
	}
	rows, err := db.QueryContext(ctx, `SELECT `+tokenCols+` FROM nd_tokens WHERE revoked_at='' ORDER BY created_at DESC`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []Token{}
	for rows.Next() {
		t, err := scanToken(rows)
		if err != nil {
			continue
		}
		t.TokenHash = ""
		out = append(out, *t)
	}
	return out, nil
}

func (a *App) revokeToken(ctx context.Context, id string) error {
	db := a.currentDB()
	if db == nil {
		return errDBNotReady
	}
	res, err := db.ExecContext(ctx, `UPDATE nd_tokens SET revoked_at=? WHERE id=? AND revoked_at=''`, nowISO(), id)
	if err != nil {
		return err
	}
	n, _ := res.RowsAffected()
	if n == 0 {
		return sql.ErrNoRows
	}
	return nil
}

func (a *App) touchToken(ctx context.Context, id string) {
	db := a.currentDB()
	if db == nil {
		return
	}
	_, _ = db.ExecContext(ctx, `UPDATE nd_tokens SET last_used_at=? WHERE id=?`, nowISO(), id)
}

/* ---------------- apps ---------------- */

const appCols = `id,project_id,user,name,slug,environment,stack,status,current_version,previous_version,port,runtime,quota_json,manifest_yaml,runtime_json,data_size_bytes,created_at,updated_at,deleted_at`

func scanApp(row interface{ Scan(...any) error }) (*AppModel, error) {
	var m AppModel
	var quota string
	err := row.Scan(&m.ID, &m.ProjectID, &m.User, &m.Name, &m.Slug, &m.Environment, &m.Stack, &m.Status,
		&m.CurrentVersion, &m.PreviousVersion, &m.Port, &m.Runtime, &quota, &m.ManifestYAML, &m.RuntimeJSON,
		&m.DataSizeBytes, &m.CreatedAt, &m.UpdatedAt, &m.DeletedAt)
	if err != nil {
		return nil, err
	}
	unmarshalJSON(quota, &m.Quota)
	return &m, nil
}

func (a *App) getApp(ctx context.Context, id string) (*AppModel, error) {
	db := a.currentDB()
	if db == nil {
		return nil, errDBNotReady
	}
	row := queryRowContext(ctx, db, `SELECT `+appCols+` FROM nd_apps WHERE id=? AND deleted_at=''`, id)
	m, err := scanApp(row)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil
	}
	return m, err
}

func (a *App) getAppByName(ctx context.Context, user, name string) (*AppModel, error) {
	db := a.currentDB()
	if db == nil {
		return nil, errDBNotReady
	}
	row := queryRowContext(ctx, db, `SELECT `+appCols+` FROM nd_apps WHERE user=? AND name=? AND deleted_at=''`, user, name)
	m, err := scanApp(row)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil
	}
	return m, err
}

func (a *App) listApps(ctx context.Context, user string) ([]AppModel, error) {
	db := a.currentDB()
	if db == nil {
		return nil, errDBNotReady
	}
	rows, err := db.QueryContext(ctx, `SELECT `+appCols+` FROM nd_apps WHERE user=? AND deleted_at='' ORDER BY created_at DESC`, user)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []AppModel{}
	for rows.Next() {
		m, err := scanApp(rows)
		if err != nil {
			continue
		}
		out = append(out, *m)
	}
	return out, nil
}

func (a *App) insertApp(ctx context.Context, m *AppModel) error {
	db := a.currentDB()
	if db == nil {
		return errDBNotReady
	}
	_, err := db.ExecContext(ctx, `INSERT INTO nd_apps(`+appCols+`) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
		m.ID, m.ProjectID, m.User, m.Name, m.Slug, m.Environment, m.Stack, m.Status, m.CurrentVersion, m.PreviousVersion,
		m.Port, m.Runtime, marshalJSON(m.Quota), m.ManifestYAML, m.RuntimeJSON, m.DataSizeBytes, m.CreatedAt, m.UpdatedAt, m.DeletedAt)
	return err
}

func (a *App) updateApp(ctx context.Context, m *AppModel) error {
	db := a.currentDB()
	if db == nil {
		return errDBNotReady
	}
	m.UpdatedAt = nowISO()
	_, err := db.ExecContext(ctx, `UPDATE nd_apps SET project_id=?,name=?,slug=?,environment=?,stack=?,status=?,current_version=?,previous_version=?,port=?,runtime=?,quota_json=?,manifest_yaml=?,runtime_json=?,data_size_bytes=?,updated_at=?,deleted_at=? WHERE id=?`,
		m.ProjectID, m.Name, m.Slug, m.Environment, m.Stack, m.Status, m.CurrentVersion, m.PreviousVersion, m.Port, m.Runtime,
		marshalJSON(m.Quota), m.ManifestYAML, m.RuntimeJSON, m.DataSizeBytes, m.UpdatedAt, m.DeletedAt, m.ID)
	return err
}

func (a *App) softDeleteApp(ctx context.Context, id string) error {
	db := a.currentDB()
	if db == nil {
		return errDBNotReady
	}
	_, err := db.ExecContext(ctx, `UPDATE nd_apps SET deleted_at=?, status='deleted', updated_at=? WHERE id=?`, nowISO(), nowISO(), id)
	return err
}

/* ---------------- ports ---------------- */

func (a *App) allocPort(ctx context.Context, appID, kind string) (int, error) {
	db := a.currentDB()
	if db == nil {
		return 0, errDBNotReady
	}
	lo := envInt("NEBULA_DEPLOY_PORT_MIN", defaultPortMin)
	hi := envInt("NEBULA_DEPLOY_PORT_MAX", defaultPortMax)
	// Find an unused port; insert row with PK conflict retry.
	for p := lo; p <= hi; p++ {
		res, err := db.ExecContext(ctx, `INSERT INTO nd_ports(port,app_id,kind,reserved_until,created_at) VALUES(?,?,?,?,?)
ON CONFLICT(port) DO NOTHING`, p, appID, kind, "", nowISO())
		if err != nil {
			return 0, err
		}
		// Only a freshly inserted row is a new allocation; existing rows (even
		// owned by the same app, e.g. the still-serving old version) are skipped.
		if n, _ := res.RowsAffected(); n > 0 {
			return p, nil
		}
	}
	return 0, errors.New("端口池已耗尽")
}

func (a *App) releasePort(ctx context.Context, port int, appID string) {
	db := a.currentDB()
	if db == nil {
		return
	}
	_, _ = db.ExecContext(ctx, `DELETE FROM nd_ports WHERE port=? AND app_id=?`, port, appID)
}

func (a *App) reservePort(ctx context.Context, appID, kind string, ttl time.Duration) (int, error) {
	p, err := a.allocPort(ctx, appID, kind)
	if err != nil {
		return 0, err
	}
	db := a.currentDB()
	if db != nil {
		_, _ = db.ExecContext(ctx, `UPDATE nd_ports SET reserved_until=? WHERE port=?`, time.Now().UTC().Add(ttl).Format(time.RFC3339), p)
	}
	return p, nil
}

/* ---------------- releases ---------------- */

func (a *App) insertRelease(ctx context.Context, r *Release) error {
	db := a.currentDB()
	if db == nil {
		return errDBNotReady
	}
	_, err := db.ExecContext(ctx, `INSERT INTO nd_releases(app_id,version,bundle_id,bundle_json,hashes_json,path,status,created_at) VALUES(?,?,?,?,?,?,?,?)`,
		r.AppID, r.Version, r.BundleID, marshalJSON(r.Bundle), marshalJSON(r.Hashes), r.Path, r.Status, r.CreatedAt)
	return err
}

func (a *App) getRelease(ctx context.Context, appID string, version int) (*Release, error) {
	db := a.currentDB()
	if db == nil {
		return nil, errDBNotReady
	}
	var r Release
	var bj, hj string
	err := queryRowContext(ctx, db, `SELECT app_id,version,bundle_id,bundle_json,hashes_json,path,status,created_at FROM nd_releases WHERE app_id=? AND version=?`, appID, version).
		Scan(&r.AppID, &r.Version, &r.BundleID, &bj, &hj, &r.Path, &r.Status, &r.CreatedAt)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	unmarshalJSON(bj, &r.Bundle)
	unmarshalJSON(hj, &r.Hashes)
	return &r, nil
}

func (a *App) listReleases(ctx context.Context, appID string) ([]Release, error) {
	db := a.currentDB()
	if db == nil {
		return nil, errDBNotReady
	}
	rows, err := db.QueryContext(ctx, `SELECT app_id,version,bundle_id,bundle_json,hashes_json,path,status,created_at FROM nd_releases WHERE app_id=? ORDER BY version DESC`, appID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []Release{}
	for rows.Next() {
		var r Release
		var bj, hj string
		if err := rows.Scan(&r.AppID, &r.Version, &r.BundleID, &bj, &hj, &r.Path, &r.Status, &r.CreatedAt); err != nil {
			continue
		}
		unmarshalJSON(bj, &r.Bundle)
		unmarshalJSON(hj, &r.Hashes)
		out = append(out, r)
	}
	return out, nil
}

func (a *App) setReleaseStatus(ctx context.Context, appID string, version int, status string) {
	db := a.currentDB()
	if db == nil {
		return
	}
	_, _ = db.ExecContext(ctx, `UPDATE nd_releases SET status=? WHERE app_id=? AND version=?`, status, appID, version)
}

func (a *App) maxReleaseVersion(ctx context.Context, appID string) int {
	db := a.currentDB()
	if db == nil {
		return 0
	}
	var v sql.NullInt64
	_ = queryRowContext(ctx, db, `SELECT MAX(version) FROM nd_releases WHERE app_id=?`, appID).Scan(&v)
	return int(v.Int64)
}

/* ---------------- deployments ---------------- */

const deploymentCols = `id,app_id,version,kind,status,bundle_id,changed_json,snapshot_id,stages_json,health_json,error_code,error_message,error_detail_json,rollback_to,started_at,finished_at`

func scanDeployment(row interface{ Scan(...any) error }) (*Deployment, error) {
	var d Deployment
	var changed, stages, health, detail string
	err := row.Scan(&d.ID, &d.AppID, &d.Version, &d.Kind, &d.Status, &d.BundleID, &changed, &d.SnapshotID, &stages, &health,
		&d.ErrorCode, &d.ErrorMessage, &detail, &d.RollbackTo, &d.StartedAt, &d.FinishedAt)
	if err != nil {
		return nil, err
	}
	unmarshalJSON(changed, &d.Changed)
	unmarshalJSON(stages, &d.Stages)
	unmarshalJSON(health, &d.Health)
	unmarshalJSON(detail, &d.ErrorDetail)
	if d.Stages == nil {
		d.Stages = []StageInfo{}
	}
	return &d, nil
}

func (a *App) insertDeployment(ctx context.Context, d *Deployment) error {
	db := a.currentDB()
	if db == nil {
		return errDBNotReady
	}
	if d.Stages == nil {
		d.Stages = []StageInfo{}
	}
	_, err := db.ExecContext(ctx, `INSERT INTO nd_deployments(`+deploymentCols+`) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
		d.ID, d.AppID, d.Version, d.Kind, d.Status, d.BundleID, marshalJSON(d.Changed), d.SnapshotID, marshalJSON(d.Stages),
		marshalJSON(d.Health), d.ErrorCode, d.ErrorMessage, marshalJSON(d.ErrorDetail), d.RollbackTo, d.StartedAt, d.FinishedAt)
	return err
}

func (a *App) updateDeployment(ctx context.Context, d *Deployment) error {
	db := a.currentDB()
	if db == nil {
		return errDBNotReady
	}
	_, err := db.ExecContext(ctx, `UPDATE nd_deployments SET version=?,status=?,changed_json=?,snapshot_id=?,stages_json=?,health_json=?,error_code=?,error_message=?,error_detail_json=?,rollback_to=?,finished_at=? WHERE id=?`,
		d.Version, d.Status, marshalJSON(d.Changed), d.SnapshotID, marshalJSON(d.Stages), marshalJSON(d.Health), d.ErrorCode, d.ErrorMessage,
		marshalJSON(d.ErrorDetail), d.RollbackTo, d.FinishedAt, d.ID)
	return err
}

func (a *App) getDeployment(ctx context.Context, id string) (*Deployment, error) {
	db := a.currentDB()
	if db == nil {
		return nil, errDBNotReady
	}
	row := queryRowContext(ctx, db, `SELECT `+deploymentCols+` FROM nd_deployments WHERE id=?`, id)
	d, err := scanDeployment(row)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil
	}
	return d, err
}

func (a *App) listDeployments(ctx context.Context, appID string, limit int) ([]Deployment, error) {
	db := a.currentDB()
	if db == nil {
		return nil, errDBNotReady
	}
	if limit <= 0 || limit > 100 {
		limit = 50
	}
	rows, err := db.QueryContext(ctx, `SELECT `+deploymentCols+` FROM nd_deployments WHERE app_id=? ORDER BY started_at DESC LIMIT ?`, appID, limit)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []Deployment{}
	for rows.Next() {
		d, err := scanDeployment(rows)
		if err != nil {
			continue
		}
		out = append(out, *d)
	}
	return out, nil
}

func (a *App) lastDeployment(ctx context.Context, appID string) (*Deployment, error) {
	list, err := a.listDeployments(ctx, appID, 1)
	if err != nil || len(list) == 0 {
		return nil, err
	}
	return &list[0], nil
}

/* ---------------- snapshots ---------------- */

func (a *App) insertSnapshot(ctx context.Context, s *Snapshot) error {
	db := a.currentDB()
	if db == nil {
		return errDBNotReady
	}
	if s.DBs == nil {
		s.DBs = []SnapshotDBInfo{}
	}
	_, err := db.ExecContext(ctx, `INSERT INTO nd_snapshots(id,app_id,kind,from_version,label,path,data_sha256,dbs_json,size_bytes,created_at,expires_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)`,
		s.ID, s.AppID, s.Kind, s.FromVersion, s.Label, s.Path, s.DataSHA256, marshalJSON(s.DBs), s.SizeBytes, s.CreatedAt, s.ExpiresAt)
	return err
}

func scanSnapshot(row interface{ Scan(...any) error }) (*Snapshot, error) {
	var s Snapshot
	var dbs string
	err := row.Scan(&s.ID, &s.AppID, &s.Kind, &s.FromVersion, &s.Label, &s.Path, &s.DataSHA256, &dbs, &s.SizeBytes, &s.CreatedAt, &s.ExpiresAt)
	if err != nil {
		return nil, err
	}
	unmarshalJSON(dbs, &s.DBs)
	if s.DBs == nil {
		s.DBs = []SnapshotDBInfo{}
	}
	enrichSnapshotFromMeta(&s)
	return &s, nil
}

func (a *App) getSnapshot(ctx context.Context, id string) (*Snapshot, error) {
	db := a.currentDB()
	if db == nil {
		return nil, errDBNotReady
	}
	row := queryRowContext(ctx, db, `SELECT id,app_id,kind,from_version,label,path,data_sha256,dbs_json,size_bytes,created_at,expires_at FROM nd_snapshots WHERE id=?`, id)
	s, err := scanSnapshot(row)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil
	}
	return s, err
}

func (a *App) listSnapshots(ctx context.Context, appID string, kind string) ([]Snapshot, error) {
	db := a.currentDB()
	if db == nil {
		return nil, errDBNotReady
	}
	q := `SELECT id,app_id,kind,from_version,label,path,data_sha256,dbs_json,size_bytes,created_at,expires_at FROM nd_snapshots WHERE app_id=?`
	args := []any{appID}
	if kind != "" {
		q += ` AND kind=?`
		args = append(args, kind)
	}
	q += ` ORDER BY created_at DESC`
	rows, err := db.QueryContext(ctx, q, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []Snapshot{}
	for rows.Next() {
		s, err := scanSnapshot(rows)
		if err != nil {
			continue
		}
		out = append(out, *s)
	}
	return out, nil
}

func (a *App) deleteSnapshot(ctx context.Context, id string) {
	db := a.currentDB()
	if db == nil {
		return
	}
	_, _ = db.ExecContext(ctx, `DELETE FROM nd_snapshots WHERE id=?`, id)
}

/* ---------------- migrations ---------------- */

func (a *App) recordMigration(ctx context.Context, appID string, version int, name, sha, dbKey, status, errMsg string) {
	db := a.currentDB()
	if db == nil {
		return
	}
	_, _ = db.ExecContext(ctx, `INSERT INTO nd_migrations(app_id,version,name,sha256,db_key,status,applied_at,error) VALUES(?,?,?,?,?,?,?,?)`,
		appID, version, name, sha, dbKey, status, nowISO(), errMsg)
}

func (a *App) migrationApplied(ctx context.Context, appID, name, sha string) bool {
	db := a.currentDB()
	if db == nil {
		return false
	}
	var n int
	_ = queryRowContext(ctx, db, `SELECT COUNT(1) FROM nd_migrations WHERE app_id=? AND name=? AND sha256=? AND status='applied'`, appID, name, sha).Scan(&n)
	return n > 0
}

/* ---------------- databases ---------------- */

const dbCols = `id,user,name,engine,mode,version,app_id,container,port,db_name,username,password_enc,external_url_enc,status,quota_mb,size_bytes,created_at,updated_at,deleted_at`

func scanDatabase(row interface{ Scan(...any) error }) (*Database, error) {
	var d Database
	err := row.Scan(&d.ID, &d.User, &d.Name, &d.Engine, &d.Mode, &d.Version, &d.AppID, &d.Container, &d.Port, &d.DBName, &d.Username,
		&d.PasswordEnc, &d.ExternalURLEnc, &d.Status, &d.QuotaMb, &d.SizeBytes, &d.CreatedAt, &d.UpdatedAt, &d.DeletedAt)
	if err != nil {
		return nil, err
	}
	return &d, nil
}

func (a *App) getDatabase(ctx context.Context, id string) (*Database, error) {
	db := a.currentDB()
	if db == nil {
		return nil, errDBNotReady
	}
	row := queryRowContext(ctx, db, `SELECT `+dbCols+` FROM nd_databases WHERE id=? AND deleted_at=''`, id)
	d, err := scanDatabase(row)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil
	}
	return d, err
}

func (a *App) getDatabaseByName(ctx context.Context, user, name string) (*Database, error) {
	db := a.currentDB()
	if db == nil {
		return nil, errDBNotReady
	}
	row := queryRowContext(ctx, db, `SELECT `+dbCols+` FROM nd_databases WHERE user=? AND name=? AND deleted_at=''`, user, name)
	d, err := scanDatabase(row)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil
	}
	return d, err
}

func (a *App) listDatabases(ctx context.Context, user string) ([]Database, error) {
	db := a.currentDB()
	if db == nil {
		return nil, errDBNotReady
	}
	rows, err := db.QueryContext(ctx, `SELECT `+dbCols+` FROM nd_databases WHERE user=? AND deleted_at='' ORDER BY created_at DESC`, user)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []Database{}
	for rows.Next() {
		d, err := scanDatabase(rows)
		if err != nil {
			continue
		}
		out = append(out, *d)
	}
	return out, nil
}

func (a *App) insertDatabase(ctx context.Context, d *Database) error {
	db := a.currentDB()
	if db == nil {
		return errDBNotReady
	}
	_, err := db.ExecContext(ctx, `INSERT INTO nd_databases(`+dbCols+`) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
		d.ID, d.User, d.Name, d.Engine, d.Mode, d.Version, d.AppID, d.Container, d.Port, d.DBName, d.Username, d.PasswordEnc,
		d.ExternalURLEnc, d.Status, d.QuotaMb, d.SizeBytes, d.CreatedAt, d.UpdatedAt, d.DeletedAt)
	return err
}

func (a *App) updateDatabase(ctx context.Context, d *Database) error {
	db := a.currentDB()
	if db == nil {
		return errDBNotReady
	}
	d.UpdatedAt = nowISO()
	_, err := db.ExecContext(ctx, `UPDATE nd_databases SET version=?,container=?,port=?,db_name=?,username=?,password_enc=?,external_url_enc=?,status=?,quota_mb=?,size_bytes=?,updated_at=?,deleted_at=? WHERE id=?`,
		d.Version, d.Container, d.Port, d.DBName, d.Username, d.PasswordEnc, d.ExternalURLEnc, d.Status, d.QuotaMb, d.SizeBytes, d.UpdatedAt, d.DeletedAt, d.ID)
	return err
}

func (a *App) bindAppDatabase(ctx context.Context, b *AppDatabase) error {
	db := a.currentDB()
	if db == nil {
		return errDBNotReady
	}
	_, err := db.ExecContext(ctx, `INSERT INTO nd_app_databases(app_id,db_key,db_id,env_json,created_at) VALUES(?,?,?,?,?)
ON CONFLICT(app_id,db_key) DO UPDATE SET db_id=excluded.db_id, env_json=excluded.env_json`, b.AppID, b.DBKey, b.DBID, marshalJSON(b.Env), b.CreatedAt)
	return err
}

func (a *App) listAppDatabases(ctx context.Context, appID string) ([]AppDatabase, error) {
	db := a.currentDB()
	if db == nil {
		return nil, errDBNotReady
	}
	rows, err := db.QueryContext(ctx, `SELECT app_id,db_key,db_id,env_json,created_at FROM nd_app_databases WHERE app_id=? ORDER BY db_key`, appID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []AppDatabase{}
	for rows.Next() {
		var b AppDatabase
		var env string
		if err := rows.Scan(&b.AppID, &b.DBKey, &b.DBID, &env, &b.CreatedAt); err != nil {
			continue
		}
		unmarshalJSON(env, &b.Env)
		out = append(out, b)
	}
	return out, nil
}

func (a *App) listDBBindings(ctx context.Context, dbID string) ([]AppDatabase, error) {
	db := a.currentDB()
	if db == nil {
		return nil, errDBNotReady
	}
	rows, err := db.QueryContext(ctx, `SELECT app_id,db_key,db_id,env_json,created_at FROM nd_app_databases WHERE db_id=?`, dbID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []AppDatabase{}
	for rows.Next() {
		var b AppDatabase
		var env string
		if err := rows.Scan(&b.AppID, &b.DBKey, &b.DBID, &env, &b.CreatedAt); err != nil {
			continue
		}
		unmarshalJSON(env, &b.Env)
		out = append(out, b)
	}
	return out, nil
}

func (a *App) unbindAppDatabases(ctx context.Context, appID string) {
	db := a.currentDB()
	if db == nil {
		return
	}
	_, _ = db.ExecContext(ctx, `DELETE FROM nd_app_databases WHERE app_id=?`, appID)
}

func (a *App) deleteAppDatabaseBinding(ctx context.Context, dbID string) {
	db := a.currentDB()
	if db == nil {
		return
	}
	_, _ = db.ExecContext(ctx, `DELETE FROM nd_app_databases WHERE db_id=?`, dbID)
}

/* ---------------- backups ---------------- */

func (a *App) insertBackup(ctx context.Context, b *Backup) error {
	db := a.currentDB()
	if db == nil {
		return errDBNotReady
	}
	_, err := db.ExecContext(ctx, `INSERT INTO nd_backups(id,db_id,file,size_bytes,sha256,kind,status,created_at) VALUES(?,?,?,?,?,?,?,?)`,
		b.ID, b.DBID, b.File, b.SizeBytes, b.SHA256, b.Kind, b.Status, b.CreatedAt)
	if err == nil && b.Label != "" {
		_, _ = db.ExecContext(ctx, `INSERT INTO nd_backup_meta(backup_id,label,expires_at,updated_at) VALUES(?,?,?,?)
ON CONFLICT(backup_id) DO UPDATE SET label=excluded.label, updated_at=excluded.updated_at`, b.ID, b.Label, "", nowISO())
	}
	return err
}

func (a *App) getBackup(ctx context.Context, id string) (*Backup, error) {
	db := a.currentDB()
	if db == nil {
		return nil, errDBNotReady
	}
	var b Backup
	err := queryRowContext(ctx, db, `SELECT id,db_id,file,size_bytes,sha256,kind,status,created_at,COALESCE((SELECT label FROM nd_backup_meta m WHERE m.backup_id=nd_backups.id),'') FROM nd_backups WHERE id=?`, id).
		Scan(&b.ID, &b.DBID, &b.File, &b.SizeBytes, &b.SHA256, &b.Kind, &b.Status, &b.CreatedAt, &b.Label)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	return &b, nil
}

func (a *App) listBackups(ctx context.Context, dbID string) ([]Backup, error) {
	db := a.currentDB()
	if db == nil {
		return nil, errDBNotReady
	}
	rows, err := db.QueryContext(ctx, `SELECT id,db_id,file,size_bytes,sha256,kind,status,created_at,COALESCE((SELECT label FROM nd_backup_meta m WHERE m.backup_id=nd_backups.id),'') FROM nd_backups WHERE db_id=? ORDER BY created_at DESC`, dbID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []Backup{}
	for rows.Next() {
		var b Backup
		if err := rows.Scan(&b.ID, &b.DBID, &b.File, &b.SizeBytes, &b.SHA256, &b.Kind, &b.Status, &b.CreatedAt, &b.Label); err != nil {
			continue
		}
		out = append(out, b)
	}
	return out, nil
}

func (a *App) deleteBackupRow(ctx context.Context, id string) {
	db := a.currentDB()
	if db == nil {
		return
	}
	_, _ = db.ExecContext(ctx, `DELETE FROM nd_backups WHERE id=?`, id)
	_, _ = db.ExecContext(ctx, `DELETE FROM nd_backup_meta WHERE backup_id=?`, id)
}

/* ---------------- domains ---------------- */

const domainCols = `id,app_id,domain,is_primary,status,dns_ok,resolved_ips_json,cert_path,key_path,cert_expires_at,last_error,last_check_at,created_at,updated_at,unbound_at,www,cert_serial,cert_issuer`

func scanDomain(row interface{ Scan(...any) error }) (*Domain, error) {
	var d Domain
	var ips string
	var primary, dnsok, www int
	err := row.Scan(&d.ID, &d.AppID, &d.Domain, &primary, &d.Status, &dnsok, &ips, &d.CertPath, &d.KeyPath, &d.CertExpiresAt,
		&d.LastError, &d.LastCheckAt, &d.CreatedAt, &d.UpdatedAt, &d.UnboundAt, &www, &d.CertSerial, &d.CertIssuer)
	if err != nil {
		return nil, err
	}
	d.IsPrimary = primary != 0
	d.DNSOK = dnsok != 0
	d.WWW = www != 0
	unmarshalJSON(ips, &d.ResolvedIPs)
	if d.ResolvedIPs == nil {
		d.ResolvedIPs = []string{}
	}
	return &d, nil
}

func (a *App) getDomainByID(ctx context.Context, id string) (*Domain, error) {
	db := a.currentDB()
	if db == nil {
		return nil, errDBNotReady
	}
	row := queryRowContext(ctx, db, `SELECT `+domainCols+` FROM nd_domains WHERE id=?`, id)
	d, err := scanDomain(row)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil
	}
	return d, err
}

func (a *App) getDomainByName(ctx context.Context, domain string) (*Domain, error) {
	db := a.currentDB()
	if db == nil {
		return nil, errDBNotReady
	}
	row := queryRowContext(ctx, db, `SELECT `+domainCols+` FROM nd_domains WHERE domain=?`, strings.ToLower(domain))
	d, err := scanDomain(row)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil
	}
	return d, err
}

func (a *App) listDomains(ctx context.Context, appID string, includeUnbound bool) ([]Domain, error) {
	db := a.currentDB()
	if db == nil {
		return nil, errDBNotReady
	}
	q := `SELECT ` + domainCols + ` FROM nd_domains WHERE app_id=?`
	if !includeUnbound {
		q += ` AND unbound_at=''`
	}
	q += ` ORDER BY created_at ASC`
	rows, err := db.QueryContext(ctx, q, appID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []Domain{}
	for rows.Next() {
		d, err := scanDomain(rows)
		if err != nil {
			continue
		}
		out = append(out, *d)
	}
	return out, nil
}

func (a *App) insertDomain(ctx context.Context, d *Domain) error {
	db := a.currentDB()
	if db == nil {
		return errDBNotReady
	}
	_, err := db.ExecContext(ctx, `INSERT INTO nd_domains(`+domainCols+`) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
		d.ID, d.AppID, d.Domain, boolInt(d.IsPrimary), d.Status, boolInt(d.DNSOK), marshalJSON(d.ResolvedIPs), d.CertPath, d.KeyPath,
		d.CertExpiresAt, d.LastError, d.LastCheckAt, d.CreatedAt, d.UpdatedAt, d.UnboundAt, boolInt(d.WWW), d.CertSerial, d.CertIssuer)
	return err
}

func (a *App) updateDomain(ctx context.Context, d *Domain) error {
	db := a.currentDB()
	if db == nil {
		return errDBNotReady
	}
	d.UpdatedAt = nowISO()
	_, err := db.ExecContext(ctx, `UPDATE nd_domains SET is_primary=?,status=?,dns_ok=?,resolved_ips_json=?,cert_path=?,key_path=?,cert_expires_at=?,cert_serial=?,cert_issuer=?,last_error=?,last_check_at=?,updated_at=?,unbound_at=?,www=? WHERE id=?`,
		boolInt(d.IsPrimary), d.Status, boolInt(d.DNSOK), marshalJSON(d.ResolvedIPs), d.CertPath, d.KeyPath, d.CertExpiresAt, d.CertSerial, d.CertIssuer, d.LastError, d.LastCheckAt, d.UpdatedAt, d.UnboundAt, boolInt(d.WWW), d.ID)
	return err
}

func boolInt(b bool) int {
	if b {
		return 1
	}
	return 0
}

/* ---------------- confirmations ---------------- */

const confirmCols = `id,app_id,db_id,token_id,user,action,title,summary,risk,payload_json,status,requires_second,second_confirmed_at,result_json,error_code,error_detail,confirm_url,created_at,expires_at,decided_at,decided_by`

func scanConfirmation(row interface{ Scan(...any) error }) (*Confirmation, error) {
	var c Confirmation
	var payload, result string
	var req int
	err := row.Scan(&c.ID, &c.AppID, &c.DBID, &c.TokenID, &c.User, &c.Action, &c.Title, &c.Summary, &c.Risk, &payload, &c.Status,
		&req, &c.SecondConfirmedAt, &result, &c.ErrorCode, &c.ErrorDetail, &c.ConfirmURL, &c.CreatedAt, &c.ExpiresAt, &c.DecidedAt, &c.DecidedBy)
	if err != nil {
		return nil, err
	}
	c.RequiresSecond = req != 0
	unmarshalJSON(payload, &c.Payload)
	unmarshalJSON(result, &c.Result)
	return &c, nil
}

func (a *App) insertConfirmation(ctx context.Context, c *Confirmation) error {
	db := a.currentDB()
	if db == nil {
		return errDBNotReady
	}
	_, err := db.ExecContext(ctx, `INSERT INTO nd_confirmations(`+confirmCols+`) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
		c.ID, c.AppID, c.DBID, c.TokenID, c.User, c.Action, c.Title, c.Summary, c.Risk, marshalJSON(c.Payload), c.Status,
		boolInt(c.RequiresSecond), c.SecondConfirmedAt, marshalJSON(c.Result), c.ErrorCode, c.ErrorDetail, c.ConfirmURL,
		c.CreatedAt, c.ExpiresAt, c.DecidedAt, c.DecidedBy)
	return err
}

func (a *App) getConfirmation(ctx context.Context, id string) (*Confirmation, error) {
	db := a.currentDB()
	if db == nil {
		return nil, errDBNotReady
	}
	row := queryRowContext(ctx, db, `SELECT `+confirmCols+` FROM nd_confirmations WHERE id=?`, id)
	c, err := scanConfirmation(row)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil
	}
	return c, err
}

func (a *App) updateConfirmation(ctx context.Context, c *Confirmation) error {
	db := a.currentDB()
	if db == nil {
		return errDBNotReady
	}
	_, err := db.ExecContext(ctx, `UPDATE nd_confirmations SET status=?,second_confirmed_at=?,result_json=?,error_code=?,error_detail=?,decided_at=?,decided_by=? WHERE id=?`,
		c.Status, c.SecondConfirmedAt, marshalJSON(c.Result), c.ErrorCode, c.ErrorDetail, c.DecidedAt, c.DecidedBy, c.ID)
	return err
}

// claimConfirmation atomically transitions a confirmation from pending to
// executing. It returns (true, nil) only for the single caller whose UPDATE
// matched the pending row; concurrent approvers get (false, nil) and must
// respond with a conflict instead of executing the action again.
func (a *App) claimConfirmation(ctx context.Context, id, decidedAt, decidedBy, secondConfirmedAt string) (bool, error) {
	db := a.currentDB()
	if db == nil {
		return false, errDBNotReady
	}
	res, err := db.ExecContext(ctx, `UPDATE nd_confirmations SET status='executing', decided_at=?, decided_by=?, second_confirmed_at=? WHERE id=? AND status='pending'`,
		decidedAt, decidedBy, secondConfirmedAt, id)
	if err != nil {
		return false, err
	}
	n, err := res.RowsAffected()
	if err != nil {
		return false, err
	}
	return n == 1, nil
}

func (a *App) listConfirmations(ctx context.Context, status string, appID string) ([]Confirmation, error) {
	db := a.currentDB()
	if db == nil {
		return nil, errDBNotReady
	}
	q := `SELECT ` + confirmCols + ` FROM nd_confirmations`
	conds := []string{}
	args := []any{}
	if status != "" && status != "all" {
		conds = append(conds, "status=?")
		args = append(args, status)
	}
	if appID != "" {
		conds = append(conds, "app_id=?")
		args = append(args, appID)
	}
	if len(conds) > 0 {
		q += " WHERE " + strings.Join(conds, " AND ")
	}
	q += ` ORDER BY created_at DESC LIMIT 200`
	rows, err := db.QueryContext(ctx, q, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []Confirmation{}
	for rows.Next() {
		c, err := scanConfirmation(rows)
		if err != nil {
			continue
		}
		out = append(out, *c)
	}
	return out, nil
}

func (a *App) findPendingConfirmation(ctx context.Context, action, appID, dbID string) *Confirmation {
	list, err := a.listConfirmations(ctx, "pending", appID)
	if err != nil {
		return nil
	}
	for i := range list {
		c := &list[i]
		if c.Action != action {
			continue
		}
		if dbID != "" && c.DBID != dbID {
			continue
		}
		if exp, ok := parseISO(c.ExpiresAt); ok && time.Now().UTC().After(exp) {
			continue
		}
		return c
	}
	return nil
}

func (a *App) expireConfirmations(ctx context.Context) {
	db := a.currentDB()
	if db == nil {
		return
	}
	now := nowISO()
	var expired []Confirmation
	if rows, err := db.QueryContext(ctx, `SELECT id,app_id,action,title,user,confirm_url,requires_second FROM nd_confirmations WHERE status='pending' AND expires_at<>'' AND expires_at < ?`, now); err == nil {
		for rows.Next() {
			var c Confirmation
			var reqSecond int
			if rows.Scan(&c.ID, &c.AppID, &c.Action, &c.Title, &c.User, &c.ConfirmURL, &reqSecond) == nil {
				c.RequiresSecond = reqSecond != 0
				c.Status = "expired"
				c.DecidedAt = now
				expired = append(expired, c)
			}
		}
		rows.Close()
	}
	if _, err := db.ExecContext(ctx, `UPDATE nd_confirmations SET status='expired', decided_at=? WHERE status='pending' AND expires_at<>'' AND expires_at < ?`, now, now); err != nil {
		return
	}
	for i := range expired {
		c := &expired[i]
		a.emitConfirmation(ctx, c, "expired", "待确认请求已过期："+c.Title)
		if c.User != "" {
			a.audit(ctx, "system", "", c.AppID, "confirm_expired", RiskConfirm, true, "待确认请求过期："+c.Action+"（"+c.Title+"）", map[string]any{"confirmationId": c.ID})
		}
	}
}

/* ---------------- audit ---------------- */

func (a *App) insertAudit(ctx context.Context, r *AuditRow) error {
	db := a.currentDB()
	if db == nil {
		return errDBNotReady
	}
	_, err := db.ExecContext(ctx, `INSERT INTO nd_audit(id,ts,user,actor,token_id,app_id,action,risk,ok,summary,meta_json) VALUES(?,?,?,?,?,?,?,?,?,?,?)`,
		r.ID, r.TS, r.User, r.Actor, r.TokenID, r.AppID, r.Action, r.Risk, boolInt(r.OK), r.Summary, marshalJSON(r.Meta))
	if err == nil {
		// keep table bounded
		_, _ = db.ExecContext(ctx, `DELETE FROM nd_audit WHERE id IN (SELECT id FROM nd_audit ORDER BY ts DESC LIMIT -1 OFFSET 5000)`)
	}
	return err
}

func (a *App) listAudit(ctx context.Context, limit int) ([]AuditRow, error) {
	db := a.currentDB()
	if db == nil {
		return nil, errDBNotReady
	}
	if limit <= 0 || limit > 500 {
		limit = 100
	}
	rows, err := db.QueryContext(ctx, `SELECT id,ts,user,actor,token_id,app_id,action,risk,ok,summary,meta_json FROM nd_audit ORDER BY ts DESC LIMIT ?`, limit)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []AuditRow{}
	for rows.Next() {
		var r AuditRow
		var meta string
		var ok int
		if err := rows.Scan(&r.ID, &r.TS, &r.User, &r.Actor, &r.TokenID, &r.AppID, &r.Action, &r.Risk, &ok, &r.Summary, &meta); err != nil {
			continue
		}
		r.OK = ok != 0
		unmarshalJSON(meta, &r.Meta)
		out = append(out, r)
	}
	return out, nil
}
