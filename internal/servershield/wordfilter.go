package servershield

import (
	"bytes"
	"context"
	"encoding/csv"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"os"
	"path"
	"path/filepath"
	"sort"
	"strings"
	"unicode/utf8"
)

/* ------------------------------ word library ------------------------------ */

// WordEntry is one entry of the违规词 library.
type WordEntry struct {
	Word     string `json:"word"`
	Category string `json:"category"`
	Enabled  bool   `json:"enabled"`
	Builtin  bool   `json:"builtin"`
}

// 示例词库，请按需维护。
// 内置词库仅包含中性占位示例词（不包含真实敏感内容），请通过自定义词库或导入功能
// 维护实际需要检测的词条。
var builtinWords = map[string][]string{
	"涉政":  {"涉政示例词1", "涉政示例词2", "涉政示例词3", "涉政示例词4", "涉政示例词5", "涉政示例词6"},
	"色情":  {"色情示例词1", "色情示例词2", "色情示例词3", "色情示例词4", "色情示例词5", "色情示例词6"},
	"赌博":  {"赌博示例词1", "赌博示例词2", "赌博示例词3", "赌博示例词4", "赌博示例词5", "赌博示例词6"},
	"违禁品": {"违禁品示例词1", "违禁品示例词2", "违禁品示例词3", "违禁品示例词4", "违禁品示例词5", "违禁品示例词6"},
	"暴恐":  {"暴恐示例词1", "暴恐示例词2", "暴恐示例词3", "暴恐示例词4", "暴恐示例词5", "暴恐示例词6"},
}

// builtinCategoryOrder is the fixed display order of builtin categories.
var builtinCategoryOrder = []string{"涉政", "色情", "赌博", "违禁品", "暴恐"}

// defaultWordCategory is used when a custom word has no category.
const defaultWordCategory = "自定义"

// BuiltinWordEntries returns the builtin entries in deterministic order.
func BuiltinWordEntries() []WordEntry {
	out := []WordEntry{}
	for _, cat := range builtinCategoryOrder {
		for _, w := range builtinWords[cat] {
			out = append(out, WordEntry{Word: w, Category: cat, Enabled: true, Builtin: true})
		}
	}
	return out
}

// LoadWords merges builtin entries with custom entries. A custom entry whose
// word matches a builtin word overrides its Enabled/Category state (the entry
// stays marked Builtin=true); other custom entries are appended in order.
func LoadWords(custom []WordEntry) []WordEntry {
	override := map[string]WordEntry{}
	for _, c := range custom {
		w := strings.TrimSpace(c.Word)
		if w == "" {
			continue
		}
		override[strings.ToLower(w)] = c
	}
	used := map[string]bool{}
	out := []WordEntry{}
	for _, cat := range builtinCategoryOrder {
		for _, w := range builtinWords[cat] {
			e := WordEntry{Word: w, Category: cat, Enabled: true, Builtin: true}
			if ov, ok := override[strings.ToLower(w)]; ok {
				e.Enabled = ov.Enabled
				if strings.TrimSpace(ov.Category) != "" {
					e.Category = strings.TrimSpace(ov.Category)
				}
				used[strings.ToLower(w)] = true
			}
			out = append(out, e)
		}
	}
	for _, c := range custom {
		w := strings.TrimSpace(c.Word)
		if w == "" {
			continue
		}
		low := strings.ToLower(w)
		if used[low] {
			continue
		}
		used[low] = true
		cat := strings.TrimSpace(c.Category)
		if cat == "" {
			cat = defaultWordCategory
		}
		out = append(out, WordEntry{Word: w, Category: cat, Enabled: c.Enabled, Builtin: false})
	}
	return out
}

// WordCategories returns the builtin categories plus any custom categories.
func WordCategories(words []WordEntry) []string {
	seen := map[string]bool{}
	out := []string{}
	for _, c := range builtinCategoryOrder {
		seen[c] = true
		out = append(out, c)
	}
	extra := []string{}
	for _, w := range words {
		if w.Category != "" && !seen[w.Category] {
			seen[w.Category] = true
			extra = append(extra, w.Category)
		}
	}
	sort.Strings(extra)
	return append(out, extra...)
}

