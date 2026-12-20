package store

import (
	"database/sql"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/nebula-console/nebula/internal/models"
)

const testEncKey = "00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff"

func openTestStore(t *testing.T) *Store {
	t.Helper()
	t.Setenv("CONSOLE_ENCRYPTION_KEY", testEncKey)
	dir := t.TempDir()
	s, err := Open(dir)
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	t.Cleanup(func() { _ = s.Close() })
	return s
}

func strp(s string) *string { return &s }
func intp(n int) *int       { return &n }
func boolp(b bool) *bool    { return &b }

func rawTags(t *testing.T, v any) *json.RawMessage {
	t.Helper()
	b, err := json.Marshal(v)
	if err != nil {
		t.Fatal(err)
	}
	r := json.RawMessage(b)
	return &r
}

func validHostInput() HostInput {
	return HostInput{
		Name:     strp("测试主机"),
		Host:     strp("127.0.0.1"),
		Port:     intp(22),
		Username: strp("ubuntu"),
		AuthType: strp("password"),
		Password: strp("p@ssw0rd-明文"),
	}
}

/* ---------------- SQLite open / WAL ---------------- */

func TestOpenWALAndSchema(t *testing.T) {
	s := openTestStore(t)
	if filepath.Base(s.Path) != "nebula.db" {
		t.Fatalf("db path = %q", s.Path)
	}
	if _, err := os.Stat(s.Path); err != nil {
		t.Fatalf("nebula.db not created: %v", err)
	}
	var mode string
	if err := s.DB.QueryRow(`PRAGMA journal_mode`).Scan(&mode); err != nil {
		t.Fatalf("pragma journal_mode: %v", err)
	}
	if strings.ToLower(mode) != "wal" {
		t.Fatalf("journal_mode = %q, want wal", mode)
	}
	var fk int
	if err := s.DB.QueryRow(`PRAGMA foreign_keys`).Scan(&fk); err != nil || fk != 1 {
		t.Fatalf("foreign_keys = %d, err=%v", fk, err)
	}
	for _, table := range []string{
		"meta", "hosts", "snippets", "settings", "sessions", "session_logs",
		"audit_events", "forwards", "batch_history", "storage_connections",
		"storage_backups", "storage_jobs", "kv",
	} {
		var n int
		if err := s.DB.QueryRow(`SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name=?`, table).Scan(&n); err != nil || n != 1 {
			t.Fatalf("table %s missing (n=%d err=%v)", table, n, err)
		}
	}
	// Data dir must contain only the SQLite files, no legacy JSON.
	entries, _ := os.ReadDir(filepath.Dir(s.Path))
	for _, e := range entries {
		if strings.HasSuffix(e.Name(), ".json") {
			t.Fatalf("unexpected JSON file in data dir: %s", e.Name())
		}
	}
}

func TestReopenPersistsData(t *testing.T) {
	dir := t.TempDir()
	t.Setenv("CONSOLE_ENCRYPTION_KEY", testEncKey)
	s, err := Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	h, msg, _, err := s.CreateHost(validHostInput())
	if err != nil || msg != "" || h == nil {
		t.Fatalf("CreateHost: %v %q", err, msg)
	}
	sn, msg, _, err := s.CreateSnippet(SnippetInput{Name: strp("lsp"), Command: strp("ls -la")})
	if err != nil || msg != "" || sn == nil {
		t.Fatalf("CreateSnippet: %v %q", err, msg)
	}
	s.UpdateSettings(map[string]any{"recordingEnabled": false})
	s.SetMeta("custom", "value")
	if err := s.Close(); err != nil {
		t.Fatal(err)
	}

	// Reopen with a fresh store and no env key: the key persisted in meta must work.
	t.Setenv("CONSOLE_ENCRYPTION_KEY", "")
	// Empty env is still "" not unset; unset it truly.
	_ = os.Unsetenv("CONSOLE_ENCRYPTION_KEY")
	t.Cleanup(func() { _ = os.Setenv("CONSOLE_ENCRYPTION_KEY", testEncKey) })
	s2, err := Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer s2.Close()
	hosts, err := s2.ListHosts()
	if err != nil || len(hosts) != 1 || hosts[0].ID != h.ID {
		t.Fatalf("hosts after reopen = %+v, err=%v", hosts, err)
	}
	creds, err := s2.GetHostCredentials(h.ID)
	if err != nil || creds == nil || creds.Password != "p@ssw0rd-明文" {
		t.Fatalf("credentials after reopen = %+v, err=%v", creds, err)
	}
	snips, _ := s2.ListSnippets()
	if len(snips) != 1 || snips[0].Command != "ls -la" {
		t.Fatalf("snippets after reopen = %+v", snips)
	}
	if got := s2.GetSettings()["recordingEnabled"]; got != false {
		t.Fatalf("settings after reopen recordingEnabled = %v", got)
	}
	if v, _ := s2.GetMeta("custom"); v != "value" {
		t.Fatalf("meta after reopen = %q", v)
	}
}

/* ---------------- hosts ---------------- */

