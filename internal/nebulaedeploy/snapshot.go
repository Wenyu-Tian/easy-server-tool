package nebulaedeploy

import (
	"context"
	"database/sql"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"time"
)

/*
 * Pre-deploy / pre-recover / manual snapshots (CONTRACT §5.3, §5.5).
 *
 * Snapshot directory layout:
 *   <app>/backups/<kind>/snp_<hh>_v<fromVersion>/
 *     data.tar.gz          tar.gz of <app>/data/
 *     dbs/<dbKey>.sql.gz   dump of each bound managed database (gzip)
 *     meta.json            snapshotId, version, fromVersion, targetVersion,
 *                          bundleId, createdAt, dataSha256, dbs[], externalDbs[],
 *                          migrations[] (applied history at snapshot time), warnings[]
 */

// SnapshotMeta is the meta.json document written into every snapshot directory.
type SnapshotMeta struct {
	SnapshotID    string           `json:"snapshotId"`
	AppID         string           `json:"appId"`
	AppName       string           `json:"appName,omitempty"`
	Kind          string           `json:"kind"`
	Label         string           `json:"label,omitempty"`
	Version       int              `json:"version"`
	FromVersion   int              `json:"fromVersion"`
	TargetVersion int              `json:"targetVersion,omitempty"`
	BundleID      string           `json:"bundleId"`
	CreatedAt     string           `json:"createdAt"`
	ExpiresAt     string           `json:"expiresAt,omitempty"`
	DataFile      string           `json:"dataFile,omitempty"`
	DataSHA256    string           `json:"dataSha256"`
	DataSize      int64            `json:"dataSize,omitempty"`
	DBs           []SnapshotDBInfo `json:"dbs"`
	ExternalDBs   []SnapshotDBInfo `json:"externalDbs,omitempty"`
	Migrations    []map[string]any `json:"migrations"`
	Warnings      []string         `json:"warnings,omitempty"`
	Tool          string           `json:"tool,omitempty"`
}

// readSnapshotMeta reads meta.json from a snapshot directory (best effort).
func readSnapshotMeta(dir string) *SnapshotMeta {
	if dir == "" {
		return nil
	}
	raw, err := os.ReadFile(filepath.Join(dir, "meta.json"))
	if err != nil {
		return nil
	}
	var m SnapshotMeta
	if err := json.Unmarshal(raw, &m); err != nil {
		return nil
	}
	return &m
}

func snapshotDirName(id string, fromVersion int) string {
	return fmt.Sprintf("%s_v%d", id, fromVersion)
}

// createSnapshot creates a snapshot with no target version (manual / legacy callers).
func (a *App) createSnapshot(ctx context.Context, app *AppModel, kind, label string, fromVersion int) (*Snapshot, *apiError) {
	return a.createSnapshotEx(ctx, app, kind, label, fromVersion, 0)
}

