package api

import (
	"errors"
	"net/http"
	"strings"
	"time"

	"github.com/nebula-console/nebula/internal/models"
	"github.com/nebula-console/nebula/internal/sshpkg"
)

/* ---------------- host key store adapter ---------------- */

// storeHostKeyStore adapts *store.Store to sshpkg.HostKeyStore so the sshpkg
// package never has to import internal/store.
type storeHostKeyStore struct {
	s *Server
}

func (k storeHostKeyStore) GetHostKey(key string) (*models.HostKeyInfo, error) {
	return k.s.DB.GetHostKey(key)
}

func (k storeHostKeyStore) SaveHostKey(key string, info models.HostKeyInfo) error {
	return k.s.DB.SaveHostKey(key, info)
}

func (k storeHostKeyStore) DeleteHostKey(key string) error {
	return k.s.DB.DeleteHostKey(key)
}

/* ---------------- host decoration ---------------- */

// decorateHost merges the recorded SSH host key fingerprint into a HostPublic.
func (s *Server) decorateHost(h *models.HostPublic) *models.HostPublic {
	if h == nil || s == nil || s.DB == nil {
		return h
	}
	rec, err := s.DB.GetHostKey(h.ID)
	if err != nil || rec == nil {
		return h
	}
	h.HostKeyFingerprint = rec.Fingerprint
	h.HostKeyStatus = rec.Status
	if h.HostKeyStatus == "" {
		h.HostKeyStatus = "trusted"
	}
	h.HostKeyUpdatedAt = rec.LastVerifiedAt
	if h.HostKeyUpdatedAt == "" {
		h.HostKeyUpdatedAt = rec.FirstSeenAt
	}
	if rec.Status == sshpkg.HostKeyStatusMismatch {
		if rec.LastMismatchAt != "" {
			h.HostKeyUpdatedAt = rec.LastMismatchAt
		}
		h.LastError = sshpkg.HostKeyMismatchMessage(rec.Fingerprint, rec.ActualFingerprint)
	}
	return h
}

func (s *Server) decorateHosts(list []models.HostPublic) []models.HostPublic {
	for i := range list {
		s.decorateHost(&list[i])
	}
	return list
}

/* ---------------- host key API ---------------- */

type hostKeyView struct {
	HostID            string `json:"hostId"`
	Fingerprint       string `json:"fingerprint,omitempty"`
	KeyType           string `json:"keyType,omitempty"`
	Status            string `json:"status,omitempty"`
	Host              string `json:"host,omitempty"`
	Port              int    `json:"port,omitempty"`
	FirstSeenAt       string `json:"firstSeenAt,omitempty"`
	LastVerifiedAt    string `json:"lastVerifiedAt,omitempty"`
	ActualFingerprint string `json:"actualFingerprint,omitempty"`
	LastMismatchAt    string `json:"lastMismatchAt,omitempty"`
	Policy            string `json:"policy,omitempty"`
}

func (s *Server) hostKeyPolicy() string {
	if s.Cfg != nil {
		if p := strings.TrimSpace(s.Cfg.SSHHostKeyPolicy); p != "" {
			return p
		}
	}
	return sshpkg.HostKeyPolicyAcceptNew
}

func (s *Server) hostKeyView(hostID string) hostKeyView {
	v := hostKeyView{HostID: hostID, Policy: s.hostKeyPolicy()}
	rec, err := s.DB.GetHostKey(hostID)
	if err != nil || rec == nil {
		return v
	}
	v.Fingerprint = rec.Fingerprint
	v.KeyType = rec.KeyType
	v.Status = rec.Status
	if v.Status == "" {
		v.Status = sshpkg.HostKeyStatusTrusted
	}
	v.Host = rec.Host
	v.Port = rec.Port
	v.FirstSeenAt = rec.FirstSeenAt
	v.LastVerifiedAt = rec.LastVerifiedAt
	v.ActualFingerprint = rec.ActualFingerprint
	v.LastMismatchAt = rec.LastMismatchAt
	return v
}

func (s *Server) requireHost(id string) (*models.HostPublic, bool) {
	h, err := s.DB.GetHostPublic(id)
	if err != nil {
		return nil, false
	}
	return h, h != nil
}

// GET /api/hosts/{id}/hostkey
func (s *Server) handleGetHostKey(w http.ResponseWriter, r *http.Request) {
	id := pathParam(r, "id")
	if _, ok := s.requireHost(id); !ok {
		writeErr(w, 404, "主机不存在")
		return
	}
	writeJSON(w, 200, s.hostKeyView(id))
}

