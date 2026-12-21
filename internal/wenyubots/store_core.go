package wenyubots

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"strings"

	"github.com/nebula-console/nebula/internal/models"
	"github.com/nebula-console/nebula/internal/plugins/builtin"
)

// wyQueryer is the shared query surface of builtin.DBHandle and *sql.Tx.
type wyQueryer interface {
	ExecContext(ctx context.Context, query string, args ...any) (sql.Result, error)
	QueryContext(ctx context.Context, query string, args ...any) (*sql.Rows, error)
}

// rowScanner is implemented by *sql.Row and *sql.Rows.
type rowScanner interface {
	Scan(dest ...any) error
}

// wyEach runs a query and invokes fn for each row, always closing rows.
func wyEach(ctx context.Context, q wyQueryer, query string, args []any, fn func(rows *sql.Rows) error) error {
	if q == nil {
		return errors.New("数据库不可用")
	}
	rows, err := q.QueryContext(ctx, query, args...)
	if err != nil {
		return err
	}
	defer rows.Close()
	for rows.Next() {
		if err := fn(rows); err != nil {
			return err
		}
	}
	return rows.Err()
}

// wyOne scans the first row of a query into dest; returns sql.ErrNoRows when
// there is no row.
func wyOne(ctx context.Context, q wyQueryer, query string, dest []any, args ...any) error {
	if q == nil {
		return errors.New("数据库不可用")
	}
	rows, err := q.QueryContext(ctx, query, args...)
	if err != nil {
		return err
	}
	defer rows.Close()
	if !rows.Next() {
		if err := rows.Err(); err != nil {
			return err
		}
		return sql.ErrNoRows
	}
	if err := rows.Scan(dest...); err != nil {
		return err
	}
	return rows.Err()
}

// wyScalarInt runs a query returning a single integer column.
func wyScalarInt(ctx context.Context, q wyQueryer, query string, args []any) (int64, error) {
	var v sql.NullInt64
	if err := wyOne(ctx, q, query, []any{&v}, args...); err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return 0, nil
		}
		return 0, err
	}
	return v.Int64, nil
}

// wyScalarString runs a query returning a single string column.
func wyScalarString(ctx context.Context, q wyQueryer, query string, args []any) (string, error) {
	var v sql.NullString
	if err := wyOne(ctx, q, query, []any{&v}, args...); err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return "", nil
		}
		return "", err
	}
	return v.String, nil
}

// wyReturningInt64 runs an INSERT/UPDATE ... RETURNING <int> query.
func wyReturningInt64(ctx context.Context, q wyQueryer, query string, args ...any) (int64, error) {
	var v int64
	if err := wyOne(ctx, q, query, []any{&v}, args...); err != nil {
		return 0, err
	}
	return v, nil
}

/* ---------------- row types ---------------- */

// BotRow maps a row of wy_bots.
type BotRow struct {
	ID              string
	Name            string
	Agent           string
	Model           string
	ReasoningEffort string
	Specialty       string
	Avatar          string
	Color           string
	SoulMD          string
	MemoryMD        string
	Paused          int
	ArchivedAt      string
	SortOrder       int
	Rev             int
	CreatedAt       string
	UpdatedAt       string
}

// ProjectRow maps a row of wy_projects.
type ProjectRow struct {
	ID          string
	Name        string
	Abbr        string
	Color       string
	Description string
	SortOrder   int
	Rev         int
	ArchivedAt  string
	CreatedAt   string
	UpdatedAt   string
}

// WorkspaceRow maps a row of wy_workspaces.
type WorkspaceRow struct {
	ID            string
	ProjectID     string
	Name          string
	HostID        string
	Path          string
	Branch        string
	BaseBranch    string
	IsWorktree    int
	Lifecycle     string
	LastErrorCode string
	LastError     string
	LastErrorAt   string
	Rev           int
	CreatedAt     string
	UpdatedAt     string
	DeletedAt     string
}

// ChatRow maps a row of wy_chats.
type ChatRow struct {
	ID            string
	BotID         string
	Title         string
	IsHome        int
	LastReadSeq   int64
	LastMessageAt string
	LastPreview   string
	LastRole      string
	ActiveRunID   string
	ClosedAt      string
	ArchivedAt    string
	CreatedAt     string
	UpdatedAt     string
}