// maskWord hides the middle of a matched word: first + "***" + last (all '*'
// for words of 1-2 runes).
func maskWord(word string) string {
	runes := []rune(word)
	switch len(runes) {
	case 0:
		return ""
	case 1, 2:
		return strings.Repeat("*", len(runes))
	default:
		return string(runes[0]) + "***" + string(runes[len(runes)-1])
	}
}

// MaskWord is the exported mask helper.
func MaskWord(word string) string { return maskWord(word) }

// WordHit is one违规词 match.
type WordHit struct {
	Path     string `json:"path"`
	SiteID   string `json:"siteId,omitempty"`
	Line     int    `json:"line"`
	Column   int    `json:"column,omitempty"`
	Word     string `json:"word"`
	Category string `json:"category"`
	Snippet  string `json:"snippet"`
}

// isExcludedWord reports whether word is in the exclusion list (case-insensitive).
func isExcludedWord(low string, excludes map[string]bool) bool {
	return excludes[strings.ToLower(strings.TrimSpace(low))]
}

// replaceAllFold replaces all case-insensitive occurrences of old with new.
func replaceAllFold(s, old, newStr string) string {
	if old == "" {
		return s
	}
	low := strings.ToLower(s)
	lowOld := strings.ToLower(old)
	var b strings.Builder
	i := 0
	for {
		idx := strings.Index(low[i:], lowOld)
		if idx < 0 {
			b.WriteString(s[i:])
			break
		}
		b.WriteString(s[i : i+idx])
		b.WriteString(newStr)
		i += idx + len(lowOld)
	}
	return b.String()
}

// buildMaskedSnippet masks every occurrence of word in line and windows the
// result around bytePos to at most maxRunes runes.
func buildMaskedSnippet(line string, bytePos int, word string, maxRunes int) string {
	masked := replaceAllFold(line, word, maskWord(word))
	// Recompute the match's position in the masked line using the prefix.
	prefixLen := 0
	if bytePos > 0 && bytePos <= len(line) {
		prefixLen = utf8.RuneCountInString(replaceAllFold(line[:bytePos], word, maskWord(word)))
	}
	runes := []rune(masked)
	if maxRunes <= 0 {
		maxRunes = 120
	}
	if len(runes) <= maxRunes {
		return strings.TrimSpace(string(runes))
	}
	start := prefixLen - maxRunes/3
	if start < 0 {
		start = 0
	}
	end := start + maxRunes
	if end > len(runes) {
		end = len(runes)
		start = end - maxRunes
		if start < 0 {
			start = 0
		}
	}
	out := string(runes[start:end])
	if start > 0 {
		out = "…" + out
	}
	if end < len(runes) {
		out = out + "…"
	}
	return strings.TrimSpace(out)
}

// ScanText scans content line by line for enabled, non-excluded words. ASCII
// matching is case-insensitive; hits return the masked word and masked snippet.
func ScanText(content string, words []WordEntry, excludes []string) []WordHit {
	excl := map[string]bool{}
	for _, e := range excludes {
		if s := strings.TrimSpace(e); s != "" {
			excl[strings.ToLower(s)] = true
		}
	}
	type active struct {
		low  string
		orig WordEntry
	}
	var act []active
	seenWord := map[string]bool{}
	for _, w := range words {
		if !w.Enabled {
			continue
		}
		wd := strings.TrimSpace(w.Word)
		if wd == "" {
			continue
		}
		low := strings.ToLower(wd)
		if seenWord[low] || isExcludedWord(low, excl) {
			continue
		}
		seenWord[low] = true
		act = append(act, active{low: low, orig: w})
	}
	hits := []WordHit{}
	lines := strings.Split(strings.ReplaceAll(content, "\r\n", "\n"), "\n")
	for i, rawLine := range lines {
		line := strings.TrimRight(rawLine, "\r")
		if line == "" {
			continue
		}
		lowLine := strings.ToLower(line)
		lineMatched := map[string]bool{}
		for _, w := range act {
			idx := strings.Index(lowLine, w.low)
			if idx < 0 {
				continue
			}
			if lineMatched[w.low] {
				continue
			}
			lineMatched[w.low] = true
			col := utf8.RuneCountInString(line[:idx]) + 1
			hits = append(hits, WordHit{
				Line:     i + 1,
				Column:   col,
				Word:     maskWord(w.orig.Word),
				Category: w.orig.Category,
				Snippet:  buildMaskedSnippet(line, idx, w.orig.Word, 120),
			})
		}
	}
	return hits
}

