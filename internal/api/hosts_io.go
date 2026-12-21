package api

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"os"
	"path"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"golang.org/x/crypto/scrypt"

	"github.com/nebula-console/nebula/internal/models"
	"github.com/nebula-console/nebula/internal/store"
)

/*
体验增强 —— SSH config 解析、主机批量导入、主机配置导出 / 备份导入（docs/GO-ux.md）。

接口：
  POST /api/hosts/import             批量导入主机（SSH config 解析结果 / 手动列表）
  POST /api/hosts/parse-ssh-config   解析 ~/.ssh/config 文本（与前端 lib/sshconfig.ts 规则一致）
  GET  /api/hosts/ssh-config-local   读取控制台服务所在机器的 ~/.ssh/config（便捷源）
  GET  /api/hosts/export?format=json 导出主机（不含密钥）
  POST /api/hosts/export             导出主机（includeSecrets=true 时用口令 AES-256-GCM 加密）
  POST /api/hosts/import-backup      导入导出备份（明文 / 加密备份）
*/

/* ============================================================
 * SSH config 解析器（与前端 lib/sshconfig.ts 保持一致）
 * ============================================================ */

// SSHConfigEntry is one concrete host derived from an SSH config file.
type SSHConfigEntry struct {
	Name         string   `json:"name"`
	Alias        string   `json:"alias"`
	Host         string   `json:"host"`
	Port         int      `json:"port"`
	Username     string   `json:"username"`
	IdentityFile string   `json:"identityFile,omitempty"`
	ProxyJump    string   `json:"proxyJump,omitempty"`
	ProxyCommand string   `json:"proxyCommand,omitempty"`
	Warnings     []string `json:"warnings,omitempty"`
}

// SSHConfigParseResult holds parsed hosts and file-level warnings.
type SSHConfigParseResult struct {
	Hosts    []SSHConfigEntry `json:"hosts"`
	Warnings []string         `json:"warnings"`
}

type sshConfigBlock struct {
	aliases  []string
	hostName string
	user     string
	port     int
	identity string
	proxy    string
	proxyCmd string
	hasPort  bool
}

func sshStripComment(line string) string {
	inSingle, inDouble := false, false
	for i := 0; i < len(line); i++ {
		c := line[i]
		switch c {
		case '\'':
			if !inDouble {
				inSingle = !inSingle
			}
		case '"':
			if !inSingle {
				inDouble = !inDouble
			}
		case '#':
			if !inSingle && !inDouble && (i == 0 || line[i-1] == ' ' || line[i-1] == '\t') {
				return line[:i]
			}
		}
	}
	return line
}

// sshSplitFields splits a directive's argument string by whitespace, honoring
// double/single quotes.
func sshSplitFields(s string) []string {
	var out []string
	var cur strings.Builder
	inSingle, inDouble := false, false
	started := false
	for i := 0; i < len(s); i++ {
		c := s[i]
		switch {
		case c == '\'' && !inDouble:
			inSingle = !inSingle
			started = true
		case c == '"' && !inSingle:
			inDouble = !inDouble
			started = true
		case (c == ' ' || c == '\t') && !inSingle && !inDouble:
			if started {
				out = append(out, cur.String())
				cur.Reset()
				started = false
			}
		default:
			cur.WriteByte(c)
			started = true
		}
	}
	if started {
		out = append(out, cur.String())
	}
	return out
}

func sshHasWildcard(pattern string) bool {
	return strings.ContainsAny(pattern, "*?!")
}

