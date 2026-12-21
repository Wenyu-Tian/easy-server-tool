package wenyubots

import (
	"bytes"
	"context"
	"crypto/rand"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"regexp"
	"strings"
	"time"

	"github.com/nebula-console/nebula/internal/crypto"
)

const (
	secretValueMaxBytes = 8 * 1024
	secretNamePattern   = `^[A-Z][A-Z0-9_]{1,63}$`
)

var secretNameRe = regexp.MustCompile(secretNamePattern)

// SecretView is the only shape exposed by the secrets API: never ciphertext or
// plaintext, only a last-4 hint.
type SecretView struct {
	ID         string `json:"id"`
	BotID      string `json:"botId"`
	Name       string `json:"name"`
	Provider   string `json:"provider"`
	Hint       string `json:"hint"`
	HasValue   bool   `json:"hasValue"`
	CreatedAt  string `json:"createdAt"`
	UpdatedAt  string `json:"updatedAt"`
	LastUsedAt string `json:"lastUsedAt"`
}

type secretRow struct {
	ID, OwnerID, BotID, Name, Provider, Ciphertext, Hint, Fingerprint string
	CreatedAt, UpdatedAt, LastUsedAt                                  string
}

const w5SecretCols = `id, owner_id, bot_id, name, provider, ciphertext, hint, fingerprint, created_at, updated_at, last_used_at`

func scanSecretRow(sc interface{ Scan(dest ...any) error }) (*secretRow, error) {
	var s secretRow
	if err := sc.Scan(&s.ID, &s.OwnerID, &s.BotID, &s.Name, &s.Provider, &s.Ciphertext, &s.Hint, &s.Fingerprint, &s.CreatedAt, &s.UpdatedAt, &s.LastUsedAt); err != nil {
		return nil, err
	}
	return &s, nil
}

func (s *secretRow) view() SecretView {
	return SecretView{
		ID:         s.ID,
		BotID:      s.BotID,
		Name:       s.Name,
		Provider:   s.Provider,
		Hint:       s.Hint,
		HasValue:   s.Ciphertext != "",
		CreatedAt:  s.CreatedAt,
		UpdatedAt:  s.UpdatedAt,
		LastUsedAt: s.LastUsedAt,
	}
}

// ---- small HTTP helpers shared by the security API handlers ----

var errW5BodyTooLarge = errors.New("请求体过大")

// w5ReadBody reads at most max bytes from r.Body.
func w5ReadBody(r *http.Request, max int64) ([]byte, error) {
	if r == nil || r.Body == nil {
		return nil, nil
	}
	defer r.Body.Close()
	if max <= 0 {
		max = 1 << 20
	}
	data, err := io.ReadAll(io.LimitReader(r.Body, max+1))
	if err != nil {
		return nil, errors.New("读取请求体失败")
	}
	if int64(len(data)) > max {
		return nil, errW5BodyTooLarge
	}
	return data, nil
}

// w5DecodeBody parses a JSON body limited to max bytes into dst. An empty body
// leaves dst unchanged and returns nil.
func w5DecodeBody(r *http.Request, max int64, dst any) error {
	data, err := w5ReadBody(r, max)
	if err != nil {
		return err
	}
	trimmed := bytes.TrimSpace(data)
	if len(trimmed) == 0 {
		return nil
	}
	if err := json.Unmarshal(trimmed, dst); err != nil {
		return errors.New("请求体不是合法的 JSON")
	}
	return nil
}

// w5WriteBodyErr maps body read/parse errors to 413/400.
func w5WriteBodyErr(w http.ResponseWriter, err error) {
	if errors.Is(err, errW5BodyTooLarge) {
		writeErr(w, http.StatusRequestEntityTooLarge, "请求体过大")
		return
	}
	writeErr(w, http.StatusBadRequest, err.Error())
}

// w5DB is the minimal query surface used by security handlers (implemented by
// builtin.DBHandle and *sql.Tx).
type w5DB interface {
	ExecContext(ctx context.Context, query string, args ...any) (sql.Result, error)
	QueryContext(ctx context.Context, query string, args ...any) (*sql.Rows, error)
}

// w5Count runs a COUNT(*) query and returns 0 on error.
func w5Count(ctx context.Context, db w5DB, query string, args ...any) (int, error) {
	if db == nil {
		return 0, errors.New("数据库不可用")
	}
	rows, err := db.QueryContext(ctx, query, args...)
	if err != nil {
		return 0, err
	}
	defer rows.Close()
	var n int
	if rows.Next() {
		if err := rows.Scan(&n); err != nil {
			return 0, err
		}
	}
	return n, rows.Err()
}