// DefaultWordScanExts are the extensions scanned by default.
var DefaultWordScanExts = []string{"html", "htm", "js", "css", "txt", "json", "xml", "md", "php"}

// normalizeWordExts cleans a user extension list (with or without dots).
func normalizeWordExts(exts []string) []string {
	out := []string{}
	seen := map[string]bool{}
	for _, e := range exts {
		e = strings.ToLower(strings.TrimSpace(strings.TrimPrefix(strings.TrimSpace(e), ".")))
		if e == "" || strings.ContainsAny(e, "/\\") {
			continue
		}
		if !seen[e] {
			seen[e] = true
			out = append(out, e)
		}
	}
	if len(out) == 0 {
		out = append(out, DefaultWordScanExts...)
	}
	return out
}

// scanWordDir walks root and scans matching text files. It returns hits and
// the number of files scanned.
func scanWordDir(root string, exts []string, maxBytes int64, words []WordEntry, excludes []string) ([]WordHit, int, error) {
	if maxBytes <= 0 {
		maxBytes = 1 << 20
	}
	if maxBytes > 10<<20 {
		maxBytes = 10 << 20
	}
	extSet := map[string]bool{}
	for _, e := range exts {
		extSet[strings.ToLower(strings.TrimPrefix(e, "."))] = true
	}
	st, err := os.Stat(root)
	if err != nil {
		return nil, 0, err
	}
	if !st.IsDir() {
		return nil, 0, fmt.Errorf("不是目录：%s", root)
	}
	const maxFiles = 5000
	hits := []WordHit{}
	filesScanned := 0
	walkErr := filepath.WalkDir(root, func(p string, d os.DirEntry, werr error) error {
		if werr != nil {
			if d != nil && d.IsDir() {
				return filepath.SkipDir
			}
			return nil
		}
		if filesScanned >= maxFiles {
			return filepath.SkipAll
		}
		if d.IsDir() {
			if p != root && (d.Name() == ".git" || d.Name() == "node_modules") {
				return filepath.SkipDir
			}
			return nil
		}
		if d.Type()&os.ModeSymlink != 0 || !d.Type().IsRegular() {
			return nil
		}
		ext := strings.ToLower(strings.TrimPrefix(filepath.Ext(d.Name()), "."))
		if !extSet[ext] {
			return nil
		}
		info, ierr := d.Info()
		if ierr != nil || info.Size() > maxBytes || info.Size() == 0 {
			return nil
		}
		data, rerr := os.ReadFile(p)
		if rerr != nil {
			return nil
		}
		if bytes.IndexByte(data, 0) >= 0 {
			return nil // binary file
		}
		filesScanned++
		rel, rerr := filepath.Rel(root, p)
		if rerr != nil {
			return nil
		}
		rel = filepath.ToSlash(rel)
		local := ScanText(string(data), words, excludes)
		for i := range local {
			local[i].Path = rel
		}
		hits = append(hits, local...)
		return nil
	})
	if walkErr != nil && !errors.Is(walkErr, filepath.SkipAll) {
		return hits, filesScanned, walkErr
	}
	sort.SliceStable(hits, func(i, j int) bool {
		if hits[i].Path != hits[j].Path {
			return hits[i].Path < hits[j].Path
		}
		if hits[i].Line != hits[j].Line {
			return hits[i].Line < hits[j].Line
		}
		return hits[i].Column < hits[j].Column
	})
	return hits, filesScanned, nil
}

// ScanDir scans root for enabled words and returns hits (see scanWordDir).
func ScanDir(root string, exts []string, maxBytes int64, words []WordEntry, excludes []string) []WordHit {
	hits, _, _ := scanWordDir(root, exts, maxBytes, words, excludes)
	return hits
}