func TestHostValidation(t *testing.T) {
	s := openTestStore(t)
	bad := []struct {
		name string
		in   HostInput
		want string
	}{
		{"empty name", HostInput{Name: strp("  "), Host: strp("h"), Port: intp(22), Username: strp("u"), AuthType: strp("password"), Password: strp("p")}, "主机名称不能为空"},
		{"long name", HostInput{Name: strp(strings.Repeat("名", 61)), Host: strp("h"), Port: intp(22), Username: strp("u"), AuthType: strp("password"), Password: strp("p")}, "主机名称不能超过 60 个字符"},
		{"empty host", HostInput{Name: strp("n"), Host: strp(" "), Port: intp(22), Username: strp("u"), AuthType: strp("password"), Password: strp("p")}, "主机地址不能为空"},
		{"host with space", HostInput{Name: strp("n"), Host: strp("a b"), Port: intp(22), Username: strp("u"), AuthType: strp("password"), Password: strp("p")}, "主机地址不能包含空格"},
		{"port zero", HostInput{Name: strp("n"), Host: strp("h"), Port: intp(0), Username: strp("u"), AuthType: strp("password"), Password: strp("p")}, "端口必须是 1-65535 之间的整数"},
		{"port too big", HostInput{Name: strp("n"), Host: strp("h"), Port: intp(70000), Username: strp("u"), AuthType: strp("password"), Password: strp("p")}, "端口必须是 1-65535 之间的整数"},
		{"empty user", HostInput{Name: strp("n"), Host: strp("h"), Port: intp(22), Username: strp(""), AuthType: strp("password"), Password: strp("p")}, "用户名不能为空"},
		{"user with space", HostInput{Name: strp("n"), Host: strp("h"), Port: intp(22), Username: strp("u s"), AuthType: strp("password"), Password: strp("p")}, "用户名不能包含空格"},
		{"bad auth type", HostInput{Name: strp("n"), Host: strp("h"), Port: intp(22), Username: strp("u"), AuthType: strp("token"), Password: strp("p")}, "认证方式必须是 password 或 privateKey"},
		{"password missing", HostInput{Name: strp("n"), Host: strp("h"), Port: intp(22), Username: strp("u"), AuthType: strp("password")}, "密码认证方式需要填写密码"},
		{"key missing", HostInput{Name: strp("n"), Host: strp("h"), Port: intp(22), Username: strp("u"), AuthType: strp("privateKey")}, "私钥认证方式需要粘贴私钥内容"},
		{"bad color", HostInput{Name: strp("n"), Host: strp("h"), Port: intp(22), Username: strp("u"), AuthType: strp("password"), Password: strp("p"), Color: strp("red")}, "颜色格式无效"},
		{"group too long", HostInput{Name: strp("n"), Host: strp("h"), Port: intp(22), Username: strp("u"), AuthType: strp("password"), Password: strp("p"), Group: strp(strings.Repeat("组", 31))}, "分组名称不能超过 30 个字符"},
	}
	for _, tc := range bad {
		t.Run(tc.name, func(t *testing.T) {
			h, msg, errs, err := s.CreateHost(tc.in)
			if err != nil {
				t.Fatalf("unexpected err: %v", err)
			}
			if h != nil || msg != tc.want {
				t.Fatalf("CreateHost = %v, msg=%q, want %q", h, msg, tc.want)
			}
			if len(errs) == 0 {
				t.Fatalf("expected validation error list")
			}
		})
	}
	if list, _ := s.ListHosts(); len(list) != 0 {
		t.Fatalf("invalid hosts were persisted: %+v", list)
	}
}

func TestHostCRUDAndEncryption(t *testing.T) {
	s := openTestStore(t)
	in := validHostInput()
	in.Group = strp("生产")
	in.Notes = strp("  备注  ")
	in.Color = strp("#ff00aa")
	h, msg, _, err := s.CreateHost(in)
	if err != nil || msg != "" || h == nil {
		t.Fatalf("CreateHost: %v %q", err, msg)
	}
	if !strings.HasPrefix(h.ID, "host_") || len(h.ID) != len("host_")+16 {
		t.Fatalf("unexpected id format: %q", h.ID)
	}
	if h.Group != "生产" || h.Notes != "备注" || h.Color != "#ff00aa" || h.LastStatus != "unknown" {
		t.Fatalf("unexpected host fields: %+v", h)
	}
	if !h.HasPassword || h.HasKey || h.HasPassphrase {
		t.Fatalf("public flags wrong: %+v", h)
	}

	// Raw SQL row must contain only ciphertext, never plaintext.
	var rawPw, rawKey, rawPass string
	if err := s.DB.QueryRow(`SELECT password, private_key, passphrase FROM hosts WHERE id=?`, h.ID).Scan(&rawPw, &rawKey, &rawPass); err != nil {
		t.Fatal(err)
	}
	if !strings.HasPrefix(rawPw, "enc:v1:") || strings.Contains(rawPw, "p@ssw0rd") {
		t.Fatalf("password not encrypted at rest: %q", rawPw)
	}
	if rawKey != "" || rawPass != "" {
		t.Fatalf("unused secret fields not empty: key=%q pass=%q", rawKey, rawPass)
	}

	// Public list/get must never expose secrets (JSON or struct).
	pub, err := s.GetHostPublic(h.ID)
	if err != nil || pub == nil || pub.Name != "测试主机" {
		t.Fatalf("GetHostPublic: %+v %v", pub, err)
	}
	list, err := s.ListHosts()
	if err != nil || len(list) != 1 || !list[0].HasPassword {
		t.Fatalf("ListHosts: %+v %v", list, err)
	}
	b, _ := json.Marshal(list)
	for _, forbidden := range []string{"p@ssw0rd", "enc:v1:", `"password":`, `"privateKey":`, `"passphrase":`} {
		if strings.Contains(string(b), forbidden) {
			t.Fatalf("public JSON leaks secret material (%s): %s", forbidden, b)
		}
	}

	// Credentials view decrypts.
	creds, err := s.GetHostCredentials(h.ID)
	if err != nil || creds == nil || creds.Password != "p@ssw0rd-明文" || creds.AuthType != "password" {
		t.Fatalf("GetHostCredentials: %+v %v", creds, err)
	}
	if c, err := s.GetHostCredentials("host_missing"); err != nil || c != nil {
		t.Fatalf("missing credentials: %+v %v", c, err)
	}
	if p, err := s.GetHostPublic("host_missing"); err != nil || p != nil {
		t.Fatalf("missing public: %+v %v", p, err)
	}
}

