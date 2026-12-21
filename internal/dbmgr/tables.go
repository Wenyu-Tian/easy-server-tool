package dbmgr

import (
	"fmt"
	"regexp"
	"strconv"
	"strings"
	"time"
)

// TableInfo describes a table/view/sequence in a database.
type TableInfo struct {
	Schema    string `json:"schema"`
	Name      string `json:"name"`
	Type      string `json:"type"` // table | view | materialized_view | sequence | foreign_table
	Rows      int64  `json:"rows"`
	SizeBytes int64  `json:"sizeBytes"`
	SizeHuman string `json:"sizeHuman"`
	Comment   string `json:"comment,omitempty"`
	Columns   int    `json:"columns,omitempty"`
}

type TablesResult struct {
	Engine   string      `json:"engine"`
	Database string      `json:"database"`
	Tables   []TableInfo `json:"tables"`
}

// ListTables lists user tables/views/sequences in a database.
func (s *Service) ListTables(r Runner, c ConnSpec, database string) (*TablesResult, error) {
	dbName, err := ValidateIdent(database, "数据库名称")
	if err != nil {
		return nil, err
	}
	out := &TablesResult{Engine: c.Engine, Database: dbName, Tables: []TableInfo{}}
	if c.Engine == EnginePostgreSQL {
		ok, err := s.pgDatabaseExists(r, c, dbName)
		if err != nil {
			return nil, err
		}
		if !ok {
			return nil, errNotFound("数据库「" + dbName + "」不存在")
		}
		sql := `SELECT n.nspname AS schema, c.relname AS name,
  CASE c.relkind WHEN 'r' THEN 'table' WHEN 'p' THEN 'table' WHEN 'v' THEN 'view'
    WHEN 'm' THEN 'materialized_view' WHEN 'S' THEN 'sequence' WHEN 'f' THEN 'foreign_table'
    ELSE 'table' END AS type,
  CASE WHEN c.relkind IN ('r','p','m') AND c.reltuples >= 0 THEN c.reltuples::bigint ELSE 0 END AS est_rows,
  CASE WHEN c.relkind IN ('r','p','m','S') THEN pg_total_relation_size(c.oid) ELSE 0 END AS size_bytes,
  COALESCE(obj_description(c.oid, 'pg_class'), '') AS comment,
  CASE WHEN c.relkind IN ('r','p','v','m','f') THEN
    (SELECT count(*) FROM pg_attribute a WHERE a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped)
    ELSE 0 END AS col_count
FROM pg_class c
JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE c.relkind IN ('r','p','v','m','S','f')
  AND n.nspname NOT IN ('pg_catalog', 'information_schema')
  AND n.nspname NOT LIKE 'pg_toast%'
  AND n.nspname NOT LIKE 'pg_temp%'
ORDER BY n.nspname, c.relname;`
		rs, err := s.runQueryRS(r, c, dbName, sql, 25*time.Second)
		if err != nil {
			return nil, err
		}
		iSchema, iName, iType := rs.colIndex("schema"), rs.colIndex("name"), rs.colIndex("type")
		iRows, iSize, iComment, iCols := rs.colIndex("est_rows"), rs.colIndex("size_bytes"), rs.colIndex("comment"), rs.colIndex("col_count")
		for _, row := range rs.Rows {
			size := atoi64Safe(asString(rs.cell(row, iSize)))
			out.Tables = append(out.Tables, TableInfo{
				Schema: asString(rs.cell(row, iSchema)), Name: asString(rs.cell(row, iName)),
				Type: asString(rs.cell(row, iType)), Rows: atoi64Safe(asString(rs.cell(row, iRows))),
				SizeBytes: size, SizeHuman: FormatBytes(size), Comment: asString(rs.cell(row, iComment)),
				Columns: atoiSafe(asString(rs.cell(row, iCols))),
			})
		}
		return out, nil
	}
	// MySQL / MariaDB
	ok, err := s.mysqlDatabaseExists(r, c, dbName)
	if err != nil {
		return nil, err
	}
	if !ok {
		return nil, errNotFound("数据库「" + dbName + "」不存在")
	}
	dbLit := QuoteMySQLString(dbName)
	sql := `SELECT TABLE_SCHEMA AS db_schema, TABLE_NAME AS name, TABLE_TYPE AS table_type,
  COALESCE(TABLE_ROWS, 0) AS est_rows,
  COALESCE(DATA_LENGTH, 0) + COALESCE(INDEX_LENGTH, 0) AS size_bytes,
  COALESCE(TABLE_COMMENT, '') AS comment,
  (SELECT COUNT(*) FROM information_schema.COLUMNS col WHERE col.TABLE_SCHEMA = t.TABLE_SCHEMA AND col.TABLE_NAME = t.TABLE_NAME) AS col_count
FROM information_schema.TABLES t
WHERE TABLE_SCHEMA = ` + dbLit + `
ORDER BY TABLE_NAME;`
	rs, err := s.runQueryRS(r, c, dbName, sql, 25*time.Second)
	if err != nil {
		return nil, err
	}
	iSchema, iName, iType := rs.colIndex("db_schema"), rs.colIndex("name"), rs.colIndex("table_type")
	iRows, iSize, iComment, iCols := rs.colIndex("est_rows"), rs.colIndex("size_bytes"), rs.colIndex("comment"), rs.colIndex("col_count")
	for _, row := range rs.Rows {
		ttype := "table"
		switch strings.ToUpper(asString(rs.cell(row, iType))) {
		case "VIEW":
			ttype = "view"
		case "SEQUENCE":
			ttype = "sequence"
		}
		size := atoi64Safe(asString(rs.cell(row, iSize)))
		comment := asString(rs.cell(row, iComment))
		if ttype == "view" && comment == "VIEW" {
			comment = ""
		}
		out.Tables = append(out.Tables, TableInfo{
			Schema: asString(rs.cell(row, iSchema)), Name: asString(rs.cell(row, iName)), Type: ttype,
			Rows: atoi64Safe(asString(rs.cell(row, iRows))), SizeBytes: size, SizeHuman: FormatBytes(size),
			Comment: comment, Columns: atoiSafe(asString(rs.cell(row, iCols))),
		})
	}
	return out, nil
}