// splitImportedWords splits import text on newlines, commas (ASCII/CJK),
// tabs and semicolons, trimming and deduplicating (case-insensitive).
func splitImportedWords(text string) []string {
	repl := strings.NewReplacer("\r\n", "\n", "\r", "\n", "，", "\n", ",", "\n", ";", "\n", "；", "\n", "\t", "\n")
	parts := strings.Split(repl.Replace(text), "\n")
	out := []string{}
	seen := map[string]bool{}
	for _, p := range parts {
		w := strings.TrimSpace(p)
		if w == "" {
			continue
		}
		if utf8.RuneCountInString(w) > 100 {
			w = string([]rune(w)[:100])
		}
		low := strings.ToLower(w)
		if seen[low] {
			continue
		}
		seen[low] = true
		out = append(out, w)
	}
	return out
}

/* ------------------------------ scan record helpers ------------------------------ */

type savedWordScan struct {
	ScanID      string    `json:"scanId"`
	StartedAt   string    `json:"startedAt"`
	FinishedAt  string    `json:"finishedAt"`
	Summary     any       `json:"summary"`
	Findings    []WordHit `json:"findings"`
	FindingsRaw string    `json:"-"`
}

// saveWordScan stores a wordfilter scan row in ss_scans.
func (a *App) saveWordScan(ctx context.Context, summary any, findings []WordHit) (savedWordScan, error) {
	db := a.ssDB()
	if db == nil {
		return savedWordScan{}, errDBNotReady
	}
	id := newID("scan")
	started := nowISO()
	finished := nowISO()
	sumJSON, _ := json.Marshal(summary)
	findJSON, _ := json.Marshal(findings)
	_, err := db.ExecContext(ssOctx(ctx),
		`INSERT INTO ss_scans(id,kind,status,summary_json,findings_json,started_at,finished_at) VALUES(?,?,?,?,?,?,?)`,
		id, "wordfilter", "done", string(sumJSON), string(findJSON), started, finished)
	if err != nil {
		return savedWordScan{}, err
	}
	return savedWordScan{ScanID: id, StartedAt: started, FinishedAt: finished, Summary: summary, Findings: findings, FindingsRaw: string(findJSON)}, nil
}

// latestWordScan loads the newest wordfilter scan (empty when none).
func (a *App) latestWordScan(ctx context.Context) (savedWordScan, error) {
	db := a.ssDB()
	if db == nil {
		return savedWordScan{}, errDBNotReady
	}
	rows, err := db.QueryContext(ssOctx(ctx),
		`SELECT id, started_at, finished_at, summary_json, findings_json FROM ss_scans WHERE kind='wordfilter' ORDER BY started_at DESC, id DESC LIMIT 1`)
	if err != nil {
		return savedWordScan{}, err
	}
	defer rows.Close()
	if !rows.Next() {
		return savedWordScan{Summary: map[string]any{}, Findings: []WordHit{}}, rows.Err()
	}
	var id, started, finished, sumJSON, findJSON string
	if err := rows.Scan(&id, &started, &finished, &sumJSON, &findJSON); err != nil {
		return savedWordScan{}, err
	}
	var sum any
	_ = json.Unmarshal([]byte(sumJSON), &sum)
	if sum == nil {
		sum = map[string]any{}
	}
	findings := []WordHit{}
	_ = json.Unmarshal([]byte(findJSON), &findings)
	if findings == nil {
		findings = []WordHit{}
	}
	return savedWordScan{ScanID: id, StartedAt: started, FinishedAt: finished, Summary: sum, Findings: findings, FindingsRaw: findJSON}, nil
}

// csvSafeCell prefixes spreadsheet formula triggers with a single quote.
func csvSafeCell(s string) string {
	if s == "" {
		return s
	}
	switch s[0] {
	case '=', '+', '-', '@', '\t', '\r':
		return "'" + s
	}
	return s
}

// buildWordReportCSV renders findings as CSV (path,line,column,word,category,snippet,siteId).
func buildWordReportCSV(findings []WordHit) (string, error) {
	var buf bytes.Buffer
	w := csv.NewWriter(&buf)
	if err := w.Write([]string{"path", "line", "column", "word", "category", "snippet", "siteId"}); err != nil {
		return "", err
	}
	for _, h := range findings {
		row := []string{
			csvSafeCell(h.Path), fmt.Sprintf("%d", h.Line), fmt.Sprintf("%d", h.Column),
			csvSafeCell(h.Word), csvSafeCell(h.Category), csvSafeCell(h.Snippet), csvSafeCell(h.SiteID),
		}
		if err := w.Write(row); err != nil {
			return "", err
		}
	}
	w.Flush()
	return buf.String(), w.Error()
}

