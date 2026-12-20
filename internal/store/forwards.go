package store

import (
	"database/sql"
	"errors"
)

// ForwardRule is a persisted port-forwarding rule (table `forwards`).
// Field names / JSON tags match the frontend ForwardRule contract.
type ForwardRule struct {
	ID         string `json:"id"`
	Name       string `json:"name"`
	Type       string `json:"type"`
	HostID     string `json:"hostId"`
	HostName   string `json:"hostName"`
	ListenHost string `json:"listenHost"`
	ListenPort int    `json:"listenPort"`
	TargetHost string `json:"targetHost,omitempty"`
	TargetPort int    `json:"targetPort,omitempty"`
	AutoStart  bool   `json:"autoStart"`
	Enabled    bool   `json:"enabled"`
	Notes      string `json:"notes,omitempty"`
	CreatedAt  string `json:"createdAt"`
	UpdatedAt  string `json:"updatedAt"`
}

const forwardCols = `id,name,type,host_id,host_name,listen_host,listen_port,target_host,target_port,auto_start,enabled,notes,created_at,updated_at`

func boolInt(b bool) int {
	if b {
		return 1
	}
	return 0
}

func scanForward(sc interface{ Scan(...any) error }) (ForwardRule, error) {
	var r ForwardRule
	var autoStart, enabled int
	err := sc.Scan(&r.ID, &r.Name, &r.Type, &r.HostID, &r.HostName, &r.ListenHost, &r.ListenPort,
		&r.TargetHost, &r.TargetPort, &autoStart, &enabled, &r.Notes, &r.CreatedAt, &r.UpdatedAt)
	r.AutoStart = autoStart != 0
	r.Enabled = enabled != 0
	return r, err
}

// ListForwardRules returns all rules ordered newest-created first.
func (s *Store) ListForwardRules() ([]ForwardRule, error) {
	rows, err := s.DB.Query(`SELECT ` + forwardCols + ` FROM forwards ORDER BY created_at DESC, rowid DESC`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := make([]ForwardRule, 0)
	for rows.Next() {
		r, err := scanForward(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, r)
	}
	return out, rows.Err()
}

// GetForwardRule returns the rule or (nil, nil) when missing.
func (s *Store) GetForwardRule(id string) (*ForwardRule, error) {
	if id == "" {
		return nil, nil
	}
	r, err := scanForward(s.DB.QueryRow(`SELECT `+forwardCols+` FROM forwards WHERE id=?`, id))
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	return &r, nil
}

// CreateForwardRule inserts a new rule.
func (s *Store) CreateForwardRule(r ForwardRule) error {
	_, err := s.DB.Exec(`INSERT INTO forwards(`+forwardCols+`) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
		r.ID, r.Name, r.Type, r.HostID, r.HostName, r.ListenHost, r.ListenPort,
		r.TargetHost, r.TargetPort, boolInt(r.AutoStart), boolInt(r.Enabled), r.Notes, r.CreatedAt, r.UpdatedAt)
	return err
}

// UpdateForwardRule persists all mutable fields for an existing rule.
func (s *Store) UpdateForwardRule(r ForwardRule) error {
	_, err := s.DB.Exec(`UPDATE forwards SET name=?,type=?,host_id=?,host_name=?,listen_host=?,listen_port=?,target_host=?,target_port=?,auto_start=?,enabled=?,notes=?,updated_at=? WHERE id=?`,
		r.Name, r.Type, r.HostID, r.HostName, r.ListenHost, r.ListenPort,
		r.TargetHost, r.TargetPort, boolInt(r.AutoStart), boolInt(r.Enabled), r.Notes, r.UpdatedAt, r.ID)
	return err
}

// DeleteForwardRule removes a rule by id.
func (s *Store) DeleteForwardRule(id string) error {
	_, err := s.DB.Exec(`DELETE FROM forwards WHERE id=?`, id)
	return err
}
