package nebulaedeploy

import "github.com/nebula-console/nebula/internal/nebulaedeploy/bundlefmt"

// Token is a deployment (agent) token row. Only the SHA-256 hash is stored.
type Token struct {
	ID         string      `json:"id"`
	User       string      `json:"user"`
	Name       string      `json:"name"`
	Tier       string      `json:"tier"`
	Scopes     TokenScopes `json:"scopes"`
	Prefix     string      `json:"prefix"`
	TokenHash  string      `json:"-"`
	ExpiresAt  string      `json:"expiresAt,omitempty"`
	RevokedAt  string      `json:"revokedAt,omitempty"`
	Revoked    bool        `json:"revoked,omitempty"`
	LastUsedAt string      `json:"lastUsedAt,omitempty"`
	CreatedAt  string      `json:"createdAt"`
	Expired    bool        `json:"expired,omitempty"`
}

// TokenScopes restricts which applications a token may touch ("*" = all) and,
// when Actions is non-empty, which action categories (read/deploy/db/domain/admin/upload/migrate/usage/images)
// are allowed.
type TokenScopes struct {
	Applications []string `json:"applications"`
	Actions      []string `json:"actions,omitempty"`
}

// AppModel is a deployed application (server-side record).
type AppModel struct {
	ID              string   `json:"appId"`
	ProjectID       string   `json:"projectId"`
	User            string   `json:"user"`
	Name            string   `json:"name"`
	Slug            string   `json:"slug"`
	Environment     string   `json:"environment"`
	Stack           string   `json:"stack"`
	Status          string   `json:"status"`
	CurrentVersion  int      `json:"currentVersion"`
	PreviousVersion int      `json:"previousVersion"`
	Port            int      `json:"port"`
	Runtime         string   `json:"runtime"`
	Quota           AppQuota `json:"quota"`
	ManifestYAML    string   `json:"-"`
	RuntimeJSON     string   `json:"-"`
	DataSizeBytes   int64    `json:"dataSizeBytes"`
	CreatedAt       string   `json:"createdAt"`
	UpdatedAt       string   `json:"updatedAt"`
	DeletedAt       string   `json:"-"`
}

// AppQuota holds per-app resource limits.
type AppQuota struct {
	MemoryMb int     `json:"memoryMb,omitempty"`
	CPU      float64 `json:"cpu,omitempty"`
	DiskMb   int     `json:"diskMb,omitempty"`
	Pids     int     `json:"pids,omitempty"`
}

// Deployment is one deploy/rollback/recover attempt.
type Deployment struct {
	ID                    string            `json:"deployId"`
	AppID                 string            `json:"appId"`
	Version               int               `json:"version"`
	Kind                  string            `json:"kind"` // deploy | rollback | recover
	Status                string            `json:"status"`
	BundleID              string            `json:"bundleId,omitempty"`
	Changed               ChangedFlags      `json:"changed"`
	SnapshotID            string            `json:"snapshotId,omitempty"`
	Stages                []StageInfo       `json:"stages"`
	Health                HealthResult      `json:"health"`
	ErrorCode             string            `json:"errorCode,omitempty"`
	ErrorMessage          string            `json:"errorMessage,omitempty"`
	ErrorDetail           map[string]any    `json:"errorDetail,omitempty"`
	RollbackTo            int               `json:"rollbackTo,omitempty"`
	Rollback              *RollbackInfo     `json:"rollback,omitempty"`
	StartedAt             string            `json:"startedAt"`
	FinishedAt            string            `json:"finishedAt,omitempty"`
	DataRecoveryAvailable bool              `json:"dataRecoveryAvailable,omitempty"`
	RecoverHint           string            `json:"recoverHint,omitempty"`
	Migrations            []MigrationResult `json:"migrations,omitempty"`
	URL                   string            `json:"url,omitempty"`
	TempURL               string            `json:"tempUrl,omitempty"`
	Created               *bool             `json:"created,omitempty"`
}

// ChangedFlags reports which bundle hash groups changed versus the current release.
type ChangedFlags struct {
	Code   bool `json:"code"`
	Deps   bool `json:"deps"`
	Config bool `json:"config"`
}

// StageInfo is one timed engine stage.
type StageInfo struct {
	Name       string `json:"name"`
	Status     string `json:"status"`
	StartedAt  string `json:"startedAt,omitempty"`
	FinishedAt string `json:"finishedAt,omitempty"`
	DurationMs int64  `json:"durationMs,omitempty"`
	Detail     string `json:"detail,omitempty"`
}

