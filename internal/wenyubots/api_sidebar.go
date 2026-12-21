package wenyubots

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"net/http"
	"strings"
	"time"
)

/* ---------------- DTOs (contract §2.4) ---------------- */

// SidebarCounts aggregates the top-level counters shown in the left rail.
type SidebarCounts struct {
	NeedsYou int `json:"needsYou"`
	Unread   int `json:"unread"`
	Working  int `json:"working"`
}

// SidebarSnapshot is the single hydration payload returned by GET /sidebar.
type SidebarSnapshot struct {
	Seq        int64         `json:"seq"`
	ServerTime string        `json:"serverTime"`
	Counts     SidebarCounts `json:"counts"`
	Bots       []BotNode     `json:"bots"`
	Projects   []ProjectNode `json:"projects"`
}

// BotNode is a bot with its chats, assigned workspaces and derived status.
type BotNode struct {
	ID                string           `json:"id"`
	Name              string           `json:"name"`
	Avatar            string           `json:"avatar"`
	Color             string           `json:"color"`
	Agent             string           `json:"agent"`
	Model             string           `json:"model"`
	Specialty         string           `json:"specialty"`
	Status            string           `json:"status"`
	RunningDispatches int              `json:"runningDispatches"`
	PendingNeedsYou   int              `json:"pendingNeedsYou"`
	Unread            int              `json:"unread"`
	Paused            bool             `json:"paused"`
	LastActivityAt    string           `json:"lastActivityAt"`
	LastPreview       string           `json:"lastPreview"`
	Chats             []ChatBrief      `json:"chats"`
	Workspaces        []WorkspaceBrief `json:"workspaces"`
}

// ChatBrief is a compact chat record used in the sidebar and bot chat lists.
type ChatBrief struct {
	ID             string `json:"id"`
	Title          string `json:"title"`
	Home           bool   `json:"home"`
	LastText       string `json:"lastText"`
	LastActivityAt string `json:"lastActivityAt"`
	UnreadCount    int    `json:"unreadCount"`
	ActiveRunID    string `json:"activeRunId"`
}

// WorkspaceError describes a delete failure shown as a red badge.
type WorkspaceError struct {
	Code    string `json:"code"`
	Message string `json:"message"`
	At      string `json:"at,omitempty"`
}

// WorkspaceBrief is a workspace with derived status/host/error fields.
type WorkspaceBrief struct {
	ID               string          `json:"id"`
	Name             string          `json:"name"`
	ProjectID        string          `json:"projectId"`
	ProjectAbbr      string          `json:"projectAbbr"`
	Color            string          `json:"color"`
	Branch           string          `json:"branch,omitempty"`
	BaseBranch       string          `json:"baseBranch,omitempty"`
	Path             string          `json:"path,omitempty"`
	HostID           string          `json:"hostId"`
	HostName         string          `json:"hostName"`
	HostOfflineLabel string          `json:"hostOfflineLabel"`
	HostOnline       bool            `json:"hostOnline"`
	Status           string          `json:"status"`
	Lifecycle        string          `json:"lifecycle,omitempty"`
	IsWorktree       bool            `json:"isWorktree,omitempty"`
	ActiveDispatches int             `json:"activeDispatches"`
	LastActivityAt   string          `json:"lastActivityAt"`
	Rev              int             `json:"rev,omitempty"`
	CreatedAt        string          `json:"createdAt,omitempty"`
	UpdatedAt        string          `json:"updatedAt,omitempty"`
	DeletedAt        string          `json:"deletedAt,omitempty"`
	LastErrorCode    string          `json:"lastErrorCode,omitempty"`
	LastError        string          `json:"lastError,omitempty"`
	LastErrorAt      string          `json:"lastErrorAt,omitempty"`
	Error            *WorkspaceError `json:"error"`
}

// HostRef references a host used by a project's workspaces.
type HostRef struct {
	ID           string `json:"id"`
	Name         string `json:"name"`
	Online       bool   `json:"online"`
	OfflineLabel string `json:"offlineLabel,omitempty"`
}

// ProjectNode is a project with its active workspaces and referenced hosts.
type ProjectNode struct {
	ID          string           `json:"id"`
	Name        string           `json:"name"`
	Abbr        string           `json:"abbr"`
	Color       string           `json:"color"`
	Description string           `json:"description,omitempty"`
	Workspaces  []WorkspaceBrief `json:"workspaces"`
	Hosts       []HostRef        `json:"hosts"`
}