// ColumnInfo describes a table column.
type ColumnInfo struct {
	Name          string  `json:"name"`
	Type          string  `json:"type"`
	Nullable      bool    `json:"nullable"`
	DefaultValue  *string `json:"defaultValue,omitempty"`
	PrimaryKey    bool    `json:"primaryKey"`
	Unique        bool    `json:"unique"`
	Comment       string  `json:"comment,omitempty"`
	MaxLength     *int64  `json:"maxLength,omitempty"`
	AutoIncrement bool    `json:"autoIncrement"`
}

// IndexInfo describes an index.
type IndexInfo struct {
	Name       string   `json:"name"`
	Columns    []string `json:"columns"`
	Unique     bool     `json:"unique"`
	Primary    bool     `json:"primary"`
	Type       string   `json:"type,omitempty"`
	Definition string   `json:"definition,omitempty"`
}

// ForeignKeyInfo describes a foreign-key constraint.
type ForeignKeyInfo struct {
	Name       string   `json:"name"`
	Columns    []string `json:"columns"`
	RefSchema  string   `json:"refSchema,omitempty"`
	RefTable   string   `json:"refTable"`
	RefColumns []string `json:"refColumns"`
	OnDelete   string   `json:"onDelete,omitempty"`
}

// TableSchema is the full structure of one table.
type TableSchema struct {
	Engine       string           `json:"engine"`
	Database     string           `json:"database"`
	Schema       string           `json:"schema"`
	Table        string           `json:"table"`
	Type         string           `json:"type,omitempty"`
	Columns      []ColumnInfo     `json:"columns"`
	Indexes      []IndexInfo      `json:"indexes"`
	ForeignKeys  []ForeignKeyInfo `json:"foreignKeys"`
	DDL          string           `json:"ddl,omitempty"`
	DDLGenerated bool             `json:"ddlGenerated,omitempty"`
}

func splitCols(s string) []string {
	if s == "" {
		return []string{}
	}
	parts := strings.Split(s, "\x1f")
	out := make([]string, 0, len(parts))
	for _, p := range parts {
		if p != "" {
			out = append(out, p)
		}
	}
	return out
}

// pgTableRegclass returns the safely-quoted regclass literal for schema.table.
func pgTableRegclass(schema, table string) string {
	return QuotePgLiteral(QuotePGIdent(schema) + "." + QuotePGIdent(table))
}