// loadWordFilterState reads custom words and exclusions from ss_settings.
func (a *App) loadWordFilterState(ctx context.Context) (custom []WordEntry, exclude []string, err error) {
	if raw, e := a.kvGetString(ctx, "wordfilter.words"); e == nil && strings.TrimSpace(raw) != "" {
		_ = json.Unmarshal([]byte(raw), &custom)
	}
	if raw, e := a.kvGetString(ctx, "wordfilter.exclude"); e == nil && strings.TrimSpace(raw) != "" {
		_ = json.Unmarshal([]byte(raw), &exclude)
	}
	if custom == nil {
		custom = []WordEntry{}
	}
	if exclude == nil {
		exclude = []string{}
	}
	return custom, exclude, nil
}

// ---------------------------------------------------------------------------
// HTTP handlers (registered by registerWordFilter in api_word.go)
// ---------------------------------------------------------------------------

func (a *App) handleWordList(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	custom, exclude, _ := a.loadWordFilterState(ctx)
	merged := LoadWords(custom)
	writeJSON(w, http.StatusOK, map[string]any{
		"items":      merged,
		"categories": WordCategories(merged),
		"exclude":    exclude,
		"total":      len(merged),
	})
}

func (a *App) handleWordAdd(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	var req struct {
		Word     string `json:"word"`
		Category string `json:"category"`
	}
	if err := decodeOptionalJSON(r, &req); err != nil {
		writeDecodeErr(w, err)
		return
	}
	word := strings.TrimSpace(req.Word)
	if word == "" {
		writeErr(w, http.StatusBadRequest, "词条不能为空")
		return
	}
	if utf8.RuneCountInString(word) > 100 {
		writeErr(w, http.StatusBadRequest, "词条过长（上限 100 字）")
		return
	}
	if strings.ContainsAny(word, "\r\n\t") {
		writeErr(w, http.StatusBadRequest, "词条不能包含换行或制表符")
		return
	}
	cat := strings.TrimSpace(req.Category)
	if cat == "" {
		cat = defaultWordCategory
	}
	custom, _, _ := a.loadWordFilterState(ctx)
	low := strings.ToLower(word)
	for _, c := range custom {
		if strings.ToLower(strings.TrimSpace(c.Word)) == low {
			writeErr(w, http.StatusConflict, "词条已存在")
			return
		}
	}
	for _, b := range BuiltinWordEntries() {
		if strings.ToLower(b.Word) == low {
			writeErr(w, http.StatusConflict, "词条已存在（内置词库）")
			return
		}
	}
	entry := WordEntry{Word: word, Category: cat, Enabled: true, Builtin: false}
	custom = append(custom, entry)
	if err := a.kvSetJSON(ctx, "wordfilter.words", custom); err != nil {
		writeErr(w, http.StatusInternalServerError, "保存词条失败："+err.Error())
		return
	}
	a.audit("shield-words", "添加违规词："+maskWord(word), "", "", map[string]any{"action": "add", "word": maskWord(word), "category": cat})
	merged := LoadWords(custom)
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "item": entry, "items": merged, "total": len(merged)})
}

func (a *App) handleWordDelete(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	var req struct {
		Word string `json:"word"`
	}
	if err := decodeOptionalJSON(r, &req); err != nil {
		writeDecodeErr(w, err)
		return
	}
	word := strings.TrimSpace(req.Word)
	if word == "" {
		writeErr(w, http.StatusBadRequest, "缺少词条")
		return
	}
	custom, _, _ := a.loadWordFilterState(ctx)
	low := strings.ToLower(word)
	found := false
	out := make([]WordEntry, 0, len(custom))
	for _, c := range custom {
		if strings.ToLower(strings.TrimSpace(c.Word)) == low {
			found = true
			continue
		}
		out = append(out, c)
	}
	if !found {
		// Builtin word: disable it with a custom override instead of deleting.
		for _, b := range BuiltinWordEntries() {
			if strings.ToLower(b.Word) == low {
				out = append(out, WordEntry{Word: b.Word, Category: b.Category, Enabled: false, Builtin: false})
				found = true
				break
			}
		}
	}
	if !found {
		writeErr(w, http.StatusNotFound, "词条不存在")
		return
	}
	if err := a.kvSetJSON(ctx, "wordfilter.words", out); err != nil {
		writeErr(w, http.StatusInternalServerError, "保存词条失败："+err.Error())
		return
	}
	a.audit("shield-words", "删除违规词："+maskWord(word), "", "", map[string]any{"action": "delete", "word": maskWord(word)})
	merged := LoadWords(out)
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "items": merged, "total": len(merged)})
}