// ParseSSHConfig parses OpenSSH client config text into concrete host entries.
// Rules:
//   - "Host a b c" creates one entry per concrete alias (in order, duplicates skipped).
//   - Blocks whose patterns contain wildcards (*, ?, !) are not imported; their
//     settings are used as defaults for hosts that left the field unset, and a
//     file-level warning is recorded.
//   - HostName / User / Port / IdentityFile / ProxyJump are mapped. ProxyJump /
//     ProxyCommand are reported as per-host warnings and ignored on import.
//   - Defaults: port 22, username "root", host = alias when HostName is absent.
func ParseSSHConfig(text string) SSHConfigParseResult {
	res := SSHConfigParseResult{Hosts: []SSHConfigEntry{}, Warnings: []string{}}
	lines := strings.Split(strings.ReplaceAll(text, "\r\n", "\n"), "\n")
	var blocks []sshConfigBlock
	var cur *sshConfigBlock
	wildcardsSeen := map[string]bool{}

	for _, raw := range lines {
		line := strings.TrimSpace(sshStripComment(raw))
		if line == "" {
			continue
		}
		key, rest := "", ""
		if idx := strings.IndexAny(line, " \t="); idx >= 0 {
			key = strings.TrimSpace(line[:idx])
			rest = strings.TrimSpace(line[idx:])
			rest = strings.TrimLeft(rest, "= \t")
		} else {
			key = line
		}
		lk := strings.ToLower(key)
		if lk == "host" {
			aliases := sshSplitFields(rest)
			blocks = append(blocks, sshConfigBlock{aliases: aliases})
			cur = &blocks[len(blocks)-1]
			for _, a := range aliases {
				if sshHasWildcard(a) && !wildcardsSeen[a] {
					wildcardsSeen[a] = true
					res.Warnings = append(res.Warnings, "已跳过通配符配置块 Host "+a+"（其通用设置仅作为默认值）")
				}
			}
			continue
		}
		if lk == "match" {
			// Match blocks are conditional; ignore their directives.
			blocks = append(blocks, sshConfigBlock{aliases: nil})
			cur = &blocks[len(blocks)-1]
			continue
		}
		if cur == nil {
			// Global options before the first Host block: treat as defaults block.
			blocks = append(blocks, sshConfigBlock{aliases: []string{"*"}})
			cur = &blocks[len(blocks)-1]
			if !wildcardsSeen["*"] {
				wildcardsSeen["*"] = true
			}
		}
		fields := sshSplitFields(rest)
		val := ""
		if len(fields) > 0 {
			val = fields[0]
		}
		switch lk {
		case "hostname":
			if cur.hostName == "" && val != "" {
				cur.hostName = val
			}
		case "user":
			if cur.user == "" && val != "" {
				cur.user = val
			}
		case "port":
			if !cur.hasPort && val != "" {
				if p, err := strconv.Atoi(val); err == nil && p >= 1 && p <= 65535 {
					cur.port = p
					cur.hasPort = true
				}
			}
		case "identityfile":
			if cur.identity == "" && val != "" {
				cur.identity = expandSSHPath(val)
			}
		case "proxyjump":
			if cur.proxy == "" && val != "" && strings.ToLower(val) != "none" {
				cur.proxy = val
			}
		case "proxycommand":
			if cur.proxyCmd == "" && val != "" && strings.ToLower(val) != "none" {
				cur.proxyCmd = val
			}
		}
	}

	// Collect wildcard default blocks (e.g. Host *) in order; concrete blocks use first-value-wins.
	var wildcardBlocks []sshConfigBlock
	seen := map[string]bool{}
	entries := make([]SSHConfigEntry, 0, 8)
	for _, b := range blocks {
		concrete := make([]string, 0, len(b.aliases))
		wildcardOnly := len(b.aliases) > 0
		for _, a := range b.aliases {
			if sshHasWildcard(a) {
				continue
			}
			wildcardOnly = false
			if a == "" || seen[strings.ToLower(a)] {
				continue
			}
			seen[strings.ToLower(a)] = true
			concrete = append(concrete, a)
		}
		if wildcardOnly {
			wildcardBlocks = append(wildcardBlocks, b)
			continue
		}
		for _, alias := range concrete {
			e := SSHConfigEntry{Name: alias, Alias: alias, Host: alias, Port: 22, Username: "root"}
			apply := func(src *sshConfigBlock) {
				if e.Host == alias && src.hostName != "" {
					e.Host = src.hostName
				}
				if e.Port == 22 && src.hasPort {
					e.Port = src.port
				}
				if e.Username == "root" && src.user != "" {
					e.Username = src.user
				}
				if e.IdentityFile == "" && src.identity != "" {
					e.IdentityFile = src.identity
				}
				if e.ProxyJump == "" && src.proxy != "" {
					e.ProxyJump = src.proxy
				}
				if e.ProxyCommand == "" && src.proxyCmd != "" {
					e.ProxyCommand = src.proxyCmd
				}
			}
			apply(&b)
			for i := range wildcardBlocks {
				apply(&wildcardBlocks[i])
			}
			if e.ProxyJump != "" {
				e.Warnings = append(e.Warnings, "该主机的 ProxyJump（"+e.ProxyJump+"）暂不支持导入，已忽略")
			}
			if e.ProxyCommand != "" {
				e.Warnings = append(e.Warnings, "该主机的 ProxyCommand 暂不支持导入，已忽略")
			}
			entries = append(entries, e)
		}
	}
	res.Hosts = entries
	return res
}

