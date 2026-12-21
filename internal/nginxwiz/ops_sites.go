package nginxwiz

import (
	"fmt"
	"sort"
	"strconv"
	"strings"
	"time"
)

// sitesDumpScript lists sites-enabled symlinks and dumps every config file in
// sites-available and conf.d as base64 (bounded in count and total size).
const sitesDumpScript = `SUDO=''
if [ "$(id -u)" != "0" ]; then
  if sudo -n true 2>/dev/null; then SUDO='sudo -n'; fi
fi
echo "NEBULA_LINKS_BEGIN"
for l in /etc/nginx/sites-enabled/*; do
  [ -e "$l" ] || [ -L "$l" ] || continue
  bn=$(basename "$l")
  tgt=$(readlink "$l" 2>/dev/null || true)
  echo "$bn|$tgt"
done 2>/dev/null
echo "NEBULA_LINKS_END"
emit() {
  scope="$1"; f="$2"; bn="$3"
  [ -f "$f" ] || return 0
  sz=$(stat -c '%s' -- "$f" 2>/dev/null || echo 0)
  mt=$(stat -c '%Y' -- "$f" 2>/dev/null || echo 0)
  echo "NEBULA_FILE|$scope|$bn|$sz|$mt"
  if [ "$sz" -le 262144 ]; then
    $SUDO cat -- "$f" 2>/dev/null | base64 | tr -d '\n'
  fi
  echo
  echo "NEBULA_FILE_END"
}
CNT=0
TOT=0
for f in /etc/nginx/sites-available/*; do
  [ -f "$f" ] || continue
  CNT=$((CNT+1)); [ "$CNT" -gt 200 ] && break
  sz=$(stat -c '%s' -- "$f" 2>/dev/null || echo 0)
  TOT=$((TOT+sz)); [ "$TOT" -gt 4194304 ] && break
  emit "sites-available" "$f" "$(basename "$f")"
done
for f in /etc/nginx/conf.d/*.conf /etc/nginx/conf.d/*.conf.disabled; do
  [ -f "$f" ] || continue
  CNT=$((CNT+1)); [ "$CNT" -gt 200 ] && break
  sz=$(stat -c '%s' -- "$f" 2>/dev/null || echo 0)
  TOT=$((TOT+sz)); [ "$TOT" -gt 4194304 ] && break
  emit "conf.d" "$f" "$(basename "$f")"
done
echo 'NEBULA_DUMP_END'
`

type rawSiteFile struct {
	scope   string
	base    string
	path    string
	enabled bool
	size    int64
	mtime   int64
	content string
}

// ParseSitesDump parses the output of sitesDumpScript into raw site files.
func ParseSitesDump(out string) []rawSiteFile {
	links := map[string]bool{}
	raw := []rawSiteFile{}
	lines := strings.Split(strings.ReplaceAll(out, "\r\n", "\n"), "\n")
	inLinks := false
	for i := 0; i < len(lines); i++ {
		line := lines[i]
		switch {
		case line == "NEBULA_LINKS_BEGIN":
			inLinks = true
			continue
		case line == "NEBULA_LINKS_END":
			inLinks = false
			continue
		case inLinks:
			if idx := strings.Index(line, "|"); idx > 0 {
				links[line[:idx]] = true
			}
			continue
		case strings.HasPrefix(line, "NEBULA_FILE|"):
			parts := strings.SplitN(line, "|", 5)
			if len(parts) < 5 {
				continue
			}
			scope, bn := parts[1], parts[2]
			sz, _ := strconv.ParseInt(strings.TrimSpace(parts[3]), 10, 64)
			mt, _ := strconv.ParseInt(strings.TrimSpace(parts[4]), 10, 64)
			var b64 strings.Builder
			for i+1 < len(lines) && lines[i+1] != "NEBULA_FILE_END" {
				i++
				b64.WriteString(strings.TrimSpace(lines[i]))
			}
			if i+1 < len(lines) && lines[i+1] == "NEBULA_FILE_END" {
				i++
			}
			content, derr := decodeBase64(b64.String())
			if derr != nil || sz > maxConfigBytes {
				content = ""
			}
			base := bn
			enabled := true
			path := confDDir + "/" + bn
			if scope == scopeConfD {
				if strings.HasSuffix(bn, ".conf.disabled") {
					base = strings.TrimSuffix(bn, ".conf.disabled")
					enabled = false
				} else if strings.HasSuffix(bn, ".conf") {
					base = strings.TrimSuffix(bn, ".conf")
				}
			} else {
				path = sitesAvailableDir + "/" + bn
				enabled = links[bn]
			}
			raw = append(raw, rawSiteFile{scope: scope, base: base, path: path, enabled: enabled, size: sz, mtime: mt, content: content})
		}
	}
	return raw
}