// ChatView is the fuller chat representation returned by chat detail APIs.
type ChatView struct {
	ID             string `json:"id"`
	BotID          string `json:"botId"`
	Title          string `json:"title"`
	Home           bool   `json:"home"`
	IsHome         bool   `json:"isHome"`
	LastReadSeq    int64  `json:"lastReadSeq"`
	LastText       string `json:"lastText"`
	LastPreview    string `json:"lastPreview"`
	LastRole       string `json:"lastRole"`
	LastActivityAt string `json:"lastActivityAt"`
	LastMessageAt  string `json:"lastMessageAt"`
	UnreadCount    int    `json:"unreadCount"`
	ActiveRunID    string `json:"activeRunId"`
	ClosedAt       string `json:"closedAt"`
	ArchivedAt     string `json:"archivedAt"`
	CreatedAt      string `json:"createdAt"`
	UpdatedAt      string `json:"updatedAt"`
}

/* ---------------- builders ---------------- */

func buildChatBrief(ctx context.Context, q wyQueryer, c ChatRow) ChatBrief {
	unread, _ := chatUnreadCount(ctx, q, c.ID, c.LastReadSeq)
	act := c.LastMessageAt
	if act == "" {
		act = c.UpdatedAt
	}
	if act == "" {
		act = c.CreatedAt
	}
	return ChatBrief{
		ID:             c.ID,
		Title:          c.Title,
		Home:           c.IsHome == 1,
		LastText:       c.LastPreview,
		LastActivityAt: act,
		UnreadCount:    unread,
		ActiveRunID:    c.ActiveRunID,
	}
}

func buildChatView(ctx context.Context, q wyQueryer, c ChatRow) ChatView {
	b := buildChatBrief(ctx, q, c)
	act := b.LastActivityAt
	return ChatView{
		ID:             c.ID,
		BotID:          c.BotID,
		Title:          c.Title,
		Home:           c.IsHome == 1,
		IsHome:         c.IsHome == 1,
		LastReadSeq:    c.LastReadSeq,
		LastText:       c.LastPreview,
		LastPreview:    c.LastPreview,
		LastRole:       c.LastRole,
		LastActivityAt: act,
		LastMessageAt:  c.LastMessageAt,
		UnreadCount:    b.UnreadCount,
		ActiveRunID:    c.ActiveRunID,
		ClosedAt:       c.ClosedAt,
		ArchivedAt:     c.ArchivedAt,
		CreatedAt:      c.CreatedAt,
		UpdatedAt:      c.UpdatedAt,
	}
}

// workspaceStats returns active dispatch count and latest dispatch activity.
func workspaceStats(ctx context.Context, q wyQueryer, wsID string) (active int, lastActivity string) {
	n, err := wyScalarInt(ctx, q, `SELECT COUNT(*) FROM wy_dispatches WHERE workspace_id=? AND status IN ('queued','starting','running')`, []any{wsID})
	if err == nil {
		active = int(n)
	}
	last, err := wyScalarString(ctx, q, `SELECT COALESCE(MAX(COALESCE(NULLIF(ended_at,''), NULLIF(started_at,''), queued_at)),'') FROM wy_dispatches WHERE workspace_id=?`, []any{wsID})
	if err == nil {
		lastActivity = last
	}
	return active, lastActivity
}

// buildWorkspaceBrief derives status/host/error fields for a workspace row.
// project may be nil when metadata is unavailable.
func (a *App) buildWorkspaceBrief(ctx context.Context, q wyQueryer, w WorkspaceRow, project *ProjectRow) WorkspaceBrief {
	abbr, color, pname := "", "#22d3ee", ""
	if project != nil {
		abbr = project.Abbr
		color = project.Color
		pname = project.Name
	}
	_ = pname
	active, lastAct := workspaceStats(ctx, q, w.ID)
	status := w.Lifecycle
	if status == "" {
		status = "active"
	}
	hostName := ""
	hostOnline := false
	hostLabel := ""
	if w.HostID != "" {
		name, online, exists := a.hostRecord(w.HostID)
		hostName = name
		hostOnline = online
		if !exists || !online {
			hostLabel = "离线"
			if status != "delete_failed" {
				status = "offline"
			}
		}
	}
	var werr *WorkspaceError
	if w.Lifecycle == "delete_failed" {
		status = "delete_failed"
		code := w.LastErrorCode
		if code == "" {
			code = "delete_failed"
		}
		msg := w.LastError
		if msg == "" {
			msg = "删除失败"
		}
		werr = &WorkspaceError{Code: code, Message: msg, At: w.LastErrorAt}
	}
	if lastAct == "" {
		lastAct = w.UpdatedAt
	}
	if lastAct == "" {
		lastAct = w.CreatedAt
	}
	return WorkspaceBrief{
		ID:               w.ID,
		Name:             w.Name,
		ProjectID:        w.ProjectID,
		ProjectAbbr:      abbr,
		Color:            color,
		Branch:           w.Branch,
		BaseBranch:       w.BaseBranch,
		Path:             w.Path,
		HostID:           w.HostID,
		HostName:         hostName,
		HostOfflineLabel: hostLabel,
		HostOnline:       hostOnline,
		Status:           status,
		Lifecycle:        w.Lifecycle,
		IsWorktree:       w.IsWorktree != 0,
		ActiveDispatches: active,
		LastActivityAt:   lastAct,
		Rev:              w.Rev,
		CreatedAt:        w.CreatedAt,
		UpdatedAt:        w.UpdatedAt,
		DeletedAt:        w.DeletedAt,
		LastErrorCode:    w.LastErrorCode,
		LastError:        w.LastError,
		LastErrorAt:      w.LastErrorAt,
		Error:            werr,
	}
}

