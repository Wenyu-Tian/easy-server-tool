package nginxwiz

/* ------------------------------ runtimes ------------------------------ */

// PHPRuntime describes php-fpm availability on the target host.
type PHPRuntime struct {
	Installed  bool   `json:"installed"`
	Version    string `json:"version,omitempty"`
	FPMService string `json:"fpmService,omitempty"`
	FPMSock    string `json:"fpmSock,omitempty"`
}

// RuntimeBin describes a generic runtime binary.
type RuntimeBin struct {
	Installed bool   `json:"installed"`
	Version   string `json:"version,omitempty"`
	BinPath   string `json:"binPath,omitempty"`
}

// NginxRuntime describes nginx availability.
type NginxRuntime struct {
	Installed bool   `json:"installed"`
	Version   string `json:"version,omitempty"`
	Running   bool   `json:"running"`
}

// RuntimesResult is the response of GET /runtimes.
type RuntimesResult struct {
	HostID  string     `json:"hostId,omitempty"`
	OS      string     `json:"os"`
	Distro  string     `json:"distro"`
	PHP     PHPRuntime `json:"php"`
	Node    RuntimeBin `json:"node"`
	Java    RuntimeBin `json:"java"`
	Go      RuntimeBin `json:"go"`
	Python3 RuntimeBin `json:"python3"`
	PM2     struct {
		Installed bool `json:"installed"`
	} `json:"pm2"`
	Systemd bool         `json:"systemd"`
	Sudo    string       `json:"sudo"` // "root" | "passwordless" | "none"
	Nginx   NginxRuntime `json:"nginx"`
	Sites   struct {
		Count int `json:"count"`
	} `json:"sites"`
}

/* ------------------------------ wizard ------------------------------ */

// AppSpec configures an application process behind nginx.
type AppSpec struct {
	Port         int       `json:"port"`
	StartCommand string    `json:"startCommand,omitempty"`
	Cwd          string    `json:"cwd,omitempty"`
	User         string    `json:"user,omitempty"`
	Env          []EnvPair `json:"env,omitempty"`
	HealthPath   string    `json:"healthPath,omitempty"`
}

// WizardRequest is the body of POST /wizard/plan and POST /wizard/create.
type WizardRequest struct {
	HostID      string   `json:"hostId"`
	Type        string   `json:"type"`
	Name        string   `json:"name"`
	Domains     []string `json:"domains"`
	ListenPort  int      `json:"listenPort"`
	Scope       string   `json:"scope"`
	PHPVersion  string   `json:"phpVersion"`
	App         *AppSpec `json:"app"`
	Root        string   `json:"root"`
	SSL         bool     `json:"ssl"`
	ProxyTarget string   `json:"proxyTarget"`
	ForceHTTPS  bool     `json:"forceHttps"`
	CreateIndex *bool    `json:"createIndex"`
	InstallPhp  bool     `json:"installPhp"`
}

// PlanFile is one file that will be written by the wizard.
type PlanFile struct {
	Path        string `json:"path"`
	Content     string `json:"content"`
	Description string `json:"description"`
	Mode        string `json:"mode,omitempty"`
}

// PlanCommand is one command that will be executed on the host.
type PlanCommand struct {
	Description string `json:"description"`
	Command     string `json:"command"`
}

// WizardPlan is the response of POST /wizard/plan (no side effects).
type WizardPlan struct {
	OK              bool          `json:"ok"`
	Type            string        `json:"type"`
	Name            string        `json:"name"`
	Files           []PlanFile    `json:"files"`
	Commands        []PlanCommand `json:"commands"`
	Warnings        []string      `json:"warnings"`
	Ports           []int         `json:"ports"`
	InstallPackages []string      `json:"installPackages,omitempty"`
	AppSpec         *AppSpec      `json:"appSpec,omitempty"`
	Service         string        `json:"service,omitempty"`
	URL             string        `json:"url,omitempty"`
	Domain          []string      `json:"domain,omitempty"`
}

// StepResult records the outcome of one execution step.
type StepResult struct {
	Title  string `json:"title"`
	OK     bool   `json:"ok"`
	Output string `json:"output,omitempty"`
}

// CreatedSite is the site summary returned by POST /wizard/create.
type CreatedSite struct {
	Name       string   `json:"name"`
	Scope      string   `json:"scope"`
	Path       string   `json:"path"`
	Enabled    bool     `json:"enabled"`
	Domains    []string `json:"domains"`
	ListenPort int      `json:"listenPort"`
	Type       string   `json:"type"`
	AppPort    int      `json:"appPort,omitempty"`
}