// createSnapshotEx captures data/ + all bound managed databases + meta.json.
// External databases are recorded in meta.json (external:true) but never dumped.
func (a *App) createSnapshotEx(ctx context.Context, app *AppModel, kind, label string, fromVersion, targetVersion int) (*Snapshot, *apiError) {
	if kind == "" {
		kind = "pre-deploy"
	}
	settings, _ := a.loadSettings(ctx)
	id := newID("snp")
	snapDir := filepath.Join(a.appDir(app.User, app.Slug), "backups", kind, snapshotDirName(id, fromVersion))
	if err := os.MkdirAll(snapDir, 0o700); err != nil {
		return nil, newAPIError(500, "ND_E_INTERNAL", "创建快照目录失败", nil)
	}
	cleanupOnErr := true
	defer func() {
		if cleanupOnErr {
			_ = os.RemoveAll(snapDir)
		}
	}()
	dataDir := filepath.Join(a.appDir(app.User, app.Slug), "data")
	dataTar := filepath.Join(snapDir, "data.tar.gz")
	dataSha := ""
	var dataSize int64
	hasDataTar := false
	if _, err := os.Stat(dataDir); err == nil {
		if err := tarGzDir(dataDir, dataTar); err != nil {
			return nil, newAPIError(500, "ND_E_INTERNAL", "打包应用数据目录失败："+RedactString(err.Error()), nil)
		}
		if sum, err := fileSHA256(dataTar); err == nil {
			dataSha = sum
		}
		if st, err := os.Stat(dataTar); err == nil {
			dataSize = st.Size()
			hasDataTar = true
		}
	}
	var totalSize int64
	totalSize += dataSize
	dbs := []SnapshotDBInfo{}
	external := []SnapshotDBInfo{}
	warnings := []string{}
	// Stable ordering by dbKey for deterministic meta.json.
	bindings, _ := a.listAppDatabases(ctx, app.ID)
	sort.SliceStable(bindings, func(i, j int) bool { return bindings[i].DBKey < bindings[j].DBKey })
	for _, b := range bindings {
		d, _ := a.getDatabase(ctx, b.DBID)
		if d == nil {
			continue
		}
		info := SnapshotDBInfo{DBID: d.ID, Key: b.DBKey, Name: d.Name, Engine: d.Engine, Mode: d.Mode}
		if d.Mode == "external" {
			info.External = true
			info.Mode = "external"
			dbs = append(dbs, info)
			external = append(external, info)
			warnings = append(warnings, fmt.Sprintf("外部数据库「%s」（key=%s）不参与自动备份与恢复，恢复时需在外部库手动处理", d.Name, b.DBKey))
			continue
		}
		pw, err := a.dbSecretForDriver(d)
		if err != nil {
			return nil, newAPIError(500, "ND_E_INTERNAL", "解密数据库凭据失败（"+d.Name+"）", nil)
		}
		keyFile := sanitizeSegment(b.DBKey)
		if keyFile == "" {
			keyFile = "main"
		}
		relFile := "dbs/" + keyFile + ".sql.gz"
		dumpPath := filepath.Join(snapDir, filepath.FromSlash(relFile))
		if err := os.MkdirAll(filepath.Dir(dumpPath), 0o700); err != nil {
			return nil, newAPIError(500, "ND_E_INTERNAL", "创建数据库快照目录失败", nil)
		}
		if err := a.driverFor(d).Dump(ctx, d, pw, dumpPath); err != nil {
			return nil, newAPIError(503, "ND_E_DB_UNAVAILABLE", "发布前数据库快照失败（"+d.Name+"）："+RedactString(err.Error()), map[string]any{"dbId": d.ID, "dbKey": b.DBKey})
		}
		sum, _ := fileSHA256(dumpPath)
		st, _ := os.Stat(dumpPath)
		info.File = relFile
		info.SHA256 = sum
		if st != nil {
			info.Size = st.Size()
			totalSize += st.Size()
		}
		dbs = append(dbs, info)
	}
	bundleID := ""
	if fromVersion > 0 {
		if rel, _ := a.getRelease(ctx, app.ID, fromVersion); rel != nil {
			bundleID = rel.BundleID
		}
	}
	created := nowISO()
	expires := ""
	if kind == "pre-deploy" {
		days := 14
		if settings != nil && settings.SnapshotRetentionDays > 0 {
			days = settings.SnapshotRetentionDays
		}
		expires = time.Now().UTC().Add(time.Duration(days) * 24 * time.Hour).Format("2006-01-02T15:04:05.000Z")
	}
	s := &Snapshot{
		ID: id, AppID: app.ID, Kind: kind, FromVersion: fromVersion, TargetVersion: targetVersion, BundleID: bundleID,
		Label: label, Path: snapDir, DataSHA256: dataSha, DBs: dbs, SizeBytes: totalSize,
		CreatedAt: created, ExpiresAt: expires, Warnings: warnings,
	}
	meta := SnapshotMeta{
		SnapshotID: id, AppID: app.ID, AppName: app.Name, Kind: kind, Label: label,
		Version: fromVersion, FromVersion: fromVersion, TargetVersion: targetVersion,
		BundleID: bundleID, CreatedAt: created, ExpiresAt: expires,
		DataSHA256: dataSha, DataSize: dataSize,
		DBs: dbs, ExternalDBs: external, Migrations: a.appliedMigrationList(ctx, app.ID),
		Warnings: warnings, Tool: "nebula-deploy",
	}
	if hasDataTar {
		meta.DataFile = "data.tar.gz"
	}
	if meta.DBs == nil {
		meta.DBs = []SnapshotDBInfo{}
	}
	if meta.Migrations == nil {
		meta.Migrations = []map[string]any{}
	}
	metaRaw, _ := json.MarshalIndent(meta, "", "  ")
	if err := os.WriteFile(filepath.Join(snapDir, "meta.json"), metaRaw, 0o600); err != nil {
		return nil, newAPIError(500, "ND_E_INTERNAL", "写入快照 meta.json 失败", nil)
	}
	if err := a.insertSnapshot(ctx, s); err != nil {
		return nil, newAPIError(500, "ND_E_INTERNAL", "保存快照记录失败", nil)
	}
	cleanupOnErr = false
	return s, nil
}