// HealthResult is the outcome of the post-start health check.
type HealthResult struct {
	OK         bool   `json:"ok"`
	Attempts   int    `json:"attempts,omitempty"`
	DurationMs int64  `json:"durationMs,omitempty"`
	StatusCode int    `json:"statusCode,omitempty"`
	LastError  string `json:"lastError,omitempty"`
}

// RollbackInfo describes an automatic rollback attached to a failed deploy.
type RollbackInfo struct {
	Automatic bool   `json:"automatic"`
	ToVersion int    `json:"toVersion"`
	Reason    string `json:"reason"`
}

// MigrationResult records execution of one migration script.
type MigrationResult struct {
	Name       string `json:"name"`
	DBKey      string `json:"dbKey,omitempty"`
	Status     string `json:"status"`
	Error      string `json:"error,omitempty"`
	Line       int    `json:"line,omitempty"`
	Statements int    `json:"statements,omitempty"`
	DurationMs int64  `json:"durationMs,omitempty"`
	Engine     string `json:"engine,omitempty"`
	DryRun     bool   `json:"dryRun,omitempty"`
	SHA256     string `json:"sha256,omitempty"`
	Reason     string `json:"reason,omitempty"`
}

// Release is an immutable version record stored under releases/vN.
type Release struct {
	AppID     string           `json:"appId"`
	Version   int              `json:"version"`
	BundleID  string           `json:"bundleId"`
	Bundle    bundlefmt.Bundle `json:"bundle"`
	Hashes    bundlefmt.Hashes `json:"hashes"`
	Path      string           `json:"path"`
	Status    string           `json:"status"`
	CreatedAt string           `json:"createdAt"`
}

// Snapshot is a pre-deploy/pre-recover/manual snapshot.
type Snapshot struct {
	ID            string           `json:"id"`
	AppID         string           `json:"appId"`
	Kind          string           `json:"kind"`
	FromVersion   int              `json:"fromVersion"`
	TargetVersion int              `json:"targetVersion,omitempty"`
	BundleID      string           `json:"bundleId,omitempty"`
	Label         string           `json:"label,omitempty"`
	Path          string           `json:"path"`
	DataSHA256    string           `json:"dataSha256,omitempty"`
	DBs           []SnapshotDBInfo `json:"dbs"`
	SizeBytes     int64            `json:"sizeBytes"`
	CreatedAt     string           `json:"createdAt"`
	ExpiresAt     string           `json:"expiresAt,omitempty"`
	Warnings      []string         `json:"warnings,omitempty"`
}

// SnapshotDBInfo describes one database dump inside a snapshot.
type SnapshotDBInfo struct {
	DBID     string `json:"dbId"`
	Key      string `json:"key,omitempty"`
	Name     string `json:"name,omitempty"`
	Engine   string `json:"engine"`
	Mode     string `json:"mode,omitempty"`
	File     string `json:"file"`
	SHA256   string `json:"sha256,omitempty"`
	Size     int64  `json:"size,omitempty"`
	External bool   `json:"external,omitempty"`
}

// Database is a managed or external database record.
type Database struct {
	ID             string `json:"id"`
	User           string `json:"user"`
	Name           string `json:"name"`
	Engine         string `json:"engine"`
	Mode           string `json:"mode"`
	Version        string `json:"version,omitempty"`
	AppID          string `json:"appId,omitempty"`
	Container      string `json:"container,omitempty"`
	Port           int    `json:"port"`
	DBName         string `json:"database"`
	Username       string `json:"username,omitempty"`
	PasswordEnc    string `json:"-"`
	ExternalURLEnc string `json:"-"`
	Status         string `json:"status"`
	QuotaMb        int    `json:"quotaMb,omitempty"`
	SizeBytes      int64  `json:"sizeBytes"`
	CreatedAt      string `json:"createdAt"`
	UpdatedAt      string `json:"updatedAt"`
	DeletedAt      string `json:"-"`
}

// AppDatabase binds a database to an app under a bundle key with env names.
type AppDatabase struct {
	AppID     string            `json:"appId"`
	DBKey     string            `json:"key"`
	DBID      string            `json:"dbId"`
	Env       map[string]string `json:"env"`
	CreatedAt string            `json:"createdAt"`
}

