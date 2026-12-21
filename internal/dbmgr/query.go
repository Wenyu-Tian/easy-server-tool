package dbmgr

import (
	"strings"
	"time"
)

// QueryParams holds validated SQL console inputs.
type QueryParams struct {
	Engine     string
	Database   string
	SQL        string
	ReadOnly   bool
	MaxRows    int
	TimeoutSec int
}

// QueryResult is the result of executing a SQL console statement.
type QueryResult struct {
	OK           bool     `json:"ok"`
	Columns      []string `json:"columns"`
	Rows         [][]any  `json:"rows"`
	RowCount     int      `json:"rowCount"`
	AffectedRows *int64   `json:"affectedRows,omitempty"`
	DurationMs   int64    `json:"durationMs"`
	Truncated    bool     `json:"truncated"`
	Message      string   `json:"message,omitempty"`
	ReadOnly     bool     `json:"readonly"`
	Engine       string   `json:"engine"`
	Database     string   `json:"database"`
}

// ExecuteQuery runs a single SQL statement through psql / mysql via stdin.
func (s *Service) ExecuteQuery(r Runner, c ConnSpec, p QueryParams) (*QueryResult, error) {
	dbName := strings.TrimSpace(p.Database)
	if dbName == "" {
		if c.Engine == EnginePostgreSQL {
			dbName = "postgres"
		}
	} else {
		if _, err := ValidateIdent(dbName, "数据库名称"); err != nil {
			return nil, err
		}
	}
	maxRows := p.MaxRows
	if maxRows <= 0 {
		maxRows = 200
	}
	if maxRows > 1000 {
		maxRows = 1000
	}
	timeoutSec := p.TimeoutSec
	if timeoutSec <= 0 {
		timeoutSec = 10
	}
	if timeoutSec > 60 {
		timeoutSec = 60
	}
	stmt, err := ValidateSQL(c.Engine, p.SQL, p.ReadOnly)
	if err != nil {
		return nil, err
	}
	started := time.Now()
	res := &QueryResult{Engine: c.Engine, Database: dbName, ReadOnly: p.ReadOnly}
	var out sshpkgResult
	if c.Engine == EnginePostgreSQL {
		cmd, stdin := buildPGQueryExec(c, dbName, p.ReadOnly, timeoutSec, stmt)
		raw, err := s.execRaw(r, cmd, stdin, time.Duration(timeoutSec+3)*time.Second)
		if err != nil {
			return nil, s.mapQueryExecErr(err, res, timeoutSec, started)
		}
		out = sshpkgResult{Code: raw.Code, Stdout: raw.Stdout, Stderr: raw.Stderr}
	} else {
		cmd, stdin := buildMySQLQueryExec(c, dbName, p.ReadOnly, timeoutSec, stmt)
		raw, err := s.execRaw(r, cmd, stdin, time.Duration(timeoutSec+3)*time.Second)
		if err != nil {
			return nil, s.mapQueryExecErr(err, res, timeoutSec, started)
		}
		out = sshpkgResult{Code: raw.Code, Stdout: raw.Stdout, Stderr: raw.Stderr}
	}
	res.DurationMs = time.Since(started).Milliseconds()
	if out.Code != 0 {
		return nil, s.queryOutputError(c.Engine, out.Stderr, out.Stdout, timeoutSec)
	}
	if c.Engine == EnginePostgreSQL {
		if IsQuerySQL(c.Engine, stmt) {
			rs, perr := ParseCSV([]byte(out.Stdout))
			if perr != nil {
				return nil, errWithDetails(502, "解析查询结果失败", FirstLine(out.Stdout, 300))
			}
			rows, truncated := TruncateRows(rs, maxRows)
			res.OK = true
			res.Columns = rs.Columns
			if res.Columns == nil {
				res.Columns = []string{}
			}
			res.Rows = rows
			res.RowCount = len(rows)
			res.Truncated = truncated
			if res.Columns == nil {
				res.Columns = []string{}
			}
			return res, nil
		}
		tag := strings.TrimSpace(out.Stdout)
		if tag == "" {
			tag = "OK"
		}
		res.OK = true
		res.Columns = []string{}
		res.Rows = [][]any{}
		res.Message = tag
		if n, ok := ParseTagAffected(tag); ok {
			res.AffectedRows = &n
			res.RowCount = int(n)
		}
		return res, nil
	}
	// MySQL XML output
	sets, perr := ParseMySQLXML([]byte(out.Stdout))
	if perr != nil {
		return nil, errWithDetails(502, "解析 MySQL 查询结果失败", FirstLine(out.Stdout, 300))
	}
	res.Columns = []string{}
	res.Rows = [][]any{}
	var main *ResultSet
	var affected *int64
	for _, rs := range sets {
		if len(rs.Columns) == 1 && rs.Columns[0] == "__nebula_affected_rows" {
			if len(rs.Rows) > 0 && len(rs.Rows[0]) > 0 {
				n := int64(atoiSafe(asString(rs.Rows[0][0])))
				if n >= 0 {
					affected = &n
				}
			}
			continue
		}
		if main == nil && len(rs.Columns) > 0 {
			main = rs
		}
	}
	if main != nil {
		rows, truncated := TruncateRows(main, maxRows)
		res.Columns = main.Columns
		res.Rows = rows
		res.RowCount = len(rows)
		res.Truncated = truncated
		res.OK = true
		return res, nil
	}
	res.OK = true
	if affected != nil {
		res.AffectedRows = affected
		res.RowCount = int(*affected)
		res.Message = "OK"
	} else if IsQuerySQL(c.Engine, stmt) {
		res.Message = "查询成功，无返回行"
	} else {
		res.Message = "OK"
	}
	return res, nil
}

// sshpkgResult is a local alias to avoid repeating the sshpkg import in
// signatures above.
type sshpkgResult struct {
	Code   int
	Stdout string
	Stderr string
}

func (s *Service) mapQueryExecErr(err error, res *QueryResult, timeoutSec int, started time.Time) error {
	res.DurationMs = time.Since(started).Milliseconds()
	if err == nil {
		return nil
	}
	msg := err.Error()
	if strings.Contains(msg, "超时") {
		return errBad("SQL 执行超时（超过 " + itoa(timeoutSec) + " 秒）")
	}
	if oe, ok := asOpError(err); ok {
		return oe
	}
	return err
}

func (s *Service) queryOutputError(engine, stderr, stdout string, timeoutSec int) error {
	details := strings.TrimSpace(stderr)
	if details == "" {
		details = strings.TrimSpace(stdout)
	}
	low := strings.ToLower(details)
	if strings.Contains(low, "statement timeout") || strings.Contains(low, "max_execution_time exceeded") || strings.Contains(low, "execution was interrupted") {
		return errWithDetails(400, "SQL 执行超时（超过 "+itoa(timeoutSec)+" 秒）", details)
	}
	var summary string
	if engine == EnginePostgreSQL {
		summary = PgErrorSummary(details)
	} else {
		summary = MySQLErrorSummary(details)
	}
	if summary == "" {
		summary = FirstLine(details, 160)
	}
	return errWithDetails(400, "SQL 错误："+summary, details)
}
