// Package bundlefmt holds the wire format shared by the NEBULA Deploy CLI
// (local pack) and the server-side bundle validator. It has no third-party
// dependencies so the CLI subpackage can import it freely.
package bundlefmt

// SchemaVersion is the bundle.json schema version supported by this build.
const SchemaVersion = 1

// Supported stacks (owner decision: static, node, next, .NET, go, java).
const (
	StackStatic = "static"
	StackNode   = "node"
	StackNext   = "next"
	StackDotnet = "dotnet"
	StackGo     = "go"
	StackJava   = "java"
)

// Bundle is the bundle.json document packed by `nebula pack`.
type Bundle struct {
	SchemaVersion int             `json:"schemaVersion"`
	BundleID      string          `json:"bundleId"`
	App           AppRef          `json:"app"`
	Stack         string          `json:"stack"`
	StackVersion  string          `json:"stackVersion,omitempty"`
	Runtime       RuntimeSpec     `json:"runtime"`
	Databases     []DatabaseSpec  `json:"databases"`
	Migrations    []MigrationSpec `json:"migrations"`
	Artifacts     []ArtifactSpec  `json:"artifacts"`
	Hashes        Hashes          `json:"hashes"`
	LocalVerify   LocalVerify     `json:"localVerify"`
	Build         BuildInfo       `json:"build"`
	Git           *GitInfo        `json:"git,omitempty"`
	CreatedAt     string          `json:"createdAt"`
}

// AppRef identifies the target application (appId/projectId are optional on first deploy).
type AppRef struct {
	Name        string `json:"name"`
	AppID       string `json:"appId,omitempty"`
	ProjectID   string `json:"projectId,omitempty"`
	Environment string `json:"environment,omitempty"`
}

// RuntimeSpec is the declarative runtime description of the bundle.
type RuntimeSpec struct {
	StartCommand []string          `json:"startCommand,omitempty"`
	Port         int               `json:"port,omitempty"`
	WorkDir      string            `json:"workDir,omitempty"`
	Static       *StaticSpec       `json:"static,omitempty"`
	Health       HealthSpec        `json:"health"`
	Env          map[string]string `json:"env,omitempty"`
	EnvNames     []string          `json:"envNames,omitempty"`
	Resources    Resources         `json:"resources"`
	Entry        string            `json:"entry,omitempty"`
}

// StaticSpec points at the directory served for static bundles.
type StaticSpec struct {
	Root string `json:"root"`
}

// HealthSpec configures the post-start health check.
type HealthSpec struct {
	Path         string `json:"path"`
	TimeoutSec   int    `json:"timeoutSec,omitempty"`
	IntervalMs   int    `json:"intervalMs,omitempty"`
	ExpectStatus []int  `json:"expectStatus,omitempty"`
	Checks       int    `json:"checks,omitempty"`
}

// Resources are the per-app runtime limits.
type Resources struct {
	MemoryMb int     `json:"memoryMb,omitempty"`
	CPU      float64 `json:"cpu,omitempty"`
	Pids     int     `json:"pids,omitempty"`
}

// DatabaseSpec declares a database dependency and the exact env variable names to inject.
// Either Env["url"] (URL form) or Env["host"|"port"|"database"|"username"|"password"] (parts form).
type DatabaseSpec struct {
	Key          string            `json:"key"`
	Engine       string            `json:"engine"`
	Mode         string            `json:"mode"`
	Env          map[string]string `json:"env"`
	ExternalRef  string            `json:"externalRef,omitempty"`
	DetectedFrom []string          `json:"detectedFrom,omitempty"`
	Confidence   string            `json:"confidence,omitempty"`
}

// MigrationSpec describes one ordered SQL migration shipped in the package.
type MigrationSpec struct {
	Name   string `json:"name"`
	Path   string `json:"path"`
	SHA256 string `json:"sha256"`
	Order  int    `json:"order"`
	DBKey  string `json:"dbKey,omitempty"`
}

// ArtifactSpec describes one file in the package payload.
type ArtifactSpec struct {
	Path   string `json:"path"`
	SHA256 string `json:"sha256"`
	Size   int64  `json:"size"`
	Mode   string `json:"mode,omitempty"`
}

// Hashes are the three change-detection digests.
type Hashes struct {
	Code   string `json:"code"`
	Deps   string `json:"deps"`
	Config string `json:"config"`
}

// LocalVerify records the mandatory local build/verification result.
type LocalVerify struct {
	OK         bool          `json:"ok"`
	VerifiedAt string        `json:"verifiedAt"`
	LogHash    string        `json:"logHash,omitempty"`
	Checks     []VerifyCheck `json:"checks"`
}

// VerifyCheck is one local verification step.
type VerifyCheck struct {
	Name       string `json:"name"`
	OK         bool   `json:"ok"`
	Command    string `json:"command,omitempty"`
	ExitCode   int    `json:"exitCode,omitempty"`
	DurationMs int64  `json:"durationMs,omitempty"`
	Port       int    `json:"port,omitempty"`
	HealthPath string `json:"healthPath,omitempty"`
	Status     int    `json:"status,omitempty"`
	Detail     string `json:"detail,omitempty"`
}

// BuildInfo records the local build environment.
type BuildInfo struct {
	Tool        string `json:"tool,omitempty"`
	ToolVersion string `json:"toolVersion,omitempty"`
	OS          string `json:"os,omitempty"`
	Arch        string `json:"arch,omitempty"`
	Command     string `json:"command,omitempty"`
	DurationMs  int64  `json:"durationMs,omitempty"`
}

// GitInfo records optional VCS context.
type GitInfo struct {
	Commit string `json:"commit,omitempty"`
	Branch string `json:"branch,omitempty"`
	Dirty  bool   `json:"dirty,omitempty"`
}

// ProjectFile is the local .nebula/project.json document binding a local
// checkout to a server-side application.
type ProjectFile struct {
	Version     int           `json:"version"`
	AppID       string        `json:"appId,omitempty"`
	ProjectID   string        `json:"projectId,omitempty"`
	Name        string        `json:"name"`
	Server      ProjectServer `json:"server,omitempty"`
	Stack       string        `json:"stack,omitempty"`
	Environment string        `json:"environment,omitempty"`
	CreatedAt   string        `json:"createdAt,omitempty"`
	UpdatedAt   string        `json:"updatedAt,omitempty"`
}

// ProjectServer identifies the console server a project is bound to.
type ProjectServer struct {
	URL      string `json:"url,omitempty"`
	ServerID string `json:"serverId,omitempty"`
}

// StackSupported reports whether stack is one of the supported first-release stacks.
func StackSupported(stack string) bool {
	switch stack {
	case StackStatic, StackNode, StackNext, StackDotnet, StackGo, StackJava:
		return true
	}
	return false
}
