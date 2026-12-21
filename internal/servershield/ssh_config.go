package servershield

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
)

// writeSSHDropIn writes the managed sshd drop-in (BuildDropIn(kv)) at
// /etc/ssh/sshd_config.d/99-nebula-shield.conf, validates with `sshd -t` and rolls back
// on failure. In dryRun mode nothing is written and the produced diff is returned.
// Used by PUT /ssh/config (S02) and hardening apply (S04).
//
// It returns the unified diff, the backup ID (when a file was written), and an error
// whose message contains sshd -t stderr on validation failure.
func (a *App) writeSSHDropIn(ctx context.Context, kv map[string]string, dryRun bool) (diff string, backupID string, err error) {
	oldBytes, readErr := a.readHostFile(SSHDropInPath)
	oldContent := ""
	existed := readErr == nil
	if existed {
		oldContent = string(oldBytes)
	}
	// Merge: keys previously written in the managed drop-in that are not part of kv are
	// preserved (e.g. a Port change made via PUT /ssh/config survives a hardening apply
	// that only sets PermitRootLogin/MaxAuthTries). Keys in kv always win.
	merged := map[string]string{}
	if existed && len(oldBytes) > 0 {
		if parsed, perr := ParseSSHDConfig(oldContent); perr == nil {
			for k, v := range parsed {
				if k == "include" || len(v) == 0 {
					continue
				}
				if sshListKeys[k] || sshMultiKeys[k] || k == "port" {
					merged[CanonicalSSHDKey(k)] = strings.Join(v, "\n")
				} else {
					merged[CanonicalSSHDKey(k)] = v[0]
				}
			}
		}
	}
	for k, v := range kv {
		ck := CanonicalSSHDKey(k)
		if ck == "" {
			continue
		}
		merged[ck] = v
	}
	newContent := BuildDropIn(merged)
	if oldContent == newContent {
		return "", "", nil
	}
	diff = UnifiedDiff(oldContent, newContent)
	if dryRun {
		return diff, "", nil
	}
	if existed {
		if id, berr := a.backupFile(ctx, SSHDropInPath); berr == nil {
			backupID = id
		}
	}
	if werr := a.writeHostFileAtomic(SSHDropInPath, []byte(newContent), 0o644); werr != nil {
		return diff, backupID, fmt.Errorf("写入 SSH 配置失败: %v", werr)
	}
	if !a.isFake() {
		if verr := a.ValidateSSHDConfig(ctx); verr != nil {
			// Roll back: restore previous content or remove the new drop-in.
			if existed {
				_ = a.writeHostFileAtomic(SSHDropInPath, oldBytes, 0o644)
			} else {
				_ = os.Remove(a.hostPath(SSHDropInPath))
			}
			return diff, backupID, fmt.Errorf("sshd -t 校验失败: %s", verr.Error())
		}
	}
	return diff, backupID, nil
}

// reloadSSHD reloads the SSH service (systemctl reload sshd|ssh). No-op in fake mode.
func (a *App) reloadSSHD(ctx context.Context) error {
	if a.isFake() {
		return nil
	}
	svc := a.detectSSHServiceName(ctx)
	if res := a.run(ctx, "systemctl", "reload", svc); res.ExitCode == 0 && res.Err == "" {
		return nil
	}
	// Fallback: try the alternate unit name, then restart.
	alt := "ssh"
	if svc == "ssh" {
		alt = "sshd"
	}
	if res := a.run(ctx, "systemctl", "reload", alt); res.ExitCode == 0 && res.Err == "" {
		return nil
	}
	if res := a.run(ctx, "systemctl", "restart", svc); res.ExitCode == 0 && res.Err == "" {
		return nil
	}
	return errors.New("重载 SSH 服务失败")
}

/* ------------------------------ GET /ssh/config ------------------------------ */

