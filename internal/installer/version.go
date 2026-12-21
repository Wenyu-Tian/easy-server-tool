package installer

import (
	"errors"
	"regexp"
	"strings"
)

// versionRe is the strict whitelist for user-supplied version specifications.
// Commas, whitespace, quotes, semicolons, backticks, $, parentheses and glob
// characters are all rejected. The single exception is the literal "lts/*"
// spec for nvm (handled in ValidateVersion before this regex runs).
var versionRe = regexp.MustCompile(`^[A-Za-z0-9._+^~@/:-]{1,64}$`)

// ValidateVersion checks a requested version string. Empty means "default".
func ValidateVersion(v string) error {
	v = strings.TrimSpace(v)
	if v == "" {
		return nil
	}
	if v == "lts/*" {
		return nil
	}
	if len(v) > 64 {
		return errors.New("版本号过长：最长 64 个字符")
	}
	if !versionRe.MatchString(v) {
		return errors.New("版本号格式不合法：仅允许字母、数字与 . _ + ^ ~ @ / : -（不能包含空格、引号、分号等字符）")
	}
	return nil
}

// IsDefaultVersion reports whether v means "default / latest / LTS latest"
// for the given install method (old behaviour, no explicit version switch).
func IsDefaultVersion(method, v string) bool {
	v = strings.TrimSpace(v)
	if v == "" {
		return true
	}
	switch method {
	case "npm":
		return v == "latest"
	case "nvm":
		return v == "lts/*"
	default:
		return false
	}
}

// VersionMatches loosely compares an installed version string (as produced by
// the tool's version command, e.g. "v24.24.0", "v24.24.0 · npm 11.21.3",
// "1.6-2.1ubuntu3.4") against a requested target version.
// Leading "v" is ignored; an exact match or a boundary-aligned prefix match
// (target "9.15" matches "9.15.0"; target "2" matches "2.4.3") succeeds.
func VersionMatches(installed, target string) bool {
	inst := strings.TrimSpace(installed)
	if inst == "" {
		return false
	}
	// Keep the first token (the main binary's version) and trim prefixes.
	if i := strings.IndexAny(inst, " \t·,，"); i >= 0 {
		inst = inst[:i]
	}
	inst = strings.TrimPrefix(strings.TrimPrefix(inst, "v"), "V")
	tgt := strings.TrimSpace(target)
	tgt = strings.TrimPrefix(strings.TrimPrefix(tgt, "v"), "V")
	if tgt == "" || inst == "" {
		return false
	}
	if inst == tgt {
		return true
	}
	if strings.HasPrefix(inst, tgt) {
		next := inst[len(tgt)]
		if next == '.' || next == '-' || next == '+' || next == '~' {
			return true
		}
	}
	return false
}

// DisplayVersion formats a version for status / log messages.
func DisplayVersion(v string) string {
	v = strings.TrimSpace(v)
	if v == "" {
		return ""
	}
	if v[0] >= '0' && v[0] <= '9' {
		return "v" + v
	}
	return v
}