func expandSSHPath(p string) string {
	v := strings.TrimSpace(p)
	if v == "~" || strings.HasPrefix(v, "~/") {
		if home, err := os.UserHomeDir(); err == nil && home != "" {
			if v == "~" {
				return home
			}
			return filepath.Join(home, v[2:])
		}
	}
	return v
}

/* ---------------- POST /api/hosts/parse-ssh-config ---------------- */

func (s *Server) handleHostsParseSSHConfig(w http.ResponseWriter, r *http.Request) {
	var in struct {
		Text string `json:"text"`
	}
	if err := readJSONBody(r, &in); err != nil {
		writeErr(w, 400, err.Error())
		return
	}
	if len(in.Text) > 1024*1024 {
		writeErr(w, 400, "SSH 配置文本过大（最多 1MB）")
		return
	}
	writeJSON(w, 200, ParseSSHConfig(in.Text))
}

/* ---------------- GET /api/hosts/ssh-config-local ---------------- */

func (s *Server) handleHostsSSHConfigLocal(w http.ResponseWriter, r *http.Request) {
	home, err := os.UserHomeDir()
	if err != nil || home == "" {
		writeErr(w, 500, "无法定位当前用户主目录")
		return
	}
	cfgPath := filepath.Join(home, ".ssh", "config")
	resp := map[string]any{
		"path":    cfgPath,
		"exists":  false,
		"content": "",
		"keys":    []map[string]any{},
	}
	st, serr := os.Stat(cfgPath)
	if serr != nil || st.IsDir() {
		writeJSON(w, 200, resp)
		return
	}
	if st.Size() > 512*1024 {
		writeErr(w, 400, "本机 ~/.ssh/config 超过 512KB，请手动粘贴需要导入的部分")
		return
	}
	data, rerr := os.ReadFile(cfgPath)
	if rerr != nil {
		writeErr(w, 500, "读取本机 ~/.ssh/config 失败："+rerr.Error())
		return
	}
	content := string(data)
	resp["exists"] = true
	resp["content"] = content

	// Optional convenience: read referenced private keys that live inside ~/.ssh
	// and look like PEM/OpenSSH private keys (never echoed into logs/audit).
	parsed := ParseSSHConfig(content)
	sshDir := filepath.Join(home, ".ssh")
	keys := make([]map[string]any, 0, 4)
	seen := map[string]bool{}
	for _, h := range parsed.Hosts {
		if h.IdentityFile == "" || seen[h.IdentityFile] {
			continue
		}
		seen[h.IdentityFile] = true
		clean := filepath.Clean(h.IdentityFile)
		rel, rerr := filepath.Rel(sshDir, clean)
		if rerr != nil || strings.HasPrefix(rel, "..") || filepath.IsAbs(rel) {
			continue
		}
		kst, kerr := os.Stat(clean)
		if kerr != nil || kst.IsDir() || kst.Size() > 64*1024 {
			continue
		}
		kb, kerr := os.ReadFile(clean)
		if kerr != nil || !strings.Contains(string(kb), "PRIVATE KEY") {
			continue
		}
		keys = append(keys, map[string]any{"path": clean, "content": string(kb)})
	}
	resp["keys"] = keys
	writeJSON(w, 200, resp)
}

/* ============================================================
 * POST /api/hosts/import —— 批量导入（SSH config / 手动列表）
 * ============================================================ */

type hostImportItem struct {
	Name       string `json:"name"`
	Host       string `json:"host"`
	Port       int    `json:"port"`
	Username   string `json:"username"`
	AuthType   string `json:"authType"`
	Password   string `json:"password"`
	PrivateKey string `json:"privateKey"`
	Passphrase string `json:"passphrase"`
	Group      string `json:"group"`
	Color      string `json:"color"`
	Notes      string `json:"notes"`
}

type hostImportInput struct {
	Hosts           []hostImportItem `json:"hosts"`
	SkipExisting    *bool            `json:"skipExisting"`
	DefaultAuthType string           `json:"defaultAuthType"`
}

type hostImportFailure struct {
	Name  string `json:"name"`
	Error string `json:"error"`
}