// w5RandomHex returns n random bytes hex-encoded (2n chars).
func w5RandomHex(n int) string {
	b := make([]byte, n)
	if _, err := rand.Read(b); err != nil {
		return hex.EncodeToString([]byte(time.Now().UTC().Format("20060102150405.000000000")))
	}
	return hex.EncodeToString(b)
}

/* ---------------- secret handlers ---------------- */

func (a *App) handleListSecrets(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	db := a.db
	if db == nil {
		writeErr(w, http.StatusServiceUnavailable, "数据库不可用")
		return
	}
	botID := strings.TrimSpace(r.URL.Query().Get("botId"))
	query := `SELECT ` + w5SecretCols + ` FROM wy_secrets WHERE owner_id='local'`
	args := []any{}
	if botID != "" {
		query += ` AND bot_id=?`
		args = append(args, botID)
	}
	query += ` ORDER BY bot_id ASC, name ASC, created_at ASC`
	rows, err := db.QueryContext(ctx, query, args...)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "读取凭据失败")
		return
	}
	out := []SecretView{}
	for rows.Next() {
		s, serr := scanSecretRow(rows)
		if serr != nil {
			continue
		}
		out = append(out, s.view())
	}
	rerr := rows.Err()
	rows.Close()
	if rerr != nil {
		writeErr(w, http.StatusInternalServerError, "读取凭据失败")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"secrets": out})
}

func (a *App) handleCreateSecret(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	db := a.db
	if db == nil {
		writeErr(w, http.StatusServiceUnavailable, "数据库不可用")
		return
	}
	var body struct {
		BotID    string `json:"botId"`
		Name     string `json:"name"`
		Provider string `json:"provider"`
		Value    string `json:"value"`
	}
	if err := w5DecodeBody(r, 1<<20, &body); err != nil {
		w5WriteBodyErr(w, err)
		return
	}
	botID := strings.TrimSpace(body.BotID)
	name := strings.TrimSpace(body.Name)
	provider := strings.ToLower(strings.TrimSpace(body.Provider))
	value := body.Value
	if !secretNameRe.MatchString(name) {
		writeErr(w, http.StatusBadRequest, "凭据名称需为大写字母开头的大写字母/数字/下划线（2–64 位）")
		return
	}
	if strings.TrimSpace(value) == "" {
		writeErr(w, http.StatusBadRequest, "凭据值不能为空")
		return
	}
	if len(value) > secretValueMaxBytes {
		writeErr(w, http.StatusBadRequest, "凭据值过大（上限 8KB）")
		return
	}
	if len(provider) > 40 {
		writeErr(w, http.StatusBadRequest, "provider 过长")
		return
	}
	if botID != "" {
		if n, _ := w5Count(ctx, db, `SELECT COUNT(*) FROM wy_bots WHERE id=? AND archived_at=''`, botID); n == 0 {
			writeErr(w, http.StatusBadRequest, "Bot 不存在")
			return
		}
	}
	if n, _ := w5Count(ctx, db, `SELECT COUNT(*) FROM wy_secrets WHERE owner_id='local' AND bot_id=? AND name=?`, botID, name); n > 0 {
		writeErr(w, http.StatusConflict, "同名凭据已存在")
		return
	}
	ct, err := crypto.EncryptSecret(value)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "加密凭据失败")
		return
	}
	now := nowISO()
	row := secretRow{
		ID:          newID("sec"),
		OwnerID:     "local",
		BotID:       botID,
		Name:        name,
		Provider:    provider,
		Ciphertext:  ct,
		Hint:        w5SecretHint(value),
		Fingerprint: w5SecretFingerprint(value),
		CreatedAt:   now,
		UpdatedAt:   now,
	}
	_, err = db.ExecContext(ctx,
		`INSERT INTO wy_secrets(id, owner_id, bot_id, name, provider, ciphertext, hint, fingerprint, created_at, updated_at, last_used_at)
		 VALUES(?,?,?,?,?,?,?,?,?,?,'')`,
		row.ID, row.OwnerID, row.BotID, row.Name, row.Provider, row.Ciphertext, row.Hint, row.Fingerprint, row.CreatedAt, row.UpdatedAt)
	if err != nil {
		if wyIsUniqueErr(err) {
			writeErr(w, http.StatusConflict, "同名凭据已存在")
			return
		}
		writeErr(w, http.StatusInternalServerError, "保存凭据失败")
		return
	}
	if box := a.secretBox(); box != nil {
		box.Register(value)
	}
	a.audit("bots-secret", "新增凭据 "+name, "", "", map[string]any{
		"action": "secret.create", "secretId": row.ID, "botId": botID, "provider": provider, "fingerprint": row.Fingerprint,
	})
	writeJSON(w, http.StatusCreated, map[string]any{"secret": row.view()})
}

