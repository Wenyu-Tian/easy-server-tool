package wenyubots

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/nebula-console/nebula/internal/models"
	"github.com/nebula-console/nebula/internal/plugins/builtin"
	"github.com/nebula-console/nebula/internal/store"
)

type w01TestEnv struct {
	t      *testing.T
	app    *App
	store  *store.Store
	dbh    *w01TestDB
	ts     *httptest.Server
	deps   *w01FakeDeps
	audits []w01Audit
	client *http.Client
}

type w01Audit struct {
	Typ, Message, HostID, HostName string
	Meta                           map[string]any
}

type w01FakeDeps struct {
	mu    sync.Mutex
	hosts map[string]*models.HostRecord
}

func (f *w01FakeDeps) hostCreds(id string) (any, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	rec, ok := f.hosts[id]
	if !ok {
		return nil, errorString("主机不存在")
	}
	cp := *rec
	return &cp, nil
}

type errorString string

func (e errorString) Error() string { return string(e) }

func newW01TestEnv(t *testing.T) *w01TestEnv {
	t.Helper()
	t.Setenv("CONSOLE_ENCRYPTION_KEY", "00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff")
	dir := t.TempDir()
	st, err := store.Open(dir)
	if err != nil {
		t.Fatalf("store.Open: %v", err)
	}
	fd := &w01FakeDeps{hosts: map[string]*models.HostRecord{}}
	dbh := &w01TestDB{st: st}
	env := &w01TestEnv{t: t, store: st, dbh: dbh, deps: fd}
	deps := builtin.Deps{
		HostCreds: fd.hostCreds,
		Audit: func(typ, message, hostID, hostName string, meta map[string]any) {
			env.audits = append(env.audits, w01Audit{Typ: typ, Message: message, HostID: hostID, HostName: hostName, Meta: meta})
		},
		DataDir: dir,
		Version: "test-w01",
		DB:      dbh,
		BaseURL: "http://127.0.0.1:0",
	}
	app := NewApp(deps)
	env.app = app
	if err := app.Start(context.Background()); err != nil {
		_ = st.Close()
		t.Fatalf("app.Start: %v", err)
	}
	ts := httptest.NewServer(app)
	env.ts = ts
	env.client = ts.Client()
	t.Cleanup(func() {
		ts.Close()
		_ = app.Stop(context.Background())
		_ = st.Close()
	})
	return env
}