// hostConflictKeys returns the de-duplication keys for imported hosts.
// Only the (case-insensitive) host name is used: SSH configs commonly define
// multiple aliases (web1 / web2) pointing at the same HostName:Port, and
// deduplicating by address would silently drop those aliases. When the name is
// empty the address is used as the fallback name by hostImportToInput.
func hostConflictKeys(name, host string, port int) []string {
	n := strings.ToLower(strings.TrimSpace(name))
	if n == "" {
		h := strings.ToLower(strings.TrimSpace(host))
		if port <= 0 {
			port = 22
		}
		if h != "" {
			n = h + ":" + strconv.Itoa(port)
		}
	}
	if n == "" {
		return nil
	}
	return []string{"name:" + n}
}

func existingHostKeys(list []models.HostPublic) (map[string]string, map[string]models.HostPublic) {
	idx := make(map[string]string, len(list)*2)
	byID := make(map[string]models.HostPublic, len(list))
	for _, h := range list {
		byID[h.ID] = h
		for _, k := range hostConflictKeys(h.Name, h.Host, h.Port) {
			if _, ok := idx[k]; !ok {
				idx[k] = h.ID
			}
		}
	}
	return idx, byID
}

// hostImportToInput converts an import item into store.HostInput with defaults.
func hostImportToInput(it hostImportItem, defaultAuth string, defaultGroup string) store.HostInput {
	name := strings.TrimSpace(it.Name)
	if name == "" {
		name = strings.TrimSpace(it.Host)
	}
	addr := strings.TrimSpace(it.Host)
	if addr == "" {
		addr = name
	}
	port := it.Port
	if port == 0 {
		port = 22
	}
	user := strings.TrimSpace(it.Username)
	if user == "" {
		user = "root"
	}
	auth := strings.TrimSpace(it.AuthType)
	if auth == "" {
		auth = strings.TrimSpace(defaultAuth)
	}
	if auth == "" {
		if it.Password != "" || it.PrivateKey == "" {
			auth = "password"
		} else {
			auth = "privateKey"
		}
	}
	if auth != "password" && auth != "privateKey" {
		auth = "password"
	}
	group := strings.TrimSpace(it.Group)
	if group == "" {
		if strings.TrimSpace(defaultGroup) != "" {
			group = strings.TrimSpace(defaultGroup)
		} else {
			group = "未分组"
		}
	}
	// 若选择私钥认证但只提供了密码，则自动回退为密码认证；反之亦然。
	if auth == "privateKey" && strings.TrimSpace(it.PrivateKey) == "" && it.Password != "" {
		auth = "password"
	}
	if auth == "password" && it.Password == "" && strings.TrimSpace(it.PrivateKey) != "" {
		auth = "privateKey"
	}
	in := store.HostInput{
		Name: &name, Host: &addr, Port: &port, Username: &user, AuthType: &auth, Group: &group,
	}
	if it.Password != "" {
		p := it.Password
		in.Password = &p
	}
	if it.PrivateKey != "" {
		k := it.PrivateKey
		in.PrivateKey = &k
	}
	if it.Passphrase != "" {
		pp := it.Passphrase
		in.Passphrase = &pp
	}
	if strings.TrimSpace(it.Color) != "" {
		c := strings.TrimSpace(it.Color)
		in.Color = &c
	}
	if strings.TrimSpace(it.Notes) != "" {
		n := strings.TrimSpace(it.Notes)
		in.Notes = &n
	}
	return in
}

