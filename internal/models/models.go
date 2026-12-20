// Package models holds the JSON wire models shared by the Go backend.
// Field names and json tags MUST match the existing frontend TypeScript types
// (lib/types.ts, lib/batch/types.ts, lib/storage/types.ts, lib/audit-shared.ts).
package models

// ---------------- Hosts ----------------

type HostRecord struct {
	ID            string `json:"id"`
	Name          string `json:"name"`
	Host          string `json:"host"`
	Port          int    `json:"port"`
	Username      string `json:"username"`
	AuthType      string `json:"authType"`
	Password      string `json:"password,omitempty"`
	PrivateKey    string `json:"privateKey,omitempty"`
	Passphrase    string `json:"passphrase,omitempty"`
	Group         string `json:"group"`
	Color         string `json:"color"`
	Notes         string `json:"notes"`
	LastStatus    string `json:"lastStatus,omitempty"`
	LastCheckedAt string `json:"lastCheckedAt,omitempty"`
	LastError     string `json:"lastError,omitempty"`
	CreatedAt     string `json:"createdAt"`
	UpdatedAt     string `json:"updatedAt"`
}

// HostPublic is the safe view sent to browsers (never contains plaintext secrets).
type HostPublic struct {
	ID             string `json:"id"`
	Name           string `json:"name"`
	Host           string `json:"host"`
	Port           int    `json:"port"`
	Username       string `json:"username"`
	AuthType       string `json:"authType"`
	HasPassword    bool   `json:"hasPassword"`
	HasKey         bool   `json:"hasKey"`
	HasPassphrase  bool   `json:"hasPassphrase"`
	Group          string `json:"group"`
	Color          string `json:"color"`
	Notes          string `json:"notes"`
	LastStatus     string `json:"lastStatus,omitempty"`
	LastCheckedAt  string `json:"lastCheckedAt,omitempty"`
	LastError      string `json:"lastError,omitempty"`
	CreatedAt      string `json:"createdAt"`
	UpdatedAt      string `json:"updatedAt"`
}

// ---------------- Snippets ----------------

type Snippet struct {
	ID          string   `json:"id"`
	Name        string   `json:"name"`
	Command     string   `json:"command"`
	Description string   `json:"description"`
	Category    string   `json:"category"`
	Tags        []string `json:"tags"`
	AppendEnter bool     `json:"appendEnter"`
	ActionMode  string   `json:"actionMode"`
	CreatedAt   string   `json:"createdAt"`
	UpdatedAt   string   `json:"updatedAt"`
}

// ---------------- Sessions ----------------

type SessionSummary struct {
	ID          string `json:"id"`
	HostID      string `json:"hostId"`
	HostName    string `json:"hostName"`
	Host        string `json:"host"`
	Port        int    `json:"port"`
	Username    string `json:"username"`
	Title       string `json:"title"`
	StartedAt   string `json:"startedAt"`
	EndedAt     string `json:"endedAt,omitempty"`
	Status      string `json:"status"`
	BytesIn     int64  `json:"bytesIn"`
	BytesOut    int64  `json:"bytesOut"`
	CloseReason string `json:"closeReason,omitempty"`
	ClientIP    string `json:"clientIp,omitempty"`
	HasLog      bool   `json:"hasLog,omitempty"`
	LogTruncated bool  `json:"logTruncated,omitempty"`
}

// ---------------- Audit ----------------

type AuditEvent struct {
	ID       string         `json:"id"`
	TS       string         `json:"ts"`
	HostID   string         `json:"hostId,omitempty"`
	HostName string         `json:"hostName,omitempty"`
	Type     string         `json:"type"`
	Message  string         `json:"message"`
	Meta     map[string]any `json:"meta,omitempty"`
}

type AuditEventInput struct {
	Type     string         `json:"type"`
	Message  string         `json:"message"`
	HostID   string         `json:"hostId,omitempty"`
	HostName string         `json:"hostName,omitempty"`
	Meta     map[string]any `json:"meta,omitempty"`
	TS       any            `json:"ts,omitempty"`
}