// botRunningDispatches counts queued/starting/running dispatches of a bot.
func botRunningDispatches(ctx context.Context, q wyQueryer, botID string) int {
	n, err := wyScalarInt(ctx, q,
		`SELECT COUNT(*) FROM wy_dispatches d JOIN wy_runs r ON r.id = d.run_id WHERE r.bot_id=? AND d.status IN ('queued','starting','running')`,
		[]any{botID})
	if err != nil {
		return 0
	}
	return int(n)
}

// botPendingNeeds counts pending needs for a bot.
func botPendingNeeds(ctx context.Context, q wyQueryer, botID string) int {
	n, err := wyScalarInt(ctx, q, `SELECT COUNT(*) FROM wy_needs WHERE bot_id=? AND status='pending'`, []any{botID})
	if err != nil {
		return 0
	}
	return int(n)
}

// botRecentRunFailed reports whether the latest run of the bot failed within
// the last 24h (drives status "error").
func botRecentRunFailed(ctx context.Context, q wyQueryer, botID string) bool {
	var status, endedAt, createdAt string
	err := wyOne(ctx, q,
		`SELECT status, ended_at, created_at FROM wy_runs WHERE bot_id=? ORDER BY created_at DESC, rowid DESC LIMIT 1`,
		[]any{&status, &endedAt, &createdAt}, botID)
	if err != nil {
		return false
	}
	switch status {
	case "failed", "partial_failed":
	default:
		return false
	}
	ts := endedAt
	if ts == "" {
		ts = createdAt
	}
	if t, ok := wyParseISO(ts); ok {
		return time.Since(t) <= 24*time.Hour
	}
	return true
}

// wyParseISO parses the UTC RFC3339-millisecond timestamps written by nowISO.
func wyParseISO(s string) (time.Time, bool) {
	s = strings.TrimSpace(s)
	if s == "" {
		return time.Time{}, false
	}
	for _, layout := range []string{"2006-01-02T15:04:05.000Z", time.RFC3339Nano, time.RFC3339} {
		if t, err := time.Parse(layout, s); err == nil {
			return t.UTC(), true
		}
	}
	return time.Time{}, false
}

// botStatus derives the display status per contract §2.4:
// paused > needs_you > working > error > idle.
func botStatus(b BotRow, pendingNeeds, runningDispatches int, recentFailed bool) string {
	if b.Paused != 0 {
		return "paused"
	}
	if pendingNeeds > 0 {
		return "needs_you"
	}
	if runningDispatches > 0 {
		return "working"
	}
	if recentFailed {
		return "error"
	}
	return "idle"
}