func (s *Server) handleHostsImport(w http.ResponseWriter, r *http.Request) {
	var in hostImportInput
	if err := readJSONBody(r, &in); err != nil {
		writeErr(w, 400, err.Error())
		return
	}
	if len(in.Hosts) == 0 {
		writeErr(w, 400, "没有可导入的主机")
		return
	}
	if len(in.Hosts) > 500 {
		writeErr(w, 400, "单次最多导入 500 台主机")
		return
	}
	skipExisting := true
	if in.SkipExisting != nil {
		skipExisting = *in.SkipExisting
	}
	existing, err := s.DB.ListHosts()
	if err != nil {
		writeErr(w, 500, "读取主机列表失败")
		return
	}
	idx, _ := existingHostKeys(existing)
	batchSeen := map[string]bool{}

	imported := make([]models.HostPublic, 0, len(in.Hosts))
	skipped := 0
	failed := make([]hostImportFailure, 0)
	for i, it := range in.Hosts {
		label := strings.TrimSpace(it.Name)
		if label == "" {
			label = strings.TrimSpace(it.Host)
		}
		if label == "" {
			label = "第 " + strconv.Itoa(i+1) + " 项"
		}
		itemIn := hostImportToInput(it, in.DefaultAuthType, "导入")
		nameVal := ""
		if itemIn.Name != nil {
			nameVal = strings.TrimSpace(*itemIn.Name)
		}
		hostVal := ""
		if itemIn.Host != nil {
			hostVal = strings.TrimSpace(*itemIn.Host)
		}
		portVal := 0
		if itemIn.Port != nil {
			portVal = *itemIn.Port
		}
		keys := hostConflictKeys(nameVal, hostVal, portVal)
		contact := ""
		for _, k := range keys {
			if id, ok := idx[k]; ok {
				contact = id
				break
			}
		}
		// 同一批导入内仅按名称去重：SSH config 中多个别名可指向同一 HostName:Port。
		nameKey := "name:" + strings.ToLower(nameVal)
		if contact == "" && nameVal != "" && batchSeen[nameKey] {
			contact = "__batch__"
		}
		if contact != "" && skipExisting {
			skipped++
			continue
		}
		host, errs, cerr := s.DB.CreateHostImport(itemIn)
		if cerr != nil {
			failed = append(failed, hostImportFailure{Name: label, Error: "保存主机失败"})
			continue
		}
		if len(errs) > 0 {
			failed = append(failed, hostImportFailure{Name: label, Error: strings.Join(errs, "；")})
			continue
		}
		if nameVal != "" {
			batchSeen[nameKey] = true
		}
		imported = append(imported, *host)
	}
	if len(imported) > 0 {
		s.audit("host", "批量导入 "+strconv.Itoa(len(imported))+" 台主机", "", "", map[string]any{
			"imported": len(imported), "skipped": skipped, "failed": len(failed),
		})
	}
	writeJSON(w, 200, map[string]any{
		"ok":       len(imported) > 0,
		"imported": len(imported),
		"skipped":  skipped,
		"failed":   failed,
		"hosts":    imported,
	})
}

/* ============================================================
 * 主机配置导出 / 备份导入
 * ============================================================ */

const (
	hostsExportVersion = 1
	backupKDFScrypt    = "scrypt"
	scryptN            = 32768
	scryptR            = 8
	scryptP            = 1
)

// hostBackupItem is the secret-bearing form stored inside encrypted backups.
// Plaintext exports use HostPublic (no secrets) instead.
type hostBackupItem struct {
	Name       string `json:"name"`
	Host       string `json:"host"`
	Port       int    `json:"port"`
	Username   string `json:"username"`
	AuthType   string `json:"authType"`
	Password   string `json:"password,omitempty"`
	PrivateKey string `json:"privateKey,omitempty"`
	Passphrase string `json:"passphrase,omitempty"`
	Group      string `json:"group"`
	Color      string `json:"color"`
	Notes      string `json:"notes"`
}

type hostsBackupPlain struct {
	Version    int                 `json:"version"`
	ExportedAt string              `json:"exportedAt"`
	Encrypted  bool                `json:"encrypted"`
	Hosts      []models.HostPublic `json:"hosts"`
}

type hostsBackupEncrypted struct {
	Version    int    `json:"version"`
	ExportedAt string `json:"exportedAt"`
	Encrypted  bool   `json:"encrypted"`
	KDF        string `json:"kdf"`
	Salt       string `json:"salt"`
	Nonce      string `json:"nonce"`
	Ciphertext string `json:"ciphertext"`
	Count      int    `json:"count"`
}

func deriveBackupKey(passphrase string, salt []byte) ([]byte, error) {
	if passphrase == "" {
		return nil, errors.New("口令不能为空")
	}
	return scrypt.Key([]byte(passphrase), salt, scryptN, scryptR, scryptP, 32)
}

func encryptHostsBackup(passphrase string, plain []byte) (*hostsBackupEncrypted, error) {
	salt := make([]byte, 16)
	if _, err := rand.Read(salt); err != nil {
		return nil, err
	}
	key, err := deriveBackupKey(passphrase, salt)
	if err != nil {
		return nil, err
	}
	block, err := aes.NewCipher(key)
	if err != nil {
		return nil, err
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		return nil, err
	}
	nonce := make([]byte, gcm.NonceSize())
	if _, err := rand.Read(nonce); err != nil {
		return nil, err
	}
	ct := gcm.Seal(nil, nonce, plain, nil)
	return &hostsBackupEncrypted{
		Version:    hostsExportVersion,
		ExportedAt: time.Now().UTC().Format("2006-01-02T15:04:05.000Z"),
		Encrypted:  true,
		KDF:        backupKDFScrypt,
		Salt:       base64.StdEncoding.EncodeToString(salt),
		Nonce:      base64.StdEncoding.EncodeToString(nonce),
		Ciphertext: base64.StdEncoding.EncodeToString(ct),
	}, nil
}

