package wenyubots

import (
	"regexp"
	"strings"
	"unicode"

	"github.com/nebula-console/nebula/internal/store"
)

// Token patterns scrubbed from free-form text (messages, logs, reports, audit).
var redactTokenPatterns = []*regexp.Regexp{
	regexp.MustCompile(`sk-ant-[A-Za-z0-9_-]{16,}`),
	regexp.MustCompile(`sk-[A-Za-z0-9_-]{20,}`),
	regexp.MustCompile(`ghp_[A-Za-z0-9]{20,}`),
	regexp.MustCompile(`github_pat_[A-Za-z0-9_]{20,}`),
	regexp.MustCompile(`xox[baprs]-[A-Za-z0-9-]{10,}`),
	regexp.MustCompile(`AKIA[0-9A-Z]{16}`),
	regexp.MustCompile(`(?i)Bearer\s+[A-Za-z0-9._-]{20,}`),
	regexp.MustCompile(`wy_[A-Za-z0-9_-]{20,}`),
}

const redactedPlaceholder = "[REDACTED]"

// RedactPatterns replaces well-known token formats in s with "[REDACTED]".
// It is a pure function so it can be unit tested without an App.
func RedactPatterns(s string) string {
	if s == "" {
		return s
	}
	out := s
	for _, re := range redactTokenPatterns {
		out = re.ReplaceAllString(out, redactedPlaceholder)
	}
	return out
}

var (
	ansiCSIRe = regexp.MustCompile(`\x1b\[[0-9;?]*[ -/]*[@-~]`)
	// OSC sequences: ESC ] ... BEL or ESC ] ... ESC \ (covers OSC 8 links, OSC 52 clipboard writes).
	ansiOSCRe = regexp.MustCompile(`\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)`)
	// Other ESC sequences: DCS/PM/APC strings and 2-byte escapes (charset selection etc).
	ansiOtherRe = regexp.MustCompile(`\x1b[PX^_][^\x1b]*(?:\x1b\\|\x07)|\x1b[@-Z\\-_]`)
)

// SanitizeTerminal strips ANSI escape sequences (CSI + OSC + other) and control
// characters except newline and tab. Carriage returns and backspace are dropped
// so they cannot overwrite earlier output when rendered as plain text.
func SanitizeTerminal(s string) string {
	if s == "" {
		return s
	}
	out := ansiOSCRe.ReplaceAllString(s, "")
	out = ansiCSIRe.ReplaceAllString(out, "")
	out = ansiOtherRe.ReplaceAllString(out, "")
	var b strings.Builder
	b.Grow(len(out))
	for _, r := range out {
		switch {
		case r == '\n' || r == '\t':
			b.WriteRune(r)
		case r == '\r' || r == '\b':
			// drop
		case r == 0x7f || r == 0x1b:
			// drop
		case r >= 0x202A && r <= 0x202E, r >= 0x2066 && r <= 0x2069, r == 0x200E, r == 0x200F, r == 0x061C:
			// drop bidi override/embedding controls
		case unicode.IsControl(r):
			// drop C0/C1 control characters (including NUL)
		default:
			b.WriteRune(r)
		}
	}
	return b.String()
}

// redactText scrubs untrusted text before it is stored or displayed:
//  1. store.RedactAuditText (PEM blocks, key=value secrets, token patterns)
//  2. registered secret literals from the in-memory SecretBox ("***")
//  3. known token regexes ([REDACTED])
//  4. ANSI escape sequences and control characters
func (a *App) redactText(s string) string {
	if s == "" {
		return s
	}
	out := store.RedactAuditText(s)
	if box := a.secretBox(); box != nil {
		out = box.ReplaceLiterals(out)
	}
	out = RedactPatterns(out)
	out = SanitizeTerminal(out)
	return out
}

// w5ClipRunes truncates s to at most n runes.
func w5ClipRunes(s string, n int) string {
	if n <= 0 {
		return ""
	}
	r := []rune(s)
	if len(r) <= n {
		return s
	}
	return string(r[:n])
}