func TestHostUpdateKeepSecretAndAuthSwitch(t *testing.T) {
	s := openTestStore(t)
	in := validHostInput()
	in.Password = strp("initial-password")
	h, _, _, err := s.CreateHost(in)
	if err != nil {
		t.Fatal(err)
	}
	var enc1 string
	_ = s.DB.QueryRow(`SELECT password FROM hosts WHERE id=?`, h.ID).Scan(&enc1)

	// Partial update name only + keepSecret: ciphertext must be preserved exactly.
	got, msg, _, status, err := s.UpdateHost(h.ID, HostInput{Name: strp("改名主机"), KeepSecret: true})
	if err != nil || msg != "" || status != 200 || got.Name != "改名主机" {
		t.Fatalf("rename update: %+v %q %d %v", got, msg, status, err)
	}
	var enc2 string
	_ = s.DB.QueryRow(`SELECT password FROM hosts WHERE id=?`, h.ID).Scan(&enc2)
	if enc2 != enc1 {
		t.Fatalf("keepSecret update changed ciphertext")
	}
	// Note: without keepSecret and without password, existing password is kept
	// for same-auth updates (password field nil) — matches Node behavior.
	if _, msg, _, status, _ := s.UpdateHost(h.ID, HostInput{Notes: strp("x")}); msg != "" || status != 200 {
		t.Fatalf("notes-only update should keep existing password: %q %d", msg, status)
	}

	// Rotate password: new ciphertext, decrypts to new value.
	if _, msg, _, status, err := s.UpdateHost(h.ID, HostInput{Password: strp("rotated-password")}); err != nil || msg != "" || status != 200 {
		t.Fatalf("password rotation: %q %d %v", msg, status, err)
	}
	creds, _ := s.GetHostCredentials(h.ID)
	if creds.Password != "rotated-password" {
		t.Fatalf("password not rotated: %q", creds.Password)
	}
	var enc3 string
	_ = s.DB.QueryRow(`SELECT password FROM hosts WHERE id=?`, h.ID).Scan(&enc3)
	if enc3 == enc1 || !strings.HasPrefix(enc3, "enc:v1:") {
		t.Fatalf("ciphertext not refreshed on rotation")
	}

	// Switching auth type to privateKey without key -> 400 error.
	if _, msg, _, status, _ := s.UpdateHost(h.ID, HostInput{AuthType: strp("privateKey"), KeepSecret: true}); status != 400 || msg == "" {
		t.Fatalf("switch without key should fail: status=%d msg=%q", status, msg)
	}
	// Switch with key: password cleared, hasKey true.
	keyText := "-----BEGIN OPENSSH PRIVATE KEY-----\nfake-key-material\n-----END OPENSSH PRIVATE KEY-----"
	got, msg, _, status, err = s.UpdateHost(h.ID, HostInput{AuthType: strp("privateKey"), PrivateKey: strp(keyText), Passphrase: strp("pp")})
	if err != nil || msg != "" || status != 200 {
		t.Fatalf("switch to privateKey: %q %d %v", msg, status, err)
	}
	if got.AuthType != "privateKey" || got.HasPassword || !got.HasKey || !got.HasPassphrase {
		t.Fatalf("flags after switch: %+v", got)
	}
	creds, _ = s.GetHostCredentials(h.ID)
	if creds.PrivateKey != keyText || creds.Passphrase != "pp" || creds.Password != "" {
		t.Fatalf("creds after switch: %+v", creds)
	}
	var rawKey string
	_ = s.DB.QueryRow(`SELECT private_key FROM hosts WHERE id=?`, h.ID).Scan(&rawKey)
	if !strings.HasPrefix(rawKey, "enc:v1:") || strings.Contains(rawKey, "fake-key-material") {
		t.Fatalf("private key not encrypted at rest: %q", rawKey)
	}
	// keepSecret on privateKey keeps key when updating other fields.
	got, msg, _, status, _ = s.UpdateHost(h.ID, HostInput{Notes: strp("n2"), KeepSecret: true})
	if msg != "" || status != 200 || !got.HasKey {
		t.Fatalf("keepSecret key update: %q %d %+v", msg, status, got)
	}
	creds, _ = s.GetHostCredentials(h.ID)
	if creds.PrivateKey != keyText || creds.Passphrase != "pp" {
		t.Fatalf("keepSecret lost key/passphrase: %+v", creds)
	}

	// Switch back to password with keepSecret must fail (needs password).
	if _, msg, _, status, _ := s.UpdateHost(h.ID, HostInput{AuthType: strp("password"), KeepSecret: true}); status != 400 || !strings.Contains(msg, "请填写密码") {
		t.Fatalf("switch back without password: %d %q", status, msg)
	}
	got, msg, _, status, _ = s.UpdateHost(h.ID, HostInput{AuthType: strp("password"), Password: strp("new-pw")})
	if msg != "" || status != 200 || !got.HasPassword || got.HasKey || got.HasPassphrase {
		t.Fatalf("switch back to password: %q %d %+v", msg, status, got)
	}
	creds, _ = s.GetHostCredentials(h.ID)
	if creds.Password != "new-pw" || creds.PrivateKey != "" || creds.Passphrase != "" {
		t.Fatalf("creds after switch back: %+v", creds)
	}

	// Updating a missing host -> 404.
	if _, msg, _, status, _ := s.UpdateHost("host_nope", HostInput{Name: strp("x")}); status != 404 || msg != "主机不存在" {
		t.Fatalf("missing host update: %d %q", status, msg)
	}
}