var errBackupPassphrase = errors.New("口令错误或备份数据已损坏，无法解密")

func decryptHostsBackup(passphrase string, env *hostsBackupEncrypted) ([]byte, error) {
	if strings.TrimSpace(passphrase) == "" {
		return nil, errors.New("该备份已加密，请输入导出时设置的口令")
	}
	salt, err := base64.StdEncoding.DecodeString(env.Salt)
	if err != nil || len(salt) < 8 {
		return nil, errors.New("备份格式无效：盐值损坏")
	}
	nonce, err := base64.StdEncoding.DecodeString(env.Nonce)
	if err != nil || len(nonce) != 12 {
		return nil, errors.New("备份格式无效：随机数损坏")
	}
	ct, err := base64.StdEncoding.DecodeString(env.Ciphertext)
	if err != nil || len(ct) < 16 {
		return nil, errors.New("备份格式无效：密文损坏")
	}
	key, err := deriveBackupKey(passphrase, salt)
	if err != nil {
		return nil, err
	}
	block, err := aes.NewCipher(key)
	if err != nil {
		return nil, err
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		return nil, err
	}
	plain, err := gcm.Open(nil, nonce, ct, nil)
	if err != nil {
		return nil, errBackupPassphrase
	}
	return plain, nil
}

/* ---------------- GET /api/hosts/export ---------------- */

func (s *Server) handleHostsExportGet(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	if v := strings.ToLower(strings.TrimSpace(q.Get("includeSecrets"))); v == "1" || v == "true" || v == "yes" {
		writeErr(w, 400, "包含密钥的导出需要通过 POST /api/hosts/export 并设置加密口令")
		return
	}
	format := strings.ToLower(strings.TrimSpace(q.Get("format")))
	if format != "" && format != "json" {
		writeErr(w, 400, "仅支持 format=json")
		return
	}
	list, err := s.DB.ListHosts()
	if err != nil {
		writeErr(w, 500, "读取主机列表失败")
		return
	}
	if list == nil {
		list = []models.HostPublic{}
	}
	now := time.Now().UTC().Format("2006-01-02T15:04:05.000Z")
	s.audit("host", "导出主机配置", "", "", map[string]any{"count": len(list), "includeSecrets": false, "format": "json"})
	writeJSON(w, 200, hostsBackupPlain{
		Version:    hostsExportVersion,
		ExportedAt: now,
		Encrypted:  false,
		Hosts:      list,
	})
}

/* ---------------- POST /api/hosts/export ---------------- */

type hostsExportInput struct {
	IncludeSecrets bool     `json:"includeSecrets"`
	HostIDs        []string `json:"hostIds"`
	Passphrase     string   `json:"passphrase"`
}