func (a *App) handleWordImport(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	var req struct {
		Text     string `json:"text"`
		Category string `json:"category"`
	}
	if err := decodeOptionalJSON(r, &req); err != nil {
		writeDecodeErr(w, err)
		return
	}
	items := splitImportedWords(req.Text)
	if len(items) == 0 {
		writeErr(w, http.StatusBadRequest, "没有可导入的词条")
		return
	}
	if len(items) > 2000 {
		writeErr(w, http.StatusBadRequest, "导入词条过多（单次上限 2000 条）")
		return
	}
	cat := strings.TrimSpace(req.Category)
	if cat == "" {
		cat = defaultWordCategory
	}
	custom, _, _ := a.loadWordFilterState(ctx)
	if len(custom)+len(items) > 5000 {
		writeErr(w, http.StatusBadRequest, "自定义词库总量超过上限（5000 条）")
		return
	}
	existing := map[string]bool{}
	for _, c := range custom {
		existing[strings.ToLower(strings.TrimSpace(c.Word))] = true
	}
	for _, b := range BuiltinWordEntries() {
		existing[strings.ToLower(b.Word)] = true
	}
	added, skipped := 0, 0
	for _, w := range items {
		low := strings.ToLower(w)
		if existing[low] {
			skipped++
			continue
		}
		existing[low] = true
		custom = append(custom, WordEntry{Word: w, Category: cat, Enabled: true, Builtin: false})
		added++
	}
	if err := a.kvSetJSON(ctx, "wordfilter.words", custom); err != nil {
		writeErr(w, http.StatusInternalServerError, "保存词库失败："+err.Error())
		return
	}
	a.audit("shield-words", fmt.Sprintf("导入违规词：新增 %d 条，跳过 %d 条", added, skipped), "", "", map[string]any{"action": "import", "added": added, "skipped": skipped, "category": cat})
	merged := LoadWords(custom)
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "added": added, "skipped": skipped, "total": len(custom), "items": merged})
}

func (a *App) handleWordExcludeAdd(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	var req struct {
		Words   []string `json:"words"`
		Replace bool     `json:"replace"`
	}
	if err := decodeOptionalJSON(r, &req); err != nil {
		writeDecodeErr(w, err)
		return
	}
	_, exclude, _ := a.loadWordFilterState(ctx)
	if req.Replace {
		exclude = []string{}
	}
	seen := map[string]bool{}
	for _, e := range exclude {
		seen[strings.ToLower(e)] = true
	}
	added := 0
	for _, raw := range req.Words {
		w := strings.TrimSpace(raw)
		if w == "" {
			continue
		}
		if utf8.RuneCountInString(w) > 100 {
			w = string([]rune(w)[:100])
		}
		low := strings.ToLower(w)
		if seen[low] {
			continue
		}
		seen[low] = true
		exclude = append(exclude, w)
		added++
	}
	if len(exclude) > 5000 {
		writeErr(w, http.StatusBadRequest, "排除词数量超过上限（5000 条）")
		return
	}
	if err := a.kvSetJSON(ctx, "wordfilter.exclude", exclude); err != nil {
		writeErr(w, http.StatusInternalServerError, "保存排除词失败："+err.Error())
		return
	}
	a.audit("shield-words", fmt.Sprintf("更新排除词：新增 %d 条", added), "", "", map[string]any{"action": "exclude-add", "added": added, "total": len(exclude)})
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "exclude": exclude, "total": len(exclude)})
}

