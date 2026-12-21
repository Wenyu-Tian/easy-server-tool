package servershield

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math/big"
	"net/http"
	"os"
	"os/user"
	"path"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"time"
)

/* ------------------------------ parsing ------------------------------ */

// PasswdEntry is a parsed /etc/passwd line.
type PasswdEntry struct {
	Username string
	Password string
	UID      int
	GID      int
	GECOS    string
	Home     string
	Shell    string
}

// GroupEntry is a parsed /etc/group line.
type GroupEntry struct {
	Name    string
	Passwd  string
	GID     int
	Members []string
}

// ShadowEntry is a parsed /etc/shadow line (never returned to clients).
type ShadowEntry struct {
	Username   string
	Hash       string
	LastChange int
}

// ParsePasswd parses /etc/passwd content.
func ParsePasswd(text string) []PasswdEntry {
	out := []PasswdEntry{}
	for _, raw := range strings.Split(strings.ReplaceAll(text, "\r\n", "\n"), "\n") {
		line := strings.TrimSpace(raw)
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		parts := strings.Split(line, ":")
		if len(parts) < 7 {
			continue
		}
		uid, err1 := strconv.Atoi(parts[2])
		gid, err2 := strconv.Atoi(parts[3])
		if err1 != nil || err2 != nil {
			continue
		}
		out = append(out, PasswdEntry{
			Username: parts[0], Password: parts[1], UID: uid, GID: gid,
			GECOS: parts[4], Home: parts[5], Shell: parts[6],
		})
	}
	return out
}

// FormatPasswdLine renders a PasswdEntry as a passwd line.
func FormatPasswdLine(e PasswdEntry) string {
	return fmt.Sprintf("%s:%s:%d:%d:%s:%s:%s", e.Username, e.Password, e.UID, e.GID, e.GECOS, e.Home, e.Shell)
}

// ParseGroup parses /etc/group content.
func ParseGroup(text string) []GroupEntry {
	out := []GroupEntry{}
	for _, raw := range strings.Split(strings.ReplaceAll(text, "\r\n", "\n"), "\n") {
		line := strings.TrimSpace(raw)
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		parts := strings.Split(line, ":")
		if len(parts) < 4 {
			continue
		}
		gid, err := strconv.Atoi(parts[2])
		if err != nil {
			continue
		}
		members := []string{}
		for _, m := range strings.Split(parts[3], ",") {
			m = strings.TrimSpace(m)
			if m != "" {
				members = append(members, m)
			}
		}
		out = append(out, GroupEntry{Name: parts[0], Passwd: parts[1], GID: gid, Members: members})
	}
	return out
}

// FormatGroupLine renders a GroupEntry as a group line.
func FormatGroupLine(g GroupEntry) string {
	return fmt.Sprintf("%s:%s:%d:%s", g.Name, g.Passwd, g.GID, strings.Join(g.Members, ","))
}

// ParseShadow parses /etc/shadow content into username -> entry.
func ParseShadow(text string) map[string]ShadowEntry {
	out := map[string]ShadowEntry{}
	for _, raw := range strings.Split(strings.ReplaceAll(text, "\r\n", "\n"), "\n") {
		line := strings.TrimSpace(raw)
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		parts := strings.Split(line, ":")
		if len(parts) < 2 {
			continue
		}
		e := ShadowEntry{Username: parts[0], Hash: parts[1]}
		if len(parts) >= 3 {
			e.LastChange, _ = strconv.Atoi(parts[2])
		}
		out[e.Username] = e
	}
	return out
}

// FormatShadowLine renders a shadow line.
func FormatShadowLine(e ShadowEntry, daysSinceEpoch int) string {
	return fmt.Sprintf("%s:%s:%d::::::", e.Username, e.Hash, daysSinceEpoch)
}

// ShadowStatus describes the password status of a shadow hash field.
// "P" = locked? Contract uses P|L|NP|*: P = has password, L = locked, NP = no password, * = other.
func ShadowStatus(hash string) (status string, locked bool, empty bool) {
	switch {
	case hash == "":
		return "NP", false, true
	case hash == "!" || hash == "*" || hash == "!*" || hash == "!!":
		return "L", true, false
	case strings.HasPrefix(hash, "!") || strings.HasPrefix(hash, "*"):
		return "L", true, false
	default:
		return "P", false, false
	}
}

// SudoersInfo captures sudo privileges for a user.
type SudoersInfo struct {
	Sudo         bool
	SudoNopasswd bool
}

// ParseSudoers parses sudoers text (main file or drop-in) and returns which users get
// sudo, whether NOPASSWD applies, and whether the %sudo/%wheel groups are granted.
func ParseSudoers(text string) (users map[string]SudoersInfo, groups map[string]SudoersInfo) {
	users = map[string]SudoersInfo{}
	groups = map[string]SudoersInfo{}
	for _, raw := range strings.Split(strings.ReplaceAll(text, "\r\n", "\n"), "\n") {
		line := strings.TrimSpace(raw)
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		// Skip User_Alias lines (aliases are not resolved; direct user/group rules and
		// %sudo/%wheel membership cover the common distributions).
		if strings.HasPrefix(line, "User_Alias") {
			continue
		}
		if strings.HasPrefix(line, "Defaults") || strings.HasPrefix(line, "Cmnd_Alias") ||
			strings.HasPrefix(line, "Host_Alias") || strings.HasPrefix(line, "Runas_Alias") ||
			strings.HasPrefix(line, "#include") || strings.HasPrefix(line, "@include") {
			continue
		}
		// Strip inline comments (not inside quotes).
		if idx := strings.Index(line, " #"); idx > 0 {
			line = strings.TrimSpace(line[:idx])
		}
		// Line forms: "user host = (runas) NOPASSWD: ALL" or "%group ALL=(ALL:ALL) ALL".
		eq := strings.Index(line, "=")
		if eq <= 0 {
			continue
		}
		left := strings.Fields(strings.TrimSpace(line[:eq]))
		if len(left) == 0 {
			continue
		}
		who := left[0]
		right := line[eq+1:]
		nopass := strings.Contains(strings.ToUpper(right), "NOPASSWD:")
		if strings.HasPrefix(who, "%") {
			g := strings.TrimPrefix(who, "%")
			prev := groups[g]
			prev.Sudo = true
			prev.SudoNopasswd = prev.SudoNopasswd || nopass
			groups[g] = prev
			continue
		}
		for _, w := range strings.Split(who, ",") {
			w = strings.TrimSpace(w)
			if w == "" {
				continue
			}
			prev := users[w]
			prev.Sudo = true
			prev.SudoNopasswd = prev.SudoNopasswd || nopass
			users[w] = prev
		}
	}
	return users, groups
}

// SSHKeyInfo describes one authorized_keys entry.
type SSHKeyInfo struct {
	ID          string `json:"id"`
	Type        string `json:"type"`
	Bits        int    `json:"bits"`
	Fingerprint string `json:"fingerprint"`
	Comment     string `json:"comment"`
	Line        int    `json:"line"`
	Disabled    bool   `json:"disabled"`
	Weak        bool   `json:"weak"`
	WeakReason  string `json:"weakReason,omitempty"`
	// Raw is the original line (without the disabled prefix), internal use.
	Raw string `json:"-"`
}

const keyDisabledPrefix = "#disabled# "

var validKeyTypes = map[string]bool{
	"ssh-rsa":                            true,
	"ssh-dss":                            true,
	"ssh-ed25519":                        true,
	"ssh-ed448":                          true,
	"ecdsa-sha2-nistp256":                true,
	"ecdsa-sha2-nistp384":                true,
	"ecdsa-sha2-nistp521":                true,
	"sk-ssh-ed25519@openssh.com":         true,
	"sk-ecdsa-sha2-nistp256@openssh.com": true,
}