// GetTableSchema returns columns, indexes, foreign keys and a DDL summary.
func (s *Service) GetTableSchema(r Runner, c ConnSpec, database, schema, table string) (*TableSchema, error) {
	dbName, err := ValidateIdent(database, "数据库名称")
	if err != nil {
		return nil, err
	}
	tbl, err := ValidateIdent(table, "表名")
	if err != nil {
		return nil, err
	}
	if c.Engine == EnginePostgreSQL {
		if schema == "" {
			schema = "public"
		}
		schema, err = ValidateIdent(schema, "Schema 名称")
		if err != nil {
			return nil, err
		}
		ok, err := s.pgDatabaseExists(r, c, dbName)
		if err != nil {
			return nil, err
		}
		if !ok {
			return nil, errNotFound("数据库「" + dbName + "」不存在")
		}
		reg := pgTableRegclass(schema, tbl)
		schemaLit := QuotePgLiteral(schema)
		tableLit := QuotePgLiteral(tbl)
		script := fmt.Sprintf(`\echo __NEBULA_SEC_columns__
SELECT c.column_name AS name, c.data_type AS data_type, c.is_nullable AS is_nullable,
       c.column_default AS column_default, c.character_maximum_length AS max_length,
       COALESCE(c.is_identity, 'NO') AS is_identity,
       COALESCE(col_description(format('%%I.%%I', c.table_schema, c.table_name)::regclass, c.ordinal_position), '') AS comment
FROM information_schema.columns c
WHERE c.table_schema = %s AND c.table_name = %s
ORDER BY c.ordinal_position;
\echo __NEBULA_SEC_meta__
SELECT c.relkind AS relkind FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE n.nspname = %s AND c.relname = %s;
\echo __NEBULA_SEC_pk__
SELECT a.attname AS col
FROM pg_index i
JOIN LATERAL unnest(i.indkey) WITH ORDINALITY AS k(attnum, ord) ON true
JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = k.attnum
WHERE i.indrelid = %s::regclass AND i.indisprimary
ORDER BY k.ord;
\echo __NEBULA_SEC_indexes__
SELECT ci.relname AS name, i.indisunique AS is_unique, i.indisprimary AS is_primary,
  am.amname AS index_type, pg_get_indexdef(i.indexrelid) AS definition,
  (SELECT string_agg(a.attname, chr(31) ORDER BY k.ord) FROM unnest(i.indkey) WITH ORDINALITY AS k(attnum, ord)
     JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = k.attnum) AS cols
FROM pg_index i
JOIN pg_class ci ON ci.oid = i.indexrelid
JOIN pg_am am ON am.oid = ci.relam
WHERE i.indrelid = %s::regclass
ORDER BY i.indisprimary DESC, ci.relname;
\echo __NEBULA_SEC_fks__
SELECT con.conname AS name,
  (SELECT string_agg(a.attname, chr(31) ORDER BY k.ord) FROM unnest(con.conkey) WITH ORDINALITY AS k(attnum, ord)
     JOIN pg_attribute a ON a.attrelid = con.conrelid AND a.attnum = k.attnum) AS cols,
  ns2.nspname AS ref_schema, cl2.relname AS ref_table,
  (SELECT string_agg(a.attname, chr(31) ORDER BY k.ord) FROM unnest(con.confkey) WITH ORDINALITY AS k(attnum, ord)
     JOIN pg_attribute a ON a.attrelid = con.confrelid AND a.attnum = k.attnum) AS ref_cols,
  con.confdeltype AS on_delete
FROM pg_constraint con
JOIN pg_class cl2 ON cl2.oid = con.confrelid
JOIN pg_namespace ns2 ON ns2.oid = cl2.relnamespace
WHERE con.contype = 'f' AND con.conrelid = %s::regclass
ORDER BY con.conname;
`, schemaLit, tableLit, schemaLit, tableLit, reg, reg, reg)
		cmd, stdin := buildPGScriptExec(c, dbName, script)
		res, err := s.execRaw(r, cmd, stdin, 30*time.Second)
		if err != nil {
			return nil, err
		}
		if res.Code != 0 {
			details := strings.TrimSpace(res.Stderr)
			low := strings.ToLower(details)
			if strings.Contains(low, "does not exist") && (strings.Contains(low, "relation") || strings.Contains(low, "table") || strings.Contains(low, "database")) {
				if strings.Contains(low, "database") {
					return nil, errNotFound("数据库「" + dbName + "」不存在")
				}
				return nil, errNotFound("表「" + schema + "." + tbl + "」不存在")
			}
			return nil, execResultError(res, c.Engine, "读取表结构失败：")
		}
		secs, perr := ParseCSVSections([]byte(res.Stdout), "columns", "meta", "pk", "indexes", "fks")
		if perr != nil {
			return nil, errWithDetails(502, "解析表结构输出失败", strings.TrimSpace(res.Stdout))
		}
		if len(secs["meta"].Rows) == 0 && len(secs["columns"].Rows) == 0 {
			return nil, errNotFound("表「" + schema + "." + tbl + "」不存在")
		}
		ts := &TableSchema{Engine: c.Engine, Database: dbName, Schema: schema, Table: tbl, Columns: []ColumnInfo{}, Indexes: []IndexInfo{}, ForeignKeys: []ForeignKeyInfo{}}
		if len(secs["meta"].Rows) > 0 {
			switch asString(secs["meta"].Rows[0][0]) {
			case "r", "p", "f":
				ts.Type = "table"
			case "v":
				ts.Type = "view"
			case "m":
				ts.Type = "materialized_view"
			case "S":
				ts.Type = "sequence"
			}
		}
		pkCols := map[string]bool{}
		for _, row := range secs["pk"].Rows {
			if len(row) > 0 {
				pkCols[asString(row[0])] = true
			}
		}
		// indexes first so we can flag unique single-column indexes.
		for _, row := range secs["indexes"].Rows {
			cols := splitCols(asString(secs["indexes"].cell(row, secs["indexes"].colIndex("cols"))))
			ix := IndexInfo{
				Name:       asString(secs["indexes"].cell(row, secs["indexes"].colIndex("name"))),
				Columns:    cols,
				Unique:     asBool(secs["indexes"].cell(row, secs["indexes"].colIndex("is_unique"))),
				Primary:    asBool(secs["indexes"].cell(row, secs["indexes"].colIndex("is_primary"))),
				Type:       asString(secs["indexes"].cell(row, secs["indexes"].colIndex("index_type"))),
				Definition: asString(secs["indexes"].cell(row, secs["indexes"].colIndex("definition"))),
			}
			ts.Indexes = append(ts.Indexes, ix)
		}
		uniqueCols := map[string]bool{}
		for _, ix := range ts.Indexes {
			if ix.Unique && len(ix.Columns) == 1 {
				uniqueCols[ix.Columns[0]] = true
			}
		}
		cRS := secs["columns"]
		iName, iType, iNull, iDef := cRS.colIndex("name"), cRS.colIndex("data_type"), cRS.colIndex("is_nullable"), cRS.colIndex("column_default")
		iMax, iIdent, iComment := cRS.colIndex("max_length"), cRS.colIndex("is_identity"), cRS.colIndex("comment")
		for _, row := range cRS.Rows {
			name := asString(cRS.cell(row, iName))
			typ := asString(cRS.cell(row, iType))
			col := ColumnInfo{Name: name, Type: typ, Nullable: strings.EqualFold(asString(cRS.cell(row, iNull)), "YES")}
			if v := cRS.cell(row, iDef); v != nil {
				s := asString(v)
				col.DefaultValue = &s
				if strings.HasPrefix(strings.ToLower(strings.TrimSpace(s)), "nextval(") {
					col.AutoIncrement = true
				}
			}
			if strings.EqualFold(asString(cRS.cell(row, iIdent)), "YES") {
				col.AutoIncrement = true
			}
			if v := cRS.cell(row, iMax); v != nil && asString(v) != "" {
				if n, err := strconv.ParseInt(asString(v), 10, 64); err == nil {
					col.MaxLength = &n
					if n > 0 && (typ == "character varying" || typ == "character" || typ == "bit") {
						col.Type = fmt.Sprintf("%s(%d)", typ, n)
					}
				}
			}
			col.Comment = asString(cRS.cell(row, iComment))
			col.PrimaryKey = pkCols[name]
			col.Unique = uniqueCols[name]
			ts.Columns = append(ts.Columns, col)
		}
		fRS := secs["fks"]
		for _, row := range fRS.Rows {
			fk := ForeignKeyInfo{
				Name:       asString(fRS.cell(row, fRS.colIndex("name"))),
				Columns:    splitCols(asString(fRS.cell(row, fRS.colIndex("cols")))),
				RefSchema:  asString(fRS.cell(row, fRS.colIndex("ref_schema"))),
				RefTable:   asString(fRS.cell(row, fRS.colIndex("ref_table"))),
				RefColumns: splitCols(asString(fRS.cell(row, fRS.colIndex("ref_cols")))),
			}
			switch asString(fRS.cell(row, fRS.colIndex("on_delete"))) {
			case "a":
				fk.OnDelete = "NO ACTION"
			case "r":
				fk.OnDelete = "RESTRICT"
			case "c":
				fk.OnDelete = "CASCADE"
			case "n":
				fk.OnDelete = "SET NULL"
			case "d":
				fk.OnDelete = "SET DEFAULT"
			}
			ts.ForeignKeys = append(ts.ForeignKeys, fk)
		}
		ts.DDL = buildPGDDL(ts)
		ts.DDLGenerated = true
		return ts, nil
	}
	// MySQL / MariaDB
	if schema == "" {
		schema = dbName
	}
	schema, err = ValidateIdent(schema, "Schema 名称")
	if err != nil {
		return nil, err
	}
	ok, err := s.mysqlDatabaseExists(r, c, dbName)
	if err != nil {
		return nil, err
	}
	if !ok {
		return nil, errNotFound("数据库「" + dbName + "」不存在")
	}
	dbLit := QuoteMySQLString(dbName)
	tblLit := QuoteMySQLString(tbl)
	script := mysqlSectionMarker("columns") + fmt.Sprintf(`SELECT COLUMN_NAME AS name, COLUMN_TYPE AS type, IS_NULLABLE AS is_nullable,
  COLUMN_DEFAULT AS column_default, COLUMN_KEY AS column_key, COALESCE(EXTRA,'') AS extra,
  COALESCE(COLUMN_COMMENT,'') AS comment, CHARACTER_MAXIMUM_LENGTH AS max_length
FROM information_schema.COLUMNS
WHERE TABLE_SCHEMA = %s AND TABLE_NAME = %s
ORDER BY ORDINAL_POSITION;
`, dbLit, tblLit) + mysqlSectionMarker("indexes") + fmt.Sprintf(`SELECT INDEX_NAME AS name, NON_UNIQUE AS non_unique, COLUMN_NAME AS col,
  SEQ_IN_INDEX AS seq, INDEX_TYPE AS index_type
FROM information_schema.STATISTICS
WHERE TABLE_SCHEMA = %s AND TABLE_NAME = %s
ORDER BY INDEX_NAME, SEQ_IN_INDEX;
`, dbLit, tblLit) + mysqlSectionMarker("fks") + fmt.Sprintf(`SELECT k.CONSTRAINT_NAME AS name, k.COLUMN_NAME AS col, k.ORDINAL_POSITION AS seq,
  k.REFERENCED_TABLE_SCHEMA AS ref_schema, k.REFERENCED_TABLE_NAME AS ref_table, k.REFERENCED_COLUMN_NAME AS ref_col,
  COALESCE(r.DELETE_RULE, '') AS on_delete
FROM information_schema.KEY_COLUMN_USAGE k
LEFT JOIN information_schema.REFERENTIAL_CONSTRAINTS r
  ON r.CONSTRAINT_SCHEMA = k.CONSTRAINT_SCHEMA AND r.CONSTRAINT_NAME = k.CONSTRAINT_NAME AND r.TABLE_NAME = k.TABLE_NAME
WHERE k.TABLE_SCHEMA = %s AND k.TABLE_NAME = %s AND k.REFERENCED_TABLE_NAME IS NOT NULL
ORDER BY k.CONSTRAINT_NAME, k.ORDINAL_POSITION;
`, dbLit, tblLit) + mysqlSectionMarker("ddl") + "SHOW CREATE TABLE " + QuoteMySQLIdent(dbName) + "." + QuoteMySQLIdent(tbl) + ";\n"
	secs, err := s.mysqlSections(r, c, dbName, script, 25*time.Second)
	if err != nil {
		if oe, ok := asOpError(err); ok && strings.Contains(strings.ToLower(oe.Details), "doesn't exist") {
			return nil, errNotFound("表「" + tbl + "」不存在")
		}
		return nil, err
	}
	ts := &TableSchema{Engine: c.Engine, Database: dbName, Schema: schema, Table: tbl, Type: "table", Columns: []ColumnInfo{}, Indexes: []IndexInfo{}, ForeignKeys: []ForeignKeyInfo{}}
	cRS := secs["columns"]
	if cRS == nil || len(cRS.Rows) == 0 {
		return nil, errNotFound("表「" + tbl + "」不存在")
	}
	// indexes
	ixRS := secs["indexes"]
	ixIndex := map[string]int{}
	for _, row := range ixRS.Rows {
		name := asString(ixRS.cell(row, ixRS.colIndex("name")))
		idx, ok := ixIndex[name]
		if !ok {
			idx = len(ts.Indexes)
			ixIndex[name] = idx
			ts.Indexes = append(ts.Indexes, IndexInfo{
				Name:    name,
				Columns: []string{},
				Unique:  asString(ixRS.cell(row, ixRS.colIndex("non_unique"))) == "0",
				Primary: name == "PRIMARY",
				Type:    asString(ixRS.cell(row, ixRS.colIndex("index_type"))),
			})
		}
		ts.Indexes[idx].Columns = append(ts.Indexes[idx].Columns, asString(ixRS.cell(row, ixRS.colIndex("col"))))
	}
	uniqueCols := map[string]bool{}
	for _, ix := range ts.Indexes {
		if ix.Unique && len(ix.Columns) == 1 {
			uniqueCols[ix.Columns[0]] = true
		}
	}
	iName, iType, iNull, iDef := cRS.colIndex("name"), cRS.colIndex("type"), cRS.colIndex("is_nullable"), cRS.colIndex("column_default")
	iKey, iExtra, iComment, iMax := cRS.colIndex("column_key"), cRS.colIndex("extra"), cRS.colIndex("comment"), cRS.colIndex("max_length")
	for _, row := range cRS.Rows {
		name := asString(cRS.cell(row, iName))
		col := ColumnInfo{
			Name:     name,
			Type:     asString(cRS.cell(row, iType)),
			Nullable: strings.EqualFold(asString(cRS.cell(row, iNull)), "YES"),
			Comment:  asString(cRS.cell(row, iComment)),
		}
		if v := cRS.cell(row, iDef); v != nil {
			s := asString(v)
			col.DefaultValue = &s
		}
		key := strings.ToUpper(asString(cRS.cell(row, iKey)))
		col.PrimaryKey = key == "PRI"
		col.Unique = key == "UNI" || uniqueCols[name]
		col.AutoIncrement = strings.Contains(strings.ToLower(asString(cRS.cell(row, iExtra))), "auto_increment")
		if v := cRS.cell(row, iMax); v != nil && asString(v) != "" {
			if n, err := strconv.ParseInt(asString(v), 10, 64); err == nil {
				col.MaxLength = &n
			}
		}
		ts.Columns = append(ts.Columns, col)
	}
	// foreign keys
	fRS := secs["fks"]
	fkIndex := map[string]int{}
	for _, row := range fRS.Rows {
		name := asString(fRS.cell(row, fRS.colIndex("name")))
		idx, ok := fkIndex[name]
		if !ok {
			idx = len(ts.ForeignKeys)
			fkIndex[name] = idx
			ts.ForeignKeys = append(ts.ForeignKeys, ForeignKeyInfo{
				Name: name, Columns: []string{}, RefSchema: asString(fRS.cell(row, fRS.colIndex("ref_schema"))),
				RefTable: asString(fRS.cell(row, fRS.colIndex("ref_table"))), RefColumns: []string{},
				OnDelete: asString(fRS.cell(row, fRS.colIndex("on_delete"))),
			})
		}
		ts.ForeignKeys[idx].Columns = append(ts.ForeignKeys[idx].Columns, asString(fRS.cell(row, fRS.colIndex("col"))))
		ts.ForeignKeys[idx].RefColumns = append(ts.ForeignKeys[idx].RefColumns, asString(fRS.cell(row, fRS.colIndex("ref_col"))))
	}
	// DDL from SHOW CREATE TABLE
	if ddlRS := secs["ddl"]; ddlRS != nil && len(ddlRS.Rows) > 0 && len(ddlRS.Rows[0]) >= 2 {
		ddl := asString(ddlRS.Rows[0][1])
		if !strings.Contains(ddl, "\n") && strings.Contains(ddl, `\n`) {
			ddl = strings.ReplaceAll(ddl, `\n`, "\n")
		}
		ts.DDL = ddl
	}
	return ts, nil
}