func (a *App) handleWordExcludeDelete(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	var req struct {
		Words []string `json:"words"`
	}
	if err := decodeOptionalJSON(r, &req); err != nil {
		writeDecodeErr(w, err)
		return
	}
	remove := map[string]bool{}
	for _, raw := range req.Words {
		if w := strings.TrimSpace(raw); w != "" {
			remove[strings.ToLower(w)] = true
		}
	}
	if len(remove) == 0 {
		writeErr(w, http.StatusBadRequest, "请指定要移除的排除词")
		return
	}
	_, exclude, _ := a.loadWordFilterState(ctx)
	out := make([]string, 0, len(exclude))
	removed := 0
	for _, e := range exclude {
		if remove[strings.ToLower(e)] {
			removed++
			continue
		}
		out = append(out, e)
	}
	if err := a.kvSetJSON(ctx, "wordfilter.exclude", out); err != nil {
		writeErr(w, http.StatusInternalServerError, "保存排除词失败："+err.Error())
		return
	}
	a.audit("shield-words", fmt.Sprintf("移除排除词：%d 条", removed), "", "", map[string]any{"action": "exclude-delete", "removed": removed})
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "exclude": out, "total": len(out), "removed": removed})
}

type wordScanTarget struct {
	siteID string
	label  string
	root   string // real filesystem path
	prefix string // relative results are rooted here
}

func (a *App) handleWordScan(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	var req struct {
		SiteID       string   `json:"siteId"`
		Path         string   `json:"path"`
		Extensions   []string `json:"extensions"`
		MaxFileBytes int64    `json:"maxFileBytes"`
	}
	if err := decodeOptionalJSON(r, &req); err != nil {
		writeDecodeErr(w, err)
		return
	}
	exts := normalizeWordExts(req.Extensions)
	maxBytes := req.MaxFileBytes
	if maxBytes <= 0 {
		maxBytes = 1 << 20
	}
	if maxBytes > 10<<20 {
		maxBytes = 10 << 20
	}
	custom, exclude, _ := a.loadWordFilterState(ctx)
	words := LoadWords(custom)

	var targets []wordScanTarget
	if sid := strings.TrimSpace(req.SiteID); sid != "" {
		site, ok, _ := a.FindSite(ctx, sid)
		if !ok {
			writeErr(w, http.StatusNotFound, "站点不存在")
			return
		}
		root, err := a.resolveScanPath(site, req.Path)
		if err != nil {
			writeErr(w, http.StatusBadRequest, err.Error())
			return
		}
		targets = append(targets, wordScanTarget{siteID: site.ID, label: site.Root, root: root})
	} else if p := strings.TrimSpace(req.Path); p != "" {
		root, err := a.resolveExplicitScanPath(p)
		if err != nil {
			writeErr(w, http.StatusBadRequest, err.Error())
			return
		}
		targets = append(targets, wordScanTarget{label: p, root: root})
	} else {
		sites, err := a.DiscoverSites(ctx)
		if err != nil {
			writeErr(w, http.StatusInternalServerError, "读取站点列表失败："+err.Error())
			return
		}
		for _, s := range sites {
			if strings.TrimSpace(s.Root) == "" {
				continue
			}
			root, rerr := a.siteRootReal(s)
			if rerr != nil {
				continue
			}
			targets = append(targets, wordScanTarget{siteID: s.ID, label: s.Root, root: root})
		}
		if len(targets) == 0 {
			writeErr(w, http.StatusBadRequest, "没有可扫描的站点目录")
			return
		}
	}

	allHits := []WordHit{}
	totalFiles := 0
	perTarget := []map[string]any{}
	for _, t := range targets {
		hits, files, err := scanWordDir(t.root, exts, maxBytes, words, exclude)
		if err != nil {
			continue
		}
		totalFiles += files
		for i := range hits {
			if t.siteID != "" {
				hits[i].SiteID = t.siteID
			}
		}
		allHits = append(allHits, hits...)
		perTarget = append(perTarget, map[string]any{"siteId": t.siteID, "path": t.label, "filesScanned": files, "hits": len(hits)})
	}
	summary := map[string]any{
		"siteId":        strings.TrimSpace(req.SiteID),
		"path":          strings.TrimSpace(req.Path),
		"filesScanned":  totalFiles,
		"hits":          len(allHits),
		"findingsCount": len(allHits),
		"targets":       perTarget,
		"words":         len(words),
		"extensions":    exts,
		"maxFileBytes":  maxBytes,
		"scannedAt":     nowISO(),
	}
	saved, err := a.saveWordScan(ctx, summary, allHits)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "保存扫描结果失败："+err.Error())
		return
	}
	a.audit("shield-words", fmt.Sprintf("违规词扫描：%d 个文件，命中 %d 处", totalFiles, len(allHits)), "", "", map[string]any{"action": "scan", "siteId": strings.TrimSpace(req.SiteID), "filesScanned": totalFiles, "hits": len(allHits), "scanId": saved.ScanID})
	writeJSON(w, http.StatusOK, map[string]any{
		"ok":         true,
		"scanId":     saved.ScanID,
		"startedAt":  saved.StartedAt,
		"finishedAt": saved.FinishedAt,
		"summary":    summary,
		"findings":   allHits,
		"total":      len(allHits),
	})
}