// ParseAuthorizedKeyLine parses one authorized_keys line into an SSHKeyInfo.
// Supported options (e.g. from="...",no-pty) preceding the key type are tolerated.
func ParseAuthorizedKeyLine(line string, lineNo int) (SSHKeyInfo, bool) {
	info := SSHKeyInfo{Line: lineNo}
	orig := strings.TrimSpace(line)
	if orig == "" {
		return info, false
	}
	work := orig
	if strings.HasPrefix(work, "#disabled#") {
		info.Disabled = true
		work = strings.TrimSpace(strings.TrimPrefix(work, "#disabled#"))
	} else if strings.HasPrefix(work, "#") {
		return info, false
	}
	info.Raw = work
	fields := strings.Fields(work)
	// Find the key type token.
	idx := -1
	for i, f := range fields {
		if validKeyTypes[f] {
			idx = i
			break
		}
	}
	if idx < 0 || idx+1 >= len(fields) {
		return info, false
	}
	keyType := fields[idx]
	blobB64 := fields[idx+1]
	comment := strings.Join(fields[idx+2:], " ")
	info.Type = keyType
	info.Comment = comment
	blob, err := base64.StdEncoding.DecodeString(blobB64)
	if err != nil {
		// Not a valid base64 blob; keep type only, mark weak.
		info.Fingerprint = ""
		info.Weak = true
		info.WeakReason = "公钥格式无效"
		return info, true
	}
	info.Fingerprint = sshFingerprint(blob)
	bits, okBits := sshKeyBitsFromBlob(keyType, blob)
	if okBits {
		info.Bits = bits
	}
	// Weak heuristics.
	switch keyType {
	case "ssh-dss":
		info.Weak = true
		info.WeakReason = "使用已废弃的 DSA 密钥"
	case "ssh-rsa":
		if okBits && bits < 2048 {
			info.Weak = true
			info.WeakReason = fmt.Sprintf("RSA 密钥长度 %d 位不足 2048 位", bits)
		}
	}
	if info.Fingerprint == "" {
		info.Weak = true
		if info.WeakReason == "" {
			info.WeakReason = "公钥格式无效"
		}
	}
	// ID is derived from the fingerprint and the raw key line (without the disabled
	// prefix) so toggling disabled does not change the key ID.
	info.ID = keyID(info.Fingerprint, info.Raw)
	return info, true
}

// sshFingerprint returns SHA256:<base64(sha256(blob))> without padding (OpenSSH style).
func sshFingerprint(blob []byte) string {
	sum := sha256.Sum256(blob)
	return "SHA256:" + base64.RawStdEncoding.EncodeToString(sum[:])
}

// keyID derives a stable short identifier from the fingerprint (or line hash fallback).
func keyID(fp, raw string) string {
	h := sha256.Sum256([]byte(fp + "|" + raw))
	s := base64.RawURLEncoding.EncodeToString(h[:9])
	if len(s) > 12 {
		s = s[:12]
	}
	return "key_" + s
}

// sshString reads an SSH wire-format string (uint32 length + bytes).
func sshString(b []byte) (string, []byte, bool) {
	if len(b) < 4 {
		return "", nil, false
	}
	n := int(binary.BigEndian.Uint32(b[:4]))
	if n < 0 || len(b) < 4+n {
		return "", nil, false
	}
	return string(b[4 : 4+n]), b[4+n:], true
}

// sshKeyBitsFromBlob determines key size from the wire-format public key blob.
func sshKeyBitsFromBlob(keyType string, blob []byte) (int, bool) {
	t, rest, ok := sshString(blob)
	if !ok || t != keyType {
		return 0, false
	}
	switch keyType {
	case "ssh-ed25519", "sk-ssh-ed25519@openssh.com":
		_, rest2, ok2 := sshString(rest)
		if !ok2 {
			return 0, false
		}
		if keyType == "sk-ssh-ed25519@openssh.com" {
			if _, r3, ok3 := sshString(rest2); ok3 {
				_ = r3
			}
		}
		return 256, true
	case "ssh-rsa":
		eStr, rest2, ok2 := sshString(rest)
		if !ok2 {
			return 0, false
		}
		nStr, _, ok3 := sshString(rest2)
		if !ok3 {
			return 0, false
		}
		_ = eStr
		// Skip leading zero byte(s) in mpint.
		nStr = strings.TrimLeft(nStr, "\x00")
		if len(nStr) == 0 {
			return 0, false
		}
		bits := len(nStr) * 8
		// Subtract leading zero bits of the top byte.
		top := nStr[0]
		for top&0x80 == 0 {
			bits--
			top <<= 1
		}
		return bits, true
	case "ssh-dss":
		return 1024, true
	case "ecdsa-sha2-nistp256", "sk-ecdsa-sha2-nistp256@openssh.com":
		return 256, true
	case "ecdsa-sha2-nistp384":
		return 384, true
	case "ecdsa-sha2-nistp521":
		return 521, true
	case "ssh-ed448":
		return 448, true
	}
	return 0, false
}

// ValidatePublicKey validates a user supplied public key line (no options, no disabled
// prefix). Returns the parsed info or an error.
func ValidatePublicKey(keyLine string) (SSHKeyInfo, error) {
	keyLine = strings.TrimSpace(keyLine)
	if keyLine == "" {
		return SSHKeyInfo{}, errors.New("公钥不能为空")
	}
	if strings.ContainsAny(keyLine, "\r\n") || strings.HasPrefix(keyLine, "#") {
		return SSHKeyInfo{}, errors.New("公钥必须为单行且不能以 # 开头")
	}
	info, ok := ParseAuthorizedKeyLine(keyLine, 0)
	if !ok {
		return SSHKeyInfo{}, errors.New("公钥格式无效，应为 ssh-ed25519/ssh-rsa/ecdsa-sha2-* 开头")
	}
	if info.Fingerprint == "" {
		return SSHKeyInfo{}, errors.New("公钥数据不是有效的 base64 编码")
	}
	// Verify the blob's embedded type matches the declared type.
	blobB64 := strings.Fields(keyLine)[1]
	blob, err := base64.StdEncoding.DecodeString(blobB64)
	if err != nil {
		return SSHKeyInfo{}, errors.New("公钥数据不是有效的 base64 编码")
	}
	embedded, _, ok2 := sshString(blob)
	if !ok2 || embedded != info.Type {
		return SSHKeyInfo{}, errors.New("公钥类型与数据不匹配")
	}
	return info, nil
}

// ParseAuthorizedKeys parses authorized_keys file content.
func ParseAuthorizedKeys(text string) []SSHKeyInfo {
	out := []SSHKeyInfo{}
	for i, raw := range strings.Split(strings.ReplaceAll(text, "\r\n", "\n"), "\n") {
		if k, ok := ParseAuthorizedKeyLine(raw, i+1); ok {
			out = append(out, k)
		}
	}
	return out
}

// readAuthorizedKeys reads <home>/.ssh/authorized_keys under the host root.
func (a *App) readAuthorizedKeys(home string) ([]SSHKeyInfo, error) {
	if home == "" {
		return nil, os.ErrNotExist
	}
	data, err := a.readHostFile(filepath.Join(home, ".ssh", "authorized_keys"))
	if err != nil {
		return nil, err
	}
	return ParseAuthorizedKeys(string(data)), nil
}

// loginShells are shell basenames considered interactive/loginable.
var nonLoginShells = map[string]bool{
	"nologin": true, "false": true, "sync": true, "shutdown": true, "halt": true,
	"true": true, "suspend": true,
}

func isLoginShell(shell string) bool {
	if shell == "" {
		return false
	}
	base := path.Base(shell)
	if nonLoginShells[base] {
		return false
	}
	return strings.HasPrefix(shell, "/") && (strings.Contains(base, "sh") || base == "bash" || base == "zsh" || base == "dash" || base == "fish" || base == "ksh")
}

func loginablePasswd(e PasswdEntry) bool {
	return e.UID >= 1000 && e.UID < 65534 && isLoginShell(e.Shell)
}

