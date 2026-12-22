package nebulaedeploy

import (
	"context"
	"database/sql"

	"github.com/nebula-console/nebula/internal/plugins/builtin"
)

type rowScanner interface {
	Scan(dest ...any) error
}

type singleRow struct {
	rows *sql.Rows
	err  error
}

func (r *singleRow) Scan(dest ...any) error {
	if r.err != nil {
		return r.err
	}
	defer r.rows.Close()
	if !r.rows.Next() {
		if err := r.rows.Err(); err != nil {
			return err
		}
		return sql.ErrNoRows
	}
	return r.rows.Scan(dest...)
}

// queryRowContext adapts QueryContext to a database/sql Row-like single scan.
func queryRowContext(ctx context.Context, db builtin.DBHandle, query string, args ...any) rowScanner {
	rows, err := db.QueryContext(ctx, query, args...)
	if err != nil {
		return &singleRow{err: err}
	}
	return &singleRow{rows: rows}
}