// enrichSnapshotFromMeta fills bundleId/targetVersion/warnings for snapshots
// loaded from older rows or API responses (meta.json is authoritative).
func enrichSnapshotFromMeta(s *Snapshot) {
	if s == nil {
		return
	}
	if m := readSnapshotMeta(s.Path); m != nil {
		if s.BundleID == "" {
			s.BundleID = m.BundleID
		}
		if s.TargetVersion == 0 {
			s.TargetVersion = m.TargetVersion
		}
		if len(m.Warnings) > 0 && len(s.Warnings) == 0 {
			s.Warnings = m.Warnings
		}
		if m.DataFile == "" && s.DataSHA256 != "" {
			// older layout still wrote data.tar.gz
		}
	}
	if s.DBs == nil {
		s.DBs = []SnapshotDBInfo{}
	}
}

// snapshotAgentView hides host paths from Agent API responses.
func snapshotAgentView(s *Snapshot) map[string]any {
	if s == nil {
		return nil
	}
	dbs := []map[string]any{}
	ext := []map[string]any{}
	for _, d := range s.DBs {
		item := map[string]any{"dbId": d.DBID, "key": d.Key, "engine": d.Engine, "file": d.File, "sha256": d.SHA256, "size": d.Size, "external": d.External}
		if d.External {
			ext = append(ext, item)
		} else {
			dbs = append(dbs, item)
		}
	}
	return map[string]any{
		"id": s.ID, "appId": s.AppID, "kind": s.Kind, "fromVersion": s.FromVersion, "version": s.FromVersion,
		"targetVersion": s.TargetVersion, "bundleId": s.BundleID, "label": s.Label,
		"createdAt": s.CreatedAt, "expiresAt": s.ExpiresAt, "sizeBytes": s.SizeBytes,
		"dataSha256": s.DataSHA256, "dbs": dbs, "externalDbs": ext, "warnings": s.Warnings,
		"restorable": true,
	}
}

// snapshotExternalWarnings returns human-readable warnings for external databases in a snapshot.
func snapshotExternalWarnings(s *Snapshot) []string {
	if s == nil {
		return nil
	}
	out := []string{}
	for _, d := range s.DBs {
		if d.External {
			name := d.Name
			if name == "" {
				name = d.Key
			}
			out = append(out, fmt.Sprintf("外部数据库「%s」（key=%s）不参与自动恢复，恢复后请在外部库手动处理其数据", name, d.Key))
		}
	}
	if len(out) == 0 {
		for _, w := range s.Warnings {
			if strings.Contains(w, "外部数据库") {
				out = append(out, w)
			}
		}
	}
	return out
}

// restoreDataFromSnapshot replaces <app>/data with the snapshot's data.tar.gz
// using a staging directory and a rename so a failed extraction leaves the
// previous data directory untouched.
func (a *App) restoreDataFromSnapshot(app *AppModel, snap *Snapshot) error {
	dataTar := filepath.Join(snap.Path, "data.tar.gz")
	if _, err := os.Stat(dataTar); err != nil {
		if snap.DataSHA256 != "" {
			return fmt.Errorf("快照缺少 data.tar.gz")
		}
		return nil
	}
	if snap.DataSHA256 != "" {
		sum, err := fileSHA256(dataTar)
		if err != nil {
			return fmt.Errorf("读取 data.tar.gz 失败")
		}
		if sum != snap.DataSHA256 {
			return fmt.Errorf("data.tar.gz 校验和不匹配（期望 %s，实际 %s）", shortSHA(snap.DataSHA256), shortSHA(sum))
		}
	}
	dir := a.appDir(app.User, app.Slug)
	dataDir := filepath.Join(dir, "data")
	staging := filepath.Join(dir, "data.restore-"+randomHex(8))
	if err := os.MkdirAll(staging, 0o755); err != nil {
		return err
	}
	ok := false
	defer func() {
		if !ok {
			_ = os.RemoveAll(staging)
		}
	}()
	if err := untarGzInto(dataTar, staging); err != nil {
		return fmt.Errorf("解包数据目录失败：%s", RedactString(err.Error()))
	}
	old := filepath.Join(dir, "data.old-"+randomHex(8))
	if _, err := os.Stat(dataDir); err == nil {
		if err := os.Rename(dataDir, old); err != nil {
			return fmt.Errorf("替换数据目录失败：%s", RedactString(err.Error()))
		}
	}
	if err := os.Rename(staging, dataDir); err != nil {
		// try to roll back
		if _, statErr := os.Stat(old); statErr == nil {
			_ = os.Rename(old, dataDir)
		}
		return fmt.Errorf("替换数据目录失败：%s", RedactString(err.Error()))
	}
	ok = true
	_ = os.RemoveAll(old)
	return nil
}

