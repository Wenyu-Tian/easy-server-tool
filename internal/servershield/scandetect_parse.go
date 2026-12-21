package servershield

import (
	"io"
	"net"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"time"
)

/*
 * Log parsers used by scan detection (kept separate from firewall_parse.go).
 */

var (
	sdAuthInvalidRe       = regexp.MustCompile(`(?:Invalid user\s+\S+\s+from|invalid user\s+\S+\s+|Failed\s+\S+\s+for\s+invalid\s+user\s+\S+\s+from|Connection closed by\s+invalid\s+user\s+\S+\s+)(?:\s+)?([0-9a-fA-F:.]+)(?:\s+port\s+(\d+))?`)
	sdAuthInvalidSimpleRe = regexp.MustCompile(`(?i)invalid user\b`)
	sdAuthIPRe            = regexp.MustCompile(`\b(?:from\s+)?((?:\d{1,3}\.){3}\d{1,3}|[0-9a-fA-F]{0,4}:[0-9a-fA-F:]{2,})\b`)
	sdAuthPortRe          = regexp.MustCompile(`\bport\s+(\d+)\b`)
	sdLogISORe            = regexp.MustCompile(`^(\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?)`)
	sdLogSyslogRe         = regexp.MustCompile(`^([A-Z][a-z]{2}\s+\d{1,2}\s+\d{2}:\d{2}:\d{2})`)
)

// ParseAuthInvalidLog extracts "Invalid user" and "Connection closed by
// invalid user" observations from an auth.log / secure log. Only source IPs
// are used; no credentials or usernames are stored in events.
func ParseAuthInvalidLog(text string, now time.Time) []ScanEvent {
	out := make([]ScanEvent, 0)
	for _, raw := range strings.Split(strings.ReplaceAll(text, "\r\n", "\n"), "\n") {
		line := strings.TrimSpace(raw)
		if line == "" {
			continue
		}
		lower := strings.ToLower(line)
		if !strings.Contains(lower, "invalid user") && !strings.Contains(lower, "connection closed by invalid user") {
			continue
		}
		ts, hasTS := sdParseLogTS(line, now)
		if !hasTS {
			ts = now
		}
		ip := ""
		port := 0
		if m := sdAuthInvalidRe.FindStringSubmatch(line); m != nil {
			if parsed := net.ParseIP(strings.Trim(m[1], "[]")); parsed != nil {
				ip = parsed.String()
			}
			if m[2] != "" {
				port = sdAtoi(m[2])
			}
		}
		if ip == "" {
			// Fallback: find an IP in the "from <ip>" portion.
			fromIdx := strings.LastIndex(line, " from ")
			search := line
			if fromIdx >= 0 {
				search = line[fromIdx:]
			}
			for _, m := range sdAuthIPRe.FindAllStringSubmatch(search, -1) {
				if parsed := net.ParseIP(strings.Trim(m[1], "[]")); parsed != nil {
					ip = parsed.String()
					break
				}
			}
		}
		if ip == "" {
			continue
		}
		if port == 0 {
			if pm := sdAuthPortRe.FindStringSubmatch(line); pm != nil {
				port = sdAtoi(pm[1])
			}
		}
		out = append(out, ScanEvent{
			Ts:      ts,
			SrcIP:   ip,
			DstPort: 0,
			Kind:    "auth_invalid",
			Raw:     line,
		})
	}
	return out
}

