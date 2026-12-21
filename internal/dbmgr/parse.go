package dbmgr

import (
	"bytes"
	"encoding/csv"
	"encoding/xml"
	"errors"
	"io"
	"strconv"
	"strings"
	"unicode/utf8"
)

// NullMarker is passed to psql via -P null so SQL NULLs can be told apart from
// empty strings in CSV output.
const NullMarker = "<<NEBULA_NULL_7f3a>>"

// ResultSet is a parsed tabular result.
type ResultSet struct {
	Columns []string
	Rows    [][]any // values are string or nil
}

// ParseCSV parses psql --csv output (with header) into a ResultSet. NULL
// markers become nil; quoted fields, embedded commas, newlines and doubled
// quotes are handled by encoding/csv.
func ParseCSV(data []byte) (*ResultSet, error) {
	data = bytes.TrimPrefix(data, []byte("\xef\xbb\xbf"))
	// Strip trailing blank lines only; encoding/csv handles embedded newlines.
	if len(bytes.TrimSpace(data)) == 0 {
		return &ResultSet{}, nil
	}
	r := csv.NewReader(bytes.NewReader(data))
	r.FieldsPerRecord = -1
	r.LazyQuotes = true
	r.ReuseRecord = false
	rs := &ResultSet{}
	first := true
	for {
		rec, err := r.Read()
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			return nil, errors.New("解析查询输出失败：" + err.Error())
		}
		if first {
			first = false
			rs.Columns = rec
			continue
		}
		row := make([]any, len(rec))
		for i, v := range rec {
			if v == NullMarker {
				row[i] = nil
			} else {
				row[i] = v
			}
		}
		rs.Rows = append(rs.Rows, row)
	}
	return rs, nil
}

// ParseCSVSections parses psql output containing multiple result sets delimited
// by lines of the form "__NEBULA_SEC_<name>__". Each section is parsed as CSV.
// Missing/empty sections yield an empty ResultSet.
func ParseCSVSections(data []byte, names ...string) (map[string]*ResultSet, error) {
	text := strings.ReplaceAll(string(data), "\r\n", "\n")
	out := map[string]*ResultSet{}
	for _, n := range names {
		out[n] = &ResultSet{}
	}
	known := map[string]bool{}
	for _, n := range names {
		known[n] = true
	}
	var cur string
	var buf strings.Builder
	flush := func() error {
		if cur == "" {
			return nil
		}
		rs, err := ParseCSV([]byte(buf.String()))
		if err != nil {
			return err
		}
		out[cur] = rs
		buf.Reset()
		return nil
	}
	for _, line := range strings.Split(text, "\n") {
		trimmed := strings.TrimSpace(line)
		if strings.HasPrefix(trimmed, "__NEBULA_SEC_") && strings.HasSuffix(trimmed, "__") {
			name := strings.TrimSuffix(strings.TrimPrefix(trimmed, "__NEBULA_SEC_"), "__")
			if known[name] {
				if err := flush(); err != nil {
					return nil, err
				}
				cur = name
				continue
			}
		}
		if cur != "" {
			buf.WriteString(line)
			buf.WriteByte('\n')
		}
	}
	if err := flush(); err != nil {
		return nil, err
	}
	return out, nil
}

// mysqlXMLResultSet is one <resultset> element of mysql --xml output.
type mysqlXMLResultSet struct {
	Statement string        `xml:"statement,attr"`
	Rows      []mysqlXMLRow `xml:"row"`
}

type mysqlXMLRow struct {
	Fields []mysqlXMLField `xml:"field"`
}

type mysqlXMLField struct {
	Name  string `xml:"name,attr"`
	Nil   string `xml:"http://www.w3.org/2001/XMLSchema-instance nil,attr"`
	Value string `xml:",chardata"`
}