// buildBotNode assembles a BotNode (chats, workspaces, counts, status).
func (a *App) buildBotNode(ctx context.Context, q wyQueryer, b BotRow) (BotNode, error) {
	chats, err := listChats(ctx, q, b.ID)
	if err != nil {
		return BotNode{}, err
	}
	chatBriefs := make([]ChatBrief, 0, len(chats))
	unreadTotal := 0
	lastActivity := b.UpdatedAt
	if lastActivity == "" {
		lastActivity = b.CreatedAt
	}
	lastPreview := ""
	previewAt := ""
	for _, c := range chats {
		cb := buildChatBrief(ctx, q, c)
		chatBriefs = append(chatBriefs, cb)
		unreadTotal += cb.UnreadCount
		if lastActivity == "" || cb.LastActivityAt > lastActivity {
			lastActivity = cb.LastActivityAt
		}
		if cb.LastText != "" && (previewAt == "" || cb.LastActivityAt >= previewAt) {
			previewAt = cb.LastActivityAt
			lastPreview = cb.LastText
		}
	}
	wsRows, err := listBotWorkspaces(ctx, q, b.ID)
	if err != nil {
		return BotNode{}, err
	}
	wsBriefs := make([]WorkspaceBrief, 0, len(wsRows))
	projectCache := map[string]*ProjectRow{}
	for _, w := range wsRows {
		pr, ok := projectCache[w.ProjectID]
		if !ok {
			if p, perr := getProjectRow(ctx, q, w.ProjectID, true); perr == nil {
				pr = p
			}
			projectCache[w.ProjectID] = pr
		}
		wb := a.buildWorkspaceBrief(ctx, q, w, pr)
		wsBriefs = append(wsBriefs, wb)
		if wb.LastActivityAt != "" && (lastActivity == "" || wb.LastActivityAt > lastActivity) {
			lastActivity = wb.LastActivityAt
		}
	}
	running := botRunningDispatches(ctx, q, b.ID)
	pending := botPendingNeeds(ctx, q, b.ID)
	recentFailed := botRecentRunFailed(ctx, q, b.ID)
	return BotNode{
		ID:                b.ID,
		Name:              b.Name,
		Avatar:            b.Avatar,
		Color:             b.Color,
		Agent:             b.Agent,
		Model:             b.Model,
		Specialty:         b.Specialty,
		Status:            botStatus(b, pending, running, recentFailed),
		RunningDispatches: running,
		PendingNeedsYou:   pending,
		Unread:            unreadTotal,
		Paused:            b.Paused != 0,
		LastActivityAt:    lastActivity,
		LastPreview:       lastPreview,
		Chats:             chatBriefs,
		Workspaces:        wsBriefs,
	}, nil
}

// buildBotNodes builds all non-archived BotNodes ordered by sort_order, created_at.
func (a *App) buildBotNodes(ctx context.Context, q wyQueryer) ([]BotNode, error) {
	bots, err := listBots(ctx, q)
	if err != nil {
		return nil, err
	}
	out := make([]BotNode, 0, len(bots))
	for _, b := range bots {
		node, err := a.buildBotNode(ctx, q, b)
		if err != nil {
			return nil, err
		}
		out = append(out, node)
	}
	return out, nil
}

// buildProjectNode assembles a ProjectNode with active workspaces and hosts.
func (a *App) buildProjectNode(ctx context.Context, q wyQueryer, p ProjectRow) (ProjectNode, error) {
	wsRows, err := listWorkspaces(ctx, q, p.ID)
	if err != nil {
		return ProjectNode{}, err
	}
	briefs := make([]WorkspaceBrief, 0, len(wsRows))
	hostSeen := map[string]bool{}
	hosts := make([]HostRef, 0)
	for _, w := range wsRows {
		wb := a.buildWorkspaceBrief(ctx, q, w, &p)
		briefs = append(briefs, wb)
		if w.HostID != "" && !hostSeen[w.HostID] {
			hostSeen[w.HostID] = true
			name, online, exists := a.hostRecord(w.HostID)
			ref := HostRef{ID: w.HostID, Name: name, Online: online}
			if !exists || !online {
				ref.OfflineLabel = "离线"
			}
			hosts = append(hosts, ref)
		}
	}
	return ProjectNode{
		ID:          p.ID,
		Name:        p.Name,
		Abbr:        p.Abbr,
		Color:       p.Color,
		Description: p.Description,
		Workspaces:  briefs,
		Hosts:       hosts,
	}, nil
}

// buildProjectNodes builds all non-archived ProjectNodes.
func (a *App) buildProjectNodes(ctx context.Context, q wyQueryer) ([]ProjectNode, error) {
	projects, err := listProjects(ctx, q)
	if err != nil {
		return nil, err
	}
	out := make([]ProjectNode, 0, len(projects))
	for _, p := range projects {
		node, err := a.buildProjectNode(ctx, q, p)
		if err != nil {
			return nil, err
		}
		out = append(out, node)
	}
	return out, nil
}

// buildSidebarSnapshot computes the full /sidebar payload.
func (a *App) buildSidebarSnapshot(ctx context.Context, q wyQueryer) (SidebarSnapshot, error) {
	seq := latestEventSeq(ctx, q)
	bots, err := a.buildBotNodes(ctx, q)
	if err != nil {
		return SidebarSnapshot{}, err
	}
	projects, err := a.buildProjectNodes(ctx, q)
	if err != nil {
		return SidebarSnapshot{}, err
	}
	counts := SidebarCounts{}
	for _, b := range bots {
		counts.NeedsYou += b.PendingNeedsYou
		counts.Unread += b.Unread
		if b.RunningDispatches > 0 {
			counts.Working++
		}
	}
	return SidebarSnapshot{
		Seq:        seq,
		ServerTime: nowISO(),
		Counts:     counts,
		Bots:       bots,
		Projects:   projects,
	}, nil
}

