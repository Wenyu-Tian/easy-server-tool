package ngstats

import (
	"regexp"
	"sort"
	"strings"
	"time"
)

// ErrorLine is one parsed nginx error_log record.
type ErrorLine struct {
	TS      string `json:"ts,omitempty"`
	Level   string `json:"level"`
	Message string `json:"message"`
	Raw     string `json:"raw,omitempty"`
}

// ErrorPattern is an aggregated error message template.
type ErrorPattern struct {
	Pattern string `json:"pattern"`
	Count   int    `json:"count"`
	Sample  string `json:"sample"`
	Level   string `json:"level,omitempty"`
	LastTS  string `json:"lastTs,omitempty"`
}

// ErrorSummary is the response of GET /errors.
type ErrorSummary struct {
	Lines       []ErrorLine    `json:"lines"`
	ByLevel     map[string]int `json:"byLevel"`
	TopMessages []ErrorPattern `json:"topMessages"`
	Total       int            `json:"total"`
	LinesParsed int            `json:"linesParsed"`
	LinesSkip   int            `json:"linesSkipped"`
	SourcePaths []string       `json:"sourcePaths"`
	Truncated   bool           `json:"truncated"`
	Notices     []string       `json:"notices"`
	Available   bool           `json:"available"`
	Range       string         `json:"range,omitempty"`
	RangeLabel  string         `json:"rangeLabel,omitempty"`
	Site        string         `json:"site,omitempty"`
	LogFile     string         `json:"logFile,omitempty"`
}

var errorLineRe = regexp.MustCompile(`^(\d{4}/\d{2}/\d{2} \d{2}:\d{2}:\d{2}) \[([a-zA-Z0-9]+)\] ([^:]*): \*?\d*\s*(.*)$`)
var errorLineNoPIDRe = regexp.MustCompile(`^(\d{4}/\d{2}/\d{2} \d{2}:\d{2}:\d{2}) \[([a-zA-Z0-9]+)\] (.*)$`)

const errorTimeLayout = "2006/01/02 15:04:05"

var (
	reDigits = regexp.MustCompile(`\d+`)
	reHex    = regexp.MustCompile(`0x[0-9a-fA-F]+`)
	reQuoted = regexp.MustCompile(`"[^"]*"`)
	reSpaces = regexp.MustCompile(`\s+`)
	reIPish  = regexp.MustCompile(`\b(?:\d{1,3}\.){3}\d{1,3}(?::\d+)?\b`)
)

// ParseErrorLine parses a single nginx error log line:
//
//	2025/10/10 13:55:36 [error] 123#0: *456 open() "/x" failed (2: No such file)
//
// Lines without a recognizable timestamp/level are parsed leniently as level
// "unknown" with the raw text as the message (ok=true) unless empty.
func ParseErrorLine(line string) (ErrorLine, bool) {
	line = strings.TrimRight(line, "\r")
	line = strings.TrimSpace(line)
	if line == "" {
		return ErrorLine{}, false
	}
	if m := errorLineRe.FindStringSubmatch(line); m != nil {
		el := ErrorLine{Level: strings.ToLower(m[2]), Raw: line}
		if ts, err := time.ParseInLocation(errorTimeLayout, m[1], time.Local); err == nil {
			el.TS = ts.Format(time.RFC3339)
		} else {
			el.TS = m[1]
		}
		msg := strings.TrimSpace(m[4])
		if msg == "" {
			msg = line
		}
		el.Message = msg
		return el, true
	}
	if m := errorLineNoPIDRe.FindStringSubmatch(line); m != nil {
		el := ErrorLine{Level: strings.ToLower(m[2]), Raw: line}
		if ts, err := time.ParseInLocation(errorTimeLayout, m[1], time.Local); err == nil {
			el.TS = ts.Format(time.RFC3339)
		} else {
			el.TS = m[1]
		}
		el.Message = strings.TrimSpace(m[3])
		return el, true
	}
	return ErrorLine{Level: "unknown", Message: line, Raw: line}, true
}

