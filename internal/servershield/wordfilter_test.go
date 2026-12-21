package servershield

import (
	"encoding/csv"
	"path/filepath"
	"strings"
	"testing"
)

func TestBuiltinWords(t *testing.T) {
	entries := BuiltinWordEntries()
	if len(entries) < 25 {
		t.Fatalf("expected at least 25 builtin sample words, got %d", len(entries))
	}
	byCat := map[string]int{}
	for _, e := range entries {
		if !e.Enabled || !e.Builtin {
			t.Errorf("builtin entry not enabled/builtin: %+v", e)
		}
		byCat[e.Category]++
	}
	for _, cat := range builtinCategoryOrder {
		if byCat[cat] < 5 || byCat[cat] > 10 {
			t.Errorf("category %s has %d words (want 5-10)", cat, byCat[cat])
		}
	}
	cats := WordCategories(entries)
	if len(cats) != 5 || cats[0] != "涉政" || cats[4] != "暴恐" {
		t.Errorf("categories = %v", cats)
	}
}

func TestLoadWordsMerge(t *testing.T) {
	custom := []WordEntry{
		{Word: "自定义敏感词A", Category: "自定义", Enabled: true},
		{Word: "自定义敏感词B", Category: "广告", Enabled: true},
		{Word: "涉政示例词1", Category: "涉政", Enabled: false}, // override builtin: disable
	}
	merged := LoadWords(custom)
	if len(merged) != len(BuiltinWordEntries())+2 {
		t.Fatalf("merged length = %d", len(merged))
	}
	byWord := map[string]WordEntry{}
	for _, e := range merged {
		byWord[e.Word] = e
	}
	if e, ok := byWord["涉政示例词1"]; !ok || e.Enabled || !e.Builtin {
		t.Errorf("builtin override failed: %+v", e)
	}
	if e, ok := byWord["自定义敏感词A"]; !ok || e.Builtin || !e.Enabled {
		t.Errorf("custom entry wrong: %+v", e)
	}
	if e := byWord["自定义敏感词B"]; e.Category != "广告" {
		t.Errorf("custom category = %q", e.Category)
	}
	cats := WordCategories(merged)
	if !containsString(cats, "广告") || !containsString(cats, "自定义") {
		t.Errorf("custom categories missing: %v", cats)
	}
	// Duplicate custom words are collapsed (first wins).
	merged2 := LoadWords([]WordEntry{{Word: "dup"}, {Word: "DUP", Category: "x"}})
	dupCount := 0
	for _, e := range merged2 {
		if strings.EqualFold(e.Word, "dup") {
			dupCount++
		}
	}
	if dupCount != 1 {
		t.Errorf("dup count = %d", dupCount)
	}
}

func TestSplitImportedWords(t *testing.T) {
	items := splitImportedWords("词甲\n词乙,词丙，词丁\n\n 词戊 ; 词己\t词甲\n")
	want := []string{"词甲", "词乙", "词丙", "词丁", "词戊", "词己"}
	if len(items) != len(want) {
		t.Fatalf("items = %v", items)
	}
	for i := range want {
		if items[i] != want[i] {
			t.Errorf("items[%d] = %q want %q", i, items[i], want[i])
		}
	}
	// Case-insensitive dedupe.
	if got := splitImportedWords("BadWord\nbadword"); len(got) != 1 {
		t.Errorf("dedupe failed: %v", got)
	}
}

func TestMaskWord(t *testing.T) {
	cases := map[string]string{
		"":       "",
		"a":      "*",
		"ab":     "**",
		"违规词":    "违***词",
		"敏感词示例1": "敏***1",
		"abcd":   "a***d",
	}
	for in, want := range cases {
		if got := MaskWord(in); got != want {
			t.Errorf("MaskWord(%q) = %q want %q", in, got, want)
		}
	}
}