/* ---------------- snapshot retention / GC ---------------- */

// GCReport describes one cleanup pass.
type GCReport struct {
	RanAt            string           `json:"ranAt"`
	AppID            string           `json:"appId,omitempty"`
	RemovedSnaps     []map[string]any `json:"removedSnapshots"`
	RemovedBackups   []map[string]any `json:"removedBackups"`
	RemovedOrphans   []string         `json:"removedOrphanDirs"`
	RemainingSnaps   map[string]int   `json:"remainingSnapshots"`
	RemainingBackups int              `json:"remainingDailyBackups"`
	Warnings         []string         `json:"warnings,omitempty"`
}

// runSnapshotGC enforces retention windows:
//   - pre-deploy: newest SnapshotRetentionCount (default 5) AND not older than
//     SnapshotRetentionDays (default 14) — whichever comes first
//   - pre-recover: newest PreRecoverRetentionCount (default 3)
//   - manual: never auto-removed
//   - daily database dumps older than BackupRetentionDays (default 7)
//   - orphan snapshot directories (no nd_snapshots row, older than 1h)
func (a *App) runSnapshotGC(ctx context.Context, appID string) GCReport {
	report := GCReport{RanAt: nowISO(), AppID: appID, RemovedSnaps: []map[string]any{}, RemovedBackups: []map[string]any{}, RemovedOrphans: []string{}, RemainingSnaps: map[string]int{}}
	db := a.currentDB()
	if db == nil {
		return report
	}
	_ = a.ensureMigrationSchema(ctx)
	settings, _ := a.loadSettings(ctx)
	keepPreDeploy := 5
	if settings != nil && settings.SnapshotRetentionCount > 0 {
		keepPreDeploy = settings.SnapshotRetentionCount
	}
	keepPreRecover := 3
	if settings != nil && settings.PreRecoverRetentionCount > 0 {
		keepPreRecover = settings.PreRecoverRetentionCount
	}
	retDays := 14
	if settings != nil && settings.SnapshotRetentionDays > 0 {
		retDays = settings.SnapshotRetentionDays
	}
	now := time.Now().UTC()

	appIDs := []string{}
	if appID != "" {
		appIDs = append(appIDs, appID)
	} else {
		seen := map[string]bool{}
		rows, err := db.QueryContext(ctx, `SELECT DISTINCT app_id FROM nd_snapshots`)
		if err == nil {
			for rows.Next() {
				var id string
				if rows.Scan(&id) == nil && !seen[id] {
					seen[id] = true
					appIDs = append(appIDs, id)
				}
			}
			rows.Close()
		}
		// apps with directories but no snapshot rows (orphans only)
		apps, _ := a.listApps(ctx, "admin")
		for i := range apps {
			if !seen[apps[i].ID] {
				seen[apps[i].ID] = true
				appIDs = append(appIDs, apps[i].ID)
			}
		}
	}
	for _, aid := range appIDs {
		app, _ := a.getApp(ctx, aid)
		// prune pre-deploy
		type snapRef struct {
			id, path, created, expires string
		}
		applyKind := func(kind string, keep int, useExpiry bool) {
			q := `SELECT id,path,created_at,expires_at FROM nd_snapshots WHERE app_id=? AND kind=? ORDER BY created_at DESC, id DESC`
			rows, err := db.QueryContext(ctx, q, aid, kind)
			if err != nil {
				return
			}
			var list []snapRef
			for rows.Next() {
				var s snapRef
				if rows.Scan(&s.id, &s.path, &s.created, &s.expires) == nil {
					list = append(list, s)
				}
			}
			rows.Close()
			for i, s := range list {
				expired := false
				if useExpiry {
					if exp := s.expires; exp != "" {
						if t, ok := parseISO(exp); ok && now.After(t) {
							expired = true
						}
					}
					if !expired && retDays > 0 {
						if t, ok := parseISO(s.created); ok && now.After(t.Add(time.Duration(retDays)*24*time.Hour)) {
							expired = true
						}
					}
				}
				if i >= keep || expired {
					// never delete a snapshot referenced by a still-pending recover confirmation?
					// pending confirmations re-resolve at execute time; deleting is allowed by retention.
					if s.path != "" {
						_ = os.RemoveAll(s.path)
					}
					a.deleteSnapshot(ctx, s.id)
					report.RemovedSnaps = append(report.RemovedSnaps, map[string]any{"id": s.id, "appId": aid, "kind": kind, "path": s.path, "reason": map[bool]string{true: "expired", false: "retention_count"}[expired && i < keep]})
				}
			}
		}
		applyKind("pre-deploy", keepPreDeploy, true)
		applyKind("pre-recover", keepPreRecover, false)
		// orphans
		if app != nil {
			known := map[string]bool{}
			rows, err := db.QueryContext(ctx, `SELECT path FROM nd_snapshots WHERE app_id=?`, aid)
			if err == nil {
				for rows.Next() {
					var p string
					if rows.Scan(&p) == nil {
						known[filepath.Clean(p)] = true
					}
				}
				rows.Close()
			}
			base := filepath.Join(a.appDir(app.User, app.Slug), "backups")
			for _, kind := range []string{"pre-deploy", "pre-recover", "manual"} {
				dir := filepath.Join(base, kind)
				ents, err := os.ReadDir(dir)
				if err != nil {
					continue
				}
				for _, e := range ents {
					if !e.IsDir() || !strings.HasPrefix(e.Name(), "snp_") {
						continue
					}
					full := filepath.Clean(filepath.Join(dir, e.Name()))
					if known[full] {
						continue
					}
					// only remove orphans older than 1 hour (avoid racing an in-flight snapshot)
					info, err := e.Info()
					if err != nil || time.Since(info.ModTime()) < time.Hour {
						continue
					}
					_ = os.RemoveAll(full)
					report.RemovedOrphans = append(report.RemovedOrphans, full)
				}
			}
		}
	}
	// Remaining snapshot counts (scoped to the app when appID is provided)
	var crows *sql.Rows
	var cerr2 error
	if appID != "" {
		crows, cerr2 = db.QueryContext(ctx, `SELECT kind, COUNT(1) FROM nd_snapshots WHERE app_id=? GROUP BY kind`, appID)
	} else {
		crows, cerr2 = db.QueryContext(ctx, `SELECT kind, COUNT(1) FROM nd_snapshots GROUP BY kind`)
	}
	if cerr2 == nil {
		for crows.Next() {
			var kind string
			var n int
			if crows.Scan(&kind, &n) == nil {
				report.RemainingSnaps[kind] = n
			}
		}
		crows.Close()
	}
	// daily backups retention
	days := 7
	if settings != nil && settings.BackupRetentionDays > 0 {
		days = settings.BackupRetentionDays
	}
	cutoff := now.Add(-time.Duration(days) * 24 * time.Hour)
	brows, err := db.QueryContext(ctx, `SELECT id,db_id,file,kind,created_at FROM nd_backups`)
	if err == nil {
		type bk struct{ id, dbID, file, kind, created string }
		var list []bk
		for brows.Next() {
			var b bk
			if brows.Scan(&b.id, &b.dbID, &b.file, &b.kind, &b.created) == nil {
				list = append(list, b)
			}
		}
		brows.Close()
		for _, b := range list {
			if b.kind == "manual" || b.kind == "pre-restore" {
				continue
			}
			created, ok := parseISO(b.created)
			if !ok || created.After(cutoff) {
				continue
			}
			d, _ := a.getDatabase(ctx, b.dbID)
			if d != nil {
				_ = os.Remove(filepath.Join(a.dbDumpsDir(d), filepath.Base(b.file)))
			}
			a.deleteBackupRow(ctx, b.id)
			report.RemovedBackups = append(report.RemovedBackups, map[string]any{"id": b.id, "dbId": b.dbID, "file": b.file, "kind": b.kind})
		}
		report.RemainingBackups = len(list) - len(report.RemovedBackups)
	}
	return report
}