func (e *w01TestEnv) do(method, path string, body any) (int, map[string]any, http.Header) {
	e.t.Helper()
	var rd io.Reader
	if body != nil {
		switch v := body.(type) {
		case string:
			rd = strings.NewReader(v)
		default:
			raw, err := json.Marshal(v)
			if err != nil {
				e.t.Fatalf("marshal body: %v", err)
			}
			rd = bytes.NewReader(raw)
		}
	}
	req, err := http.NewRequest(method, e.ts.URL+path, rd)
	if err != nil {
		e.t.Fatalf("new request: %v", err)
	}
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	resp, err := e.client.Do(req)
	if err != nil {
		e.t.Fatalf("%s %s: %v", method, path, err)
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(resp.Body)
	out := map[string]any{}
	if len(bytes.TrimSpace(raw)) > 0 {
		_ = json.Unmarshal(raw, &out)
	}
	return resp.StatusCode, out, resp.Header
}

func w01Str(m map[string]any, k string) string {
	v, _ := m[k].(string)
	return v
}

func w01Obj(m map[string]any, k string) map[string]any {
	v, _ := m[k].(map[string]any)
	return v
}

func w01Arr(m map[string]any, k string) []any {
	v, _ := m[k].([]any)
	return v
}

func (e *w01TestEnv) createBot(name string) map[string]any {
	e.t.Helper()
	status, body, _ := e.do("POST", "/bots", map[string]any{"name": name})
	if status != http.StatusCreated {
		e.t.Fatalf("create bot %q status=%d body=%v", name, status, body)
	}
	return w01Obj(body, "bot")
}

func (e *w01TestEnv) homeChatID(bot map[string]any) string {
	e.t.Helper()
	chats := w01Arr(bot, "chats")
	if len(chats) == 0 {
		e.t.Fatalf("bot has no chats")
	}
	c := chats[0].(map[string]any)
	return w01Str(c, "id")
}

func TestW01CoreRootAndHealth(t *testing.T) {
	e := newW01TestEnv(t)
	status, body, _ := e.do("GET", "/", nil)
	if status != 200 || w01Str(body, "plugin") != PluginID || w01Str(body, "version") != PluginVersion {
		t.Fatalf("GET / = %d %v", status, body)
	}
	if eps := w01Arr(body, "endpoints"); len(eps) == 0 {
		t.Fatalf("GET / endpoints empty")
	}
	status, body, _ = e.do("GET", "/health", nil)
	if status != 200 || body["ok"] != true {
		t.Fatalf("GET /health = %d %v", status, body)
	}
	if got := body["schemaVersion"]; got != float64(wySchemaVersion) {
		t.Fatalf("health schemaVersion = %v, want %d", got, wySchemaVersion)
	}
	status, body, _ = e.do("GET", "/does-not-exist", nil)
	if status != 404 || w01Str(body, "error") == "" {
		t.Fatalf("404 = %d %v", status, body)
	}
}

func TestW01CoreBotsCRUD(t *testing.T) {
	e := newW01TestEnv(t)

	// Create with defaults.
	bot := e.createBot("简单bot")
	if bot["name"] != "简单bot" || bot["agent"] != "claude" || bot["avatar"] != "mascot:A1" || bot["color"] != "#22d3ee" {
		t.Fatalf("bot defaults wrong: %v", bot)
	}
	if bot["status"] != "idle" || bot["paused"] != false {
		t.Fatalf("bot initial status wrong: %v", bot)
	}
	botID := w01Str(bot, "id")
	chats := w01Arr(bot, "chats")
	if len(chats) != 1 {
		t.Fatalf("expected home chat, got %d chats", len(chats))
	}
	home := chats[0].(map[string]any)
	if home["title"] != "主聊天" || home["home"] != true {
		t.Fatalf("home chat wrong: %v", home)
	}

	// Validation errors.
	if st, body, _ := e.do("POST", "/bots", map[string]any{"name": ""}); st != 400 || w01Str(body, "error") == "" {
		t.Fatalf("empty name status=%d body=%v", st, body)
	}
	if st, _, _ := e.do("POST", "/bots", map[string]any{"name": "简单bot"}); st != 409 {
		t.Fatalf("duplicate bot status=%d, want 409", st)
	}
	if st, _, _ := e.do("POST", "/bots", map[string]any{"name": "bad-agent", "agent": "vim"}); st != 400 {
		t.Fatalf("bad agent status=%d, want 400", st)
	}
	if st, _, _ := e.do("POST", "/bots", map[string]any{"name": "huge", "soulMd": strings.Repeat("a", 64*1024+1)}); st != 400 {
		t.Fatalf("huge soulMd status=%d, want 400", st)
	}

	// List.
	st, body, _ := e.do("GET", "/bots", nil)
	if st != 200 || len(w01Arr(body, "bots")) != 1 {
		t.Fatalf("GET /bots = %d %v", st, body)
	}

	// Get single.
	st, body, _ = e.do("GET", "/bots/"+botID, nil)
	if st != 200 || w01Str(w01Obj(body, "bot"), "id") != botID {
		t.Fatalf("GET /bots/{id} = %d %v", st, body)
	}
	if st, _, _ := e.do("GET", "/bots/bot_missing", nil); st != 404 {
		t.Fatalf("GET missing bot status=%d", st)
	}

	// PATCH fields.
	st, body, _ = e.do("PATCH", "/bots/"+botID, map[string]any{
		"model": "claude-sonnet", "specialty": "设计", "reasoningEffort": "high", "color": "#ff00aa", "sortOrder": 3,
	})
	if st != 200 {
		t.Fatalf("PATCH bot status=%d body=%v", st, body)
	}
	patched := w01Obj(body, "bot")
	if patched["model"] != "claude-sonnet" || patched["specialty"] != "设计" || patched["color"] != "#ff00aa" {
		t.Fatalf("PATCH bot not applied: %v", patched)
	}
	if st, _, _ := e.do("PATCH", "/bots/"+botID, map[string]any{"name": "简单bot"}); st != 200 {
		t.Fatalf("PATCH same name status=%d", st)
	}
	e.createBot("另一个bot")
	if st, _, _ := e.do("PATCH", "/bots/"+botID, map[string]any{"name": "另一个bot"}); st != 409 {
		t.Fatalf("PATCH duplicate name status=%d, want 409", st)
	}

	// Pause / resume.
	st, body, _ = e.do("POST", "/bots/"+botID+"/pause", nil)
	if st != 200 || w01Obj(body, "bot")["paused"] != true || w01Obj(body, "bot")["status"] != "paused" {
		t.Fatalf("pause = %d %v", st, body)
	}
	st, body, _ = e.do("POST", "/bots/"+botID+"/resume", nil)
	if st != 200 || w01Obj(body, "bot")["paused"] != false {
		t.Fatalf("resume = %d %v", st, body)
	}

	// Archive (DELETE) hides from list and GET.
	st, body, _ = e.do("DELETE", "/bots/"+botID, nil)
	if st != 200 || body["ok"] != true {
		t.Fatalf("DELETE bot = %d %v", st, body)
	}
	if st, _, _ := e.do("GET", "/bots/"+botID, nil); st != 404 {
		t.Fatalf("GET archived bot status=%d, want 404", st)
	}
	st, body, _ = e.do("GET", "/bots", nil)
	if len(w01Arr(body, "bots")) != 1 {
		t.Fatalf("archived bot still listed: %v", body)
	}

	// Audit recorded CRUD.
	foundAudit := false
	for _, a := range e.audits {
		if a.Typ == "plugin" && strings.HasPrefix(a.Message, "Bots:") {
			foundAudit = true
		}
	}
	if !foundAudit {
		t.Fatalf("expected plugin audit events, got %+v", e.audits)
	}
}

func TestW01CoreChatsMessagesIdempotencySearch(t *testing.T) {
	e := newW01TestEnv(t)
	bot := e.createBot("简单bot")
	botID := w01Str(bot, "id")
	homeID := e.homeChatID(bot)

	// Home chat cannot be deleted.
	if st, _, _ := e.do("DELETE", "/chats/"+homeID, nil); st != 409 {
		t.Fatalf("delete home chat status=%d, want 409", st)
	}

	// Create second chat with default title.
	st, body, _ := e.do("POST", "/bots/"+botID+"/chats", map[string]any{})
	if st != 201 {
		t.Fatalf("create chat status=%d body=%v", st, body)
	}
	chat := w01Obj(body, "chat")
	if chat["title"] != "新聊天" || chat["home"] != false {
		t.Fatalf("new chat = %v", chat)
	}
	chatID := w01Str(chat, "id")

	// List chats.
	st, body, _ = e.do("GET", "/bots/"+botID+"/chats", nil)
	if st != 200 || len(w01Arr(body, "chats")) != 2 {
		t.Fatalf("list chats = %d %v", st, body)
	}
	// Rename chat.
	st, body, _ = e.do("PATCH", "/chats/"+chatID, map[string]any{"title": "在么"})
	if st != 200 || w01Obj(body, "chat")["title"] != "在么" {
		t.Fatalf("patch chat = %d %v", st, body)
	}
	// GET /chats/{id} returns {chat, bot}.
	st, body, _ = e.do("GET", "/chats/"+chatID, nil)
	if st != 200 || w01Str(w01Obj(body, "bot"), "id") != botID {
		t.Fatalf("get chat = %d %v", st, body)
	}

	// Send message in chat-only mode (does not invoke auto-run).
	st, body, _ = e.do("POST", "/chats/"+chatID+"/messages", map[string]any{
		"text": "部署 terminal-console 服务", "clientMsgId": "cm-1", "mode": "chat",
	})
	if st != 201 {
		t.Fatalf("send message status=%d body=%v", st, body)
	}
	msg := w01Obj(body, "message")
	if w01Str(msg, "text") != "部署 terminal-console 服务" || msg["role"] != "user" || msg["clientMsgId"] != "cm-1" {
		t.Fatalf("message = %v", msg)
	}
	if _, hasRun := body["run"]; hasRun {
		t.Fatalf("mode=chat should not start a run: %v", body)
	}

	// Duplicate clientMsgId returns 200 with duplicate:true and same message.
	st, body, _ = e.do("POST", "/chats/"+chatID+"/messages", map[string]any{
		"text": "部署 terminal-console 服务", "clientMsgId": "cm-1", "mode": "chat",
	})
	if st != 200 || body["duplicate"] != true || w01Str(w01Obj(body, "message"), "id") != w01Str(msg, "id") {
		t.Fatalf("duplicate message = %d %v", st, body)
	}
	if n, _ := wyScalarInt(context.Background(), e.store.DB, `SELECT COUNT(*) FROM wy_messages WHERE chat_id=?`, []any{chatID}); n != 1 {
		t.Fatalf("duplicate inserted %d rows", n)
	}

	// autoRun:false also skips auto-run.
	st, body, _ = e.do("POST", "/chats/"+chatID+"/messages", map[string]any{"text": "第二条消息", "autoRun": false})
	if st != 201 {
		t.Fatalf("send autoRun=false status=%d body=%v", st, body)
	}

	// Message validation.
	if st, _, _ := e.do("POST", "/chats/"+chatID+"/messages", map[string]any{"text": "  "}); st != 400 {
		t.Fatalf("blank text status=%d, want 400", st)
	}
	if st, _, _ := e.do("POST", "/chats/"+chatID+"/messages", map[string]any{"text": strings.Repeat("x", 32001)}); st != 400 {
		t.Fatalf("too long text status=%d, want 400", st)
	}
	// Oversized body -> 413.
	if st, _, _ := e.do("POST", "/chats/"+chatID+"/messages", "{\"text\":\""+strings.Repeat("a", maxJSONBodyBytes+10)+"\"}"); st != 413 {
		t.Fatalf("oversized body status=%d, want 413", st)
	}
	if st, _, _ := e.do("POST", "/chats/chat_missing/messages", map[string]any{"text": "hi"}); st != 404 {
		t.Fatalf("missing chat status=%d, want 404", st)
	}

	// Insert a bot message directly to exercise unread + pagination.
	now := nowISO()
	if _, err := e.store.DB.Exec(`INSERT INTO wy_messages(id, chat_id, role, body, created_at) VALUES(?,?,?,?,?)`, newID("msg"), chatID, "bot", "已收到，开始处理", now); err != nil {
		t.Fatalf("insert bot msg: %v", err)
	}

	// Pagination ascending + hasMore.
	st, body, _ = e.do("GET", "/chats/"+chatID+"/messages?limit=2", nil)
	if st != 200 {
		t.Fatalf("list messages status=%d", st)
	}
	msgs := w01Arr(body, "messages")
	if len(msgs) != 2 || body["hasMore"] != true {
		t.Fatalf("messages page = %d hasMore=%v", len(msgs), body["hasMore"])
	}
	first := msgs[0].(map[string]any)
	second := msgs[1].(map[string]any)
	if first["seq"].(float64) >= second["seq"].(float64) {
		t.Fatalf("messages not ascending: %v %v", first["seq"], second["seq"])
	}
	before := int(first["seq"].(float64))
	st, body, _ = e.do("GET", "/chats/"+chatID+"/messages?before="+itoa64(int64(before)), nil)
	if st != 200 || len(w01Arr(body, "messages")) != 1 || body["hasMore"] != false {
		t.Fatalf("before page = %d %v", st, body)
	}
	if older := w01Arr(body, "messages")[0].(map[string]any); w01Str(older, "text") != "部署 terminal-console 服务" {
		t.Fatalf("older message = %v", older)
	}
	// GET single message.
	st, body, _ = e.do("GET", "/messages/"+w01Str(second, "id"), nil)
	if st != 200 || w01Str(w01Obj(body, "message"), "id") != w01Str(second, "id") {
		t.Fatalf("get message = %d %v", st, body)
	}

	// Unread count in sidebar (bot message after last_read_seq) and mark read.
	st, body, _ = e.do("GET", "/sidebar", nil)
	if st != 200 {
		t.Fatalf("sidebar = %d", st)
	}
	var unreadBefore int
	for _, bany := range w01Arr(body, "bots") {
		b := bany.(map[string]any)
		for _, cany := range w01Arr(b, "chats") {
			c := cany.(map[string]any)
			if w01Str(c, "id") == chatID {
				unreadBefore = int(c["unreadCount"].(float64))
			}
		}
	}
	if unreadBefore != 1 {
		t.Fatalf("unreadCount = %d, want 1", unreadBefore)
	}
	st, body, _ = e.do("POST", "/chats/"+chatID+"/read", map[string]any{})
	if st != 200 {
		t.Fatalf("read chat = %d %v", st, body)
	}
	if unread := w01Obj(body, "chat")["unreadCount"]; unread != float64(0) {
		t.Fatalf("unreadCount after read = %v", unread)
	}

	// Search: >=3-char query uses FTS5, 2-char uses LIKE.
	st, body, _ = e.do("GET", "/search?q=terminal-console", nil)
	if st != 200 {
		t.Fatalf("search fts = %d %v", st, body)
	}
	ftsMsgs := w01Arr(body, "messages")
	if len(ftsMsgs) != 1 {
		t.Fatalf("search fts messages = %d, want 1 (%v)", len(ftsMsgs), ftsMsgs)
	}
	if m := ftsMsgs[0].(map[string]any); w01Str(m, "chatId") != chatID || w01Str(m, "body") == "" {
		t.Fatalf("search message shape = %v", m)
	}
	st, body, _ = e.do("GET", "/search?q=部署", nil)
	if st != 200 || len(w01Arr(body, "messages")) != 1 {
		t.Fatalf("search like = %d %v", st, body)
	}
	// Search bots/projects.
	st, body, _ = e.do("GET", "/search?q=简单", nil)
	if st != 200 || len(w01Arr(body, "bots")) != 1 {
		t.Fatalf("search bot = %d %v", st, body)
	}
	// Special characters must not break LIKE escaping.
	for _, q := range []string{"%", "_", "\"", "100%_"} {
		st, body, _ = e.do("GET", "/search?q="+strings.ReplaceAll(q, "\"", "%22"), nil)
		if st != 200 {
			t.Fatalf("search special %q = %d %v", q, st, body)
		}
	}
	// Empty query returns empty groups, not null.
	st, body, _ = e.do("GET", "/search?q=", nil)
	if st != 200 || w01Arr(body, "messages") == nil {
		t.Fatalf("empty search = %d %v", st, body)
	}

	// Archive non-home chat.
	st, body, _ = e.do("DELETE", "/chats/"+chatID, nil)
	if st != 200 || body["ok"] != true {
		t.Fatalf("delete chat = %d %v", st, body)
	}
	if st, _, _ := e.do("GET", "/chats/"+chatID, nil); st != 404 {
		t.Fatalf("get archived chat status=%d, want 404", st)
	}
	// Messages of an archived chat are still readable? Chat lookup 404s first.
}

func TestW01CoreSidebarETag(t *testing.T) {
	e := newW01TestEnv(t)
	bot := e.createBot("简单bot")
	botID := w01Str(bot, "id")

	st, body, hdr := e.do("GET", "/sidebar", nil)
	if st != 200 {
		t.Fatalf("sidebar status=%d", st)
	}
	etag := hdr.Get("ETag")
	if !strings.HasPrefix(etag, `W/"`) {
		t.Fatalf("ETag = %q, want weak W/ form", etag)
	}
	if w01Str(body, "serverTime") == "" || w01Obj(body, "counts") == nil {
		t.Fatalf("sidebar missing fields: %v", body)
	}
	bots := w01Arr(body, "bots")
	if len(bots) != 1 {
		t.Fatalf("sidebar bots = %d", len(bots))
	}
	node := bots[0].(map[string]any)
	if node["id"] != botID || node["status"] != "idle" || len(w01Arr(node, "chats")) != 1 {
		t.Fatalf("sidebar bot node = %v", node)
	}

	// Conditional GET with the same ETag returns 304 with empty body.
	req, _ := http.NewRequest("GET", e.ts.URL+"/sidebar", nil)
	req.Header.Set("If-None-Match", etag)
	resp, err := e.client.Do(req)
	if err != nil {
		t.Fatalf("conditional GET: %v", err)
	}
	raw, _ := io.ReadAll(resp.Body)
	resp.Body.Close()
	if resp.StatusCode != http.StatusNotModified || len(raw) != 0 {
		t.Fatalf("conditional GET status=%d bodyLen=%d, want 304 empty", resp.StatusCode, len(raw))
	}

	// Any write (event) changes seq and invalidates the ETag.
	if st, _, _ := e.do("PATCH", "/bots/"+botID, map[string]any{"specialty": "测试"}); st != 200 {
		t.Fatalf("patch bot failed")
	}
	st, body, hdr2 := e.do("GET", "/sidebar", nil)
	if st != 200 {
		t.Fatalf("sidebar after write status=%d", st)
	}
	if hdr2.Get("ETag") == etag {
		t.Fatalf("ETag did not change after write (%q)", etag)
	}
	if int(body["seq"].(float64)) <= 0 {
		t.Fatalf("sidebar seq = %v, want > 0", body["seq"])
	}

	// lite=1 strips chat/workspace details but keeps counts and bots.
	st, body, _ = e.do("GET", "/sidebar?lite=1", nil)
	if st != 200 {
		t.Fatalf("lite sidebar status=%d", st)
	}
	lb := w01Arr(body, "bots")[0].(map[string]any)
	if _, hasChats := lb["chats"]; hasChats {
		t.Fatalf("lite sidebar should not include chats: %v", lb)
	}
	if w01Str(lb, "id") != botID || w01Str(lb, "status") != "idle" {
		t.Fatalf("lite bot = %v", lb)
	}
}

func TestW01CoreProjectsWorkspacesDeleteFailed(t *testing.T) {
	e := newW01TestEnv(t)
	bot := e.createBot("简单bot")
	botID := w01Str(bot, "id")

	// Create project (abbr derived from name).
	st, body, _ := e.do("POST", "/projects", map[string]any{"name": "terminal-console"})
	if st != 201 {
		t.Fatalf("create project status=%d body=%v", st, body)
	}
	proj := w01Obj(body, "project")
	if proj["abbr"] != "TC" || proj["color"] != "#22d3ee" {
		t.Fatalf("project defaults = %v", proj)
	}
	projID := w01Str(proj, "id")
	if st, _, _ := e.do("POST", "/projects", map[string]any{"name": "terminal-console"}); st != 409 {
		t.Fatalf("duplicate project status=%d, want 409", st)
	}
	// PATCH project.
	st, body, _ = e.do("PATCH", "/projects/"+projID, map[string]any{"abbr": "TCX", "description": "主项目"})
	if st != 200 || w01Obj(body, "project")["abbr"] != "TCX" {
		t.Fatalf("patch project = %d %v", st, body)
	}
	// List.
	st, body, _ = e.do("GET", "/projects", nil)
	if st != 200 || len(w01Arr(body, "projects")) != 1 {
		t.Fatalf("list projects = %d %v", st, body)
	}

	// Workspace validation: missing project, relative path.
	if st, _, _ := e.do("POST", "/workspaces", map[string]any{"projectId": "prj_missing", "path": "/tmp/x"}); st != 404 {
		t.Fatalf("missing project status=%d, want 404", st)
	}
	if st, _, _ := e.do("POST", "/workspaces", map[string]any{"projectId": projID, "path": "relative/dir"}); st != 400 {
		t.Fatalf("relative path status=%d, want 400", st)
	}

	dir := t.TempDir()
	st, body, _ = e.do("POST", "/workspaces", map[string]any{"projectId": projID, "path": dir, "branch": "main"})
	if st != 201 {
		t.Fatalf("create workspace status=%d body=%v", st, body)
	}
	ws := w01Obj(body, "workspace")
	wsID := w01Str(ws, "id")
	if ws["status"] != "active" || ws["projectId"] != projID || ws["projectAbbr"] != "TCX" || ws["name"] == "" {
		t.Fatalf("workspace = %v", ws)
	}
	// Duplicate active path -> 409.
	if st, _, _ := e.do("POST", "/workspaces", map[string]any{"projectId": projID, "path": dir}); st != 409 {
		t.Fatalf("duplicate workspace path status=%d, want 409", st)
	}
	// Project with active workspace cannot be archived.
	if st, _, _ := e.do("DELETE", "/projects/"+projID, nil); st != 409 {
		t.Fatalf("delete non-empty project status=%d, want 409", st)
	}
	// PATCH workspace.
	st, body, _ = e.do("PATCH", "/workspaces/"+wsID, map[string]any{"name": "main-ws", "branch": "feat/x"})
	if st != 200 || w01Obj(body, "workspace")["name"] != "main-ws" {
		t.Fatalf("patch workspace = %d %v", st, body)
	}
	// Bind / unbind.
	st, body, _ = e.do("POST", "/bots/"+botID+"/workspaces", map[string]any{"workspaceId": wsID})
	if st != 200 || body["ok"] != true {
		t.Fatalf("bind workspace = %d %v", st, body)
	}
	st, body, _ = e.do("GET", "/bots/"+botID, nil)
	if st != 200 || len(w01Arr(w01Obj(body, "bot"), "workspaces")) != 1 {
		t.Fatalf("bot workspaces after bind = %d %v", st, body)
	}

	// Simulate delete failure.
	st, body, _ = e.do("DELETE", "/workspaces/"+wsID, map[string]any{"simulateError": true})
	if st != 200 {
		t.Fatalf("delete workspace (simulateError) status=%d body=%v", st, body)
	}
	ws = w01Obj(body, "workspace")
	if ws["status"] != "delete_failed" {
		t.Fatalf("workspace status = %v, want delete_failed", ws)
	}
	werr := w01Obj(ws, "error")
	if werr == nil || w01Str(werr, "code") != "delete_failed" || !strings.Contains(w01Str(werr, "message"), "删除失败") {
		t.Fatalf("workspace error = %v", werr)
	}

	// Sidebar shows delete_failed with error while project-workspace list includes it.
	st, body, _ = e.do("GET", "/sidebar", nil)
	if st != 200 {
		t.Fatalf("sidebar status=%d", st)
	}
	snapBot := w01Arr(body, "bots")[0].(map[string]any)
	wsBrief := w01Arr(snapBot, "workspaces")[0].(map[string]any)
	if wsBrief["status"] != "delete_failed" || w01Obj(wsBrief, "error") == nil {
		t.Fatalf("sidebar workspace brief = %v", wsBrief)
	}
	if w01Obj(wsBrief, "error")["message"] == nil || !strings.Contains(w01Str(w01Obj(wsBrief, "error"), "message"), "删除失败") {
		t.Fatalf("sidebar workspace error = %v", wsBrief["error"])
	}
	// Audit recorded delete failure.
	foundFail := false
	for _, a := range e.audits {
		if strings.Contains(a.Message, "删除失败") {
			foundFail = true
		}
	}
	if !foundFail {
		t.Fatalf("expected workspace delete failure audit")
	}

	// Retry delete: still fails when the simulated body says so, succeeds otherwise.
	st, body, _ = e.do("POST", "/workspaces/"+wsID+"/retry-delete", map[string]any{"simulateError": true})
	if st != 200 || w01Obj(body, "workspace")["status"] != "delete_failed" {
		t.Fatalf("retry-delete (still fail) = %d %v", st, body)
	}
	st, body, _ = e.do("POST", "/workspaces/"+wsID+"/retry-delete", map[string]any{})
	if st != 200 || w01Obj(body, "workspace")["status"] != "deleted" {
		t.Fatalf("retry-delete (success) = %d %v", st, body)
	}
	// Deleted workspace no longer shown in sidebar or bound list.
	st, body, _ = e.do("GET", "/sidebar", nil)
	snapBot = w01Arr(body, "bots")[0].(map[string]any)
	if len(w01Arr(snapBot, "workspaces")) != 0 {
		t.Fatalf("deleted workspace still in sidebar: %v", snapBot["workspaces"])
	}
	// Project with only deleted workspaces can now be archived.
	st, body, _ = e.do("DELETE", "/projects/"+projID, nil)
	if st != 200 || body["ok"] != true {
		t.Fatalf("delete project after workspace deleted = %d %v", st, body)
	}
	st, body, _ = e.do("GET", "/projects", nil)
	if len(w01Arr(body, "projects")) != 0 {
		t.Fatalf("archived project still listed: %v", body)
	}
}

func TestW01CoreWorkspaceOfflineHost(t *testing.T) {
	e := newW01TestEnv(t)
	bot := e.createBot("简单bot")
	botID := w01Str(bot, "id")
	_, body, _ := e.do("POST", "/projects", map[string]any{"name": "project-x"})
	projID := w01Str(w01Obj(body, "project"), "id")

	// host_offline exists but is offline; host_missing does not exist.
	e.deps.mu.Lock()
	e.deps.hosts["host_offline"] = &models.HostRecord{ID: "host_offline", Name: "ecs-36", LastStatus: "offline"}
	e.deps.mu.Unlock()

	st, body, _ := e.do("POST", "/workspaces", map[string]any{"projectId": projID, "path": "/srv/app", "hostId": "host_offline"})
	if st != 201 {
		t.Fatalf("create remote ws status=%d body=%v", st, body)
	}
	ws := w01Obj(body, "workspace")
	wsID := w01Str(ws, "id")
	if ws["status"] != "offline" || ws["hostOfflineLabel"] != "离线" || ws["hostName"] != "ecs-36" {
		t.Fatalf("offline host workspace = %v", ws)
	}
	// Delete on offline host -> delete_failed.
	st, body, _ = e.do("DELETE", "/workspaces/"+wsID, nil)
	if st != 200 || w01Obj(body, "workspace")["status"] != "delete_failed" {
		t.Fatalf("delete offline host ws = %d %v", st, body)
	}

	// host_missing -> offline too.
	_, body, _ = e.do("POST", "/workspaces", map[string]any{"projectId": projID, "path": "/srv/app2", "hostId": "host_missing"})
	ws2 := w01Obj(body, "workspace")
	if ws2["status"] != "offline" || ws2["hostOfflineLabel"] != "离线" {
		t.Fatalf("missing host workspace = %v", ws2)
	}

	// Bind and verify sidebar still works (does not error on missing host).
	if st, _, _ := e.do("POST", "/bots/"+botID+"/workspaces", map[string]any{"workspaceId": wsID}); st != 200 {
		t.Fatalf("bind failed")
	}
	st, body, _ = e.do("GET", "/sidebar", nil)
	if st != 200 {
		t.Fatalf("sidebar with offline host = %d", st)
	}
	projects := w01Arr(body, "projects")
	if len(projects) != 1 {
		t.Fatalf("sidebar projects = %d", len(projects))
	}
	hosts := w01Arr(projects[0].(map[string]any), "hosts")
	if len(hosts) != 2 {
		t.Fatalf("project hosts = %d, want 2 (%v)", len(hosts), hosts)
	}
	for _, h := range hosts {
		hm := h.(map[string]any)
		if hm["online"] != false || hm["offlineLabel"] != "离线" {
			t.Fatalf("host ref = %v", hm)
		}
	}
	// Once the host comes online, delete succeeds.
	e.deps.mu.Lock()
	e.deps.hosts["host_offline"].LastStatus = "online"
	e.deps.mu.Unlock()
	st, body, _ = e.do("POST", "/workspaces/"+wsID+"/retry-delete", nil)
	if st != 200 || w01Obj(body, "workspace")["status"] != "deleted" {
		t.Fatalf("retry delete online host = %d %v", st, body)
	}
	// Unbind works.
	if st, _, _ := e.do("DELETE", "/bots/"+botID+"/workspaces/"+wsID, nil); st != 200 {
		t.Fatalf("unbind failed")
	}
}

func TestW01CoreSettingsAndDoctor(t *testing.T) {
	e := newW01TestEnv(t)
	st, body, _ := e.do("GET", "/settings", nil)
	if st != 200 {
		t.Fatalf("GET /settings = %d %v", st, body)
	}
	settings := w01Obj(body, "settings")
	if settings["maxWorkers"] != float64(4) || settings["maxAttempts"] != float64(3) ||
		settings["taskTimeoutMs"] != float64(1800000) || settings["heartbeatTimeoutMs"] != float64(60000) ||
		settings["requirePlanApproval"] != "auto" || settings["browserNotifyDefault"] != true ||
		settings["retentionDays"] != float64(14) {
		t.Fatalf("default settings = %v", settings)
	}
	st, body, _ = e.do("PATCH", "/settings", map[string]any{"maxWorkers": 2, "requirePlanApproval": "always"})
	if st != 200 {
		t.Fatalf("PATCH /settings = %d %v", st, body)
	}
	got := w01Obj(body, "settings")
	if got["maxWorkers"] != float64(2) || got["requirePlanApproval"] != "always" || got["maxAttempts"] != float64(3) {
		t.Fatalf("merged settings = %v", got)
	}
	// Validation ranges.
	if st, _, _ := e.do("PATCH", "/settings", map[string]any{"maxWorkers": 99}); st != 400 {
		t.Fatalf("invalid maxWorkers status=%d, want 400", st)
	}
	if st, _, _ := e.do("PATCH", "/settings", map[string]any{"requirePlanApproval": "sometimes"}); st != 400 {
		t.Fatalf("invalid requirePlanApproval status=%d, want 400", st)
	}
	// Persisted across reads.
	st, body, _ = e.do("GET", "/settings", nil)
	if w01Obj(body, "settings")["maxWorkers"] != float64(2) {
		t.Fatalf("settings not persisted: %v", body)
	}

	st, body, _ = e.do("GET", "/doctor", nil)
	if st != 200 {
		t.Fatalf("GET /doctor = %d %v", st, body)
	}
	agents := w01Arr(body, "agents")
	if len(agents) != 3 {
		t.Fatalf("doctor agents = %d, want 3 (%v)", len(agents), agents)
	}
	ids := map[string]bool{}
	for _, a := range agents {
		am := a.(map[string]any)
		ids[w01Str(am, "id")] = true
		if w01Str(am, "id") == "shell" && am["installed"] != true {
			t.Fatalf("shell agent not installed: %v", am)
		}
	}
	if !ids["claude"] || !ids["codex"] || !ids["shell"] {
		t.Fatalf("doctor ids = %v", ids)
	}
	if w01Obj(body, "node") == nil {
		t.Fatalf("doctor missing node info")
	}
}

func TestW01CoreSSEReplayAndLive(t *testing.T) {
	e := newW01TestEnv(t)
	// Seed an event, then reconnect with Last-Event-ID to replay.
	bot := e.createBot("简单bot")
	botID := w01Str(bot, "id")
	wantKind := "bot.updated"

	// Read SSE with Last-Event-ID=0 -> no replay, then live event arrives.
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	req, _ := http.NewRequestWithContext(ctx, "GET", e.ts.URL+"/events", nil)
	resp, err := e.client.Do(req)
	if err != nil {
		t.Fatalf("GET /events: %v", err)
	}
	defer resp.Body.Close()
	if ct := resp.Header.Get("Content-Type"); !strings.HasPrefix(ct, "text/event-stream") {
		t.Fatalf("SSE content-type = %q", ct)
	}
	if resp.Header.Get("X-Accel-Buffering") != "no" || resp.Header.Get("Cache-Control") != "no-cache" {
		t.Fatalf("SSE headers wrong: %v", resp.Header)
	}
	buf := make([]byte, 0, 4096)
	tmp := make([]byte, 1024)
	readUntil := func(substr string) string {
		t.Helper()
		for !strings.Contains(string(buf), substr) {
			n, rerr := resp.Body.Read(tmp)
			if n > 0 {
				buf = append(buf, tmp[:n]...)
			}
			if rerr != nil {
				t.Fatalf("SSE read until %q: %v (got %q)", substr, rerr, string(buf))
			}
		}
		return string(buf)
	}
	got := readUntil("retry: 3000")
	if !strings.Contains(got, "retry: 3000") {
		t.Fatalf("missing retry frame: %q", got)
	}
	// Trigger a live event.
	if st, _, _ := e.do("PATCH", "/bots/"+botID, map[string]any{"specialty": "sse"}); st != 200 {
		t.Fatalf("patch bot failed")
	}
	got = readUntil("event: " + wantKind)
	if !strings.Contains(got, "event: "+wantKind) || !strings.Contains(got, "\ndata: {") {
		t.Fatalf("live SSE missing event frame: %q", got)
	}
	// Extract the last id: line.
	var lastID string
	for _, line := range strings.Split(got, "\n") {
		if strings.HasPrefix(line, "id: ") {
			lastID = strings.TrimPrefix(line, "id: ")
		}
	}
	if lastID == "" || lastID == "0" {
		t.Fatalf("missing id in SSE frame: %q", got)
	}
	cancel()
	resp.Body.Close()

	// Reconnect with Last-Event-ID=1 (the first bot.updated event) -> replay events > 1.
	ctx2, cancel2 := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel2()
	req2, _ := http.NewRequestWithContext(ctx2, "GET", e.ts.URL+"/events", nil)
	req2.Header.Set("Last-Event-ID", "1")
	resp2, err := e.client.Do(req2)
	if err != nil {
		t.Fatalf("GET /events (replay): %v", err)
	}
	defer resp2.Body.Close()
	replayCh := make(chan []byte, 1)
	go func() {
		b := make([]byte, 0, 4096)
		tmp2 := make([]byte, 1024)
		for {
			n, rerr := resp2.Body.Read(tmp2)
			if n > 0 {
				b = append(b, tmp2[:n]...)
				if strings.Contains(string(b), "event: "+wantKind) {
					replayCh <- b
					return
				}
			}
			if rerr != nil {
				replayCh <- b
				return
			}
		}
	}()
	var buf2 []byte
	select {
	case buf2 = <-replayCh:
	case <-time.After(2 * time.Second):
		t.Fatalf("replay SSE timed out")
	}
	if !strings.Contains(string(buf2), "event: "+wantKind) {
		t.Fatalf("replay SSE missing event: %q", string(buf2))
	}
	cancel2()
	// Bus subscriber count returns to 0 after disconnects.
	waitDeadline := time.Now().Add(time.Second)
	for time.Now().Before(waitDeadline) && e.app.currentBus().Clients() != 0 {
		time.Sleep(10 * time.Millisecond)
	}
	if n := e.app.currentBus().Clients(); n != 0 {
		t.Fatalf("SSE clients after disconnect = %d, want 0", n)
	}
}

func TestW01BusBackpressureDropsSlowSubscriber(t *testing.T) {
	bus := newBus()
	defer bus.Close()
	sub, cancel := bus.Subscribe()
	defer cancel()
	for i := 0; i < busSubscriberBuffer+5; i++ {
		bus.Publish(Event{Seq: int64(i + 1), Kind: "test"})
	}
	// Channel must be closed (kicked) and subscribers cleared.
	if n := bus.Clients(); n != 0 {
		t.Fatalf("Clients after overflow = %d, want 0", n)
	}
	got := 0
	for range sub {
		got++
	}
	if got != busSubscriberBuffer {
		t.Fatalf("buffered events = %d, want %d", got, busSubscriberBuffer)
	}
	// Cancel is idempotent; publishing after Close is a no-op.
	cancel()
	cancel()
	bus.Close()
	bus.Close()
	bus.Publish(Event{Seq: 999, Kind: "test"})
}

func TestW01LifecycleStartStopRefreshHealth(t *testing.T) {
	t.Setenv("CONSOLE_ENCRYPTION_KEY", "00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff")
	st, err := store.Open(t.TempDir())
	if err != nil {
		t.Fatalf("store.Open: %v", err)
	}
	defer st.Close()
	a := NewApp(builtin.Deps{DB: &w01TestDB{st: st}, DataDir: t.TempDir(), Version: "test"})
	if err := a.Start(context.Background()); err != nil {
		t.Fatalf("Start: %v", err)
	}
	h := a.Health()
	if h["ok"] != true || h["schemaVersion"] != wySchemaVersion {
		t.Fatalf("Health after Start = %v", h)
	}
	if err := a.Start(context.Background()); err != nil {
		t.Fatalf("second Start should be idempotent: %v", err)
	}
	if err := a.Refresh(context.Background()); err != nil {
		t.Fatalf("Refresh: %v", err)
	}
	if err := a.Stop(context.Background()); err != nil {
		t.Fatalf("Stop: %v", err)
	}
	if h := a.Health(); h["ok"] != false {
		t.Fatalf("Health after Stop = %v", h)
	}
	if err := a.Stop(context.Background()); err != nil {
		t.Fatalf("second Stop should be idempotent: %v", err)
	}
	// Restart works (bus rebuilt, schema kept).
	if err := a.Start(context.Background()); err != nil {
		t.Fatalf("restart Start: %v", err)
	}
	if h := a.Health(); h["ok"] != true {
		t.Fatalf("Health after restart = %v", h)
	}
	if err := a.Stop(context.Background()); err != nil {
		t.Fatalf("final Stop: %v", err)
	}
	// Nil DB -> Start fails gracefully.
	bad := NewApp(builtin.Deps{})
	if err := bad.Start(context.Background()); err == nil {
		t.Fatalf("Start with nil DB should fail")
	}
	if h := bad.Health(); h["ok"] != false {
		t.Fatalf("bad Health = %v", h)
	}
}
