package dbmgr

import (
	"strings"
	"time"
)

// SlowQueryEntry is a normalized slow-query row.
type SlowQueryEntry struct {
	Query   string  `json:"query"`
	Calls   int64   `json:"calls"`
	TotalMs float64 `json:"totalMs"`
	MeanMs  float64 `json:"meanMs"`
	Rows    int64   `json:"rows"`
}

// ActivityEntry is a current session/process.
type ActivityEntry struct {
	PID       string `json:"pid"`
	User      string `json:"user"`
	Database  string `json:"database"`
	State     string `json:"state"`
	Duration  string `json:"duration"`
	WaitEvent string `json:"waitEvent,omitempty"`
	Query     string `json:"query"`
}

// DatabaseStatEntry holds per-database counters.
type DatabaseStatEntry struct {
	Database     string `json:"database"`
	Backends     int64  `json:"backends"`
	XactCommit   int64  `json:"xactCommit"`
	XactRollback int64  `json:"xactRollback"`
	BlksRead     int64  `json:"blksRead"`
	BlksHit      int64  `json:"blksHit"`
	Deadlocks    int64  `json:"deadlocks"`
}

// SlowQueriesResult is the response of GET /slow-queries.
type SlowQueriesResult struct {
	Engine        string              `json:"engine"`
	Source        string              `json:"source"`
	Available     bool                `json:"available"`
	SlowQueries   []SlowQueryEntry    `json:"slowQueries"`
	Activity      []ActivityEntry     `json:"activity"`
	DatabaseStats []DatabaseStatEntry `json:"databaseStats"`
	Note          string              `json:"note,omitempty"`
}

func parseFloat(s string) float64 {
	f, _ := strconvParseFloat(strings.TrimSpace(s))
	return f
}

func strconvParseFloat(s string) (float64, error) {
	if s == "" {
		return 0, nil
	}
	var f float64
	var err error
	_, err = fmtSscan(s, &f)
	return f, err
}