func TestHostStatusAndDelete(t *testing.T) {
	s := openTestStore(t)
	in := validHostInput()
	in.Group = strp("B组")
	h1, _, _, _ := s.CreateHost(in)
	in.Name = strp("A主机")
	in.Group = strp("A组")
	in.Username = strp("alice")
	h2, _, _, _ := s.CreateHost(in)

	// ListHosts sorted by group then name.
	list, _ := s.ListHosts()
	if len(list) != 2 || list[0].ID != h2.ID || list[1].ID != h1.ID {
		t.Fatalf("ListHosts order: %+v", list)
	}

	// Status online clears error; offline defaults error text.
	upd, err := s.UpdateHostStatus(h1.ID, "online", "ignored")
	if err != nil || upd.LastStatus != "online" || upd.LastError != "" || upd.LastCheckedAt == "" {
		t.Fatalf("update status online: %+v %v", upd, err)
	}
	upd, err = s.UpdateHostStatus(h1.ID, "offline", "")
	if err != nil || upd.LastStatus != "offline" || upd.LastError != "连接失败" {
		t.Fatalf("update status offline: %+v %v", upd, err)
	}
	upd, _ = s.UpdateHostStatus(h1.ID, "offline", "认证失败")
	if upd.LastError != "认证失败" {
		t.Fatalf("offline error = %q", upd.LastError)
	}
	if nilHost, err := s.UpdateHostStatus("host_nope", "online", ""); err != nil || nilHost != nil {
		t.Fatalf("status on missing host: %+v %v", nilHost, err)
	}

	// Delete.
	del, msg, status, err := s.DeleteHost(h1.ID)
	if err != nil || msg != "" || status != 200 || del.ID != h1.ID || del.Name != "测试主机" {
		t.Fatalf("DeleteHost: %+v %q %d %v", del, msg, status, err)
	}
	if _, msg, status, _ := s.DeleteHost(h1.ID); status != 404 || msg != "主机不存在" {
		t.Fatalf("second delete: %d %q", status, msg)
	}
	if list, _ := s.ListHosts(); len(list) != 1 || list[0].ID != h2.ID {
		t.Fatalf("after delete: %+v", list)
	}
}

/* ---------------- snippets ---------------- */

func TestNormalizeTags(t *testing.T) {
	cases := []struct {
		name string
		raw  string
		want []string
	}{
		{"array dedupe trim", `["ops"," ops ","#verify","verify"]`, []string{"ops", "verify"}},
		{"comma string", `"a, b ,a, #c"`, []string{"a", "b", "c"}},
		{"chinese comma + semicolons", `"甲，乙;丙；丁\n戊"`, []string{"甲", "乙", "丙", "丁", "戊"}},
		{"case-insensitive dedupe", `["Ops","ops","OPS"]`, []string{"Ops"}},
		{"empty", `[]`, []string{}},
		{"null", `null`, []string{}},
		{"blank entries", `["", "  ", "#"]`, []string{}},
		{"truncate long", `["` + strings.Repeat("长", 25) + `"]`, []string{strings.Repeat("长", 20)}},
		{"max 10", `["1","2","3","4","5","6","7","8","9","10","11","12"]`, []string{"1", "2", "3", "4", "5", "6", "7", "8", "9", "10"}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got := NormalizeTags(json.RawMessage(tc.raw))
			if len(got) != len(tc.want) {
				t.Fatalf("NormalizeTags(%s) = %v, want %v", tc.raw, got, tc.want)
			}
			for i := range got {
				if got[i] != tc.want[i] {
					t.Fatalf("NormalizeTags(%s)[%d] = %q, want %q", tc.raw, i, got[i], tc.want[i])
				}
			}
		})
	}
	if empty := NormalizeTags(nil); empty == nil || len(empty) != 0 {
		t.Fatalf("nil tags should return empty slice, got %#v", empty)
	}
}