func (a *App) handleSSHConfigGet(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	values, m, err := a.sshConfigSnapshot(ctx)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "读取 SSH 配置失败: "+err.Error())
		return
	}
	rawBytes, _ := a.readHostFile(SSHConfigPath)
	rawDrop, dropErr := a.readHostFile(SSHDropInPath)
	dropOut := map[string]any{
		"file":    SSHDropInPath,
		"exists":  dropErr == nil,
		"content": string(rawDrop),
		"diff":    "",
	}
	if dropErr == nil {
		dropOut["diff"] = UnifiedDiff(string(rawBytes), string(rawDrop))
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"file":         SSHConfigPath,
		"dropIn":       SSHDropInPath,
		"values":       values,
		"raw":          string(rawBytes),
		"dropInRaw":    string(rawDrop),
		"dropInExists": dropErr == nil,
		"dropInInfo":   dropOut,
		"effective":    sshEffectiveJSON(m),
	})
}

// sshConfigSnapshot returns both the JSON values and raw lowercase map.
func (a *App) sshConfigSnapshot(ctx context.Context) (map[string]any, map[string][]string, error) {
	m, err := a.EffectiveSSHDConfig(ctx)
	if err != nil {
		return nil, nil, err
	}
	return sshdConfigValues(m), m, nil
}

func sshEffectiveJSON(m map[string][]string) map[string][]string {
	out := make(map[string][]string, len(m))
	for k, v := range m {
		out[k] = v
	}
	return out
}

/* ------------------------------ PUT /ssh/config ------------------------------ */

// sshConfigRequest is the JSON body for PUT /ssh/config. Pointer fields distinguish
// "provided" from "omitted".
type sshConfigRequest struct {
	Port                   any      `json:"port"`
	PermitRootLogin        *string  `json:"permitRootLogin"`
	PasswordAuthentication *bool    `json:"passwordAuthentication"`
	PubkeyAuthentication   *bool    `json:"pubkeyAuthentication"`
	MaxAuthTries           *int     `json:"maxAuthTries"`
	MaxSessions            *int     `json:"maxSessions"`
	ClientAliveInterval    *int     `json:"clientAliveInterval"`
	ClientAliveCountMax    *int     `json:"clientAliveCountMax"`
	LoginGraceTime         *int     `json:"loginGraceTime"`
	UseDNS                 *bool    `json:"useDNS"`
	AllowUsers             []string `json:"allowUsers"`
	DenyUsers              []string `json:"denyUsers"`
	AllowGroups            []string `json:"allowGroups"`
	X11Forwarding          *bool    `json:"x11Forwarding"`
	PermitEmptyPasswords   *bool    `json:"permitEmptyPasswords"`
	DryRun                 bool     `json:"dryRun"`
	Force                  bool     `json:"force"`
}

var validPermitRootLogin = map[string]bool{
	"yes":                  true,
	"no":                   true,
	"prohibit-password":    true,
	"forced-commands-only": true,
}

var validSSHNameRe = regexp.MustCompile(`^[A-Za-z0-9_][A-Za-z0-9_.-]{0,63}$`)

// parsePortList parses a port field that may be a JSON number, a string with one or
// more ports separated by spaces, commas or newlines, or a JSON array.
func parsePortList(v any) ([]int, error) {
	if v == nil {
		return nil, nil
	}
	var raws []string
	switch t := v.(type) {
	case float64:
		if t != float64(int(t)) {
			return nil, errors.New("端口必须为整数")
		}
		raws = []string{strconv.Itoa(int(t))}
	case string:
		fields := strings.FieldsFunc(t, func(r rune) bool {
			return r == ' ' || r == '\t' || r == ',' || r == '\n' || r == ';'
		})
		raws = fields
	case []any:
		for _, it := range t {
			switch x := it.(type) {
			case float64:
				if x != float64(int(x)) {
					return nil, errors.New("端口必须为整数")
				}
				raws = append(raws, strconv.Itoa(int(x)))
			case string:
				raws = append(raws, strings.TrimSpace(x))
			default:
				return nil, errors.New("端口格式无效")
			}
		}
	default:
		return nil, errors.New("端口格式无效")
	}
	ports := make([]int, 0, len(raws))
	seen := map[int]bool{}
	for _, r := range raws {
		if r == "" {
			continue
		}
		n, err := strconv.Atoi(r)
		if err != nil || n < 1 || n > 65535 {
			return nil, fmt.Errorf("端口 %q 无效，必须在 1-65535 之间", r)
		}
		if !seen[n] {
			seen[n] = true
			ports = append(ports, n)
		}
	}
	if len(ports) == 0 {
		return nil, errors.New("至少需要一个有效端口")
	}
	if len(ports) > 8 {
		return nil, errors.New("端口数量不能超过 8 个")
	}
	return ports, nil
}