// GetSlowQueries returns slow query statistics where available and falls back to
// current activity when pg_stat_statements / performance_schema is unavailable.
func (s *Service) GetSlowQueries(r Runner, c ConnSpec, database string, limit int) (*SlowQueriesResult, error) {
	if limit <= 0 {
		limit = 20
	}
	if limit > 100 {
		limit = 100
	}
	out := &SlowQueriesResult{
		Engine: c.Engine, SlowQueries: []SlowQueryEntry{}, Activity: []ActivityEntry{}, DatabaseStats: []DatabaseStatEntry{},
	}
	if c.Engine == EnginePostgreSQL {
		out.Source = "pg_stat_activity"
		out.Available = true
		// 1) Try pg_stat_statements.
		rs, err := s.runQueryRS(r, c, adminDB(c), "SELECT to_regclass('public.pg_stat_statements') AS t;", 15*time.Second)
		hasExt := err == nil && len(rs.Rows) > 0 && asString(rs.cell(rs.Rows[0], 0)) != ""
		if hasExt {
			q := "SELECT query, calls, total_exec_time, mean_exec_time, rows FROM pg_stat_statements ORDER BY mean_exec_time DESC NULLS LAST LIMIT " + itoa(limit) + ";"
			if srs, err := s.runQueryRS(r, c, adminDB(c), q, 20*time.Second); err == nil {
				iQ, iCalls, iTotal, iMean, iRows := srs.colIndex("query"), srs.colIndex("calls"), srs.colIndex("total_exec_time"), srs.colIndex("mean_exec_time"), srs.colIndex("rows")
				for _, row := range srs.Rows {
					out.SlowQueries = append(out.SlowQueries, SlowQueryEntry{
						Query: asString(srs.cell(row, iQ)), Calls: atoi64Safe(asString(srs.cell(row, iCalls))),
						TotalMs: parseFloat(asString(srs.cell(row, iTotal))), MeanMs: parseFloat(asString(srs.cell(row, iMean))),
						Rows: atoi64Safe(asString(srs.cell(row, iRows))),
					})
				}
				out.Source = "pg_stat_statements"
			} else {
				out.Note = "无法读取 pg_stat_statements（可能需要超级用户权限），已降级为当前活动查询"
			}
		} else {
			out.Note = "pg_stat_statements 扩展未启用，已降级为当前活动查询与数据库统计"
		}
		// 2) Current activity (long-running / active queries).
		actSQL := `SELECT pid::text AS pid, COALESCE(usename,'') AS usename, COALESCE(datname,'') AS datname,
  COALESCE(state,'') AS state, COALESCE(now() - query_start, interval '0')::text AS duration,
  COALESCE(wait_event_type,'') || COALESCE(wait_event,'') AS wait_event,
  left(query, 300) AS query
FROM pg_stat_activity
WHERE state IS NOT NULL AND state <> 'idle' AND pid <> pg_backend_pid()
ORDER BY query_start ASC NULLS LAST LIMIT ` + itoa(limit) + `;`
		if ars, err := s.runQueryRS(r, c, adminDB(c), actSQL, 20*time.Second); err == nil {
			iPid, iUser, iDB, iState := ars.colIndex("pid"), ars.colIndex("usename"), ars.colIndex("datname"), ars.colIndex("state")
			iDur, iWait, iQ := ars.colIndex("duration"), ars.colIndex("wait_event"), ars.colIndex("query")
			for _, row := range ars.Rows {
				out.Activity = append(out.Activity, ActivityEntry{
					PID: asString(ars.cell(row, iPid)), User: asString(ars.cell(row, iUser)), Database: asString(ars.cell(row, iDB)),
					State: asString(ars.cell(row, iState)), Duration: asString(ars.cell(row, iDur)),
					WaitEvent: asString(ars.cell(row, iWait)), Query: asString(ars.cell(row, iQ)),
				})
			}
		}
		// 3) Per-database statistics.
		dbSQL := `SELECT datname AS datname, numbackends, xact_commit, xact_rollback, blks_read, blks_hit, deadlocks
FROM pg_stat_database WHERE datname IS NOT NULL ORDER BY datname;`
		if drs, err := s.runQueryRS(r, c, adminDB(c), dbSQL, 20*time.Second); err == nil {
			iDB := drs.colIndex("datname")
			for _, row := range drs.Rows {
				out.DatabaseStats = append(out.DatabaseStats, DatabaseStatEntry{
					Database:     asString(drs.cell(row, iDB)),
					Backends:     atoi64Safe(asString(drs.cell(row, drs.colIndex("numbackends")))),
					XactCommit:   atoi64Safe(asString(drs.cell(row, drs.colIndex("xact_commit")))),
					XactRollback: atoi64Safe(asString(drs.cell(row, drs.colIndex("xact_rollback")))),
					BlksRead:     atoi64Safe(asString(drs.cell(row, drs.colIndex("blks_read")))),
					BlksHit:      atoi64Safe(asString(drs.cell(row, drs.colIndex("blks_hit")))),
					Deadlocks:    atoi64Safe(asString(drs.cell(row, drs.colIndex("deadlocks")))),
				})
			}
		}
		return out, nil
	}
	// MySQL / MariaDB
	out.Source = "processlist"
	out.Available = true
	plSQL := "SELECT ID AS pid, USER AS user, HOST AS host, COALESCE(DB,'') AS db, COMMAND AS command, TIME AS time, COALESCE(STATE,'') AS state, LEFT(COALESCE(INFO,''),300) AS info FROM information_schema.PROCESSLIST WHERE COMMAND <> 'Sleep' ORDER BY TIME DESC LIMIT " + itoa(limit) + ";"
	if prs, err := s.runQueryRS(r, c, "", plSQL, 15*time.Second); err == nil {
		iPid, iUser, iDB, iCmd, iTime, iState, iInfo := prs.colIndex("pid"), prs.colIndex("user"), prs.colIndex("db"), prs.colIndex("command"), prs.colIndex("time"), prs.colIndex("state"), prs.colIndex("info")
		for _, row := range prs.Rows {
			state := asString(prs.cell(row, iState))
			if state == "" {
				state = asString(prs.cell(row, iCmd))
			}
			out.Activity = append(out.Activity, ActivityEntry{
				PID: asString(prs.cell(row, iPid)), User: asString(prs.cell(row, iUser)), Database: asString(prs.cell(row, iDB)),
				State: state, Duration: asString(prs.cell(row, iTime)) + "s", Query: asString(prs.cell(row, iInfo)),
			})
		}
	} else {
		out.Available = false
		out.Note = "无法读取 information_schema.PROCESSLIST：" + err.Error()
		return out, nil
	}
	if database == "" {
		database = "mysql"
	}
	digestSQL := "SELECT LEFT(COALESCE(DIGEST_TEXT, QUERY_SAMPLE_TEXT, ''), 400) AS query_text, COUNT_STAR AS calls, SUM_TIMER_WAIT/1000000000 AS total_ms, AVG_TIMER_WAIT/1000000000 AS mean_ms, SUM_ROWS_EXAMINED AS rows_examined FROM performance_schema.events_statements_summary_by_digest WHERE DIGEST_TEXT IS NOT NULL ORDER BY AVG_TIMER_WAIT DESC LIMIT " + itoa(limit) + ";"
	if drs, err := s.runQueryRS(r, c, "", digestSQL, 15*time.Second); err == nil {
		iQ, iCalls, iTotal, iMean, iRows := drs.colIndex("query_text"), drs.colIndex("calls"), drs.colIndex("total_ms"), drs.colIndex("mean_ms"), drs.colIndex("rows_examined")
		for _, row := range drs.Rows {
			out.SlowQueries = append(out.SlowQueries, SlowQueryEntry{
				Query: asString(drs.cell(row, iQ)), Calls: atoi64Safe(asString(drs.cell(row, iCalls))),
				TotalMs: parseFloat(asString(drs.cell(row, iTotal))), MeanMs: parseFloat(asString(drs.cell(row, iMean))),
				Rows: atoi64Safe(asString(drs.cell(row, iRows))),
			})
		}
		out.Source = "performance_schema"
	} else {
		out.Note = "无法读取 performance_schema.events_statements_summary_by_digest（权限不足或未启用），仅显示当前进程列表"
	}
	return out, nil
}
