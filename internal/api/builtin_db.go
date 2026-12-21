package api

import (
	"context"
	"database/sql"
	"errors"

	"github.com/nebula-console/nebula/internal/plugins/builtin"
	"github.com/nebula-console/nebula/internal/store"
)

// errDBRestoring is returned by builtinDB while the host database is being
// replaced by a backup restore (s.DB is temporarily nil). Plugin handlers map
// it to HTTP 503.
var errDBRestoring = errors.New("数据库恢复中，请稍后重试")

// builtinDB adapts the host *store.Store to builtin.DBHandle. Each call
// resolves s.DB.DB afresh so that after a backup restore swaps the database
// file and reopens it, plugins automatically talk to the new handle.
type builtinDB struct{ s *Server }

var _ builtin.DBHandle = (*builtinDB)(nil)

func (b *builtinDB) sqlDB() (*sql.DB, error) {
	if b == nil || b.s == nil || b.s.DB == nil || b.s.DB.DB == nil {
		return nil, errDBRestoring
	}
	return b.s.DB.DB, nil
}

func (b *builtinDB) ExecContext(ctx context.Context, query string, args ...any) (sql.Result, error) {
	db, err := b.sqlDB()
	if err != nil {
		return nil, err
	}
	return db.ExecContext(ctx, query, args...)
}

func (b *builtinDB) QueryContext(ctx context.Context, query string, args ...any) (*sql.Rows, error) {
	db, err := b.sqlDB()
	if err != nil {
		return nil, err
	}
	return db.QueryContext(ctx, query, args...)
}

func (b *builtinDB) BeginTx(ctx context.Context, opts *sql.TxOptions) (*sql.Tx, error) {
	db, err := b.sqlDB()
	if err != nil {
		return nil, err
	}
	return db.BeginTx(ctx, opts)
}

func (b *builtinDB) Generation() uint64 {
	if b == nil || b.s == nil {
		return 0
	}
	var st *store.Store = b.s.DB
	if st == nil {
		return 0
	}
	return st.Generation()
}