// ServiceStatus describes an application systemd service.
type ServiceStatus struct {
	Name   string `json:"name"`
	Active bool   `json:"active"`
	Status string `json:"status"`
}

// WizardCreateResult is the response of POST /wizard/create.
type WizardCreateResult struct {
	OK      bool           `json:"ok"`
	Site    CreatedSite    `json:"site"`
	Service *ServiceStatus `json:"service,omitempty"`
	Files   []string       `json:"files"`
	Steps   []StepResult   `json:"steps"`
	URL     string         `json:"url"`
}

/* ------------------------------ sites / batch ------------------------------ */

// SiteSummary is one nginx site returned by GET /sites.
type SiteSummary struct {
	Name      string   `json:"name"`
	Scope     string   `json:"scope"`
	Enabled   bool     `json:"enabled"`
	Path      string   `json:"path"`
	Domains   []string `json:"domains"`
	Listens   []string `json:"listens"`
	HasSSL    bool     `json:"hasSsl"`
	HasApp    bool     `json:"hasApp"`
	AppType   string   `json:"appType,omitempty"`
	UpdatedAt int64    `json:"updatedAt"`
	Status    string   `json:"status"`
	Size      int64    `json:"size,omitempty"`
	Summary   string   `json:"summary,omitempty"`
}

// SiteRef identifies a site by (name, scope).
type SiteRef struct {
	Name  string `json:"name"`
	Scope string `json:"scope"`
}

// BatchRequest is the body of POST /sites/batch.
type BatchRequest struct {
	HostID string    `json:"hostId"`
	Action string    `json:"action"`
	Names  []SiteRef `json:"names"`
}

// BatchItemResult is the per-site result of a batch operation.
type BatchItemResult struct {
	Name   string `json:"name"`
	Scope  string `json:"scope"`
	Action string `json:"action"`
	OK     bool   `json:"ok"`
	Error  string `json:"error,omitempty"`
}

// BatchResult is the response of POST /sites/batch.
type BatchResult struct {
	OK       bool              `json:"ok"`
	Action   string            `json:"action"`
	Results  []BatchItemResult `json:"results"`
	Reloaded bool              `json:"reloaded"`
}

/* ------------------------------ backups ------------------------------ */

// BackupSiteEntry is one site recorded in a backup manifest.
type BackupSiteEntry struct {
	Name    string `json:"name"`
	Scope   string `json:"scope"`
	Enabled bool   `json:"enabled"`
	Path    string `json:"path,omitempty"`
	Size    int64  `json:"size,omitempty"`
}

// BackupInfo describes an existing backup.
type BackupInfo struct {
	ID        string            `json:"id"`
	CreatedAt string            `json:"createdAt"`
	Note      string            `json:"note"`
	Sites     []BackupSiteEntry `json:"sites"`
	SizeBytes int64             `json:"sizeBytes"`
}

// BackupsResult is the response of GET /backups.
type BackupsResult struct {
	Backups []BackupInfo `json:"backups"`
}

// BackupsCreateRequest is the body of POST /backups/create.
type BackupsCreateRequest struct {
	HostID string    `json:"hostId"`
	Names  []SiteRef `json:"names"`
	Note   string    `json:"note"`
}

// BackupsCreateResult is the response of POST /backups/create.
type BackupsCreateResult struct {
	OK     bool       `json:"ok"`
	Backup BackupInfo `json:"backup"`
}

// BackupsRestoreRequest is the body of POST /backups/restore.
type BackupsRestoreRequest struct {
	HostID string `json:"hostId"`
	ID     string `json:"id"`
	Mode   string `json:"mode"` // "overwrite" | "skip-existing"
}

// BackupsRestoreResult is the response of POST /backups/restore.
type BackupsRestoreResult struct {
	OK       bool     `json:"ok"`
	Restored []string `json:"restored"`
	Skipped  []string `json:"skipped"`
	Reloaded bool     `json:"reloaded"`
	BackupID string   `json:"backupId"`
}

// BackupsDeleteRequest is the body of POST /backups/delete.
type BackupsDeleteRequest struct {
	HostID string `json:"hostId"`
	ID     string `json:"id"`
}