const botCols = `id, name, agent, model, reasoning_effort, specialty, avatar, color, soul_md, memory_md, paused, archived_at, sort_order, rev, created_at, updated_at`
const projectCols = `id, name, abbr, color, description, sort_order, rev, archived_at, created_at, updated_at`
const workspaceCols = `id, project_id, name, host_id, path, branch, base_branch, is_worktree, lifecycle, last_error_code, last_error, last_error_at, rev, created_at, updated_at, deleted_at`
const chatCols = `id, bot_id, title, is_home, last_read_seq, last_message_at, last_preview, last_role, active_run_id, closed_at, archived_at, created_at, updated_at`
const messageCols = `seq, id, chat_id, run_id, task_id, dispatch_id, role, kind, priority, body, payload_json, client_msg_id, created_at`

func scanBot(sc rowScanner) (*BotRow, error) {
	var b BotRow
	err := sc.Scan(&b.ID, &b.Name, &b.Agent, &b.Model, &b.ReasoningEffort, &b.Specialty, &b.Avatar, &b.Color,
		&b.SoulMD, &b.MemoryMD, &b.Paused, &b.ArchivedAt, &b.SortOrder, &b.Rev, &b.CreatedAt, &b.UpdatedAt)
	if err != nil {
		return nil, err
	}
	return &b, nil
}

func scanProject(sc rowScanner) (*ProjectRow, error) {
	var p ProjectRow
	err := sc.Scan(&p.ID, &p.Name, &p.Abbr, &p.Color, &p.Description, &p.SortOrder, &p.Rev, &p.ArchivedAt, &p.CreatedAt, &p.UpdatedAt)
	if err != nil {
		return nil, err
	}
	return &p, nil
}

func scanWorkspace(sc rowScanner) (*WorkspaceRow, error) {
	var w WorkspaceRow
	err := sc.Scan(&w.ID, &w.ProjectID, &w.Name, &w.HostID, &w.Path, &w.Branch, &w.BaseBranch, &w.IsWorktree,
		&w.Lifecycle, &w.LastErrorCode, &w.LastError, &w.LastErrorAt, &w.Rev, &w.CreatedAt, &w.UpdatedAt, &w.DeletedAt)
	if err != nil {
		return nil, err
	}
	return &w, nil
}

func scanChat(sc rowScanner) (*ChatRow, error) {
	var c ChatRow
	err := sc.Scan(&c.ID, &c.BotID, &c.Title, &c.IsHome, &c.LastReadSeq, &c.LastMessageAt, &c.LastPreview,
		&c.LastRole, &c.ActiveRunID, &c.ClosedAt, &c.ArchivedAt, &c.CreatedAt, &c.UpdatedAt)
	if err != nil {
		return nil, err
	}
	return &c, nil
}

// scanMessageRow scans a wy_messages row (messageCols order) into MessageRow.
func scanMessageRow(sc rowScanner) (*MessageRow, error) {
	var m MessageRow
	err := sc.Scan(&m.Seq, &m.ID, &m.ChatID, &m.RunID, &m.TaskID, &m.DispatchID, &m.Role, &m.Kind, &m.Priority,
		&m.Body, &m.PayloadJSON, &m.ClientMsgID, &m.CreatedAt)
	if err != nil {
		return nil, err
	}
	return &m, nil
}

/* ---------------- bots ---------------- */

// getBotRow fetches a bot by id; returns (nil, nil) when absent.
func getBotRow(ctx context.Context, q wyQueryer, id string, includeArchived bool) (*BotRow, error) {
	query := `SELECT ` + botCols + ` FROM wy_bots WHERE id=?`
	if !includeArchived {
		query += ` AND archived_at=''`
	}
	var out *BotRow
	err := wyEach(ctx, q, query, []any{id}, func(rows *sql.Rows) error {
		b, err := scanBot(rows)
		if err != nil {
			return err
		}
		out = b
		return nil
	})
	if err != nil {
		return nil, err
	}
	return out, nil
}

// listBots returns non-archived bots ordered by sort_order, created_at.
func listBots(ctx context.Context, q wyQueryer) ([]BotRow, error) {
	// Collect all columns into a slice first, then scan (single-connection safe:
	// no nested queries while rows are open).
	rows, err := q.QueryContext(ctx, `SELECT `+botCols+` FROM wy_bots WHERE archived_at='' ORDER BY sort_order ASC, created_at ASC, rowid ASC`)
	if err != nil {
		return nil, err
	}
	var out []BotRow
	for rows.Next() {
		b, err := scanBot(rows)
		if err != nil {
			rows.Close()
			return nil, err
		}
		out = append(out, *b)
	}
	rerr := rows.Err()
	rows.Close()
	if rerr != nil {
		return nil, rerr
	}
	if out == nil {
		out = []BotRow{}
	}
	return out, nil
}

/* ---------------- projects ---------------- */