// sidebarETag builds W/"<seq>-<countsHash>" from the snapshot counters and the
// host statuses referenced by workspaces (so host offline flips invalidate it).
func (a *App) sidebarETag(ctx context.Context, q wyQueryer, snap SidebarSnapshot) string {
	type hostSig struct {
		ID     string `json:"id"`
		Name   string `json:"name"`
		Online bool   `json:"online"`
	}
	sig := map[string]any{
		"counts": snap.Counts,
		"bots":   len(snap.Bots),
		"needs":  snap.Counts.NeedsYou,
		"work":   snap.Counts.Working,
	}
	seen := map[string]bool{}
	hosts := make([]hostSig, 0)
	addHost := func(id string) {
		if id == "" || seen[id] {
			return
		}
		seen[id] = true
		name, online, exists := a.hostRecord(id)
		hosts = append(hosts, hostSig{ID: id, Name: name, Online: online && exists})
	}
	for _, b := range snap.Bots {
		for _, w := range b.Workspaces {
			addHost(w.HostID)
		}
	}
	for _, p := range snap.Projects {
		for _, w := range p.Workspaces {
			addHost(w.HostID)
		}
	}
	sig["hosts"] = hosts
	raw, _ := json.Marshal(sig)
	sum := sha256.Sum256(raw)
	h := hex.EncodeToString(sum[:])[:12]
	return `W/"` + itoa64(snap.Seq) + `-` + h + `"`
}

func itoa64(n int64) string {
	// local helper to avoid strconv import churn elsewhere
	if n == 0 {
		return "0"
	}
	neg := n < 0
	if neg {
		n = -n
	}
	var buf [24]byte
	i := len(buf)
	for n > 0 {
		i--
		buf[i] = byte('0' + n%10)
		n /= 10
	}
	if neg {
		i--
		buf[i] = '-'
	}
	return string(buf[i:])
}

func etagMatches(ifNoneMatch, etag string) bool {
	if ifNoneMatch == "" {
		return false
	}
	if strings.TrimSpace(ifNoneMatch) == "*" {
		return true
	}
	for _, part := range strings.Split(ifNoneMatch, ",") {
		p := strings.TrimSpace(part)
		if p == etag {
			return true
		}
		// Tolerate weak/strong prefix differences.
		if strings.TrimPrefix(p, "W/") == strings.TrimPrefix(etag, "W/") {
			return true
		}
	}
	return false
}

func (a *App) registerSidebar(mux *http.ServeMux) {
	mux.HandleFunc("GET /sidebar", a.handleSidebar)
}

type liteBot struct {
	ID              string `json:"id"`
	Name            string `json:"name"`
	Status          string `json:"status"`
	NeedsCount      int    `json:"needsCount"`
	PendingNeedsYou int    `json:"pendingNeedsYou"`
	Unread          int    `json:"unread"`
}

func (a *App) handleSidebar(w http.ResponseWriter, r *http.Request) {
	q := a.currentDB()
	if q == nil {
		writeErr(w, http.StatusServiceUnavailable, "数据库不可用")
		return
	}
	snap, err := a.buildSidebarSnapshot(r.Context(), q)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "构建侧栏快照失败："+err.Error())
		return
	}
	etag := a.sidebarETag(r.Context(), q, snap)
	w.Header().Set("ETag", etag)
	if etagMatches(r.Header.Get("If-None-Match"), etag) {
		w.Header().Set("Cache-Control", "no-store")
		w.WriteHeader(http.StatusNotModified)
		return
	}
	lite := strings.TrimSpace(r.URL.Query().Get("lite"))
	if lite == "1" || strings.EqualFold(lite, "true") {
		bots := make([]liteBot, 0, len(snap.Bots))
		for _, b := range snap.Bots {
			bots = append(bots, liteBot{
				ID:              b.ID,
				Name:            b.Name,
				Status:          b.Status,
				NeedsCount:      b.PendingNeedsYou,
				PendingNeedsYou: b.PendingNeedsYou,
				Unread:          b.Unread,
			})
		}
		writeJSON(w, http.StatusOK, map[string]any{
			"seq":        snap.Seq,
			"serverTime": snap.ServerTime,
			"counts":     snap.Counts,
			"bots":       bots,
		})
		return
	}
	writeJSON(w, http.StatusOK, snap)
}

var _ = sql.ErrNoRows