// Backup is one database dump record.
type Backup struct {
	ID        string `json:"id"`
	DBID      string `json:"dbId"`
	File      string `json:"file"`
	SizeBytes int64  `json:"sizeBytes"`
	SHA256    string `json:"sha256"`
	Kind      string `json:"kind"`
	Status    string `json:"status"`
	Label     string `json:"label,omitempty"`
	CreatedAt string `json:"createdAt"`
}

// Domain is a domain binding record.
type Domain struct {
	ID            string   `json:"id"`
	AppID         string   `json:"appId"`
	Domain        string   `json:"domain"`
	WWW           bool     `json:"www"`
	IsPrimary     bool     `json:"isPrimary"`
	Status        string   `json:"status"`
	DNSOK         bool     `json:"dnsOk"`
	ResolvedIPs   []string `json:"resolvedIps"`
	CertPath      string   `json:"certPath,omitempty"`
	KeyPath       string   `json:"keyPath,omitempty"`
	CertExpiresAt string   `json:"certExpiresAt,omitempty"`
	CertSerial    string   `json:"certSerial,omitempty"`
	CertIssuer    string   `json:"certIssuer,omitempty"`
	LastError     string   `json:"lastError,omitempty"`
	LastCheckAt   string   `json:"lastCheckAt,omitempty"`
	CreatedAt     string   `json:"createdAt"`
	UpdatedAt     string   `json:"updatedAt"`
	UnboundAt     string   `json:"unboundAt,omitempty"`
}

// Confirmation is a pending destructive action awaiting the owner's approval.
type Confirmation struct {
	ID                string         `json:"id"`
	AppID             string         `json:"appId,omitempty"`
	DBID              string         `json:"dbId,omitempty"`
	TokenID           string         `json:"tokenId,omitempty"`
	User              string         `json:"user"`
	Action            string         `json:"action"`
	Title             string         `json:"title"`
	Summary           string         `json:"summary"`
	Risk              string         `json:"risk"`
	Payload           map[string]any `json:"payload,omitempty"`
	Status            string         `json:"status"`
	RequiresSecond    bool           `json:"requiresSecond"`
	SecondConfirmedAt string         `json:"secondConfirmedAt,omitempty"`
	Result            map[string]any `json:"result,omitempty"`
	ErrorCode         string         `json:"errorCode,omitempty"`
	ErrorDetail       string         `json:"errorDetail,omitempty"`
	ConfirmURL        string         `json:"confirmUrl"`
	CreatedAt         string         `json:"createdAt"`
	ExpiresAt         string         `json:"expiresAt"`
	DecidedAt         string         `json:"decidedAt,omitempty"`
	DecidedBy         string         `json:"decidedBy,omitempty"`
}

// AuditRow is one deploy-plugin audit record.
type AuditRow struct {
	ID      string         `json:"id"`
	TS      string         `json:"ts"`
	User    string         `json:"user"`
	Actor   string         `json:"actor"`
	TokenID string         `json:"tokenId,omitempty"`
	AppID   string         `json:"appId,omitempty"`
	Action  string         `json:"action"`
	Risk    string         `json:"risk"`
	OK      bool           `json:"ok"`
	Summary string         `json:"summary"`
	Meta    map[string]any `json:"meta,omitempty"`
}

// Settings is the plugin settings document stored under nd_settings["settings"].
type Settings struct {
	ACMEEmail                string `json:"acmeEmail"`
	ServerIP                 string `json:"serverIp"`
	AutoHTTPS                bool   `json:"autoHttps"`
	ProxyPort                int    `json:"proxyPort"`
	DNSCheckMode             string `json:"dnsCheckMode"`
	DNSOnline                bool   `json:"dnsOnline"`
	SnapshotRetentionCount   int    `json:"snapshotRetentionCount"`
	SnapshotRetentionDays    int    `json:"snapshotRetentionDays"`
	PreRecoverRetentionCount int    `json:"preRecoverRetentionCount"`
	BackupRetentionDays      int    `json:"backupRetentionDays"`
	AllowExternalMigrations  bool   `json:"allowExternalMigrations"`
	ConfirmTTLMinutes        int    `json:"confirmTTLMinutes"`
	BackupSchedule           string `json:"backupSchedule"`
	ExternalDailyBackups     bool   `json:"externalDailyBackups"`
	PostgresImage            string `json:"postgresImage"`
	MysqlImage               string `json:"mysqlImage"`
	VersionRetentionCount    int    `json:"versionRetentionCount"`
	// Images overrides the default runtime base image per stack
	// (keys: static, node, next, go, java, dotnet). Empty = use default table.
	Images map[string]string `json:"images,omitempty"`
}