func getProjectRow(ctx context.Context, q wyQueryer, id string, includeArchived bool) (*ProjectRow, error) {
	query := `SELECT ` + projectCols + ` FROM wy_projects WHERE id=?`
	if !includeArchived {
		query += ` AND archived_at=''`
	}
	var out *ProjectRow
	err := wyEach(ctx, q, query, []any{id}, func(rows *sql.Rows) error {
		p, err := scanProject(rows)
		if err != nil {
			return err
		}
		out = p
		return nil
	})
	if err != nil {
		return nil, err
	}
	return out, nil
}

func listProjects(ctx context.Context, q wyQueryer) ([]ProjectRow, error) {
	rows, err := q.QueryContext(ctx, `SELECT `+projectCols+` FROM wy_projects WHERE archived_at='' ORDER BY sort_order ASC, created_at ASC, rowid ASC`)
	if err != nil {
		return nil, err
	}
	var out []ProjectRow
	for rows.Next() {
		p, err := scanProject(rows)
		if err != nil {
			rows.Close()
			return nil, err
		}
		out = append(out, *p)
	}
	rerr := rows.Err()
	rows.Close()
	if rerr != nil {
		return nil, rerr
	}
	if out == nil {
		out = []ProjectRow{}
	}
	return out, nil
}

/* ---------------- workspaces ---------------- */

// getWorkspaceRow fetches a workspace by id; returns (nil, nil) when absent.
func getWorkspaceRow(ctx context.Context, q wyQueryer, id string) (*WorkspaceRow, error) {
	var out *WorkspaceRow
	err := wyEach(ctx, q, `SELECT `+workspaceCols+` FROM wy_workspaces WHERE id=?`, []any{id}, func(rows *sql.Rows) error {
		w, err := scanWorkspace(rows)
		if err != nil {
			return err
		}
		out = w
		return nil
	})
	if err != nil {
		return nil, err
	}
	return out, nil
}

// listWorkspaces returns non-deleted workspaces (optionally filtered by project).
func listWorkspaces(ctx context.Context, q wyQueryer, projectID string) ([]WorkspaceRow, error) {
	query := `SELECT ` + workspaceCols + ` FROM wy_workspaces WHERE deleted_at='' AND lifecycle<>'deleted'`
	args := []any{}
	if projectID != "" {
		query += ` AND project_id=?`
		args = append(args, projectID)
	}
	query += ` ORDER BY created_at ASC, rowid ASC`
	rows, err := q.QueryContext(ctx, query, args...)
	if err != nil {
		return nil, err
	}
	var out []WorkspaceRow
	for rows.Next() {
		w, err := scanWorkspace(rows)
		if err != nil {
			rows.Close()
			return nil, err
		}
		out = append(out, *w)
	}
	rerr := rows.Err()
	rows.Close()
	if rerr != nil {
		return nil, rerr
	}
	if out == nil {
		out = []WorkspaceRow{}
	}
	return out, nil
}

// listBotWorkspaces returns the active workspaces bound to botID, joined with
// project metadata (for /sidebar BotNode.workspaces).
func listBotWorkspaces(ctx context.Context, q wyQueryer, botID string) ([]WorkspaceRow, error) {
	query := `SELECT w.` + strings.ReplaceAll(workspaceCols, ", ", ", w.") + `
		FROM wy_bot_workspaces bw
		JOIN wy_workspaces w ON w.id = bw.workspace_id
		JOIN wy_projects p ON p.id = w.project_id AND p.archived_at=''
		WHERE bw.bot_id = ? AND w.deleted_at='' AND w.lifecycle<>'deleted'
		ORDER BY bw.assigned_at ASC, w.created_at ASC`
	rows, err := q.QueryContext(ctx, query, botID)
	if err != nil {
		return nil, err
	}
	var out []WorkspaceRow
	for rows.Next() {
		w, err := scanWorkspace(rows)
		if err != nil {
			rows.Close()
			return nil, err
		}
		out = append(out, *w)
	}
	rerr := rows.Err()
	rows.Close()
	if rerr != nil {
		return nil, rerr
	}
	if out == nil {
		out = []WorkspaceRow{}
	}
	return out, nil
}

/* ---------------- chats ---------------- */

// getChatRow fetches a chat by id; includeArchived=false excludes archived chats.
func getChatRow(ctx context.Context, q wyQueryer, id string, includeArchived bool) (*ChatRow, error) {
	query := `SELECT ` + chatCols + ` FROM wy_chats WHERE id=?`
	if !includeArchived {
		query += ` AND archived_at=''`
	}
	var out *ChatRow
	err := wyEach(ctx, q, query, []any{id}, func(rows *sql.Rows) error {
		c, err := scanChat(rows)
		if err != nil {
			return err
		}
		out = c
		return nil
	})
	if err != nil {
		return nil, err
	}
	return out, nil
}