func TestSnippetCRUD(t *testing.T) {
	s := openTestStore(t)

	// Validation.
	if _, msg, status, _ := s.CreateSnippet(SnippetInput{Name: strp(" "), Command: strp("ls")}); status != 400 || msg != "命令名称不能为空" {
		t.Fatalf("empty name: %d %q", status, msg)
	}
	if _, msg, status, _ := s.CreateSnippet(SnippetInput{Name: strp("n"), Command: strp(" ")}); status != 400 || msg != "命令内容不能为空" {
		t.Fatalf("empty command: %d %q", status, msg)
	}
	if _, msg, status, _ := s.CreateSnippet(SnippetInput{Name: strp("n"), Command: strp(strings.Repeat("x", 8001))}); status != 400 || !strings.Contains(msg, "8000") {
		t.Fatalf("long command: %d %q", status, msg)
	}

	// Create with defaults + tags normalization.
	sn, msg, status, err := s.CreateSnippet(SnippetInput{
		Name:        strp("  查看磁盘  "),
		Command:     strp("df -h"),
		Description: strp(" 磁盘使用 "),
		Category:    strp(" 系统 "),
		Tags:        rawTags(t, "disk, #ops, disk, Disk"),
	})
	if err != nil || msg != "" || status != 201 || sn == nil {
		t.Fatalf("CreateSnippet: %v %q %d", err, msg, status)
	}
	if sn.ID[:5] != "snip_" || sn.Name != "查看磁盘" || sn.Category != "系统" || sn.Description != "磁盘使用" {
		t.Fatalf("unexpected snippet: %+v", sn)
	}
	if len(sn.Tags) != 2 || sn.Tags[0] != "disk" || sn.Tags[1] != "ops" {
		t.Fatalf("tags = %v", sn.Tags)
	}
	if !sn.AppendEnter || sn.ActionMode != "send" {
		t.Fatalf("defaults wrong: appendEnter=%v mode=%q", sn.AppendEnter, sn.ActionMode)
	}

	// Create with explicit options and array tags.
	sn2, _, _, _ := s.CreateSnippet(SnippetInput{
		Name: strp("echo"), Command: strp("echo hi"),
		Tags: rawTags(t, []string{"a", "b"}), AppendEnter: boolp(false), ActionMode: strp("copy"),
	})
	if sn2.AppendEnter || sn2.ActionMode != "copy" || len(sn2.Tags) != 2 {
		t.Fatalf("explicit options: %+v", sn2)
	}
	// Unknown actionMode falls back to send.
	sn3, _, _, _ := s.CreateSnippet(SnippetInput{Name: strp("x"), Command: strp("x"), ActionMode: strp("weird")})
	if sn3.ActionMode != "send" {
		t.Fatalf("actionMode fallback = %q", sn3.ActionMode)
	}

	// Get + list (newest first).
	got, err := s.GetSnippet(sn.ID)
	if err != nil || got == nil || got.Command != "df -h" {
		t.Fatalf("GetSnippet: %+v %v", got, err)
	}
	if miss, err := s.GetSnippet("snip_nope"); err != nil || miss != nil {
		t.Fatalf("missing snippet: %+v %v", miss, err)
	}
	list, _ := s.ListSnippets()
	if len(list) != 3 {
		t.Fatalf("ListSnippets len = %d", len(list))
	}
	for i := 1; i < len(list); i++ {
		if list[i-1].CreatedAt < list[i].CreatedAt {
			t.Fatalf("snippets not sorted newest-first: %v", []string{list[0].CreatedAt, list[1].CreatedAt})
		}
	}

	// Update partial fields.
	upd, msg, status, err := s.UpdateSnippet(sn.ID, SnippetInput{Name: strp("查看磁盘（改）"), Tags: rawTags(t, []string{"system"}), AppendEnter: boolp(false), ActionMode: strp("copy")})
	if err != nil || msg != "" || status != 200 || upd.Name != "查看磁盘（改）" || upd.Command != "df -h" {
		t.Fatalf("UpdateSnippet: %+v %q %d %v", upd, msg, status, err)
	}
	if len(upd.Tags) != 1 || upd.Tags[0] != "system" || upd.AppendEnter || upd.ActionMode != "copy" {
		t.Fatalf("updated fields: %+v", upd)
	}
	if _, msg, status, _ := s.UpdateSnippet(sn.ID, SnippetInput{Name: strp("")}); status != 400 || msg != "命令名称不能为空" {
		t.Fatalf("update empty name: %d %q", status, msg)
	}
	if _, msg, status, _ := s.UpdateSnippet(sn.ID, SnippetInput{Command: strp("")}); status != 400 || msg != "命令内容不能为空" {
		t.Fatalf("update empty command: %d %q", status, msg)
	}
	if _, msg, status, _ := s.UpdateSnippet(sn.ID, SnippetInput{Category: strp("")}); status != 200 || msg != "" {
		t.Fatalf("update empty category should reset to 通用: %d %q", status, msg)
	}
	got, _ = s.GetSnippet(sn.ID)
	if got.Category != "通用" {
		t.Fatalf("category reset = %q", got.Category)
	}
	if _, msg, status, _ := s.UpdateSnippet("snip_nope", SnippetInput{Name: strp("x")}); status != 404 || msg != "快捷命令不存在" {
		t.Fatalf("update missing: %d %q", status, msg)
	}

	// Delete.
	del, msg, status, err := s.DeleteSnippet(sn2.ID)
	if err != nil || msg != "" || status != 200 || del.ID != sn2.ID {
		t.Fatalf("DeleteSnippet: %+v %q %d %v", del, msg, status, err)
	}
	if _, msg, status, _ := s.DeleteSnippet(sn2.ID); status != 404 || msg != "快捷命令不存在" {
		t.Fatalf("second delete: %d %q", status, msg)
	}
	if list, _ := s.ListSnippets(); len(list) != 2 {
		t.Fatalf("after delete len = %d", len(list))
	}
}

/* ---------------- audit ---------------- */

