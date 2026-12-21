package api

import (
	"net/http"
	"strings"
	"time"

	"github.com/nebula-console/nebula/internal/models"
	"github.com/nebula-console/nebula/internal/sshpkg"
)

// hostDraftTestInput is the payload for POST /api/hosts/test-draft: test an
// unsaved host form (create or edit) before persisting it.
type hostDraftTestInput struct {
	HostID     string `json:"hostId"` // optional: edit mode; supplies saved secrets / host-key record
	Name       string `json:"name"`
	Host       string `json:"host"`
	Port       int    `json:"port"`
	Username   string `json:"username"`
	AuthType   string `json:"authType"`
	Password   string `json:"password"`
	PrivateKey string `json:"privateKey"`
	Passphrase string `json:"passphrase"`
	KeepSecret bool   `json:"keepSecret"` // edit mode: use the saved secret when the password field is blank
}

// handleTestHostDraft tests connectivity with the values currently typed in the
// host dialog without saving anything: no DB writes, no status updates, no host
// key records, no audit events (only a dry-run host-key policy evaluation).
func (s *Server) handleTestHostDraft(w http.ResponseWriter, r *http.Request) {
	var in hostDraftTestInput
	if err := readJSONBody(r, &in); err != nil {
		writeErr(w, 400, err.Error())
		return
	}
	rec := &models.HostRecord{
		Name:     strings.TrimSpace(in.Name),
		Host:     strings.TrimSpace(in.Host),
		Port:     in.Port,
		Username: strings.TrimSpace(in.Username),
		AuthType: strings.TrimSpace(in.AuthType),
	}
	if rec.Name == "" {
		rec.Name = "draft"
	}
	if rec.Host == "" {
		writeErr(w, 400, "主机地址不能为空")
		return
	}
	if rec.Port < 1 || rec.Port > 65535 {
		writeErr(w, 400, "端口必须是 1-65535 之间的整数")
		return
	}
	if rec.Username == "" {
		writeErr(w, 400, "用户名不能为空")
		return
	}
	if rec.AuthType != "password" && rec.AuthType != "privateKey" {
		writeErr(w, 400, "认证方式必须是 password 或 privateKey")
		return
	}

	var existing *models.HostRecord
	if in.HostID != "" {
		if prev, err := s.DB.GetHostCredentials(in.HostID); err == nil && prev != nil {
			existing = prev
		}
	}
	editMode := existing != nil
	editHostID := ""
	if editMode {
		// Same hostId keeps its host-key record; a new address is a different endpoint.
		rec.ID = existing.ID
		editHostID = existing.ID
	}
	sameAuth := editMode && existing.AuthType == rec.AuthType
	keep := editMode && in.KeepSecret && sameAuth

	if rec.AuthType == "password" {
		rec.Password = in.Password
		if rec.Password == "" && keep {
			rec.Password = existing.Password
		}
		if rec.Password == "" {
			writeErr(w, 400, "请输入登录密码")
			return
		}
	} else {
		rec.PrivateKey = in.PrivateKey
		rec.Passphrase = in.Passphrase
		if rec.PrivateKey == "" && keep {
			rec.PrivateKey = existing.PrivateKey
			if rec.Passphrase == "" {
				rec.Passphrase = existing.Passphrase
			}
		} else if rec.PrivateKey != "" && rec.Passphrase == "" && keep && existing.AuthType == "privateKey" {
			rec.Passphrase = existing.Passphrase
		}
		if rec.PrivateKey == "" {
			writeErr(w, 400, "请粘贴私钥内容")
			return
		}
	}

	opts := sshpkg.DefaultOptions
	opts.ConnectTimeout = 10 * time.Second
	opts.KeepAliveEvery = 0
	opts.HostKeyPolicy = s.hostKeyPolicy()
	// New drafts carry no hostId: the host-key check is dry-run so nothing is
	// recorded under a bare host:port key before the host is saved. Editing an
	// existing host records/verifies against its stored host-key record (same
	// semantics as POST /api/hosts/{id}/test, e.g. TOFU first-seen + trust flow).
	opts.HostKeyDryRun = !editMode
	res := sshpkg.TestConnectionWithOptions(rec, opts)

	out := map[string]any{
		"ok":         res.OK,
		"latencyMs":  res.LatencyMs,
		"error":      res.Error,
		"serverInfo": res.ServerInfo,
	}
	if res.HostKeyFingerprint != "" {
		out["hostKeyFingerprint"] = res.HostKeyFingerprint
	}
	// Edit mode: return the decorated host so lists/badges can reflect host-key
	// state changes (trusted / mismatch / pending) before the form is saved.
	if editMode {
		if pub, _ := s.DB.GetHostPublic(editHostID); pub != nil {
			out["host"] = s.decorateHost(pub)
		}
	}
	if res.HostKeyMismatch {
		out["hostKeyMismatch"] = true
		out["expected"] = res.HostKeyExpected
		out["actual"] = res.HostKeyActual
		out["hostKeyReason"] = "mismatch"
	} else if res.HostKeyReason == "untrusted" {
		out["hostKeyUntrusted"] = true
		out["hostKeyReason"] = "untrusted"
		out["expected"] = res.HostKeyActual
		out["actual"] = res.HostKeyActual
	}
	writeJSON(w, 200, out)
}