// AccountInfo matches the contract GET /ssh/accounts item.
type AccountInfo struct {
	User           string   `json:"user"`
	UID            int      `json:"uid"`
	GID            int      `json:"gid"`
	Home           string   `json:"home"`
	Shell          string   `json:"shell"`
	GECOS          string   `json:"gecos"`
	Sudo           bool     `json:"sudo"`
	SudoNopasswd   bool     `json:"sudoNopasswd"`
	Locked         bool     `json:"locked"`
	PasswordStatus string   `json:"passwordStatus"`
	LastLogin      string   `json:"lastLogin"`
	LastFrom       string   `json:"lastFrom"`
	HasKeys        bool     `json:"hasKeys"`
	KeyCount       int      `json:"keyCount"`
	Loginable      bool     `json:"loginable"`
	Note           string   `json:"note"`
	Groups         []string `json:"groups,omitempty"`
	Risks          []string `json:"risks,omitempty"`
}

// sshAccountContext is the parsed host account state.
type sshAccountContext struct {
	passwd       []PasswdEntry
	groups       []GroupEntry
	shadow       map[string]ShadowEntry
	shadowOK     bool
	sudoUsers    map[string]SudoersInfo
	sudoGroups   map[string]SudoersInfo
	notes        map[string]string
	lastlog      map[string][2]string // user -> (time, from)
	passwdByUser map[string]PasswdEntry
}

func (a *App) loadAccountContext(ctx context.Context) *sshAccountContext {
	c := &sshAccountContext{
		shadow:       map[string]ShadowEntry{},
		sudoUsers:    map[string]SudoersInfo{},
		sudoGroups:   map[string]SudoersInfo{},
		notes:        map[string]string{},
		lastlog:      map[string][2]string{},
		passwdByUser: map[string]PasswdEntry{},
	}
	if data, err := a.readHostFile("/etc/passwd"); err == nil {
		c.passwd = ParsePasswd(string(data))
		for _, e := range c.passwd {
			c.passwdByUser[e.Username] = e
		}
	}
	if data, err := a.readHostFile("/etc/group"); err == nil {
		c.groups = ParseGroup(string(data))
	}
	if data, err := a.readHostFile("/etc/shadow"); err == nil {
		c.shadow = ParseShadow(string(data))
		c.shadowOK = true
	}
	// sudoers
	if data, err := a.readHostFile("/etc/sudoers"); err == nil {
		u, g := ParseSudoers(string(data))
		mergeSudoers(c.sudoUsers, u, c.sudoGroups, g)
	}
	if entries, err := os.ReadDir(a.hostPath("/etc/sudoers.d")); err == nil {
		names := make([]string, 0, len(entries))
		for _, e := range entries {
			if e.IsDir() || strings.HasPrefix(e.Name(), ".") || strings.HasSuffix(e.Name(), "~") {
				continue
			}
			names = append(names, e.Name())
		}
		sort.Strings(names)
		for _, n := range names {
			if data, err := a.readHostFile("/etc/sudoers.d/" + n); err == nil {
				u, g := ParseSudoers(string(data))
				mergeSudoers(c.sudoUsers, u, c.sudoGroups, g)
			}
		}
	}
	// Last login per user from the auth logs (best-effort, newest record wins).
	if stats, err := a.loadSSHLogs(ctx, false); err == nil && stats != nil {
		for _, rec := range stats.records {
			if rec.Status != "success" {
				continue
			}
			prev, ok := c.lastlog[rec.User]
			if !ok || rec.TS >= prev[0] {
				c.lastlog[rec.User] = [2]string{rec.TS, rec.IP}
			}
		}
	}
	return c
}

func mergeSudoers(u map[string]SudoersInfo, src map[string]SudoersInfo, g map[string]SudoersInfo, gsrc map[string]SudoersInfo) {
	for k, v := range src {
		prev := u[k]
		prev.Sudo = prev.Sudo || v.Sudo
		prev.SudoNopasswd = prev.SudoNopasswd || v.SudoNopasswd
		u[k] = prev
	}
	for k, v := range gsrc {
		prev := g[k]
		prev.Sudo = prev.Sudo || v.Sudo
		prev.SudoNopasswd = prev.SudoNopasswd || v.SudoNopasswd
		g[k] = prev
	}
}

func (c *sshAccountContext) userGroups(username string) []string {
	out := []string{}
	for _, g := range c.groups {
		for _, m := range g.Members {
			if m == username {
				out = append(out, g.Name)
				break
			}
		}
	}
	sort.Strings(out)
	return out
}

var sudoGroupNames = []string{"sudo", "wheel", "admin"}

func (c *sshAccountContext) groupExists(name string) bool {
	for _, g := range c.groups {
		if g.Name == name {
			return true
		}
	}
	return false
}

func (c *sshAccountContext) preferredSudoGroup() string {
	for _, n := range []string{"sudo", "wheel", "admin"} {
		if c.groupExists(n) {
			return n
		}
	}
	return "sudo"
}

func (c *sshAccountContext) isSudo(username string) (bool, bool) {
	sudo, nopass := false, false
	if u, ok := c.sudoUsers[username]; ok {
		sudo = sudo || u.Sudo
		nopass = nopass || u.SudoNopasswd
	}
	for _, g := range c.userGroups(username) {
		if gi, ok := c.sudoGroups[g]; ok && gi.Sudo {
			sudo = true
			if gi.SudoNopasswd {
				nopass = true
			}
			continue
		}
		for _, sg := range sudoGroupNames {
			if g == sg {
				sudo = true
			}
		}
	}
	return sudo, nopass
}

// BuildAccounts builds the account list from the loaded context.
func (a *App) BuildAccounts(ctx context.Context, c *sshAccountContext) []AccountInfo {
	// Persisted per-account notes (ss_settings["ssh_account_note:<user>"]) are loaded
	// here so every caller (list, create, patch, get) sees them consistently.
	if len(c.notes) == 0 {
		for k, v := range a.loadAccountNotes() {
			if v != "" {
				c.notes[k] = v
			}
		}
	}
	out := make([]AccountInfo, 0, len(c.passwd))
	for _, e := range c.passwd {
		acc := AccountInfo{
			User: e.Username, UID: e.UID, GID: e.GID, Home: e.Home, Shell: e.Shell,
			GECOS: e.GECOS, Loginable: isLoginShell(e.Shell),
			PasswordStatus: "*",
			Groups:         c.userGroups(e.Username),
			Risks:          []string{},
		}
		acc.Sudo, acc.SudoNopasswd = c.isSudo(e.Username)
		if sh, ok := c.shadow[e.Username]; ok && c.shadowOK {
			st, locked, empty := ShadowStatus(sh.Hash)
			acc.PasswordStatus = st
			acc.Locked = locked
			if empty {
				acc.Risks = append(acc.Risks, "emptyPassword")
			}
		} else if e.Password == "!" {
			acc.PasswordStatus = "L"
			acc.Locked = true
		}
		// "x" (shadow placeholder) or "*" without a readable shadow entry: status "*",
		// not locked.
		if e.UID == 0 {
			acc.Risks = append(acc.Risks, "uid0")
		}
		if acc.SudoNopasswd {
			acc.Risks = append(acc.Risks, "nopasswdSudo")
		}
		if keys, err := a.readAuthorizedKeys(e.Home); err == nil {
			weak := false
			for _, k := range keys {
				if k.Disabled {
					continue
				}
				acc.KeyCount++
				if k.Weak {
					weak = true
				}
			}
			acc.HasKeys = acc.KeyCount > 0
			if weak {
				acc.Risks = append(acc.Risks, "weakKey")
			}
		}
		if ll, ok := c.lastlog[e.Username]; ok {
			acc.LastLogin, acc.LastFrom = ll[0], ll[1]
		}
		switch {
		case e.UID == 0 && acc.Loginable:
			acc.Note = "系统管理员用户(可登陆)"
		case e.UID == 0:
			acc.Note = "系统管理员用户"
		case e.UID < 1000:
			acc.Note = "系统用户(不可登陆)"
		case acc.Loginable:
			acc.Note = "普通用户(可登陆)"
		default:
			acc.Note = "普通用户(不可登陆)"
		}
		if n, ok := c.notes[e.Username]; ok && strings.TrimSpace(n) != "" {
			acc.Note = n
		}
		out = append(out, acc)
	}
	return out
}

/* ------------------------------ password helpers ------------------------------ */