func TestAuditAppendListFilterPage(t *testing.T) {
	s := openTestStore(t)
	if r := s.ListAudit(AuditQuery{}); len(r.Events) != 0 || r.Total != 0 || r.Events == nil {
		t.Fatalf("empty audit: %+v", r)
	}
	typeSeed := []struct {
		typ, msg, hostID, hostName string
		meta                       map[string]any
	}{
		{"host", "新增主机「A」（root@10.0.0.1）", "host_a", "A", map[string]any{"port": 22}},
		{"host", "编辑主机「A」", "host_a", "A", nil},
		{"test", "测试连接成功：A", "host_a", "A", map[string]any{"latencyMs": 12, "ok": true}},
		{"error", "测试连接失败：B", "host_b", "B", map[string]any{"ok": false}},
		{"connect", "已连接 B（ubuntu@10.0.0.2:22）", "host_b", "B", nil},
		{"file-upload", "上传文件 app.log 到 /tmp", "host_b", "B", map[string]any{"path": "/tmp/app.log"}},
		{"file-download", "下载文件 app.log", "host_b", "B", nil},
		{"snippet", "新建快捷命令「查看磁盘」", "", "", nil},
	}
	for _, e := range typeSeed {
		ev := s.AppendAudit(models.AuditEventInput{Type: e.typ, Message: e.msg, HostID: e.hostID, HostName: e.hostName, Meta: e.meta})
		if !strings.HasPrefix(ev.ID, "aud_") || ev.TS == "" {
			t.Fatalf("bad audit event: %+v", ev)
		}
	}
	if n := s.AuditTotal(); n != 8 {
		t.Fatalf("AuditTotal = %d", n)
	}

	all := s.ListAudit(AuditQuery{Limit: 50})
	if all.Total != 8 || len(all.Events) != 8 || all.HasMore {
		t.Fatalf("list all: %+v", all)
	}
	if all.TotalAll != 8 || all.Counts["host"] != 2 || all.Counts["connect"] != 1 || all.Counts["snippet"] != 1 {
		t.Fatalf("counts = %v totalAll=%d", all.Counts, all.TotalAll)
	}
	// Newest first (seq DESC).
	if all.Events[0].Type != "snippet" || all.Events[len(all.Events)-1].Type != "host" {
		t.Fatalf("order wrong: first=%s last=%s", all.Events[0].Type, all.Events[len(all.Events)-1].Type)
	}

	// Filter by hostId; counts/totalAll scoped to host filter.
	byHost := s.ListAudit(AuditQuery{HostID: "host_b"})
	if byHost.Total != 4 || len(byHost.Events) != 4 || byHost.Counts["host"] != 0 || byHost.Counts["error"] != 1 || byHost.TotalAll != 4 {
		t.Fatalf("host filter: %+v", byHost)
	}
	if allHosts := s.ListAudit(AuditQuery{HostID: "all"}); allHosts.Total != 8 {
		t.Fatalf("hostId=all should not filter: total=%d", allHosts.Total)
	}

	// Type filter (single + comma list + case-insensitive).
	if r := s.ListAudit(AuditQuery{Type: "host"}); r.Total != 2 {
		t.Fatalf("type filter: %d", r.Total)
	}
	if r := s.ListAudit(AuditQuery{Type: "connect,error"}); r.Total != 2 || r.Counts["connect"] != 1 || r.Counts["error"] != 1 {
		t.Fatalf("multi-type filter: %+v", r)
	}
	if r := s.ListAudit(AuditQuery{Type: "udp"}); r.Total != 0 || r.Events == nil {
		t.Fatalf("no-match type: %+v", r)
	}

	// Keyword search across message/hostName/type/meta.
	if r := s.ListAudit(AuditQuery{Q: "latencyms"}); r.Total != 1 || r.Events[0].Type != "test" {
		t.Fatalf("q meta search: %+v", r)
	}
	if r := s.ListAudit(AuditQuery{Q: "10.0.0.2"}); r.Total != 1 || r.Events[0].Type != "connect" {
		t.Fatalf("q message search: %+v", r)
	}
	if r := s.ListAudit(AuditQuery{Q: "app.LOG"}); r.Total != 2 {
		t.Fatalf("q case-insensitive message/meta search: %d", r.Total)
	}
	if r := s.ListAudit(AuditQuery{Q: "file-upload"}); r.Total != 1 {
		t.Fatalf("q type search: %d", r.Total)
	}

	// Pagination.
	p1 := s.ListAudit(AuditQuery{Limit: 3, Offset: 0})
	p2 := s.ListAudit(AuditQuery{Limit: 3, Offset: 3})
	p3 := s.ListAudit(AuditQuery{Limit: 3, Offset: 6})
	if len(p1.Events) != 3 || !p1.HasMore || len(p2.Events) != 3 || !p2.HasMore || len(p3.Events) != 2 || p3.HasMore {
		t.Fatalf("pagination: p1=%d/%v p2=%d/%v p3=%d/%v", len(p1.Events), p1.HasMore, len(p2.Events), p2.HasMore, len(p3.Events), p3.HasMore)
	}
	if p1.Events[0].ID == p2.Events[0].ID || p2.Events[0].ID == p3.Events[0].ID {
		t.Fatalf("pages overlap")
	}
	if over := s.ListAudit(AuditQuery{Limit: 3, Offset: 100}); len(over.Events) != 0 || over.HasMore || over.Events == nil {
		t.Fatalf("offset past end: %+v", over)
	}
	// Limit clamping: 0/negative -> 50, >200 -> 200.
	if r := s.ListAudit(AuditQuery{Limit: -5}); r.Limit != 50 {
		t.Fatalf("limit default = %d", r.Limit)
	}
	if r := s.ListAudit(AuditQuery{Limit: 9999}); r.Limit != 200 {
		t.Fatalf("limit clamp = %d", r.Limit)
	}
	// Combined filters.
	if r := s.ListAudit(AuditQuery{HostID: "host_b", Type: "error,file-upload", Q: "失败"}); r.Total != 1 || r.Events[0].Type != "error" {
		t.Fatalf("combined filter: %+v", r)
	}

	// RecentAudit newest-first, limited.
	recent := s.RecentAudit(3)
	if len(recent) != 3 || recent[0].Type != "snippet" || recent[2].Type != "file-upload" {
		t.Fatalf("RecentAudit: %+v", recent)
	}
	if r := s.RecentAudit(0); len(r) != 0 || r == nil {
		t.Fatalf("RecentAudit(0): %#v", r)
	}

	// Clear by host, then all.
	if n := s.ClearAudit("host_a"); n != 3 || s.AuditTotal() != 5 {
		t.Fatalf("ClearAudit(host_a) = %d, total=%d", n, s.AuditTotal())
	}
	if n := s.ClearAudit(""); n != 5 || s.AuditTotal() != 0 {
		t.Fatalf("ClearAudit(all) = %d, total=%d", n, s.AuditTotal())
	}
	if r := s.ListAudit(AuditQuery{}); r.Total != 0 || r.Counts == nil {
		t.Fatalf("after clear: %+v", r)
	}
}