// buildPGDDL synthesizes a CREATE TABLE statement from metadata (PostgreSQL
// has no SHOW CREATE TABLE).
func buildPGDDL(ts *TableSchema) string {
	var b strings.Builder
	b.WriteString("CREATE TABLE " + QuotePGIdent(ts.Schema) + "." + QuotePGIdent(ts.Table) + " (\n")
	lines := []string{}
	var pk []string
	for _, col := range ts.Columns {
		line := "  " + QuotePGIdent(col.Name) + " " + col.Type
		if col.DefaultValue != nil {
			line += " DEFAULT " + *col.DefaultValue
		}
		if !col.Nullable {
			line += " NOT NULL"
		}
		lines = append(lines, line)
		if col.PrimaryKey {
			pk = append(pk, QuotePGIdent(col.Name))
		}
	}
	if len(pk) > 0 {
		lines = append(lines, "  PRIMARY KEY ("+strings.Join(pk, ", ")+")")
	}
	b.WriteString(strings.Join(lines, ",\n"))
	b.WriteString("\n);")
	if len(ts.Indexes) > 0 {
		b.WriteString("\n")
		for _, ix := range ts.Indexes {
			if ix.Primary || ix.Definition == "" {
				continue
			}
			b.WriteString("\n" + ix.Definition + ";")
		}
	}
	return b.String()
}