func (a *App) loadSecret(ctx context.Context, id string) (*secretRow, error) {
	db := a.db
	if db == nil {
		return nil, errors.New("数据库不可用")
	}
	rows, err := db.QueryContext(ctx, `SELECT `+w5SecretCols+` FROM wy_secrets WHERE id=? AND owner_id='local'`, id)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	if !rows.Next() {
		if err := rows.Err(); err != nil {
			return nil, err
		}
		return nil, nil
	}
	return scanSecretRow(rows)
}

func (a *App) handlePatchSecret(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	id := strings.TrimSpace(r.PathValue("id"))
	if id == "" {
		writeErr(w, http.StatusBadRequest, "缺少凭据 ID")
		return
	}
	var body struct {
		Value      string  `json:"value"`
		KeepSecret bool    `json:"keepSecret"`
		Provider   *string `json:"provider"`
	}
	if err := w5DecodeBody(r, 1<<20, &body); err != nil {
		w5WriteBodyErr(w, err)
		return
	}
	row, err := a.loadSecret(ctx, id)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "读取凭据失败")
		return
	}
	if row == nil {
		writeErr(w, http.StatusNotFound, "凭据不存在")
		return
	}
	value := body.Value
	provider := row.Provider
	if body.Provider != nil {
		p := strings.ToLower(strings.TrimSpace(*body.Provider))
		if len(p) > 40 {
			writeErr(w, http.StatusBadRequest, "provider 过长")
			return
		}
		provider = p
	}
	now := nowISO()
	newValue := ""
	if strings.TrimSpace(value) != "" {
		if len(value) > secretValueMaxBytes {
			writeErr(w, http.StatusBadRequest, "凭据值过大（上限 8KB）")
			return
		}
		ct, cerr := crypto.EncryptSecret(value)
		if cerr != nil {
			writeErr(w, http.StatusInternalServerError, "加密凭据失败")
			return
		}
		row.Ciphertext = ct
		row.Hint = w5SecretHint(value)
		row.Fingerprint = w5SecretFingerprint(value)
		row.UpdatedAt = now
		newValue = value
	} else if body.KeepSecret || body.Provider != nil {
		if provider != row.Provider {
			row.Provider = provider
			row.UpdatedAt = now
		}
	} else {
		writeErr(w, http.StatusBadRequest, "缺少凭据值（保留旧值请传 keepSecret:true）")
		return
	}
	row.Provider = provider
	if _, err := a.db.ExecContext(ctx,
		`UPDATE wy_secrets SET provider=?, ciphertext=?, hint=?, fingerprint=?, updated_at=? WHERE id=? AND owner_id='local'`,
		row.Provider, row.Ciphertext, row.Hint, row.Fingerprint, row.UpdatedAt, row.ID); err != nil {
		writeErr(w, http.StatusInternalServerError, "更新凭据失败")
		return
	}
	if box := a.secretBox(); box != nil {
		if newValue != "" {
			box.Register(newValue)
		}
		box.Rebuild(ctx)
	}
	a.audit("bots-secret", "更新凭据 "+row.Name, "", "", map[string]any{
		"action": "secret.update", "secretId": row.ID, "botId": row.BotID, "provider": row.Provider, "fingerprint": row.Fingerprint, "valueChanged": newValue != "",
	})
	writeJSON(w, http.StatusOK, map[string]any{"secret": row.view()})
}

func (a *App) handleDeleteSecret(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	id := strings.TrimSpace(r.PathValue("id"))
	var body struct {
		Confirm bool `json:"confirm"`
	}
	data, rerr := w5ReadBody(r, 64*1024)
	if rerr != nil || len(bytes.TrimSpace(data)) == 0 || json.Unmarshal(data, &body) != nil || !body.Confirm {
		writeErr(w, http.StatusBadRequest, "删除凭据需确认")
		return
	}
	row, err := a.loadSecret(ctx, id)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "读取凭据失败")
		return
	}
	if row == nil {
		writeErr(w, http.StatusNotFound, "凭据不存在")
		return
	}
	if _, err := a.db.ExecContext(ctx, `DELETE FROM wy_secrets WHERE id=? AND owner_id='local'`, id); err != nil {
		writeErr(w, http.StatusInternalServerError, "删除凭据失败")
		return
	}
	if box := a.secretBox(); box != nil {
		box.Rebuild(ctx)
	}
	a.audit("bots-secret", "删除凭据 "+row.Name, "", "", map[string]any{
		"action": "secret.delete", "secretId": row.ID, "botId": row.BotID, "provider": row.Provider, "fingerprint": row.Fingerprint,
	})
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}