func TestAuditSanitizeAndTrim(t *testing.T) {
	s := openTestStore(t)
	// Type lowercased & truncated, message truncated, hostName truncated, meta capped.
	longMsg := strings.Repeat("消", 700)
	longHost := strings.Repeat("主", 150)
	ev := s.AppendAudit(models.AuditEventInput{
		Type:     "  TEST  ",
		Message:  longMsg,
		HostID:   " host_x ",
		HostName: longHost,
		Meta:     map[string]any{"big": strings.Repeat("x", 5000)},
		TS:       float64(1700000000000),
	})
	if ev.Type != "test" {
		t.Fatalf("type = %q", ev.Type)
	}
	if n := len([]rune(ev.Message)); n != 600 {
		t.Fatalf("message runes = %d, want 600", n)
	}
	if n := len([]rune(ev.HostName)); n != 120 {
		t.Fatalf("hostName runes = %d, want 120", n)
	}
	if ev.HostID != "host_x" {
		t.Fatalf("hostId not trimmed: %q", ev.HostID)
	}
	if ev.TS != "2023-11-14T22:13:20.000Z" {
		t.Fatalf("numeric ts = %q", ev.TS)
	}
	if ev.Meta["summary"] != "meta 过大已省略" {
		t.Fatalf("oversize meta not replaced: %v", ev.Meta)
	}
	// Default values for empty fields.
	d := s.AppendAudit(models.AuditEventInput{Message: "   ", Type: ""})
	if d.Type != "system" || d.Message != "（无描述）" {
		t.Fatalf("defaults: %+v", d)
	}
	// String TS is kept as-is.
	str := s.AppendAudit(models.AuditEventInput{Type: "system", Message: "m", TS: "2024-01-02T03:04:05.000Z"})
	if str.TS != "2024-01-02T03:04:05.000Z" {
		t.Fatalf("string ts = %q", str.TS)
	}

	// Trim to MaxAuditEvents (2000).
	s.ClearAudit("")
	const max = MaxAuditEvents
	for i := 0; i < max+150; i++ {
		s.AppendAudit(models.AuditEventInput{Type: "system", Message: fmt.Sprintf("evt-%d", i)})
	}
	total := s.AuditTotal()
	if total != max {
		t.Fatalf("audit total after overflow = %d, want %d", total, max)
	}
	// Newest kept, oldest dropped.
	recent := s.RecentAudit(1)
	if len(recent) != 1 || recent[0].Message != fmt.Sprintf("evt-%d", max+149) {
		t.Fatalf("newest after trim: %+v", recent)
	}
	foundOld := false
	for _, e := range s.RecentAudit(max) {
		if e.Message == "evt-0" || e.Message == "evt-149" {
			foundOld = true
		}
	}
	if foundOld {
		t.Fatalf("oldest events should have been trimmed")
	}
}

/* ---------------- sessions ---------------- */

func TestSessionUpsertListLog(t *testing.T) {
	s := openTestStore(t)
	if list, err := s.ListSessions(10); err != nil || len(list) != 0 || list == nil {
		t.Fatalf("empty sessions: %#v %v", list, err)
	}
	// Insert two sessions with different start times.
	if err := s.UpsertSession(models.SessionSummary{
		ID: "sess_1", HostID: "host_a", HostName: "A", Host: "10.0.0.1", Port: 22, Username: "ubuntu",
		Title: "A", StartedAt: "2026-01-01T00:00:00.000Z", Status: "connecting", ClientIP: "127.0.0.1",
	}); err != nil {
		t.Fatal(err)
	}
	if err := s.UpsertSession(models.SessionSummary{
		ID: "sess_2", HostID: "host_b", HostName: "B", Host: "10.0.0.2", Port: 2222, Username: "root",
		Title: "B", StartedAt: "2026-01-02T00:00:00.000Z", Status: "connected",
	}); err != nil {
		t.Fatal(err)
	}
	// Merge update: only non-zero fields overwrite, zero fields keep old value.
	if err := s.UpsertSession(models.SessionSummary{
		ID: "sess_1", Status: "closed", EndedAt: "2026-01-01T00:05:00.000Z",
		BytesIn: 123, BytesOut: 456, CloseReason: "正常断开", HasLog: true,
	}); err != nil {
		t.Fatal(err)
	}
	got, err := s.GetSession("sess_1")
	if err != nil || got == nil {
		t.Fatalf("GetSession: %v %v", got, err)
	}
	if got.Status != "closed" || got.EndedAt == "" || got.BytesIn != 123 || got.BytesOut != 456 || got.CloseReason != "正常断开" || !got.HasLog {
		t.Fatalf("merged session: %+v", got)
	}
	if got.HostName != "A" || got.Host != "10.0.0.1" || got.Username != "ubuntu" || got.ClientIP != "127.0.0.1" || got.Title != "A" {
		t.Fatalf("merge lost original fields: %+v", got)
	}
	// Re-upsert with BytesIn 0 must not reset existing counter.
	_ = s.UpsertSession(models.SessionSummary{ID: "sess_1", Status: "closed", HasLog: true})
	got, _ = s.GetSession("sess_1")
	if got.BytesIn != 123 {
		t.Fatalf("zero merge overwrote bytesIn: %d", got.BytesIn)
	}

	// List ordering: started_at DESC, limit respected.
	list, _ := s.ListSessions(10)
	if len(list) != 2 || list[0].ID != "sess_2" || list[1].ID != "sess_1" {
		t.Fatalf("ListSessions order: %+v", list)
	}
	lim, _ := s.ListSessions(1)
	if len(lim) != 1 || lim[0].ID != "sess_2" {
		t.Fatalf("ListSessions limit: %+v", lim)
	}
	if def, _ := s.ListSessions(0); len(def) != 2 {
		t.Fatalf("ListSessions(0) default: %d", len(def))
	}
	if miss, err := s.GetSession("sess_nope"); err != nil || miss != nil {
		t.Fatalf("missing session: %+v %v", miss, err)
	}

	// Output log save/read/flags.
	if out, trunc := s.ReadSessionOutput("sess_1"); out != "" || trunc {
		t.Fatalf("empty output: %q %v", out, trunc)
	}
	s.SaveSessionOutput("sess_1", "hello 世界\n$ ls\r\n", false)
	out, trunc := s.ReadSessionOutput("sess_1")
	if out != "hello 世界\n$ ls\r\n" || trunc {
		t.Fatalf("ReadSessionOutput: %q %v", out, trunc)
	}
	got, _ = s.GetSession("sess_1")
	if !got.HasLog || got.LogTruncated {
		t.Fatalf("hasLog flags: %+v", got)
	}
	s.SaveSessionOutput("sess_1", "truncated-content", true)
	out, trunc = s.ReadSessionOutput("sess_1")
	if out != "truncated-content" || !trunc {
		t.Fatalf("truncated output: %q %v", out, trunc)
	}
	got, _ = s.GetSession("sess_1")
	if !got.LogTruncated {
		t.Fatalf("logTruncated flag not set")
	}
	s.DeleteSessionOutput("sess_1")
	if out, trunc := s.ReadSessionOutput("sess_1"); out != "" || trunc {
		t.Fatalf("output not deleted: %q %v", out, trunc)
	}

	// Delete removes both summary and log.
	s.SaveSessionOutput("sess_1", "again", false)
	removed, err := s.DeleteSession("sess_1")
	if err != nil || !removed {
		t.Fatalf("DeleteSession: %v %v", removed, err)
	}
	if got, _ := s.GetSession("sess_1"); got != nil {
		t.Fatalf("session still exists after delete")
	}
	if out, _ := s.ReadSessionOutput("sess_1"); out != "" {
		t.Fatalf("log still exists after delete: %q", out)
	}
	if removed, _ := s.DeleteSession("sess_1"); removed {
		t.Fatalf("second delete should report false")
	}
}