// listChats returns non-archived chats for a bot: home first, then most
// recently active.
func listChats(ctx context.Context, q wyQueryer, botID string) ([]ChatRow, error) {
	rows, err := q.QueryContext(ctx,
		`SELECT `+chatCols+` FROM wy_chats WHERE bot_id=? AND archived_at='' ORDER BY is_home DESC, last_message_at DESC, created_at ASC`,
		botID)
	if err != nil {
		return nil, err
	}
	var out []ChatRow
	for rows.Next() {
		c, err := scanChat(rows)
		if err != nil {
			rows.Close()
			return nil, err
		}
		out = append(out, *c)
	}
	rerr := rows.Err()
	rows.Close()
	if rerr != nil {
		return nil, rerr
	}
	if out == nil {
		out = []ChatRow{}
	}
	return out, nil
}

// chatUnreadCount counts non-user, non-deleted messages after last_read_seq.
func chatUnreadCount(ctx context.Context, q wyQueryer, chatID string, lastReadSeq int64) (int, error) {
	n, err := wyScalarInt(ctx, q, `SELECT COUNT(*) FROM wy_messages WHERE chat_id=? AND seq>? AND role<>'user' AND deleted_at=''`, []any{chatID, lastReadSeq})
	if err != nil {
		return 0, err
	}
	return int(n), nil
}

// getMessageByID fetches one non-deleted message.
func getMessageByID(ctx context.Context, q wyQueryer, id string) (*MessageRow, error) {
	var out *MessageRow
	err := wyEach(ctx, q, `SELECT `+messageCols+` FROM wy_messages WHERE id=? AND deleted_at=''`, []any{id}, func(rows *sql.Rows) error {
		m, err := scanMessageRow(rows)
		if err != nil {
			return err
		}
		out = m
		return nil
	})
	if err != nil {
		return nil, err
	}
	return out, nil
}

// getMessageByClientID fetches an existing message by (chat_id, client_msg_id).
func getMessageByClientID(ctx context.Context, q wyQueryer, chatID, clientMsgID string) (*MessageRow, error) {
	if clientMsgID == "" {
		return nil, nil
	}
	var out *MessageRow
	err := wyEach(ctx, q, `SELECT `+messageCols+` FROM wy_messages WHERE chat_id=? AND client_msg_id=? AND deleted_at=''`, []any{chatID, clientMsgID}, func(rows *sql.Rows) error {
		m, err := scanMessageRow(rows)
		if err != nil {
			return err
		}
		out = m
		return nil
	})
	if err != nil {
		return nil, err
	}
	return out, nil
}

// messageExistsSeq returns the current maximum message seq in chat.
func messageMaxSeq(ctx context.Context, q wyQueryer, chatID string) (int64, error) {
	return wyScalarInt(ctx, q, `SELECT COALESCE(MAX(seq),0) FROM wy_messages WHERE chat_id=? AND deleted_at=''`, []any{chatID})
}

/* ---------------- host / misc helpers ---------------- */

// hostRecord reads a host record tolerantly through Deps.HostCreds.
// Returns (name, online, exists). Any error yields exists=false without error.
func (a *App) hostRecord(id string) (name string, online bool, exists bool) {
	if a == nil || id == "" || a.deps.HostCreds == nil {
		return "", false, false
	}
	v, err := a.deps.HostCreds(id)
	if err != nil || v == nil {
		return "", false, false
	}
	switch rec := v.(type) {
	case *models.HostRecord:
		if rec == nil {
			return "", false, false
		}
		return rec.Name, rec.LastStatus == "online", true
	case models.HostRecord:
		return rec.Name, rec.LastStatus == "online", true
	}
	return "", false, false
}

// parseJSONMap decodes a JSON object string into a map (nil on failure).
func parseJSONMap(raw string) map[string]any {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return nil
	}
	var m map[string]any
	if err := json.Unmarshal([]byte(raw), &m); err != nil {
		return nil
	}
	return m
}

// dbIsNoRows reports whether err is sql.ErrNoRows.
func dbIsNoRows(err error) bool {
	return errors.Is(err, sql.ErrNoRows)
}

func escapeLike(s string) string {
	s = strings.ReplaceAll(s, `\`, `\\`)
	s = strings.ReplaceAll(s, `%`, `\%`)
	s = strings.ReplaceAll(s, `_`, `\_`)
	return s
}

var _ = builtin.Deps{}