// GeneratePassword returns a cryptographically random password of length n using an
// unambiguous alphabet; guarantees at least one upper, lower, digit and symbol when
// n >= 8.
func GeneratePassword(n int) string {
	const (
		upper   = "ABCDEFGHJKLMNPQRSTUVWXYZ"
		lower   = "abcdefghijkmnopqrstuvwxyz"
		digits  = "23456789"
		symbols = "!@#$%^&*-_=+"
		all     = upper + lower + digits + symbols
	)
	if n <= 0 {
		n = 16
	}
	if n < 4 {
		n = 4
	}
	out := make([]byte, n)
	randByte := func(set string) byte {
		m := big.NewInt(int64(len(set)))
		num, err := rand.Int(rand.Reader, m)
		if err != nil {
			return set[0]
		}
		return set[num.Int64()]
	}
	out[0] = randByte(upper)
	out[1] = randByte(lower)
	out[2] = randByte(digits)
	out[3] = randByte(symbols)
	for i := 4; i < n; i++ {
		out[i] = randByte(all)
	}
	// Fisher-Yates shuffle with crypto/rand.
	for i := n - 1; i > 0; i-- {
		m := big.NewInt(int64(i + 1))
		num, err := rand.Int(rand.Reader, m)
		if err != nil {
			break
		}
		j := int(num.Int64())
		out[i], out[j] = out[j], out[i]
	}
	return string(out)
}

// shellQuote safely single-quotes s for POSIX sh.
func shellQuote(s string) string {
	return "'" + strings.ReplaceAll(s, "'", `'\''`) + "'"
}

// weakPasswordReasons checks a password for obvious weakness (used for root reset warnings).
func weakPasswordReasons(pw string) []string {
	reasons := []string{}
	if len(pw) < 8 {
		reasons = append(reasons, "长度小于 8 位")
	}
	classes := 0
	hasUpper, hasLower, hasDigit, hasSymbol := false, false, false, false
	for _, r := range pw {
		switch {
		case r >= 'A' && r <= 'Z':
			hasUpper = true
		case r >= 'a' && r <= 'z':
			hasLower = true
		case r >= '0' && r <= '9':
			hasDigit = true
		default:
			hasSymbol = true
		}
	}
	for _, b := range []bool{hasUpper, hasLower, hasDigit, hasSymbol} {
		if b {
			classes++
		}
	}
	if classes < 3 {
		reasons = append(reasons, "至少需要包含大写字母、小写字母、数字、符号中的三种")
	}
	low := strings.ToLower(pw)
	for _, common := range []string{"123456", "password", "admin", "qwerty", "111111", "root"} {
		if strings.Contains(low, common) {
			reasons = append(reasons, "包含常见弱口令片段")
			break
		}
	}
	return reasons
}

// setPasswordViaChpasswd sets a user's password without exposing it in argv. In fake
// mode it updates the simulated shadow file under root.
func (a *App) setPasswordViaChpasswd(ctx context.Context, username, password string) error {
	if a.isFake() {
		return a.fakeSetShadow(username, "P")
	}
	// Write "user:pass\n" to a 0600 temp file (never argv), pipe to chpasswd.
	tmp, err := os.CreateTemp("", "nebula-shield-pw-*")
	if err != nil {
		return fmt.Errorf("创建临时文件失败: %v", err)
	}
	name := tmp.Name()
	defer os.Remove(name)
	_ = tmp.Chmod(0o600)
	if _, err := tmp.WriteString(username + ":" + password + "\n"); err != nil {
		tmp.Close()
		return fmt.Errorf("写入临时文件失败: %v", err)
	}
	tmp.Close()
	script := "chpasswd < " + shellQuote(name)
	res := a.shell(ctx, script, 15*time.Second)
	if res.Err != "" || res.ExitCode != 0 {
		msg := strings.TrimSpace(res.Stderr)
		if msg == "" {
			msg = res.Err
		}
		return fmt.Errorf("设置密码失败: %s", msg)
	}
	return nil
}

func (a *App) fakeSetShadow(username, mode string) error {
	text := ""
	if data, err := a.readHostFile("/etc/shadow"); err == nil {
		text = string(data)
	}
	existing := ParseShadow(text)
	days := int(time.Now().Unix() / 86400)
	entry, ok := existing[username]
	if !ok {
		entry = ShadowEntry{Username: username}
	}
	oldHash := entry.Hash
	unlock := strings.TrimPrefix(oldHash, "!")
	switch mode {
	case "P":
		if strings.HasPrefix(oldHash, "$") && !strings.HasPrefix(oldHash, "!") {
			entry.Hash = oldHash
		} else {
			entry.Hash = "$6$fake$" + newID("salt") + newID("hash")
		}
	case "L":
		if !strings.HasPrefix(oldHash, "!") {
			entry.Hash = "!" + oldHash
		}
	case "U":
		entry.Hash = unlock
		if entry.Hash == "" {
			entry.Hash = "$6$fake$" + newID("salt") + newID("hash")
		}
	case "NP":
		entry.Hash = ""
	}
	lines := strings.Split(strings.TrimRight(strings.ReplaceAll(text, "\r\n", "\n"), "\n"), "\n")
	found := false
	out := make([]string, 0, len(lines)+1)
	for _, l := range lines {
		if strings.TrimSpace(l) == "" {
			continue
		}
		parts := strings.SplitN(l, ":", 2)
		if parts[0] == username {
			out = append(out, FormatShadowLine(entry, days))
			found = true
		} else {
			out = append(out, l)
		}
	}
	if !found {
		out = append(out, FormatShadowLine(entry, days))
	}
	return a.writeAccountSystemFile(ctxForShadow(), "/etc/shadow", []byte(strings.Join(out, "\n")+"\n"), 0o640)
}

/* ------------------------------ fake account mutations ------------------------------ */

func (a *App) fakeAddPasswd(e PasswdEntry) error {
	text := ""
	if data, err := a.readHostFile("/etc/passwd"); err == nil {
		text = string(data)
	}
	if strings.TrimSpace(text) != "" && !strings.HasSuffix(text, "\n") {
		text += "\n"
	}
	text += FormatPasswdLine(e) + "\n"
	return a.writeAccountSystemFile(ctxForShadow(), "/etc/passwd", []byte(text), 0o644)
}

func (a *App) fakeUpdatePasswd(username string, mut func(*PasswdEntry)) error {
	data, err := a.readHostFile("/etc/passwd")
	if err != nil {
		return err
	}
	lines := strings.Split(strings.ReplaceAll(string(data), "\r\n", "\n"), "\n")
	found := false
	for i, l := range lines {
		if strings.TrimSpace(l) == "" {
			continue
		}
		parts := strings.Split(l, ":")
		if len(parts) < 7 || parts[0] != username {
			continue
		}
		uid, _ := strconv.Atoi(parts[2])
		gid, _ := strconv.Atoi(parts[3])
		e := PasswdEntry{Username: parts[0], Password: parts[1], UID: uid, GID: gid, GECOS: parts[4], Home: parts[5], Shell: parts[6]}
		mut(&e)
		lines[i] = FormatPasswdLine(e)
		found = true
		break
	}
	if !found {
		return fmt.Errorf("用户 %s 不存在", username)
	}
	return a.writeAccountSystemFile(ctxForShadow(), "/etc/passwd", []byte(strings.Join(lines, "\n")), 0o644)
}