// BuildSiteSummary converts a raw site file into SiteSummary.
func BuildSiteSummary(f rawSiteFile) SiteSummary {
	s := SiteSummary{
		Name: f.base, Scope: f.scope, Enabled: f.enabled, Path: f.path,
		Domains: []string{}, Listens: []string{},
		UpdatedAt: f.mtime, Size: f.size, Status: "ok",
	}
	if !f.enabled {
		s.Status = "disabled"
	}
	parsed := ParseConfig(f.content)
	for i := range parsed.Servers {
		sb := &parsed.Servers[i]
		if sb.HasSSL {
			s.HasSSL = true
		}
		for _, n := range sb.ServerNames {
			s.Domains = appendUniqueStr(s.Domains, n)
		}
		for _, l := range sb.Listens {
			s.Listens = appendUniqueStr(s.Listens, l)
		}
	}
	classifyApp(&s, f.content)
	s.Summary = SummaryForSite(&s)
	return s
}

// classifyApp inspects site content (and systemd references) to infer app type.
func classifyApp(s *SiteSummary, content string) {
	lower := strings.ToLower(content)
	switch {
	case strings.Contains(content, "fastcgi_pass") || strings.Contains(content, "fastcgi-php.conf"):
		s.HasApp = true
		s.AppType = "php"
	case strings.Contains(content, "proxy_pass"):
		s.HasApp = true
		// Heuristic based on upstream markers / unit names.
		if strings.Contains(lower, "nebula-") || strings.Contains(content, "127.0.0.1:") || strings.Contains(content, "localhost:") {
			s.AppType = "proxy"
		} else {
			s.AppType = "proxy"
		}
	default:
		s.HasApp = false
	}
}

func listSitesInternal(r Runner) ([]rawSiteFile, error) {
	res, err := execChecked(r, sitesDumpScript, 40*time.Second)
	if err != nil {
		return nil, err
	}
	if res.Code != 0 && !strings.Contains(res.Stdout, "NEBULA_DUMP_END") {
		return nil, &OpError{Status: 502, Msg: "扫描 Nginx 站点失败", Details: strings.TrimSpace(res.Stdout + res.Stderr)}
	}
	return ParseSitesDump(res.Stdout), nil
}

// ListSites returns all sites (sites-available + conf.d).
func ListSites(r Runner) ([]SiteSummary, error) {
	raw, err := listSitesInternal(r)
	if err != nil {
		return nil, err
	}
	out := make([]SiteSummary, 0, len(raw))
	for _, f := range raw {
		out = append(out, BuildSiteSummary(f))
	}
	sort.SliceStable(out, func(i, j int) bool {
		if out[i].Scope != out[j].Scope {
			return out[i].Scope == scopeSitesAvailable
		}
		return out[i].Name < out[j].Name
	})
	return out, nil
}

// SiteDetail is the response of GET /sites/detail.
type SiteDetail struct {
	Site    SiteSummary `json:"site"`
	Content string      `json:"content"`
}

// GetSiteDetail returns one site summary and its raw config content.
func GetSiteDetail(r Runner, scopeRaw, nameRaw string) (*SiteDetail, error) {
	scope, base, err := ValidateSiteRef(scopeRaw, nameRaw)
	if err != nil {
		return nil, errBad(err.Error())
	}
	raw, err := listSitesInternal(r)
	if err != nil {
		return nil, err
	}
	for _, f := range raw {
		if f.scope == scope && f.base == base {
			return &SiteDetail{Site: BuildSiteSummary(f), Content: f.content}, nil
		}
	}
	return nil, errNotFound("站点不存在：" + base)
}

// listeningPortsBySite returns map of port -> site names for enabled sites.
func listeningPortsBySite(raw []rawSiteFile) map[int][]string {
	out := map[int][]string{}
	for _, f := range raw {
		if !f.enabled {
			continue
		}
		parsed := ParseConfig(f.content)
		for i := range parsed.Servers {
			for _, p := range parsed.Servers[i].ListenPorts {
				out[p] = append(out[p], f.base)
			}
		}
	}
	return out
}

// portConflictMessage returns a Chinese message when port is used by another site.
func portConflictMessage(raw []rawSiteFile, port int, selfScope, selfName string) string {
	byPort := listeningPortsBySite(raw)
	if owners, ok := byPort[port]; ok {
		others := []string{}
		for _, o := range owners {
			if o != selfName {
				others = append(others, o)
			}
		}
		if len(others) > 0 {
			return fmt.Sprintf("端口 %d 已被站点 %s 占用，请改用其他监听端口", port, strings.Join(UniqueStrings(others), ", "))
		}
	}
	return ""
}