func TestScanTextMaskAndLines(t *testing.T) {
	words := []WordEntry{
		{Word: "BadWord", Category: "自定义", Enabled: true},
		{Word: "测试违禁词", Category: "违禁品", Enabled: true},
		{Word: "disabled", Category: "自定义", Enabled: false},
		{Word: "excluded", Category: "自定义", Enabled: true},
	}
	content := "line one is clean\nthis has badword in it and BADWORD again\n测试违禁词 出现在这里\ndisabled word here\nexcluded word here\n"
	hits := ScanText(content, words, []string{"Excluded"})
	if len(hits) != 2 {
		t.Fatalf("expected 2 hits, got %d: %+v", len(hits), hits)
	}
	h0 := hits[0]
	if h0.Line != 2 || !strings.EqualFold(h0.Word, "badword") || h0.Column != 10 {
		t.Errorf("hit0 = %+v", h0)
	}
	if strings.Contains(strings.ToLower(h0.Snippet), "badword") {
		t.Errorf("snippet leaks raw word: %q", h0.Snippet)
	}
	if !strings.Contains(h0.Snippet, "B***d") {
		t.Errorf("snippet not masked: %q", h0.Snippet)
	}
	if strings.Count(h0.Snippet, "***") != 2 {
		t.Errorf("expected both occurrences masked: %q", h0.Snippet)
	}
	h1 := hits[1]
	if h1.Line != 3 || h1.Word != "测试违禁词" || h1.Category != "违禁品" {
		t.Errorf("hit1 = %+v", h1)
	}
	if !strings.HasPrefix(h1.Snippet, "测***词") {
		t.Errorf("hit1 snippet = %q", h1.Snippet)
	}
	// Disabled and excluded words produce nothing.
	for _, h := range hits {
		if h.Line == 4 || h.Line == 5 {
			t.Errorf("disabled/excluded word hit: %+v", h)
		}
	}
}

func TestScanTextSnippetsTruncated(t *testing.T) {
	words := []WordEntry{{Word: "SensitiveToken", Category: "x", Enabled: true}}
	line := strings.Repeat("前缀内容", 80) + " SensitiveToken " + strings.Repeat("后缀内容", 80)
	hits := ScanText(line, words, nil)
	if len(hits) != 1 {
		t.Fatalf("hits = %+v", hits)
	}
	if n := len([]rune(hits[0].Snippet)); n > 125 {
		t.Errorf("snippet too long: %d runes", n)
	}
	if !strings.Contains(hits[0].Snippet, "S***n") {
		t.Errorf("masked word missing from window: %q", hits[0].Snippet)
	}
	if strings.Contains(hits[0].Snippet, "SensitiveToken") {
		t.Errorf("raw word leaked in snippet")
	}
}