func (a *App) fakeDeletePasswd(username string) error {
	data, err := a.readHostFile("/etc/passwd")
	if err != nil {
		return err
	}
	lines := strings.Split(strings.ReplaceAll(string(data), "\r\n", "\n"), "\n")
	out := make([]string, 0, len(lines))
	for _, l := range lines {
		if strings.TrimSpace(l) == "" {
			continue
		}
		parts := strings.Split(l, ":")
		if len(parts) > 0 && parts[0] == username {
			continue
		}
		out = append(out, l)
	}
	if err := a.writeAccountSystemFile(ctxForShadow(), "/etc/passwd", []byte(strings.Join(out, "\n")+"\n"), 0o644); err != nil {
		return err
	}
	// Remove from groups.
	if gdata, err := a.readHostFile("/etc/group"); err == nil {
		groups := ParseGroup(string(gdata))
		for i := range groups {
			members := groups[i].Members[:0]
			for _, m := range groups[i].Members {
				if m != username {
					members = append(members, m)
				}
			}
			groups[i].Members = members
		}
		glines := make([]string, len(groups))
		for i, g := range groups {
			glines[i] = FormatGroupLine(g)
		}
		_ = a.writeAccountSystemFile(ctxForShadow(), "/etc/group", []byte(strings.Join(glines, "\n")+"\n"), 0o644)
	}
	// Remove shadow line.
	if sdata, err := a.readHostFile("/etc/shadow"); err == nil {
		lines := strings.Split(strings.ReplaceAll(string(sdata), "\r\n", "\n"), "\n")
		out := make([]string, 0, len(lines))
		for _, l := range lines {
			if strings.TrimSpace(l) == "" {
				continue
			}
			parts := strings.SplitN(l, ":", 2)
			if parts[0] == username {
				continue
			}
			out = append(out, l)
		}
		_ = a.writeAccountSystemFile(ctxForShadow(), "/etc/shadow", []byte(strings.Join(out, "\n")+"\n"), 0o640)
	}
	return nil
}

// fakeSetGroups updates /etc/group membership for username. If addSudo is true the
// preferred sudo group (sudo|wheel) is added; if removeSudo is true the sudo groups are
// removed (unless still listed in groups).
func (a *App) fakeSetGroups(username string, set []string, addSudo, removeSudo bool) error {
	gdata, err := a.readHostFile("/etc/group")
	if err != nil {
		return err
	}
	groups := ParseGroup(string(gdata))
	desired := map[string]bool{}
	for _, g := range set {
		if g != "" {
			desired[g] = true
		}
	}
	if addSudo {
		desired[preferredSudoGroupFrom(groups)] = true
	}
	sudoSet := map[string]bool{"sudo": true, "wheel": true, "admin": true}
	if removeSudo {
		for s := range sudoSet {
			delete(desired, s)
		}
	}
	// Validate desired groups exist (error for non-sudo groups); create the preferred
	// sudo group in fake mode when the simulated /etc/group lacks it.
	maxGID := 999
	for _, ge := range groups {
		if ge.GID > maxGID {
			maxGID = ge.GID
		}
	}
	for g := range desired {
		found := false
		for _, ge := range groups {
			if ge.Name == g {
				found = true
				break
			}
		}
		if found {
			continue
		}
		if sudoSet[g] && g == preferredSudoGroupFrom(groups) {
			maxGID++
			groups = append(groups, GroupEntry{Name: g, Passwd: "x", GID: maxGID})
			continue
		}
		if !sudoSet[g] {
			return fmt.Errorf("用户组 %s 不存在", g)
		}
	}
	for i := range groups {
		has := false
		for _, m := range groups[i].Members {
			if m == username {
				has = true
				break
			}
		}
		want := desired[groups[i].Name]
		if want && !has {
			groups[i].Members = append(groups[i].Members, username)
		} else if !want && has {
			members := groups[i].Members[:0]
			for _, m := range groups[i].Members {
				if m != username {
					members = append(members, m)
				}
			}
			groups[i].Members = members
		}
	}
	glines := make([]string, len(groups))
	for i, g := range groups {
		glines[i] = FormatGroupLine(g)
	}
	return a.writeAccountSystemFile(ctxForShadow(), "/etc/group", []byte(strings.Join(glines, "\n")+"\n"), 0o644)
}

func preferredSudoGroupFrom(groups []GroupEntry) string {
	for _, n := range []string{"sudo", "wheel", "admin"} {
		for _, g := range groups {
			if g.Name == n {
				return n
			}
		}
	}
	return "sudo"
}

func (a *App) fakeNextIDs() (uid, gid int) {
	c := a.loadAccountContext(context.Background())
	maxUID, maxGID := 1000, 1000
	for _, e := range c.passwd {
		if e.UID >= 1000 && e.UID < 60000 && e.UID >= maxUID {
			maxUID = e.UID
		}
		if e.GID >= 1000 && e.GID < 60000 && e.GID >= maxGID {
			maxGID = e.GID
		}
	}
	return maxUID + 1, maxGID + 1
}

var validUsernameRe = regexp.MustCompile(`^[a-z_][a-z0-9_-]{0,31}$`)
var validShellRe = regexp.MustCompile(`^/[A-Za-z0-9_./-]+$`)
var validGroupNameRe = regexp.MustCompile(`^[a-z_][a-z0-9_-]{0,31}$`)

func validShellPath(s string) bool {
	if !validShellRe.MatchString(s) || strings.Contains(s, "..") {
		return false
	}
	return true
}