func (s *Server) handleHostsExportPost(w http.ResponseWriter, r *http.Request) {
	var in hostsExportInput
	if err := readJSONBody(r, &in); err != nil {
		writeErr(w, 400, err.Error())
		return
	}
	now := time.Now().UTC().Format("2006-01-02T15:04:05.000Z")
	if !in.IncludeSecrets {
		list, err := s.DB.ListHosts()
		if err != nil {
			writeErr(w, 500, "读取主机列表失败")
			return
		}
		filtered := make([]models.HostPublic, 0, len(list))
		idSet := map[string]bool{}
		for _, id := range in.HostIDs {
			idSet[id] = true
		}
		for _, h := range list {
			if len(idSet) > 0 && !idSet[h.ID] {
				continue
			}
			filtered = append(filtered, h)
		}
		s.audit("host", "导出主机配置", "", "", map[string]any{"count": len(filtered), "includeSecrets": false, "format": "json"})
		writeJSON(w, 200, hostsBackupPlain{
			Version:    hostsExportVersion,
			ExportedAt: now,
			Encrypted:  false,
			Hosts:      filtered,
		})
		return
	}

	if strings.TrimSpace(in.Passphrase) == "" {
		writeErr(w, 400, "导出含密钥的备份需要设置加密口令")
		return
	}
	list, err := s.DB.ListHosts()
	if err != nil {
		writeErr(w, 500, "读取主机列表失败")
		return
	}
	idSet := map[string]bool{}
	for _, id := range in.HostIDs {
		idSet[id] = true
	}
	items := make([]hostBackupItem, 0, len(list))
	for _, h := range list {
		if len(idSet) > 0 && !idSet[h.ID] {
			continue
		}
		rec, cerr := s.DB.GetHostCredentials(h.ID)
		if cerr != nil {
			writeErr(w, 500, "读取主机「"+h.Name+"」凭据失败")
			return
		}
		if rec == nil {
			continue
		}
		items = append(items, hostBackupItem{
			Name: rec.Name, Host: rec.Host, Port: rec.Port, Username: rec.Username, AuthType: rec.AuthType,
			Password: rec.Password, PrivateKey: rec.PrivateKey, Passphrase: rec.Passphrase,
			Group: rec.Group, Color: rec.Color, Notes: rec.Notes,
		})
	}
	plain, err := json.Marshal(map[string]any{
		"version":    hostsExportVersion,
		"exportedAt": now,
		"hosts":      items,
	})
	if err != nil {
		writeErr(w, 500, "序列化备份失败")
		return
	}
	env, err := encryptHostsBackup(in.Passphrase, plain)
	if err != nil {
		writeErr(w, 500, "加密备份失败："+err.Error())
		return
	}
	env.Count = len(items)
	s.audit("host", "导出主机配置（含密钥，已加密）", "", "", map[string]any{"count": len(items), "includeSecrets": true, "encrypted": true})
	w.Header().Set("Content-Disposition", `attachment; filename="nebula-hosts-backup.nebula.json"`)
	writeJSON(w, 200, env)
}

/* ---------------- POST /api/hosts/import-backup ---------------- */