// hasAnyAuthorizedKey reports whether any loginable account (root or UID>=1000 with a
// login shell) has at least one enabled public key in authorized_keys. It reads host
// files under a.hostPath.
func (a *App) hasAnyAuthorizedKey() bool {
	// root
	if a.userHasKeys("root", "/root") {
		return true
	}
	passwdData, err := a.readHostFile("/etc/passwd")
	if err != nil {
		return false
	}
	entries := ParsePasswd(string(passwdData))
	for _, e := range entries {
		if e.Username == "root" {
			continue
		}
		if !loginablePasswd(e) {
			continue
		}
		if a.userHasKeys(e.Username, e.Home) {
			return true
		}
	}
	return false
}

func (a *App) userHasKeys(user, home string) bool {
	if home == "" {
		return false
	}
	keys, err := a.readAuthorizedKeys(home)
	if err != nil {
		return false
	}
	for _, k := range keys {
		if !k.Disabled && !k.Weak {
			return true
		}
	}
	return false
}

func (a *App) handleSSHConfigPut(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	var req sshConfigRequest
	if err := decodeJSON(r, &req); err != nil {
		writeErr(w, http.StatusBadRequest, err.Error())
		return
	}
	// Start from the current effective values.
	cur, err := a.EffectiveSSHDConfig(ctx)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "读取 SSH 配置失败: "+err.Error())
		return
	}
	curVals := sshdConfigValues(cur)

	updates := map[string]string{}
	changedKeys := []string{}
	auditChanges := map[string]any{}

	if req.Port != nil {
		ports, perr := parsePortList(req.Port)
		if perr != nil {
			writeErr(w, http.StatusBadRequest, perr.Error())
			return
		}
		parts := make([]string, len(ports))
		for i, p := range ports {
			parts[i] = strconv.Itoa(p)
		}
		updates["Port"] = strings.Join(parts, "\n")
		changedKeys = append(changedKeys, "port")
		auditChanges["port"] = parts
	}
	if req.PermitRootLogin != nil {
		v := strings.ToLower(strings.TrimSpace(*req.PermitRootLogin))
		if !validPermitRootLogin[v] {
			writeErr(w, http.StatusBadRequest, "permitRootLogin 必须为 yes|no|prohibit-password|forced-commands-only")
			return
		}
		updates["PermitRootLogin"] = v
		changedKeys = append(changedKeys, "permitRootLogin")
		auditChanges["permitRootLogin"] = v
	}
	boolKey := func(name string, p *bool, key string) {
		if p == nil {
			return
		}
		v := "no"
		if *p {
			v = "yes"
		}
		updates[key] = v
		changedKeys = append(changedKeys, name)
		auditChanges[name] = *p
	}
	boolKey("passwordAuthentication", req.PasswordAuthentication, "PasswordAuthentication")
	boolKey("pubkeyAuthentication", req.PubkeyAuthentication, "PubkeyAuthentication")
	boolKey("useDNS", req.UseDNS, "UseDNS")
	boolKey("x11Forwarding", req.X11Forwarding, "X11Forwarding")
	boolKey("permitEmptyPasswords", req.PermitEmptyPasswords, "PermitEmptyPasswords")

	intKey := func(name string, p *int, key string, min, max int) bool {
		if p == nil {
			return true
		}
		if *p < min || *p > max {
			writeErr(w, http.StatusBadRequest, fmt.Sprintf("%s 必须在 %d-%d 之间", name, min, max))
			return false
		}
		updates[key] = strconv.Itoa(*p)
		changedKeys = append(changedKeys, name)
		auditChanges[name] = *p
		return true
	}
	if !intKey("maxAuthTries", req.MaxAuthTries, "MaxAuthTries", 1, 10) {
		return
	}
	if !intKey("maxSessions", req.MaxSessions, "MaxSessions", 1, 100) {
		return
	}
	if !intKey("clientAliveInterval", req.ClientAliveInterval, "ClientAliveInterval", 0, 86400) {
		return
	}
	if !intKey("clientAliveCountMax", req.ClientAliveCountMax, "ClientAliveCountMax", 0, 100) {
		return
	}
	if !intKey("loginGraceTime", req.LoginGraceTime, "LoginGraceTime", 10, 3600) {
		return
	}
	listKey := func(name string, vals []string, key string) bool {
		if vals == nil {
			return true
		}
		clean := make([]string, 0, len(vals))
		for _, v := range vals {
			v = strings.TrimSpace(v)
			if v == "" {
				continue
			}
			if !validSSHNameRe.MatchString(v) {
				writeErr(w, http.StatusBadRequest, fmt.Sprintf("%s 包含无效名称 %q", name, v))
				return false
			}
			clean = append(clean, v)
		}
		updates[key] = strings.Join(clean, " ")
		changedKeys = append(changedKeys, name)
		auditChanges[name] = clean
		return true
	}
	if !listKey("allowUsers", req.AllowUsers, "AllowUsers") {
		return
	}
	if !listKey("denyUsers", req.DenyUsers, "DenyUsers") {
		return
	}
	if !listKey("allowGroups", req.AllowGroups, "AllowGroups") {
		return
	}

	// Safety: disabling password authentication without any usable public key.
	if req.PasswordAuthentication != nil && !*req.PasswordAuthentication {
		if !a.hasAnyAuthorizedKey() && !req.Force {
			writeErr(w, http.StatusConflict, "未检测到可用公钥，禁用密码登录可能导致无法登录")
			return
		}
	}
	// Also guard the combined state: if pubkey auth is being disabled while password
	// auth is (or remains) off → block unless forced.
	pwAuth := curVals["passwordAuthentication"].(bool)
	if req.PasswordAuthentication != nil {
		pwAuth = *req.PasswordAuthentication
	}
	if req.PubkeyAuthentication != nil && !*req.PubkeyAuthentication && !pwAuth && !req.Force {
		writeErr(w, http.StatusConflict, "同时禁用密码与密钥登录会导致无法远程连接，请确认")
		return
	}
	if req.PermitEmptyPasswords != nil && *req.PermitEmptyPasswords && !req.Force {
		writeErr(w, http.StatusBadRequest, "禁止启用空密码登录")
		return
	}

	if len(updates) == 0 {
		writeJSON(w, http.StatusOK, map[string]any{
			"ok": true, "applied": false, "diff": "", "backupId": "",
			"message": "未检测到配置变更",
		})
		return
	}

	// Build full drop-in kv: start from current drop-in content (if any) to preserve
	// previously managed keys, then overwrite changed keys.
	kv := map[string]string{}
	if oldDrop, derr := a.readHostFile(SSHDropInPath); derr == nil && len(oldDrop) > 0 {
		if parsed, _ := ParseSSHDConfig(string(oldDrop)); parsed != nil {
			for k, v := range parsed {
				if k == "include" {
					continue
				}
				kv[CanonicalSSHDKey(k)] = strings.Join(v, " ")
			}
		}
	}
	if len(kv) == 0 {
		// First write: persist current effective scalar values so the drop-in is complete
		// and deterministic (matches UI "save all" semantics).
		applyEffectiveToKV(kv, curVals)
	}
	for k, v := range updates {
		kv[k] = v
	}
	// Empty lists should clear the directive explicitly (empty string is dropped by
	// BuildDropIn, so the key is simply absent from the drop-in).
	for _, k := range []string{"AllowUsers", "DenyUsers", "AllowGroups"} {
		if v, ok := kv[k]; ok && strings.TrimSpace(v) == "" {
			delete(kv, k)
		}
	}

	diff, backupID, werr := a.writeSSHDropIn(ctx, kv, req.DryRun)
	if werr != nil {
		writeErr(w, http.StatusBadRequest, werr.Error())
		return
	}
	sort.Strings(changedKeys)
	if req.DryRun {
		writeJSON(w, http.StatusOK, map[string]any{
			"ok": true, "applied": false, "dryRun": true, "diff": diff, "backupId": "",
			"message": "预览模式：未写入配置",
		})
		return
	}
	if diff != "" {
		if rerr := a.reloadSSHD(ctx); rerr != nil {
			// Config is valid (sshd -t passed) but reload failed; report error.
			writeErr(w, http.StatusInternalServerError, "配置已写入但重载 SSH 服务失败: "+rerr.Error())
			return
		}
	}
	a.audit("shield-ssh", "修改 SSH 配置："+strings.Join(changedKeys, ", "), "", "", map[string]any{
		"keys": auditChanges,
		"diff": diff,
	})
	msg := "SSH 配置已保存并重载"
	if diff == "" {
		msg = "配置无变化"
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"ok": true, "applied": true, "diff": diff, "backupId": backupID, "message": msg,
		"changed": changedKeys,
	})
}