// ParseErrorLines parses a batch of lines; returns parsed lines and the count
// of unparsable (empty) lines.
func ParseErrorLines(lines []string) ([]ErrorLine, int) {
	out := make([]ErrorLine, 0, len(lines))
	skipped := 0
	for _, ln := range lines {
		el, ok := ParseErrorLine(ln)
		if !ok {
			skipped++
			continue
		}
		out = append(out, el)
	}
	return out, skipped
}

// NormalizeErrorMessage builds a template from an error message by removing
// numbers, hex addresses, quoted strings and IPs, and collapsing whitespace.
func NormalizeErrorMessage(msg string) string {
	s := strings.TrimSpace(msg)
	s = reQuoted.ReplaceAllString(s, `"..."`)
	s = reHex.ReplaceAllString(s, "0x…")
	s = reIPish.ReplaceAllString(s, "<ip>")
	s = reDigits.ReplaceAllString(s, "#")
	s = reSpaces.ReplaceAllString(s, " ")
	if len(s) > 240 {
		s = s[:240] + "…"
	}
	return s
}

// SummarizeErrors builds the GET /errors summary from raw error log lines.
// range filtering: lines with a parseable timestamp outside the range are
// dropped; lines without timestamps are always kept.
func SummarizeErrors(rawLines []string, opts AnalyzeOptions) *ErrorSummary {
	now := opts.Now
	if now.IsZero() {
		now = time.Now()
	}
	spec := opts.Range
	if spec.Key == "" {
		spec, _ = ParseRange("24h")
	}
	limit := opts.Limit
	if limit <= 0 {
		limit = 100
	}
	if limit > 1000 {
		limit = 1000
	}
	res := &ErrorSummary{
		Lines:       []ErrorLine{},
		ByLevel:     map[string]int{},
		TopMessages: []ErrorPattern{},
		SourcePaths: append([]string{}, opts.Paths...),
		Notices:     append([]string{}, opts.Notices...),
		Truncated:   len(opts.Notices) > 0 && strings.Contains(strings.Join(opts.Notices, " "), "截断"),
	}
	if res.Notices == nil {
		res.Notices = []string{}
	}

	var start, end time.Time
	if spec.Key != "all" {
		end = now.UTC().Truncate(spec.Bucket)
		if spec.Bucket <= 0 {
			end = now.UTC().Truncate(time.Hour)
		}
		end = end.Add(maxDuration(spec.Bucket, time.Minute))
		start = end.Add(-spec.Duration)
	}

	type patAgg struct {
		count  int
		sample string
		level  string
		lastTS string
	}
	patMap := map[string]*patAgg{}
	for _, raw := range rawLines {
		el, ok := ParseErrorLine(raw)
		if !ok {
			res.LinesSkip++
			continue
		}
		res.LinesParsed++
		if spec.Key != "all" && el.TS != "" {
			if t, err := time.Parse(time.RFC3339, el.TS); err == nil {
				if t.Before(start) || !t.Before(end) {
					continue
				}
			}
		}
		res.Total++
		res.ByLevel[el.Level]++
		pat := NormalizeErrorMessage(el.Message)
		a := patMap[pat]
		if a == nil {
			a = &patAgg{sample: el.Message, level: el.Level}
			patMap[pat] = a
		}
		a.count++
		a.lastTS = el.TS
		res.Lines = append(res.Lines, el)
	}
	// Newest last in raw lines; keep the most recent `limit` lines.
	if len(res.Lines) > limit {
		res.Lines = res.Lines[len(res.Lines)-limit:]
	}
	for pat, a := range patMap {
		res.TopMessages = append(res.TopMessages, ErrorPattern{Pattern: pat, Count: a.count, Sample: a.sample, Level: a.level, LastTS: a.lastTS})
	}
	sort.Slice(res.TopMessages, func(i, j int) bool {
		if res.TopMessages[i].Count != res.TopMessages[j].Count {
			return res.TopMessages[i].Count > res.TopMessages[j].Count
		}
		return res.TopMessages[i].Pattern < res.TopMessages[j].Pattern
	})
	if len(res.TopMessages) > 20 {
		res.TopMessages = res.TopMessages[:20]
	}
	return res
}

func maxDuration(a, b time.Duration) time.Duration {
	if a > b {
		return a
	}
	return b
}