func (s *Server) handleHostsImportBackup(w http.ResponseWriter, r *http.Request) {
	var raw struct {
		Data       json.RawMessage `json:"data"`
		Passphrase string          `json:"passphrase"`
		Mode       string          `json:"mode"`
		SkipExist  *bool           `json:"skipExisting"`
	}
	if err := readJSONBody(r, &raw); err != nil {
		writeErr(w, 400, err.Error())
		return
	}
	if len(raw.Data) == 0 || string(raw.Data) == "null" {
		writeErr(w, 400, "缺少备份数据 data")
		return
	}
	// data may be a JSON object or a JSON-encoded string containing the object.
	data := bytesTrimSpace(raw.Data)
	if len(data) > 0 && data[0] == '"' {
		var str string
		if err := json.Unmarshal(data, &str); err != nil {
			writeErr(w, 400, "备份数据格式无效")
			return
		}
		data = bytesTrimSpace([]byte(str))
	}
	if len(data) > 64*1024*1024 {
		writeErr(w, 413, "备份文件过大（最多 64MB）")
		return
	}
	if len(data) == 0 || data[0] != '{' {
		writeErr(w, 400, "备份数据格式无效：应为导出的 JSON 对象")
		return
	}
	var head struct {
		Version    int             `json:"version"`
		Encrypted  bool            `json:"encrypted"`
		KDF        string          `json:"kdf"`
		Salt       string          `json:"salt"`
		Nonce      string          `json:"nonce"`
		Ciphertext string          `json:"ciphertext"`
		Hosts      json.RawMessage `json:"hosts"`
	}
	if err := json.Unmarshal(data, &head); err != nil {
		writeErr(w, 400, "备份数据格式无效：不是合法的 JSON")
		return
	}
	if head.Version != 0 && head.Version != hostsExportVersion {
		writeErr(w, 400, "不支持的备份版本：v"+strconv.Itoa(head.Version))
		return
	}

	var items []hostImportItem
	if head.Encrypted || head.Ciphertext != "" {
		kdf := strings.ToLower(strings.TrimSpace(head.KDF))
		if kdf != "" && kdf != backupKDFScrypt {
			writeErr(w, 400, "不支持的加密算法："+head.KDF)
			return
		}
		plain, derr := decryptHostsBackup(raw.Passphrase, &hostsBackupEncrypted{
			Version: head.Version, Encrypted: true, KDF: kdf, Salt: head.Salt, Nonce: head.Nonce, Ciphertext: head.Ciphertext,
		})
		if derr != nil {
			writeErr(w, 400, derr.Error())
			return
		}
		var payload struct {
			Hosts []hostImportItem `json:"hosts"`
		}
		if err := json.Unmarshal(plain, &payload); err != nil {
			writeErr(w, 400, "备份解密成功但内容格式无效")
			return
		}
		items = payload.Hosts
	} else {
		var payload struct {
			Hosts []hostImportItem `json:"hosts"`
		}
		if err := json.Unmarshal(data, &payload); err != nil {
			writeErr(w, 400, "备份数据格式无效：hosts 字段无法解析")
			return
		}
		items = payload.Hosts
	}
	if len(items) == 0 {
		writeErr(w, 400, "备份中没有可导入的主机")
		return
	}
	if len(items) > 2000 {
		writeErr(w, 400, "备份中的主机数量过多（最多 2000 台）")
		return
	}

	mode := strings.ToLower(strings.TrimSpace(raw.Mode))
	if mode == "" {
		if raw.SkipExist != nil && !*raw.SkipExist {
			mode = "overwrite"
		} else {
			mode = "skip"
		}
	}
	if mode != "skip" && mode != "overwrite" {
		writeErr(w, 400, "mode 仅支持 skip 或 overwrite")
		return
	}

	existing, err := s.DB.ListHosts()
	if err != nil {
		writeErr(w, 500, "读取主机列表失败")
		return
	}
	idx, _ := existingHostKeys(existing)
	batchSeen := map[string]bool{}

	imported := make([]models.HostPublic, 0, len(items))
	updated := make([]models.HostPublic, 0)
	skipped := 0
	failed := make([]hostImportFailure, 0)
	for i, it := range items {
		label := strings.TrimSpace(it.Name)
		if label == "" {
			label = strings.TrimSpace(it.Host)
		}
		if label == "" {
			label = "第 " + strconv.Itoa(i+1) + " 项"
		}
		itemIn := hostImportToInput(it, "", "未分组")
		nameVal, hostVal, portVal := "", "", 0
		if itemIn.Name != nil {
			nameVal = strings.TrimSpace(*itemIn.Name)
		}
		if itemIn.Host != nil {
			hostVal = strings.TrimSpace(*itemIn.Host)
		}
		if itemIn.Port != nil {
			portVal = *itemIn.Port
		}
		keys := hostConflictKeys(nameVal, hostVal, portVal)
		existingID := ""
		for _, k := range keys {
			if id, ok := idx[k]; ok {
				existingID = id
				break
			}
		}
		inBatch := false
		if nameVal != "" && batchSeen["name:"+strings.ToLower(nameVal)] {
			inBatch = true
		}
		if existingID != "" {
			if mode == "skip" {
				skipped++
				continue
			}
			host, errs, uerr := s.DB.OverwriteHostImport(existingID, itemIn)
			if uerr != nil {
				failed = append(failed, hostImportFailure{Name: label, Error: "更新主机失败"})
				continue
			}
			if len(errs) > 0 {
				failed = append(failed, hostImportFailure{Name: label, Error: strings.Join(errs, "；")})
				continue
			}
			updated = append(updated, *host)
			if host.Name != "" {
				batchSeen["name:"+strings.ToLower(host.Name)] = true
			}
			continue
		}
		if inBatch && mode == "skip" {
			skipped++
			continue
		}
		host, errs, cerr := s.DB.CreateHostImport(itemIn)
		if cerr != nil {
			failed = append(failed, hostImportFailure{Name: label, Error: "保存主机失败"})
			continue
		}
		if len(errs) > 0 {
			failed = append(failed, hostImportFailure{Name: label, Error: strings.Join(errs, "；")})
			continue
		}
		if host.Name != "" {
			batchSeen["name:"+strings.ToLower(host.Name)] = true
		}
		imported = append(imported, *host)
	}
	if len(imported) > 0 || len(updated) > 0 {
		s.audit("host", "从备份导入 "+strconv.Itoa(len(imported))+" 台主机", "", "", map[string]any{
			"imported": len(imported), "updated": len(updated), "skipped": skipped, "failed": len(failed), "mode": mode,
		})
	}
	all := append(append([]models.HostPublic{}, imported...), updated...)
	writeJSON(w, 200, map[string]any{
		"ok":       len(imported) > 0 || len(updated) > 0,
		"imported": len(imported),
		"updated":  len(updated),
		"skipped":  skipped,
		"failed":   failed,
		"hosts":    all,
		"mode":     mode,
	})
}

func bytesTrimSpace(b []byte) []byte {
	return []byte(strings.TrimSpace(string(b)))
}

var (
	_ = io.Discard
	_ = path.Base
)