func TestScanDirWordFilter(t *testing.T) {
	root := t.TempDir()
	writeTestFile(t, filepath.Join(root, "index.html"), "<html><body>采购 测试违禁词 请联系</body></html>")
	writeTestFile(t, filepath.Join(root, "js", "app.js"), "var x = 'badword';")
	writeTestFile(t, filepath.Join(root, "img", "a.png"), "\x89PNG\r\n\x1a\n\x00\x00badword")
	writeTestFile(t, filepath.Join(root, "notes.bin"), "badword")
	writeTestFile(t, filepath.Join(root, ".git", "config"), "badword")
	words := []WordEntry{
		{Word: "测试违禁词", Category: "违禁品", Enabled: true},
		{Word: "BADWORD", Category: "自定义", Enabled: true},
	}
	hits, files, err := scanWordDir(root, []string{"html", "js", "txt", "png"}, 1<<20, words, nil)
	if err != nil {
		t.Fatal(err)
	}
	if files != 2 {
		t.Fatalf("files scanned = %d (png binary and .bin/.git should be skipped)", files)
	}
	byPath := map[string]WordHit{}
	for _, h := range hits {
		byPath[h.Path] = h
	}
	if h, ok := byPath["index.html"]; !ok || h.Category != "违禁品" || h.Line != 1 {
		t.Errorf("index.html hit = %+v ok=%v", h, ok)
	}
	if h, ok := byPath["js/app.js"]; !ok || !strings.EqualFold(h.Word, "badword") {
		t.Errorf("js/app.js hit = %+v ok=%v", h, ok)
	}
	if _, ok := byPath["img/a.png"]; ok {
		t.Errorf("binary png should be skipped")
	}
	// ScanDir wrapper returns the same hits.
	direct := ScanDir(root, []string{"html", "js", "txt", "png"}, 1<<20, words, nil)
	if len(direct) != len(hits) {
		t.Errorf("ScanDir = %d hits, scanWordDir = %d", len(direct), len(hits))
	}
	// Extensions normalization.
	if exts := normalizeWordExts([]string{".HTML", "JS", "", "js"}); len(exts) != 2 || exts[0] != "html" || exts[1] != "js" {
		t.Errorf("normalizeWordExts = %v", exts)
	}
	if exts := normalizeWordExts(nil); len(exts) != len(DefaultWordScanExts) {
		t.Errorf("default exts = %v", exts)
	}
	// maxBytes filter.
	small, files2, _ := scanWordDir(root, []string{"html"}, 10, words, nil)
	if len(small) != 0 || files2 != 0 {
		t.Errorf("maxBytes not applied: hits=%v files=%d", small, files2)
	}
}

func TestBuildWordReportCSV(t *testing.T) {
	findings := []WordHit{
		{Path: "index.html", Line: 1, Column: 5, Word: "测***词", Category: "违禁品", Snippet: "含有 测***词 的片段", SiteID: "site-a"},
		{Path: "=cmd|' /C calc'!A0", Line: 2, Column: 1, Word: "B***D", Category: "=evil", Snippet: "@sum", SiteID: "site-b"},
	}
	text, err := buildWordReportCSV(findings)
	if err != nil {
		t.Fatal(err)
	}
	rows, err := csv.NewReader(strings.NewReader(text)).ReadAll()
	if err != nil {
		t.Fatalf("csv parse: %v\n%s", err, text)
	}
	if len(rows) != 3 {
		t.Fatalf("expected header + 2 rows, got %d", len(rows))
	}
	if rows[0][0] != "path" || rows[0][3] != "word" {
		t.Errorf("header = %v", rows[0])
	}
	if rows[1][0] != "index.html" || rows[1][1] != "1" || rows[1][6] != "site-a" {
		t.Errorf("row1 = %v", rows[1])
	}
	// Formula injection guarded.
	if rows[2][0] != "'=cmd|' /C calc'!A0" {
		t.Errorf("formula path not guarded: %q", rows[2][0])
	}
	if rows[2][4] != "'=evil" || rows[2][5] != "'@sum" {
		t.Errorf("formula cells not guarded: %v", rows[2])
	}
	if got := csvSafeCell("-1+2"); got != "'-1+2" {
		t.Errorf("minus cell not guarded: %q", got)
	}
	if got := csvSafeCell("normal"); got != "normal" {
		t.Errorf("normal cell altered: %q", got)
	}
	// Empty findings still emit a header.
	empty, err := buildWordReportCSV(nil)
	if err != nil || strings.TrimSpace(empty) == "" {
		t.Errorf("empty csv = %q err=%v", empty, err)
	}
}

func TestMaskSnippetLong(t *testing.T) {
	line := strings.Repeat("x", 300) + "敏感词示例1" + strings.Repeat("y", 300)
	s := buildMaskedSnippet(line, 300, "敏感词示例1", 120)
	if n := len([]rune(s)); n > 122 {
		t.Errorf("window too long: %d", n)
	}
	if !strings.Contains(s, "敏***1") || strings.Contains(s, "敏感词示例1") {
		t.Errorf("mask missing: %q", s)
	}
}