/* ------------------------------ table data ------------------------------ */

// TableDataResult is a page of rows from a table.
type TableDataResult struct {
	Engine      string       `json:"engine"`
	Database    string       `json:"database"`
	Schema      string       `json:"schema"`
	Table       string       `json:"table"`
	Columns     []string     `json:"columns"`
	ColumnTypes []ColumnType `json:"columnTypes"`
	Rows        [][]any      `json:"rows"`
	Total       int64        `json:"total"`
	Page        int          `json:"page"`
	PageSize    int          `json:"pageSize"`
	TotalPages  int          `json:"totalPages"`
	OrderBy     string       `json:"orderBy,omitempty"`
	OrderDir    string       `json:"orderDir"`
	Search      string       `json:"search,omitempty"`
}

// ColumnType pairs a column name with its data type.
type ColumnType struct {
	Name string `json:"name"`
	Type string `json:"type"`
}

var reTextType = regexp.MustCompile(`(?i)(char|text|citext|clob|json|enum|set|uuid|name)`)

func isTextLikeType(typ string) bool {
	return reTextType.MatchString(typ)
}

// escapeLike escapes LIKE wildcard characters with a backslash escape.
func escapeLike(s string) string {
	r := strings.NewReplacer(`\`, `\\`, `%`, `\%`, `_`, `\_`)
	return r.Replace(s)
}

// TableData returns a safe, paginated, searchable and sortable page of rows.
func (s *Service) TableData(r Runner, c ConnSpec, database, schema, table, orderBy, orderDir, search string, page, pageSize int) (*TableDataResult, error) {
	dbName, err := ValidateIdent(database, "数据库名称")
	if err != nil {
		return nil, err
	}
	tbl, err := ValidateIdent(table, "表名")
	if err != nil {
		return nil, err
	}
	if page <= 0 {
		page = 1
	}
	if page > 100000 {
		return nil, errBad("页码过大")
	}
	if pageSize <= 0 {
		pageSize = 50
	}
	if pageSize > 200 {
		pageSize = 200
	}
	orderDir = strings.ToLower(strings.TrimSpace(orderDir))
	if orderDir == "" {
		orderDir = "asc"
	}
	if orderDir != "asc" && orderDir != "desc" {
		return nil, errBad("排序方向不合法：仅支持 asc 或 desc")
	}
	if len(search) > 200 {
		return nil, errBad("搜索关键词过长（最多 200 个字符）")
	}
	if strings.ContainsRune(search, 0) {
		return nil, errBad("搜索关键词包含非法字符")
	}
	if c.Engine == EnginePostgreSQL && schema == "" {
		schema = "public"
	}
	if c.Engine == EngineMySQL && schema == "" {
		schema = dbName
	}
	if _, err := ValidateIdent(schema, "Schema 名称"); err != nil {
		return nil, err
	}
	ts, err := s.GetTableSchema(r, c, dbName, schema, tbl)
	if err != nil {
		return nil, err
	}
	if len(ts.Columns) == 0 {
		return nil, errNotFound("表「" + tbl + "」不存在")
	}
	colIndex := map[string]int{}
	colNames := make([]string, 0, len(ts.Columns))
	colTypes := make([]ColumnType, 0, len(ts.Columns))
	var textCols []ColumnInfo
	var pkCols []string
	for _, col := range ts.Columns {
		colIndex[col.Name] = len(colNames)
		colNames = append(colNames, col.Name)
		colTypes = append(colTypes, ColumnType{Name: col.Name, Type: col.Type})
		if isTextLikeType(col.Type) {
			textCols = append(textCols, col)
		}
		if col.PrimaryKey {
			pkCols = append(pkCols, col.Name)
		}
	}
	orderDir = strings.ToLower(orderDir)
	orderSQLCol := ""
	if strings.TrimSpace(orderBy) != "" {
		if _, ok := colIndex[orderBy]; !ok {
			return nil, errBad("排序字段不合法：列「" + orderBy + "」不存在")
		}
		orderSQLCol = orderBy
	}
	sortCols := []string{}
	if orderSQLCol != "" {
		sortCols = []string{orderSQLCol}
	} else if len(pkCols) > 0 {
		sortCols = pkCols
	} else {
		sortCols = []string{colNames[0]}
	}

	var qualified, where, order string
	if c.Engine == EnginePostgreSQL {
		qualified = QuotePGIdent(schema) + "." + QuotePGIdent(tbl)
		if search != "" && len(textCols) > 0 {
			ors := make([]string, 0, len(textCols))
			pat := QuotePgLiteral("%" + escapeLike(search) + "%")
			for _, col := range textCols {
				ors = append(ors, QuotePGIdent(col.Name)+"::text ILIKE "+pat)
			}
			where = " WHERE (" + strings.Join(ors, " OR ") + ")"
		}
		parts := make([]string, 0, len(sortCols))
		for _, sc := range sortCols {
			parts = append(parts, QuotePGIdent(sc)+" "+strings.ToUpper(orderDir))
		}
		order = " ORDER BY " + strings.Join(parts, ", ")
		offset := (page - 1) * pageSize
		script := fmt.Sprintf("\\echo __NEBULA_SEC_count__\nSELECT count(*) AS total FROM %s%s;\n\\echo __NEBULA_SEC_rows__\nSELECT * FROM %s%s%s LIMIT %d OFFSET %d;\n",
			qualified, where, qualified, where, order, pageSize, offset)
		cmd, stdin := buildPGScriptExec(c, dbName, script)
		res, err := s.execRaw(r, cmd, stdin, 30*time.Second)
		if err != nil {
			return nil, err
		}
		if res.Code != 0 {
			return nil, execResultError(res, c.Engine, "读取表数据失败：")
		}
		secs, perr := ParseCSVSections([]byte(res.Stdout), "count", "rows")
		if perr != nil {
			return nil, errWithDetails(502, "解析表数据输出失败", strings.TrimSpace(res.Stdout))
		}
		var total int64
		if cRS := secs["count"]; len(cRS.Rows) > 0 && len(cRS.Rows[0]) > 0 {
			total = atoi64Safe(asString(cRS.Rows[0][0]))
		}
		rowsRS := secs["rows"]
		rows := make([][]any, 0, len(rowsRS.Rows))
		for _, row := range rowsRS.Rows {
			out := make([]any, len(colNames))
			for i := range colNames {
				if i < len(row) {
					out[i] = TruncateCell(row[i], 512)
				} else {
					out[i] = nil
				}
			}
			rows = append(rows, out)
		}
		totalPages := 0
		if total > 0 {
			totalPages = int((total + int64(pageSize) - 1) / int64(pageSize))
		}
		return &TableDataResult{
			Engine: c.Engine, Database: dbName, Schema: schema, Table: tbl,
			Columns: colNames, ColumnTypes: colTypes, Rows: rows, Total: total,
			Page: page, PageSize: pageSize, TotalPages: totalPages,
			OrderBy: orderSQLCol, OrderDir: orderDir, Search: search,
		}, nil
	}
	// MySQL
	qualified = QuoteMySQLIdent(dbName) + "." + QuoteMySQLIdent(tbl)
	if search != "" && len(textCols) > 0 {
		ors := make([]string, 0, len(textCols))
		pat := QuoteMySQLString("%" + escapeLike(search) + "%")
		for _, col := range textCols {
			ors = append(ors, "`"+strings.ReplaceAll(col.Name, "`", "``")+"` LIKE "+pat)
		}
		where = " WHERE (" + strings.Join(ors, " OR ") + ")"
	}
	orderParts := make([]string, 0, len(sortCols))
	for _, sc := range sortCols {
		orderParts = append(orderParts, QuoteMySQLIdent(sc)+" "+strings.ToUpper(orderDir))
	}
	order = " ORDER BY " + strings.Join(orderParts, ", ")
	offset := (page - 1) * pageSize
	script := mysqlSectionMarker("count") + fmt.Sprintf("SELECT COUNT(*) AS total FROM %s%s;\n", qualified, where) +
		mysqlSectionMarker("rows") + fmt.Sprintf("SELECT * FROM %s%s%s LIMIT %d OFFSET %d;\n", qualified, where, order, pageSize, offset)
	secs, err := s.mysqlSections(r, c, dbName, script, 25*time.Second)
	if err != nil {
		return nil, err
	}
	var total int64
	if cRS := secs["count"]; cRS != nil && len(cRS.Rows) > 0 && len(cRS.Rows[0]) > 0 {
		total = atoi64Safe(asString(cRS.Rows[0][0]))
	}
	rows := make([][]any, 0)
	if rRS := secs["rows"]; rRS != nil {
		for _, row := range rRS.Rows {
			out := make([]any, len(colNames))
			for i := range colNames {
				if i < len(row) {
					out[i] = TruncateCell(row[i], 512)
				} else {
					out[i] = nil
				}
			}
			rows = append(rows, out)
		}
	}
	totalPages := 0
	if total > 0 {
		totalPages = int((total + int64(pageSize) - 1) / int64(pageSize))
	}
	return &TableDataResult{
		Engine: c.Engine, Database: dbName, Schema: schema, Table: tbl,
		Columns: colNames, ColumnTypes: colTypes, Rows: rows, Total: total,
		Page: page, PageSize: pageSize, TotalPages: totalPages,
		OrderBy: orderSQLCol, OrderDir: orderDir, Search: search,
	}, nil
}
