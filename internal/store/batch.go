package store

import (
	"database/sql"
	"errors"
)

// BatchHistoryEntry is one persisted batch execution row.
type BatchHistoryEntry struct {
	Seq       int64
	ID        string
	StartedAt string
	Payload   string
}

// SaveBatchHistory upserts an execution payload into batch_history and trims
// the table to the most recent `keep` rows (ordered by seq, newest kept).
func (s *Store) SaveBatchHistory(id, startedAt, payload string) error {
	if s == nil || s.DB == nil {
		return errors.New("数据库未初始化")
	}
	s.Lock()
	defer s.Unlock()
	if _, err := s.DB.Exec(
		`INSERT INTO batch_history(id, started_at, payload) VALUES(?,?,?)
		 ON CONFLICT(id) DO UPDATE SET started_at=excluded.started_at, payload=excluded.payload`,
		id, startedAt, payload,
	); err != nil {
		return err
	}
	if keep := 50; keep > 0 {
		if _, err := s.DB.Exec(
			`DELETE FROM batch_history WHERE seq NOT IN (SELECT seq FROM batch_history ORDER BY seq DESC LIMIT ?)`,
			keep,
		); err != nil {
			return err
		}
	}
	return nil
}

// ListBatchHistory returns persisted batch executions ordered by started_at ascending.
func (s *Store) ListBatchHistory() ([]BatchHistoryEntry, error) {
	if s == nil || s.DB == nil {
		return nil, nil
	}
	rows, err := s.DB.Query(`SELECT seq, id, started_at, payload FROM batch_history ORDER BY started_at ASC, seq ASC`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []BatchHistoryEntry
	for rows.Next() {
		var e BatchHistoryEntry
		if err := rows.Scan(&e.Seq, &e.ID, &e.StartedAt, &e.Payload); err != nil {
			return nil, err
		}
		out = append(out, e)
	}
	if err := rows.Err(); err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return out, nil
		}
		return nil, err
	}
	return out, nil
}