/* ---------------- settings / meta / kv ---------------- */

func TestSettings(t *testing.T) {
	s := openTestStore(t)
	t.Setenv("SESSION_RECORDING", "")
	os.Unsetenv("SESSION_RECORDING")
	def := s.GetSettings()
	if def["recordingEnabled"] != true {
		t.Fatalf("default settings: %+v", def)
	}
	upd := s.UpdateSettings(map[string]any{"recordingEnabled": false, "theme": "dark", "n": float64(3)})
	if upd["recordingEnabled"] != false || upd["theme"] != "dark" {
		t.Fatalf("UpdateSettings: %+v", upd)
	}
	got := s.GetSettings()
	if got["recordingEnabled"] != false || got["theme"] != "dark" || got["n"] != float64(3) {
		t.Fatalf("GetSettings after update: %+v", got)
	}
	// Partial update keeps previous keys.
	upd2 := s.UpdateSettings(map[string]any{"theme": "light"})
	if upd2["theme"] != "light" || upd2["recordingEnabled"] != false {
		t.Fatalf("partial UpdateSettings: %+v", upd2)
	}
	// SESSION_RECORDING=false changes the default before any stored value exists.
	t.Setenv("SESSION_RECORDING", "false")
	s2 := openTestStore(t)
	if s2.GetSettings()["recordingEnabled"] != false {
		t.Fatalf("SESSION_RECORDING=false default not honored")
	}
}

func TestMetaAndKV(t *testing.T) {
	s := openTestStore(t)
	if v, err := s.GetMeta("missing"); err != nil || v != "" {
		t.Fatalf("GetMeta missing: %q %v", v, err)
	}
	if err := s.SetMeta("k1", "v1"); err != nil {
		t.Fatal(err)
	}
	if err := s.SetMeta("k1", "v2"); err != nil {
		t.Fatal(err)
	}
	if v, _ := s.GetMeta("k1"); v != "v2" {
		t.Fatalf("SetMeta upsert = %q", v)
	}
	type doc struct {
		Name string   `json:"name"`
		Tags []string `json:"tags"`
	}
	if err := s.SetKV("doc.json", doc{Name: "星云", Tags: []string{"a", "b"}}); err != nil {
		t.Fatal(err)
	}
	var out doc
	if err := s.GetKV("doc.json", &out); err != nil || out.Name != "星云" || len(out.Tags) != 2 {
		t.Fatalf("GetKV: %+v %v", out, err)
	}
	var missing doc
	if err := s.GetKV("missing.json", &missing); err != nil || missing.Name != "" {
		t.Fatalf("GetKV missing: %+v %v", missing, err)
	}
	// Overwrite.
	_ = s.SetKV("doc.json", doc{Name: "updated"})
	var out2 doc
	_ = s.GetKV("doc.json", &out2)
	if out2.Name != "updated" || len(out2.Tags) != 0 {
		t.Fatalf("GetKV overwrite: %+v", out2)
	}
	// On-disk: stored inside SQLite kv table, not as a JSON file.
	var raw string
	if err := s.DB.QueryRow(`SELECT value FROM kv WHERE key=?`, "doc.json").Scan(&raw); err != nil || !strings.Contains(raw, "updated") {
		t.Fatalf("kv row: %q %v", raw, err)
	}
	if _, err := os.Stat(filepath.Join(filepath.Dir(s.Path), "doc.json")); !os.IsNotExist(err) {
		t.Fatalf("kv doc should not create a file on disk")
	}
}

func TestNewIDUniqueness(t *testing.T) {
	seen := map[string]bool{}
	for i := 0; i < 200; i++ {
		id := NewID("host")
		if len(id) != len("host_")+16 || !strings.HasPrefix(id, "host_") {
			t.Fatalf("bad id: %q", id)
		}
		if seen[id] {
			t.Fatalf("duplicate id: %q", id)
		}
		seen[id] = true
	}
}

// Ensure the sql package is used (for Scan helpers) even if tests are trimmed.
var _ = sql.ErrNoRows