// ParseNftIptablesBlockLog extracts kernel LOG lines for dropped packets from
// nftables ("IN=... SRC=... DPT=...") or iptables log prefixes. This is a
// best-effort complement to ParseUFWLog for hosts without ufw.
func ParseNftIptablesBlockLog(text string) []ScanEvent {
	out := make([]ScanEvent, 0)
	for _, raw := range strings.Split(strings.ReplaceAll(text, "\r\n", "\n"), "\n") {
		line := strings.TrimSpace(raw)
		if line == "" {
			continue
		}
		lower := strings.ToLower(line)
		if !strings.Contains(lower, "src=") || !strings.Contains(lower, "dpt=") {
			continue
		}
		if !strings.Contains(lower, "drop") && !strings.Contains(lower, "block") && !strings.Contains(lower, "reject") {
			continue
		}
		if strings.Contains(line, "UFW") {
			continue // UFW lines are handled by ParseUFWLog.
		}
		ts, hasTS := sdParseLogTS(line, time.Now())
		if !hasTS {
			continue
		}
		kv := map[string]string{}
		for _, m := range ufwLogKVRe.FindAllStringSubmatch(line, -1) {
			if _, ok := kv[m[1]]; !ok {
				kv[m[1]] = m[2]
			}
		}
		src := kv["SRC"]
		if net.ParseIP(src) == nil {
			continue
		}
		dpt := sdAtoi(kv["DPT"])
		if dpt <= 0 {
			continue
		}
		out = append(out, ScanEvent{
			Ts:      ts,
			SrcIP:   src,
			DstPort: dpt,
			Kind:    "ufw_block",
			Raw:     line,
		})
	}
	return out
}

func sdParseLogTS(line string, now time.Time) (time.Time, bool) {
	if m := sdLogISORe.FindStringSubmatch(line); m != nil {
		raw := strings.Replace(m[1], " ", "T", 1)
		layouts := []string{
			time.RFC3339Nano,
			time.RFC3339,
			"2006-01-02T15:04:05.999999999Z0700",
			"2006-01-02T15:04:05Z0700",
			"2006-01-02T15:04:05.999999999",
			"2006-01-02T15:04:05",
		}
		for _, layout := range layouts {
			if t, err := time.Parse(layout, raw); err == nil {
				return t, true
			}
		}
	}
	if m := sdLogSyslogRe.FindStringSubmatch(line); m != nil {
		raw := strings.Join(strings.Fields(m[1]), " ")
		year := now.Year()
		if now.IsZero() {
			now = time.Now()
		}
		for _, layout := range []string{"Jan 2 15:04:05", "Jan _2 15:04:05"} {
			if t, err := time.ParseInLocation(layout, raw, time.Local); err == nil {
				t = t.AddDate(year-t.Year(), 0, 0)
				if t.After(now.Add(24 * time.Hour)) {
					t = t.AddDate(-1, 0, 0)
				}
				return t, true
			}
		}
	}
	return time.Time{}, false
}

func sdAtoi(s string) int {
	n := 0
	s = strings.TrimSpace(s)
	if s == "" {
		return 0
	}
	for _, r := range s {
		if r < '0' || r > '9' {
			return 0
		}
		n = n*10 + int(r-'0')
		if n > 1<<30 {
			return 0
		}
	}
	return n
}

// globHostPath wraps filepath.Glob (var so tests can avoid host paths).
func globHostPath(pattern string) ([]string, error) {
	return filepath.Glob(pattern)
}

// readFileTail reads at most the last maxBytes of a file (already rooted).
func readFileTail(path string, maxBytes int) ([]byte, error) {
	f, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	st, err := f.Stat()
	if err != nil {
		return nil, err
	}
	if st.IsDir() {
		return nil, nil
	}
	size := st.Size()
	if maxBytes > 0 && size > int64(maxBytes) {
		if _, err := f.Seek(size-int64(maxBytes), io.SeekStart); err != nil {
			return nil, err
		}
	}
	data, err := io.ReadAll(io.LimitReader(f, int64(maxBytes)+1))
	if err != nil {
		return nil, err
	}
	if maxBytes > 0 && len(data) > maxBytes && size > int64(maxBytes) {
		// Drop the partial first line after seeking into the middle.
		if idx := strings.IndexByte(string(data), '\n'); idx >= 0 && idx < len(data)-1 {
			data = data[idx+1:]
		}
	}
	return data, nil
}