// ParseMySQLXML parses mysql --xml output into one ResultSet per <resultset>.
// Empty result sets have no column metadata and are returned with Columns nil.
func ParseMySQLXML(data []byte) ([]*ResultSet, error) {
	trimmed := bytes.TrimSpace(data)
	if len(trimmed) == 0 {
		return nil, nil
	}
	// Some client versions prepend warnings or blank lines; find the XML start.
	idx := bytes.Index(trimmed, []byte("<?xml"))
	if idx < 0 {
		idx = bytes.Index(trimmed, []byte("<resultset"))
	}
	if idx < 0 {
		return nil, errors.New("MySQL 输出不是有效的 XML")
	}
	var parsed []mysqlXMLResultSet
	dec := xml.NewDecoder(bytes.NewReader(trimmed[idx:]))
	for {
		tok, err := dec.Token()
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			return nil, errors.New("解析 MySQL 查询输出失败：" + err.Error())
		}
		se, ok := tok.(xml.StartElement)
		if !ok || se.Name.Local != "resultset" {
			continue
		}
		var rss mysqlXMLResultSet
		if err := dec.DecodeElement(&rss, &se); err != nil {
			return nil, errors.New("解析 MySQL 查询输出失败：" + err.Error())
		}
		parsed = append(parsed, rss)
	}
	out := make([]*ResultSet, 0, len(parsed))
	for _, rss := range parsed {
		rs := &ResultSet{}
		for ri, row := range rss.Rows {
			vals := make([]any, len(row.Fields))
			for ci, f := range row.Fields {
				if ri == 0 {
					rs.Columns = append(rs.Columns, f.Name)
				}
				if strings.EqualFold(f.Nil, "true") || f.Nil == "1" {
					vals[ci] = nil
				} else {
					vals[ci] = f.Value
				}
			}
			rs.Rows = append(rs.Rows, vals)
		}
		out = append(out, rs)
	}
	return out, nil
}

// ParseTSV parses mysql --batch (non-raw) tab-separated output with a header
// row. In batch mode MySQL escapes backslash, tab and newline as \\, \t, \n
// and writes SQL NULL as the literal NULL.
func ParseTSV(data []byte) (*ResultSet, error) {
	text := strings.ReplaceAll(string(data), "\r\n", "\n")
	lines := strings.Split(text, "\n")
	// drop trailing empty lines
	for len(lines) > 0 && lines[len(lines)-1] == "" {
		lines = lines[:len(lines)-1]
	}
	if len(lines) == 0 {
		return &ResultSet{}, nil
	}
	rs := &ResultSet{}
	splitLine := func(line string) []string {
		parts := strings.Split(line, "\t")
		for i, p := range parts {
			parts[i] = unescapeMySQLTSV(p)
		}
		return parts
	}
	header := splitLine(lines[0])
	rs.Columns = header
	for _, line := range lines[1:] {
		cells := splitLine(line)
		row := make([]any, len(header))
		for i := range header {
			if i >= len(cells) {
				row[i] = nil
				continue
			}
			if cells[i] == "NULL" && !strings.Contains(line, "\\N") {
				// mysql --batch writes NULL unquoted; keep as nil unless the
				// sentinel \N was used.
				row[i] = nil
			} else {
				row[i] = cells[i]
			}
		}
		rs.Rows = append(rs.Rows, row)
	}
	return rs, nil
}

func unescapeMySQLTSV(s string) string {
	if !strings.Contains(s, "\\") {
		return s
	}
	var b strings.Builder
	for i := 0; i < len(s); i++ {
		if s[i] != '\\' || i+1 >= len(s) {
			b.WriteByte(s[i])
			continue
		}
		i++
		switch s[i] {
		case 't':
			b.WriteByte('\t')
		case 'n':
			b.WriteByte('\n')
		case 'r':
			b.WriteByte('\r')
		case '0':
			b.WriteByte(0)
		case '\\':
			b.WriteByte('\\')
		case 'N':
			b.WriteString("NULL")
		default:
			b.WriteByte(s[i])
		}
	}
	return b.String()
}