// resolveScanPath maps an optional relative path to a real directory/file
// inside the site root.
func (a *App) resolveScanPath(site WebSite, rel string) (string, error) {
	rootReal, err := a.siteRootReal(site)
	if err != nil {
		return "", errors.New("站点根目录不存在：" + site.Root)
	}
	rel = strings.TrimSpace(rel)
	if rel == "" || rel == "/" {
		return rootReal, nil
	}
	abs, rerr := ResolveSitePath(rootReal, rel)
	if rerr != nil {
		return "", rerr
	}
	if _, serr := os.Stat(abs); serr != nil {
		return "", fmt.Errorf("扫描路径不存在：%s", rel)
	}
	return abs, nil
}

// resolveExplicitScanPath resolves an absolute host path (redirected under the
// fake root) or a path relative to "/" for scanning.
func (a *App) resolveExplicitScanPath(p string) (string, error) {
	p = strings.TrimSpace(strings.ReplaceAll(p, "\\", "/"))
	if strings.ContainsRune(p, '\x00') || strings.Contains(p, "..") {
		return "", errors.New("扫描路径不合法")
	}
	if !strings.HasPrefix(p, "/") {
		return "", errors.New("扫描路径必须为绝对路径（需以 / 开头）")
	}
	hostP := a.hostPath(path.Clean(p))
	if _, err := os.Stat(hostP); err != nil {
		return "", fmt.Errorf("扫描路径不存在：%s", p)
	}
	return hostP, nil
}

func (a *App) handleWordLatest(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	scan, err := a.latestWordScan(ctx)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "读取扫描结果失败："+err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"scanId":     scan.ScanID,
		"startedAt":  scan.StartedAt,
		"finishedAt": scan.FinishedAt,
		"summary":    scan.Summary,
		"findings":   scan.Findings,
		"total":      len(scan.Findings),
	})
}

func (a *App) handleWordReport(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	format := strings.ToLower(strings.TrimSpace(r.URL.Query().Get("format")))
	if format == "" {
		format = "csv"
	}
	scan, err := a.latestWordScan(ctx)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "读取扫描结果失败："+err.Error())
		return
	}
	ts := strings.ReplaceAll(strings.ReplaceAll(nowISO(), ":", ""), "-", "")
	ts = strings.SplitN(ts, ".", 2)[0]
	switch format {
	case "json":
		w.Header().Set("Content-Type", "application/json; charset=utf-8")
		w.Header().Set("Cache-Control", "no-store")
		w.Header().Set("Content-Disposition", `attachment; filename="wordfilter-report-`+ts+`.json"`)
		w.WriteHeader(http.StatusOK)
		_ = json.NewEncoder(w).Encode(map[string]any{
			"scanId":     scan.ScanID,
			"startedAt":  scan.StartedAt,
			"finishedAt": scan.FinishedAt,
			"summary":    scan.Summary,
			"findings":   scan.Findings,
			"total":      len(scan.Findings),
		})
	case "csv":
		csvText, cerr := buildWordReportCSV(scan.Findings)
		if cerr != nil {
			writeErr(w, http.StatusInternalServerError, "生成报告失败")
			return
		}
		w.Header().Set("Content-Type", "text/csv; charset=utf-8")
		w.Header().Set("Cache-Control", "no-store")
		w.Header().Set("Content-Disposition", `attachment; filename="wordfilter-report-`+ts+`.csv"`)
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(csvText))
	default:
		writeErr(w, http.StatusBadRequest, "不支持的导出格式（仅支持 csv 或 json）")
	}
}