func currentOSUser() string {
	if u, err := user.Current(); err == nil && u.Username != "" {
		name := u.Username
		if i := strings.LastIndex(name, `\`); i >= 0 {
			name = name[i+1:]
		}
		return name
	}
	if v := os.Getenv("USER"); v != "" {
		return v
	}
	if v := os.Getenv("SUDO_USER"); v != "" {
		return v
	}
	return ""
}

/* ------------------------------ HTTP handlers: accounts ------------------------------ */

func (a *App) handleAccountsList(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	c := a.loadAccountContext(ctx)
	accounts := a.accountsWithNotes(ctx, c)
	writeJSON(w, http.StatusOK, map[string]any{"accounts": accounts, "total": len(accounts)})
}

type accountCreateRequest struct {
	Username         string   `json:"username"`
	Password         string   `json:"password"`
	GeneratePassword bool     `json:"generatePassword"`
	Shell            string   `json:"shell"`
	Groups           []string `json:"groups"`
	Sudo             bool     `json:"sudo"`
	AddKey           string   `json:"addKey"`
}

func (a *App) handleAccountCreate(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	var req accountCreateRequest
	if err := decodeJSON(r, &req); err != nil {
		writeErr(w, http.StatusBadRequest, err.Error())
		return
	}
	req.Username = strings.TrimSpace(req.Username)
	if !validUsernameRe.MatchString(req.Username) {
		writeErr(w, http.StatusBadRequest, "用户名无效：需以小写字母或下划线开头，仅包含小写字母、数字、_、-，长度 1-32")
		return
	}
	if req.Shell == "" {
		req.Shell = "/bin/bash"
	}
	if !validShellPath(req.Shell) {
		writeErr(w, http.StatusBadRequest, "Shell 路径无效")
		return
	}
	for _, g := range req.Groups {
		if !validGroupNameRe.MatchString(g) {
			writeErr(w, http.StatusBadRequest, "用户组名称无效: "+g)
			return
		}
	}
	genPw := ""
	if req.GeneratePassword && req.Password == "" {
		genPw = GeneratePassword(16)
		req.Password = genPw
	}
	if req.Password == "" {
		writeErr(w, http.StatusBadRequest, "请提供密码或启用生成随机密码")
		return
	}
	if len(req.Password) < 8 || len(req.Password) > 128 {
		writeErr(w, http.StatusBadRequest, "密码长度需在 8-128 位之间")
		return
	}
	if strings.ContainsAny(req.Password, ":\n\r") {
		writeErr(w, http.StatusBadRequest, "密码不能包含冒号或换行")
		return
	}
	if strings.TrimSpace(req.AddKey) != "" {
		if _, err := ValidatePublicKey(req.AddKey); err != nil {
			writeErr(w, http.StatusBadRequest, err.Error())
			return
		}
	}

	c := a.loadAccountContext(ctx)
	if _, exists := c.passwdByUser[req.Username]; exists {
		writeErr(w, http.StatusConflict, "用户已存在: "+req.Username)
		return
	}

	var uid, gid int
	if a.isFake() {
		uid, gid = a.fakeNextIDs()
		// Create group too.
		if gdata, err := a.readHostFile("/etc/group"); err == nil {
			text := string(gdata)
			if strings.TrimSpace(text) != "" && !strings.HasSuffix(text, "\n") {
				text += "\n"
			}
			text += FormatGroupLine(GroupEntry{Name: req.Username, Passwd: "x", GID: gid}) + "\n"
			if err := a.writeAccountSystemFile(ctxForShadow(), "/etc/group", []byte(text), 0o644); err != nil {
				writeErr(w, http.StatusInternalServerError, "创建用户组失败: "+err.Error())
				return
			}
		}
		e := PasswdEntry{
			Username: req.Username, Password: "x", UID: uid, GID: gid,
			GECOS: req.Username + ",,,", Home: "/home/" + req.Username, Shell: req.Shell,
		}
		if err := a.fakeAddPasswd(e); err != nil {
			writeErr(w, http.StatusInternalServerError, "创建用户失败: "+err.Error())
			return
		}
		if err := a.fakeSetShadow(req.Username, "P"); err != nil {
			_ = a.fakeDeletePasswd(req.Username)
			writeErr(w, http.StatusInternalServerError, "设置密码失败: "+err.Error())
			return
		}
		if len(req.Groups) > 0 || req.Sudo {
			if err := a.fakeSetGroups(req.Username, req.Groups, req.Sudo, false); err != nil {
				_ = a.fakeDeletePasswd(req.Username)
				writeErr(w, http.StatusBadRequest, err.Error())
				return
			}
		}
	} else {
		args := []string{"-m", "-s", req.Shell}
		if len(req.Groups) > 0 {
			args = append(args, "-G", strings.Join(req.Groups, ","))
		}
		args = append(args, req.Username)
		res := a.run(ctx, "useradd", args...)
		if res.Err != "" || res.ExitCode != 0 {
			writeErr(w, http.StatusInternalServerError, "创建用户失败: "+firstNonEmpty(res.Stderr, res.Err))
			return
		}
		rollback := func() {
			_ = a.run(ctx, "userdel", "-r", req.Username)
		}
		if err := a.setPasswordViaChpasswd(ctx, req.Username, req.Password); err != nil {
			rollback()
			writeErr(w, http.StatusInternalServerError, err.Error())
			return
		}
		if req.Sudo {
			sg := c.preferredSudoGroup()
			if r := a.run(ctx, "usermod", "-aG", sg, req.Username); r.Err != "" || r.ExitCode != 0 {
				rollback()
				writeErr(w, http.StatusInternalServerError, "加入 sudo 组失败: "+firstNonEmpty(r.Stderr, r.Err))
				return
			}
		}
	}
	if strings.TrimSpace(req.AddKey) != "" {
		home := "/home/" + req.Username
		if c2 := a.loadAccountContext(ctx); true {
			if e, ok := c2.passwdByUser[req.Username]; ok && e.Home != "" {
				home = e.Home
			}
		}
		keyLine := strings.TrimSpace(req.AddKey)
		if err := a.appendAuthorizedKey(home, keyLine); err != nil {
			writeErr(w, http.StatusInternalServerError, "写入公钥失败: "+err.Error())
			return
		}
	}

	a.audit("shield-ssh", "创建 SSH 账号："+req.Username, "", "", map[string]any{
		"user": req.Username, "shell": req.Shell, "groups": req.Groups, "sudo": req.Sudo,
		"generatedPassword": req.GeneratePassword && genPw != "",
	})

	// Reload context and return the created account.
	c2 := a.loadAccountContext(ctx)
	accounts := a.accountsWithNotes(ctx, c2)
	var created *AccountInfo
	for i := range accounts {
		if accounts[i].User == req.Username {
			created = &accounts[i]
			break
		}
	}
	resp := map[string]any{"account": created, "ok": true}
	if genPw != "" {
		resp["generatedPassword"] = genPw
	}
	writeJSON(w, http.StatusCreated, resp)
}

func firstNonEmpty(vals ...string) string {
	for _, v := range vals {
		if strings.TrimSpace(v) != "" {
			return strings.TrimSpace(v)
		}
	}
	return ""
}

func (a *App) appendAuthorizedKey(home, keyLine string) error {
	if err := a.ensureHostSSHDir(home); err != nil {
		return err
	}
	rel := filepath.Join(home, ".ssh", "authorized_keys")
	existing, _ := a.readHostFile(rel)
	text := string(existing)
	if text != "" && !strings.HasSuffix(text, "\n") {
		text += "\n"
	}
	text += keyLine + "\n"
	return a.writeHostFileAtomic(rel, []byte(text), 0o600)
}

type accountPatchRequest struct {
	Password string    `json:"password"`
	Lock     *bool     `json:"lock"`
	Unlock   *bool     `json:"unlock"`
	Shell    *string   `json:"shell"`
	Groups   *[]string `json:"groups"`
	Sudo     *bool     `json:"sudo"`
	Note     *string   `json:"note"`
}

func (a *App) handleAccountPatch(w http.ResponseWriter, r *http.Request, username string) {
	ctx := r.Context()
	var req accountPatchRequest
	if err := decodeJSON(r, &req); err != nil {
		writeErr(w, http.StatusBadRequest, err.Error())
		return
	}
	if username == "" {
		writeErr(w, http.StatusBadRequest, "用户名不能为空")
		return
	}
	c := a.loadAccountContext(ctx)
	target, exists := c.passwdByUser[username]
	if !exists {
		writeErr(w, http.StatusNotFound, "用户不存在: "+username)
		return
	}
	if req.Lock != nil && req.Unlock != nil && *req.Lock && *req.Unlock {
		writeErr(w, http.StatusBadRequest, "lock 与 unlock 不能同时为 true")
		return
	}
	if req.Password != "" {
		if len(req.Password) < 8 || len(req.Password) > 128 {
			writeErr(w, http.StatusBadRequest, "密码长度需在 8-128 位之间")
			return
		}
		if strings.ContainsAny(req.Password, ":\n\r") {
			writeErr(w, http.StatusBadRequest, "密码不能包含冒号或换行")
			return
		}
	}
	if req.Shell != nil {
		if !validShellPath(*req.Shell) {
			writeErr(w, http.StatusBadRequest, "Shell 路径无效")
			return
		}
	}
	var groups []string
	if req.Groups != nil {
		for _, g := range *req.Groups {
			if !validGroupNameRe.MatchString(g) {
				writeErr(w, http.StatusBadRequest, "用户组名称无效: "+g)
				return
			}
		}
		groups = *req.Groups
	}

	actions := []string{}
	// password
	if req.Password != "" {
		if a.isFake() {
			if err := a.fakeSetShadow(username, "P"); err != nil {
				writeErr(w, http.StatusInternalServerError, "设置密码失败: "+err.Error())
				return
			}
		} else if err := a.setPasswordViaChpasswd(ctx, username, req.Password); err != nil {
			writeErr(w, http.StatusInternalServerError, err.Error())
			return
		}
		actions = append(actions, "password")
	}
	// lock/unlock
	doLock := req.Lock != nil && *req.Lock
	doUnlock := req.Unlock != nil && *req.Unlock
	if doLock && username == "root" {
		if !a.isFake() {
			writeErr(w, http.StatusForbidden, "禁止锁定 root 账号")
			return
		}
	}
	if doLock {
		if a.isFake() {
			if err := a.fakeSetShadow(username, "L"); err != nil {
				writeErr(w, http.StatusInternalServerError, "锁定账号失败: "+err.Error())
				return
			}
		} else if res := a.run(ctx, "usermod", "-L", username); res.Err != "" || res.ExitCode != 0 {
			writeErr(w, http.StatusInternalServerError, "锁定账号失败: "+firstNonEmpty(res.Stderr, res.Err))
			return
		}
		actions = append(actions, "lock")
	}
	if doUnlock {
		if a.isFake() {
			if err := a.fakeSetShadow(username, "U"); err != nil {
				writeErr(w, http.StatusInternalServerError, "解锁账号失败: "+err.Error())
				return
			}
		} else if res := a.run(ctx, "usermod", "-U", username); res.Err != "" || res.ExitCode != 0 {
			writeErr(w, http.StatusInternalServerError, "解锁账号失败: "+firstNonEmpty(res.Stderr, res.Err))
			return
		}
		actions = append(actions, "unlock")
	}
	// shell
	if req.Shell != nil && *req.Shell != target.Shell {
		if a.isFake() {
			if err := a.fakeUpdatePasswd(username, func(e *PasswdEntry) { e.Shell = *req.Shell }); err != nil {
				writeErr(w, http.StatusInternalServerError, "修改 Shell 失败: "+err.Error())
				return
			}
		} else if res := a.run(ctx, "usermod", "-s", *req.Shell, username); res.Err != "" || res.ExitCode != 0 {
			writeErr(w, http.StatusInternalServerError, "修改 Shell 失败: "+firstNonEmpty(res.Stderr, res.Err))
			return
		}
		actions = append(actions, "shell")
	}
	// groups / sudo
	if req.Groups != nil || req.Sudo != nil {
		if a.isFake() {
			addSudo := req.Sudo != nil && *req.Sudo
			removeSudo := req.Sudo != nil && !*req.Sudo
			set := groups
			if req.Groups == nil {
				set = c.userGroups(username)
			}
			if err := a.fakeSetGroups(username, set, addSudo, removeSudo); err != nil {
				writeErr(w, http.StatusBadRequest, err.Error())
				return
			}
		} else {
			if req.Groups != nil {
				if res := a.run(ctx, "usermod", "-G", strings.Join(groups, ","), username); res.Err != "" || res.ExitCode != 0 {
					writeErr(w, http.StatusInternalServerError, "修改用户组失败: "+firstNonEmpty(res.Stderr, res.Err))
					return
				}
			}
			if req.Sudo != nil {
				sg := c.preferredSudoGroup()
				if *req.Sudo {
					if res := a.run(ctx, "usermod", "-aG", sg, username); res.Err != "" || res.ExitCode != 0 {
						writeErr(w, http.StatusInternalServerError, "加入 sudo 组失败: "+firstNonEmpty(res.Stderr, res.Err))
						return
					}
				} else {
					if res := a.run(ctx, "gpasswd", "-d", username, sg); res.Err != "" || res.ExitCode != 0 {
						writeErr(w, http.StatusInternalServerError, "移出 sudo 组失败: "+firstNonEmpty(res.Stderr, res.Err))
						return
					}
				}
			}
		}
		actions = append(actions, "groups")
	}
	if req.Note != nil {
		note := strings.TrimSpace(*req.Note)
		if len(note) > 200 {
			note = note[:200]
		}
		if err := a.setAccountNote(username, note); err != nil {
			writeErr(w, http.StatusInternalServerError, "保存备注失败: "+err.Error())
			return
		}
		actions = append(actions, "note")
	}
	if len(actions) == 0 {
		writeErr(w, http.StatusBadRequest, "未提供任何修改项")
		return
	}

	a.audit("shield-ssh", "修改 SSH 账号："+username+"（"+strings.Join(actions, ", ")+"）", "", "", map[string]any{
		"user": username, "actions": actions, "sudo": req.Sudo, "groups": groups,
	})

	c2 := a.loadAccountContext(ctx)
	accounts := a.accountsWithNotes(ctx, c2)
	var updated *AccountInfo
	for i := range accounts {
		if accounts[i].User == username {
			updated = &accounts[i]
			break
		}
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "account": updated})
}

func (a *App) setAccountNote(username, note string) error {
	if a.deps.DB == nil || a.db == nil {
		return nil
	}
	ctx := context.Background()
	_, err := a.db.ExecContext(ctx,
		`INSERT INTO ss_settings(key, value, updated_at) VALUES(?, ?, ?)
		 ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at`,
		"ssh_account_note:"+username, note, nowISO())
	return err
}

func (a *App) loadAccountNotes() map[string]string {
	out := map[string]string{}
	if a.db == nil {
		return out
	}
	rows, err := a.db.QueryContext(context.Background(),
		`SELECT key, value FROM ss_settings WHERE key LIKE 'ssh_account_note:%'`)
	if err != nil {
		return out
	}
	defer rows.Close()
	for rows.Next() {
		var k, v string
		if rows.Scan(&k, &v) == nil {
			out[strings.TrimPrefix(k, "ssh_account_note:")] = v
		}
	}
	return out
}

func (a *App) handleAccountDelete(w http.ResponseWriter, r *http.Request, username string) {
	ctx := r.Context()
	var body struct {
		RemoveHome bool `json:"removeHome"`
		Confirm    bool `json:"confirm"`
	}
	// Body optional for DELETE, but confirm:true is required (contract §3.2).
	if r.Body != nil {
		raw, _ := io.ReadAll(io.LimitReader(r.Body, 1<<20))
		if len(strings.TrimSpace(string(raw))) > 0 {
			if err := json.Unmarshal(raw, &body); err != nil {
				writeErr(w, http.StatusBadRequest, "请求体不是合法的 JSON")
				return
			}
		}
	}
	if username == "" {
		writeErr(w, http.StatusBadRequest, "用户名不能为空")
		return
	}
	if username == "root" {
		writeErr(w, http.StatusForbidden, "禁止删除 root 账号")
		return
	}
	c := a.loadAccountContext(ctx)
	target, exists := c.passwdByUser[username]
	if !exists {
		writeErr(w, http.StatusNotFound, "用户不存在: "+username)
		return
	}
	if target.UID < 1000 || target.UID == 0 {
		writeErr(w, http.StatusForbidden, "禁止删除 UID 小于 1000 的系统账号")
		return
	}
	if cur := currentOSUser(); cur != "" && cur == username {
		writeErr(w, http.StatusForbidden, "禁止删除当前运行用户: "+username)
		return
	}
	if !body.Confirm {
		writeErr(w, http.StatusBadRequest, "删除用户需要 confirm:true 确认")
		return
	}
	if a.isFake() {
		if body.RemoveHome && strings.HasPrefix(target.Home, "/home/") {
			if _, berr := a.backupFile(ctx, target.Home); berr != nil {
				// best-effort backup of home directory; continue only if it exists
				_ = berr
			}
		}
		if err := a.fakeDeletePasswd(username); err != nil {
			writeErr(w, http.StatusInternalServerError, "删除用户失败: "+err.Error())
			return
		}
		if body.RemoveHome && strings.HasPrefix(target.Home, "/home/") {
			_ = os.RemoveAll(a.hostPath(target.Home))
		}
	} else {
		args := []string{}
		if body.RemoveHome {
			args = append(args, "-r")
		}
		args = append(args, username)
		res := a.run(ctx, "userdel", args...)
		if res.Err != "" || res.ExitCode != 0 {
			writeErr(w, http.StatusInternalServerError, "删除用户失败: "+firstNonEmpty(res.Stderr, res.Err))
			return
		}
	}
	a.audit("shield-ssh", "删除 SSH 账号："+username, "", "", map[string]any{
		"user": username, "uid": target.UID, "removeHome": body.RemoveHome,
	})
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "user": username})
}

/* ------------------------------ HTTP handlers: keys ------------------------------ */

var homePathRe = regexp.MustCompile(`^/[A-Za-z0-9_./-]*$`)

func (a *App) accountHome(username string) (string, bool) {
	c := a.loadAccountContext(context.Background())
	e, ok := c.passwdByUser[username]
	if !ok {
		return "", false
	}
	home := e.Home
	if home == "" || !homePathRe.MatchString(home) || strings.Contains(home, "..") {
		return "", false
	}
	return home, true
}

func (a *App) handleKeysList(w http.ResponseWriter, r *http.Request, username string) {
	home, ok := a.accountHome(username)
	if !ok {
		writeErr(w, http.StatusNotFound, "用户不存在或家目录无效: "+username)
		return
	}
	keys, err := a.readAuthorizedKeys(home)
	if err != nil && !os.IsNotExist(err) {
		writeErr(w, http.StatusInternalServerError, "读取公钥失败: "+err.Error())
		return
	}
	if keys == nil {
		keys = []SSHKeyInfo{}
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"keys": keys, "total": len(keys),
		"file": path.Join(home, ".ssh", "authorized_keys"),
		"user": username,
	})
}

func (a *App) handleKeyAdd(w http.ResponseWriter, r *http.Request, username string) {
	home, ok := a.accountHome(username)
	if !ok {
		writeErr(w, http.StatusNotFound, "用户不存在或家目录无效: "+username)
		return
	}
	var req struct {
		Key     string `json:"key"`
		Comment string `json:"comment"`
	}
	if err := decodeJSON(r, &req); err != nil {
		writeErr(w, http.StatusBadRequest, err.Error())
		return
	}
	info, err := ValidatePublicKey(req.Key)
	if err != nil {
		writeErr(w, http.StatusBadRequest, err.Error())
		return
	}
	comment := strings.TrimSpace(req.Comment)
	if comment == "" {
		comment = info.Comment
	}
	if strings.ContainsAny(comment, "\r\n") {
		writeErr(w, http.StatusBadRequest, "备注不能包含换行")
		return
	}
	existing, _ := a.readAuthorizedKeys(home)
	for _, k := range existing {
		if k.Fingerprint != "" && k.Fingerprint == info.Fingerprint {
			writeErr(w, http.StatusConflict, "公钥已存在: "+k.Fingerprint)
			return
		}
	}
	fields := strings.Fields(strings.TrimSpace(req.Key))
	line := fields[0] + " " + fields[1]
	if comment != "" {
		line += " " + comment
	}
	rel := filepath.Join(home, ".ssh", "authorized_keys")
	backupID := ""
	if _, rerr := a.readHostFile(rel); rerr == nil {
		if id, berr := a.backupFile(r.Context(), rel); berr == nil {
			backupID = id
		}
	}
	if err := a.appendAuthorizedKey(home, line); err != nil {
		writeErr(w, http.StatusInternalServerError, "写入公钥失败: "+err.Error())
		return
	}
	a.audit("shield-ssh", "添加 SSH 公钥："+username, "", "", map[string]any{
		"user": username, "fingerprint": info.Fingerprint, "type": info.Type,
	})
	info.Comment = comment
	info.ID = keyID(info.Fingerprint, line)
	info.Line = len(existing) + 1
	writeJSON(w, http.StatusCreated, map[string]any{"ok": true, "key": info, "backupId": backupID})
}

// writeAuthorizedKeysContent writes authorized_keys atomically after backing up.
func (a *App) writeAuthorizedKeysContent(ctx context.Context, home string, original string, lines []string) error {
	rel := filepath.Join(home, ".ssh", "authorized_keys")
	if original != "" {
		if _, berr := a.backupFile(ctx, rel); berr != nil {
			return fmt.Errorf("备份 authorized_keys 失败: %v", berr)
		}
	}
	content := ""
	if len(lines) > 0 {
		content = strings.Join(lines, "\n")
		if original == "" || strings.HasSuffix(original, "\n") {
			content += "\n"
		}
	}
	return a.writeHostFileAtomic(rel, []byte(content), 0o600)
}

func (a *App) handleKeyDelete(w http.ResponseWriter, r *http.Request, username, keyIDParam string) {
	home, ok := a.accountHome(username)
	if !ok {
		writeErr(w, http.StatusNotFound, "用户不存在或家目录无效: "+username)
		return
	}
	rel := filepath.Join(home, ".ssh", "authorized_keys")
	data, err := a.readHostFile(rel)
	if err != nil {
		writeErr(w, http.StatusNotFound, "未找到 authorized_keys 文件")
		return
	}
	original := string(data)
	rawLines := strings.Split(strings.ReplaceAll(original, "\r\n", "\n"), "\n")
	keys := ParseAuthorizedKeys(original)
	var target *SSHKeyInfo
	for i := range keys {
		if keys[i].ID == keyIDParam {
			target = &keys[i]
			break
		}
	}
	if target == nil {
		writeErr(w, http.StatusNotFound, "未找到指定公钥")
		return
	}
	idx := target.Line - 1
	if idx < 0 || idx >= len(rawLines) {
		writeErr(w, http.StatusNotFound, "未找到指定公钥")
		return
	}
	out := make([]string, 0, len(rawLines))
	for i, l := range rawLines {
		if i == idx {
			continue
		}
		out = append(out, l)
	}
	// Remove trailing empty line artifacts but keep one trailing newline behavior.
	for len(out) > 0 && out[len(out)-1] == "" {
		out = out[:len(out)-1]
	}
	if err := a.writeAuthorizedKeysContent(r.Context(), home, original, out); err != nil {
		writeErr(w, http.StatusInternalServerError, "写入公钥失败: "+err.Error())
		return
	}
	a.audit("shield-ssh", "删除 SSH 公钥："+username, "", "", map[string]any{
		"user": username, "fingerprint": target.Fingerprint, "id": keyIDParam,
	})
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "id": keyIDParam})
}

func (a *App) handleKeyPatch(w http.ResponseWriter, r *http.Request, username, keyIDParam string) {
	home, ok := a.accountHome(username)
	if !ok {
		writeErr(w, http.StatusNotFound, "用户不存在或家目录无效: "+username)
		return
	}
	var req struct {
		Disabled *bool `json:"disabled"`
	}
	if err := decodeJSON(r, &req); err != nil {
		writeErr(w, http.StatusBadRequest, err.Error())
		return
	}
	if req.Disabled == nil {
		writeErr(w, http.StatusBadRequest, "缺少 disabled 字段")
		return
	}
	rel := filepath.Join(home, ".ssh", "authorized_keys")
	data, err := a.readHostFile(rel)
	if err != nil {
		writeErr(w, http.StatusNotFound, "未找到 authorized_keys 文件")
		return
	}
	original := string(data)
	rawLines := strings.Split(strings.ReplaceAll(original, "\r\n", "\n"), "\n")
	keys := ParseAuthorizedKeys(original)
	var target *SSHKeyInfo
	for i := range keys {
		if keys[i].ID == keyIDParam {
			target = &keys[i]
			break
		}
	}
	if target == nil {
		writeErr(w, http.StatusNotFound, "未找到指定公钥")
		return
	}
	idx := target.Line - 1
	if idx < 0 || idx >= len(rawLines) {
		writeErr(w, http.StatusNotFound, "未找到指定公钥")
		return
	}
	cur := rawLines[idx]
	if *req.Disabled {
		if !strings.HasPrefix(strings.TrimSpace(cur), "#disabled#") {
			rawLines[idx] = keyDisabledPrefix + strings.TrimSpace(cur)
		}
	} else {
		t := strings.TrimSpace(cur)
		if strings.HasPrefix(t, "#disabled#") {
			rawLines[idx] = strings.TrimSpace(strings.TrimPrefix(t, "#disabled#"))
		}
	}
	if err := a.writeAuthorizedKeysContent(r.Context(), home, original, rawLines); err != nil {
		writeErr(w, http.StatusInternalServerError, "写入公钥失败: "+err.Error())
		return
	}
	a.audit("shield-ssh", "修改 SSH 公钥状态："+username, "", "", map[string]any{
		"user": username, "fingerprint": target.Fingerprint, "disabled": *req.Disabled,
	})
	target.Disabled = *req.Disabled
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "key": target})
}

// ctxForShadow returns a short-lived context for fake-mode account file mutations.
func ctxForShadow() context.Context {
	return context.Background()
}

// writeAccountSystemFile writes simulated system account files (/etc/passwd, /etc/group,
// /etc/shadow) in fake mode directly under the host root, without the real-host backup
// directory (S01's writeHostFileAtomic owns backups; this wrapper only exists so fake
// mutations never touch the real host when root=="" is misconfigured). Non-fake callers
// always use `useradd`/`usermod`/`chpasswd` and never reach this function.
func (a *App) writeAccountSystemFile(ctx context.Context, p string, data []byte, perm os.FileMode) error {
	if !a.isFake() {
		return errors.New("非模拟模式下禁止直接写入账户文件")
	}
	_ = ctx
	full := a.hostPath(p)
	if err := os.MkdirAll(filepath.Dir(full), 0o755); err != nil {
		return err
	}
	if err := os.WriteFile(full, data, perm); err != nil {
		return err
	}
	return os.Chmod(full, perm)
}

// accountsWithNotes wraps BuildAccounts but merges persisted notes.
func (a *App) accountsWithNotes(ctx context.Context, c *sshAccountContext) []AccountInfo {
	notes := a.loadAccountNotes()
	for k, v := range notes {
		c.notes[k] = v
	}
	return a.BuildAccounts(ctx, c)
}