func applyEffectiveToKV(kv map[string]string, vals map[string]any) {
	if ports, ok := vals["port"].([]int); ok && len(ports) > 0 {
		parts := make([]string, len(ports))
		for i, p := range ports {
			parts[i] = strconv.Itoa(p)
		}
		kv["Port"] = strings.Join(parts, "\n")
	}
	str := func(key, dest string) {
		if v, ok := vals[dest].(string); ok && v != "" {
			kv[key] = v
		}
	}
	boolStr := func(key, dest string) {
		if v, ok := vals[dest].(bool); ok {
			if v {
				kv[key] = "yes"
			} else {
				kv[key] = "no"
			}
		}
	}
	intStr := func(key, dest string) {
		if v, ok := vals[dest].(int); ok {
			kv[key] = strconv.Itoa(v)
		}
	}
	listStr := func(key, dest string) {
		if v, ok := vals[dest].([]string); ok && len(v) > 0 {
			kv[key] = strings.Join(v, " ")
		}
	}
	str("PermitRootLogin", "permitRootLogin")
	boolStr("PasswordAuthentication", "passwordAuthentication")
	boolStr("PubkeyAuthentication", "pubkeyAuthentication")
	intStr("MaxAuthTries", "maxAuthTries")
	intStr("MaxSessions", "maxSessions")
	intStr("ClientAliveInterval", "clientAliveInterval")
	intStr("ClientAliveCountMax", "clientAliveCountMax")
	intStr("LoginGraceTime", "loginGraceTime")
	boolStr("UseDNS", "useDNS")
	listStr("AllowUsers", "allowUsers")
	listStr("DenyUsers", "denyUsers")
	listStr("AllowGroups", "allowGroups")
	boolStr("X11Forwarding", "x11Forwarding")
}

// ensureDir under hostPath for authorized_keys.
func (a *App) ensureHostSSHDir(home string) error {
	dir := a.hostPath(filepath.Join(home, ".ssh"))
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	_ = os.Chmod(dir, 0o700)
	return nil
}