// POST /api/hosts/{id}/hostkey/trust
// Manually trust the currently recorded key (strict-mode first approval) or the
// actual fingerprint observed during a mismatch (user-confirmed rotation).
func (s *Server) handleTrustHostKey(w http.ResponseWriter, r *http.Request) {
	id := pathParam(r, "id")
	host, ok := s.requireHost(id)
	if !ok {
		writeErr(w, 404, "主机不存在")
		return
	}
	rec, err := s.DB.GetHostKey(id)
	if err != nil || rec == nil {
		writeErr(w, 409, "尚未记录主机密钥指纹，请先测试连接以获取指纹")
		return
	}
	now := time.Now().UTC().Format("2006-01-02T15:04:05.000Z")
	prev := rec.Fingerprint
	if rec.Status == sshpkg.HostKeyStatusMismatch && strings.TrimSpace(rec.ActualFingerprint) != "" {
		rec.Fingerprint = rec.ActualFingerprint
	}
	rec.Status = sshpkg.HostKeyStatusTrusted
	rec.ActualFingerprint = ""
	rec.LastVerifiedAt = now
	if rec.FirstSeenAt == "" {
		rec.FirstSeenAt = now
	}
	if rec.Host == "" {
		rec.Host = host.Host
	}
	if rec.Port == 0 {
		rec.Port = host.Port
	}
	if err := s.DB.SaveHostKey(id, *rec); err != nil {
		writeErr(w, 500, "保存主机密钥指纹失败")
		return
	}
	if prev != rec.Fingerprint {
		s.audit("sshkey", "已信任新的主机密钥指纹 "+rec.Fingerprint+"（原 "+prev+"，"+host.Name+"）", id, host.Name,
			map[string]any{"event": "trust_rotated", "previous": prev, "fingerprint": rec.Fingerprint, "host": host.Host, "port": host.Port})
	} else {
		s.audit("sshkey", "已手动信任主机密钥指纹 "+rec.Fingerprint+"（"+host.Name+"）", id, host.Name,
			map[string]any{"event": "trust", "fingerprint": rec.Fingerprint, "host": host.Host, "port": host.Port})
	}
	decorated := s.decorateHost(host)
	writeJSON(w, 200, map[string]any{"ok": true, "hostkey": s.hostKeyView(id), "host": decorated})
}

// DELETE /api/hosts/{id}/hostkey — forget the recorded fingerprint.
func (s *Server) handleResetHostKey(w http.ResponseWriter, r *http.Request) {
	id := pathParam(r, "id")
	host, ok := s.requireHost(id)
	if !ok {
		writeErr(w, 404, "主机不存在")
		return
	}
	prev := ""
	if rec, err := s.DB.GetHostKey(id); err == nil && rec != nil {
		prev = rec.Fingerprint
	}
	if err := s.DB.DeleteHostKey(id); err != nil {
		writeErr(w, 500, "重置主机密钥指纹失败")
		return
	}
	msg := "已重置主机密钥指纹（" + host.Name + "），下次连接将重新记录"
	meta := map[string]any{"event": "reset", "host": host.Host, "port": host.Port}
	if prev != "" {
		meta["previous"] = prev
		msg = "已重置主机密钥指纹（" + host.Name + "，原 " + prev + "），下次连接将重新记录"
	}
	s.audit("sshkey", msg, id, host.Name, meta)
	writeJSON(w, 200, map[string]any{"ok": true, "hostkey": s.hostKeyView(id), "host": s.decorateHost(host)})
}

// POST /api/_test/hosts/{id}/hostkey/tamper — test-only hook (NEBULA_TEST_HOOKS=1)
// that overwrites the stored fingerprint to simulate a server key change.
func (s *Server) handleTestTamperHostKey(w http.ResponseWriter, r *http.Request) {
	if s.Cfg == nil || !s.Cfg.TestHooks {
		writeErr(w, 404, "接口不存在")
		return
	}
	id := pathParam(r, "id")
	host, ok := s.requireHost(id)
	if !ok {
		writeErr(w, 404, "主机不存在")
		return
	}
	var body struct {
		Fingerprint string `json:"fingerprint"`
	}
	if err := readJSONBody(r, &body); err != nil {
		writeErr(w, 400, err.Error())
		return
	}
	fp := strings.TrimSpace(body.Fingerprint)
	if fp == "" {
		fp = "SHA256:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"
	}
	if !strings.HasPrefix(fp, "SHA256:") {
		fp = "SHA256:" + fp
	}
	rec, _ := s.DB.GetHostKey(id)
	if rec == nil {
		rec = &models.HostKeyInfo{HostID: id, Host: host.Host, Port: host.Port, FirstSeenAt: time.Now().UTC().Format("2006-01-02T15:04:05.000Z")}
	}
	rec.Fingerprint = fp
	rec.Status = sshpkg.HostKeyStatusTrusted
	rec.ActualFingerprint = ""
	if err := s.DB.SaveHostKey(id, *rec); err != nil {
		writeErr(w, 500, "写入测试指纹失败")
		return
	}
	writeJSON(w, 200, map[string]any{"ok": true, "hostkey": s.hostKeyView(id)})
}

// hostKeyStaleAfterLocationChange clears the stored fingerprint when a host's
// address or port is edited (a different endpoint is a different host key).
func (s *Server) hostKeyStaleAfterLocationChange(id, oldHost string, oldPort int, newHost string, newPort int) {
	if oldHost == newHost && oldPort == newPort {
		return
	}
	rec, _ := s.DB.GetHostKey(id)
	prev := ""
	if rec != nil {
		prev = rec.Fingerprint
		_ = s.DB.DeleteHostKey(id)
	}
	name := ""
	if h, _ := s.DB.GetHostPublic(id); h != nil {
		name = h.Name
	}
	meta := map[string]any{"event": "host_changed", "oldHost": oldHost, "oldPort": oldPort, "host": newHost, "port": newPort}
	if prev != "" {
		meta["previous"] = prev
	}
	s.audit("sshkey", "主机地址已变更（"+oldHost+":"+itoa(oldPort)+" → "+newHost+":"+itoa(newPort)+"），已清除旧主机密钥指纹", id, name, meta)
}

func itoa(n int) string {
	if n == 0 {
		return "0"
	}
	neg := n < 0
	if neg {
		n = -n
	}
	var b [20]byte
	i := len(b)
	for n > 0 {
		i--
		b[i] = byte('0' + n%10)
		n /= 10
	}
	if neg {
		i--
		b[i] = '-'
	}
	return string(b[i:])
}

var _ = errors.New