// FirstLine returns the first non-empty trimmed line of s (optionally truncated).
func FirstLine(s string, max int) string {
	for _, line := range strings.Split(strings.ReplaceAll(s, "\r\n", "\n"), "\n") {
		t := strings.TrimSpace(line)
		if t != "" {
			if max > 0 && utf8.RuneCountInString(t) > max {
				r := []rune(t)
				return string(r[:max]) + "…"
			}
			return t
		}
	}
	return ""
}

// PgErrorSummary extracts the human-readable first error line from psql stderr.
// It strips the "psql:<stdin>:N: " prefix and collapses the ERROR line.
func PgErrorSummary(stderr string) string {
	for _, line := range strings.Split(strings.ReplaceAll(stderr, "\r\n", "\n"), "\n") {
		t := strings.TrimSpace(line)
		if t == "" {
			continue
		}
		if idx := strings.Index(t, "ERROR:"); idx >= 0 {
			rest := strings.TrimSpace(t[idx+len("ERROR:"):])
			// append DETAIL/HINT line if present on following line handled by caller
			return rest
		}
		if strings.HasPrefix(t, "psql: error:") {
			return strings.TrimSpace(strings.TrimPrefix(t, "psql: error:"))
		}
		if strings.Contains(t, "could not connect") || strings.Contains(t, "FATAL:") {
			return t
		}
	}
	return FirstLine(stderr, 200)
}

// MySQLErrorSummary extracts and localizes the first error line from mysql stderr.
// e.g. "ERROR 1146 (42S02) at line 1: Table 'x' doesn't exist" →
// "Table 'x' doesn't exist（错误码 1146）".
func MySQLErrorSummary(stderr string) string {
	for _, line := range strings.Split(strings.ReplaceAll(stderr, "\r\n", "\n"), "\n") {
		t := strings.TrimSpace(line)
		if !strings.HasPrefix(t, "ERROR ") {
			continue
		}
		rest := strings.TrimPrefix(t, "ERROR ")
		code := rest
		if sp := strings.IndexAny(rest, " ("); sp > 0 {
			code = rest[:sp]
		}
		msg := rest
		if ci := strings.Index(rest, ": "); ci >= 0 {
			msg = strings.TrimSpace(rest[ci+2:])
		}
		return msg + "（MySQL 错误码 " + code + "）"
	}
	return FirstLine(stderr, 200)
}

// ParseTagAffected parses affected-row counts from PostgreSQL command tags such
// as "INSERT 0 3", "UPDATE 2", "DELETE 1", "COPY 5".
func ParseTagAffected(tag string) (int64, bool) {
	f := strings.Fields(strings.TrimSpace(tag))
	if len(f) == 0 {
		return 0, false
	}
	switch f[0] {
	case "INSERT":
		if len(f) >= 3 {
			if n, err := strconv.ParseInt(f[2], 10, 64); err == nil {
				return n, true
			}
		}
	case "UPDATE", "DELETE", "MERGE", "COPY", "FETCH", "MOVE":
		if len(f) >= 2 {
			if n, err := strconv.ParseInt(f[len(f)-1], 10, 64); err == nil {
				return n, true
			}
		}
	}
	return 0, false
}

// TruncateCell limits a cell string to max runes, appending an ellipsis when
// truncated. Non-string values pass through unchanged.
func TruncateCell(v any, max int) any {
	s, ok := v.(string)
	if !ok || max <= 0 {
		return v
	}
	if utf8.RuneCountInString(s) <= max {
		return s
	}
	r := []rune(s)
	return string(r[:max]) + "…"
}

// TruncateRows clips rows to at most max rows and reports whether clipping happened.
func TruncateRows(rs *ResultSet, max int) ([][]any, bool) {
	rows := make([][]any, 0, len(rs.Rows))
	for _, r := range rs.Rows {
		row := make([]any, len(r))
		copy(row, r)
		rows = append(rows, row)
	}
	if max > 0 && len(rows) > max {
		return rows[:max], true
	}
	return rows, false
}

// RowsToAny converts [][]any rows to []any slices for JSON (already []any elements).
func RowsToAny(rows [][]any) [][]any {
	if rows == nil {
		return [][]any{}
	}
	return rows
}
