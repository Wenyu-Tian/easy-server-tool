package installer

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/nebula-console/nebula/internal/sshpkg"
)

// VersionOption is one selectable version in GET /api/install/versions.
type VersionOption struct {
	Version     string `json:"version"`
	Tag         string `json:"tag,omitempty"`
	Codename    string `json:"codename,omitempty"`
	Repo        string `json:"repo,omitempty"`
	IsLatest    bool   `json:"isLatest,omitempty"`
	IsLTS       bool   `json:"isLTS,omitempty"`
	IsLatestLts bool   `json:"isLatestLts,omitempty"`
}

// LTSLine describes one Node.js LTS release line (e.g. lts/iron → 20 / Iron).
type LTSLine struct {
	Name  string `json:"name"`
	Major int    `json:"major"`
	Label string `json:"label"`
}

// VersionsResult is returned by GET /api/install/versions.
type VersionsResult struct {
	ToolID       string            `json:"toolId"`
	HostID       string            `json:"hostId"`
	Source       string            `json:"source"`
	Latest       string            `json:"latest,omitempty"`
	Tags         map[string]string `json:"tags,omitempty"`
	Versions     []VersionOption   `json:"versions"`
	QuickOptions []string          `json:"quickOptions,omitempty"`
	LTSNames     []LTSLine         `json:"ltsNames,omitempty"`
	Candidate    string            `json:"candidate,omitempty"`
	Total        int               `json:"total"`
	Cached       bool              `json:"cached,omitempty"`
	FetchedAt    string            `json:"fetchedAt"`
	Error        string            `json:"error,omitempty"`
	Note         string            `json:"note,omitempty"`
}

const versionsCacheTTL = 10 * time.Minute

type versionsCacheEntry struct {
	res     *VersionsResult
	expires time.Time
}

var (
	versionsCacheMu sync.Mutex
	versionsCache   = map[string]versionsCacheEntry{}
)

func cacheKey(hostID, toolID string) string { return hostID + "|" + toolID }

// ClearVersionsCache drops all cached version lists (used by tests).
func ClearVersionsCache() {
	versionsCacheMu.Lock()
	defer versionsCacheMu.Unlock()
	versionsCache = map[string]versionsCacheEntry{}
}

func cloneVersionsResult(r *VersionsResult, cached bool) *VersionsResult {
	c := *r
	c.Cached = cached
	c.Versions = append([]VersionOption(nil), r.Versions...)
	if c.Versions == nil {
		c.Versions = []VersionOption{}
	}
	if r.Tags != nil {
		c.Tags = map[string]string{}
		for k, v := range r.Tags {
			c.Tags[k] = v
		}
	}
	c.QuickOptions = append([]string(nil), r.QuickOptions...)
	c.LTSNames = append([]LTSLine(nil), r.LTSNames...)
	return &c
}

func cacheStore(key string, res *VersionsResult) {
	versionsCacheMu.Lock()
	defer versionsCacheMu.Unlock()
	versionsCache[key] = versionsCacheEntry{res: cloneVersionsResult(res, false), expires: time.Now().Add(versionsCacheTTL)}
}

func cacheGet(key string) (*VersionsResult, bool) {
	versionsCacheMu.Lock()
	defer versionsCacheMu.Unlock()
	ent, ok := versionsCache[key]
	if !ok || time.Now().After(ent.expires) {
		if ok {
			delete(versionsCache, key)
		}
		return nil, false
	}
	return cloneVersionsResult(ent.res, true), true
}

// QueryVersions returns installable versions for a tool on a host. The remote
// source is queried over conn; results are cached in memory for 10 minutes
// unless refresh is true.
func QueryVersions(conn *sshpkg.Conn, hostID string, tool *InstallerTool, refresh bool) *VersionsResult {
	key := cacheKey(hostID, tool.ID)
	if !refresh {
		if hit, ok := cacheGet(key); ok {
			return hit
		}
	}
	var res *VersionsResult
	switch tool.Method {
	case "npm":
		res = queryNpmVersions(conn, tool)
	case "nvm":
		res = queryNvmVersions()
	case "apt":
		res = queryAptVersions(conn, tool)
	default:
		res = &VersionsResult{Versions: []VersionOption{}, Error: "该工具不支持版本查询"}
	}
	res.ToolID = tool.ID
	res.HostID = hostID
	res.Source = tool.Method
	res.FetchedAt = time.Now().UTC().Format("2006-01-02T15:04:05.000Z")
	if res.Versions == nil {
		res.Versions = []VersionOption{}
	}
	res.Total = len(res.Versions)
	// Do not cache transient transport / soft errors so the next open retries.
	if res.Error == "" {
		cacheStore(key, res)
	}
	return res
}

/* ------------------------------ npm ------------------------------ */

var semverRe = regexp.MustCompile(`^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$`)

type semverParsed struct {
	major, minor, patch int
	pre                 string
	ok                  bool
}

func parseSemver(s string) semverParsed {
	m := semverRe.FindStringSubmatch(strings.TrimSpace(s))
	if m == nil {
		return semverParsed{}
	}
	maj, _ := strconv.Atoi(m[1])
	min, _ := strconv.Atoi(m[2])
	pat, _ := strconv.Atoi(m[3])
	return semverParsed{major: maj, minor: min, patch: pat, pre: m[4], ok: true}
}

func compareSemver(a, b string) int {
	pa, pb := parseSemver(a), parseSemver(b)
	if !pa.ok || !pb.ok {
		return strings.Compare(a, b)
	}
	if pa.major != pb.major {
		return cmpInt(pa.major, pb.major)
	}
	if pa.minor != pb.minor {
		return cmpInt(pa.minor, pb.minor)
	}
	if pa.patch != pb.patch {
		return cmpInt(pa.patch, pb.patch)
	}
	// No pre-release > pre-release.
	if pa.pre == "" && pb.pre != "" {
		return 1
	}
	if pa.pre != "" && pb.pre == "" {
		return -1
	}
	return strings.Compare(pa.pre, pb.pre)
}

func cmpInt(a, b int) int {
	if a < b {
		return -1
	}
	if a > b {
		return 1
	}
	return 0
}

// noiselessTagRe filters auto-generated bulk tags such as latest-1, next-12
// that npm dist-tags sometimes carry and which are not useful choices.
var noisyTagRe = regexp.MustCompile(`^(latest|next|v|version|release|node)[-_]?\d+$`)

func queryNpmVersions(conn *sshpkg.Conn, tool *InstallerTool) *VersionsResult {
	res := &VersionsResult{Tags: map[string]string{}, Versions: []VersionOption{}}
	if conn == nil || conn.Client == nil {
		res.Error = "SSH 连接不可用"
		return res
	}
	cmd := ShellPrefix + `if ! command -v npm >/dev/null 2>&1; then echo '__NEBULA_NO_NPM__'; exit 0; fi; ` +
		`npm view ` + Quote(tool.Pkg) + ` versions dist-tags --json 2>/dev/null`
	out, err := conn.Exec(cmd, 20*time.Second, 4*1024*1024)
	if err != nil {
		res.Error = "查询 npm 版本失败：" + err.Error()
		return res
	}
	stdout := strings.TrimSpace(out.Stdout)
	if strings.Contains(stdout, "__NEBULA_NO_NPM__") || stdout == "" && strings.Contains(out.Stderr, "npm: not found") {
		res.Error = "目标主机未安装 npm，请先安装 Node.js"
		res.Note = "可先安装 Node.js（含 npm）后再选择 npm 工具的具体版本，或直接输入自定义版本号。"
		return res
	}
	if stdout == "" {
		msg := strings.TrimSpace(lastNonEmptyLine(out.Stderr))
		if msg == "" {
			msg = "npm 未返回版本信息"
		}
		res.Error = "查询 npm 版本失败：" + msg
		return res
	}
	var raw struct {
		Versions []string          `json:"versions"`
		DistTags map[string]string `json:"dist-tags"`
	}
	// `npm view pkg versions dist-tags --json` may emit either one merged object
	// or two concatenated JSON objects (versions only / dist-tags only).
	if err := json.Unmarshal([]byte(stdout), &raw); err != nil {
		// Try to salvage versions array and dist-tags object separately.
		var vers []string
		if e1 := json.Unmarshal([]byte(stdout), &vers); e1 == nil {
			raw.Versions = vers
		} else {
			dec := json.NewDecoder(strings.NewReader(stdout))
			for {
				var m map[string]json.RawMessage
				if e2 := dec.Decode(&m); e2 != nil {
					break
				}
				if v, ok := m["versions"]; ok {
					_ = json.Unmarshal(v, &raw.Versions)
				}
				if v, ok := m["dist-tags"]; ok {
					_ = json.Unmarshal(v, &raw.DistTags)
				}
			}
		}
	}
	if len(raw.Versions) == 0 && len(raw.DistTags) == 0 {
		res.Error = "npm 未返回可解析的版本列表"
		return res
	}

	// Keep clean dist-tags (drop noisy bulk tags like latest-1).
	tags := map[string]string{}
	for k, v := range raw.DistTags {
		if noisyTagRe.MatchString(k) {
			continue
		}
		tags[k] = v
	}
	res.Tags = tags
	latest := raw.DistTags["latest"]
	if latest == "" {
		latest = tags["latest"]
	}
	res.Latest = latest

	type cand struct {
		ver  string
		tag  string
		pre  bool
		nums int
	}
	stable := make([]cand, 0, len(raw.Versions))
	seen := map[string]bool{}
	for _, v := range raw.Versions {
		v = strings.TrimPrefix(strings.TrimSpace(v), "v")
		if v == "" || seen[v] {
			continue
		}
		p := parseSemver(v)
		if !p.ok {
			continue
		}
		if p.pre != "" {
			continue
		}
		seen[v] = true
		stable = append(stable, cand{ver: v})
	}
	sort.SliceStable(stable, func(i, j int) bool { return compareSemver(stable[i].ver, stable[j].ver) > 0 })

	// Newest patch of every distinct major line (so users can pick e.g. the
	// latest 9.x / 10.x / 11.x even when the package has many releases).
	majorHead := map[int]string{}
	for _, c := range stable {
		if p := parseSemver(c.ver); p.ok {
			if _, ok := majorHead[p.major]; !ok {
				majorHead[p.major] = c.ver
			}
		}
	}

	const maxStable = 30
	const maxTotal = 200
	outVersions := []VersionOption{}
	added := map[string]int{}
	add := func(v, tag string, isLatest bool) {
		v = strings.TrimPrefix(strings.TrimSpace(v), "v")
		if v == "" || len(outVersions) >= maxTotal {
			return
		}
		if idx, ok := added[v]; ok {
			if tag != "" && outVersions[idx].Tag == "" {
				outVersions[idx].Tag = tag
			}
			if isLatest {
				outVersions[idx].IsLatest = true
			}
			return
		}
		added[v] = len(outVersions)
		outVersions = append(outVersions, VersionOption{Version: v, Tag: tag, IsLatest: isLatest})
	}
	// dist-tag versions first so they are never truncated.
	tagKeys := make([]string, 0, len(tags))
	for k := range tags {
		tagKeys = append(tagKeys, k)
	}
	sort.Slice(tagKeys, func(i, j int) bool {
		if tagKeys[i] == "latest" {
			return true
		}
		if tagKeys[j] == "latest" {
			return false
		}
		return tagKeys[i] < tagKeys[j]
	})
	for _, k := range tagKeys {
		add(tags[k], k, k == "latest" || (latest != "" && tags[k] == latest))
	}
	for i := 0; i < len(stable) && i < maxStable; i++ {
		add(stable[i].ver, "", latest != "" && stable[i].ver == latest)
	}
	// Add the newest patch of each major line after the recent stable window.
	majorKeys := make([]int, 0, len(majorHead))
	for m := range majorHead {
		majorKeys = append(majorKeys, m)
	}
	sort.Sort(sort.Reverse(sort.IntSlice(majorKeys)))
	for _, m := range majorKeys {
		add(majorHead[m], "", latest != "" && majorHead[m] == latest)
	}
	// Final ordering: semver descending (non-semver tags like "next" versions
	// keep relative position at top if they are tagged).
	sort.SliceStable(outVersions, func(i, j int) bool {
		a, b := outVersions[i], outVersions[j]
		pa, pb := parseSemver(a.Version), parseSemver(b.Version)
		if pa.ok && pb.ok {
			if c := compareSemver(a.Version, b.Version); c != 0 {
				return c > 0
			}
		}
		return a.Version > b.Version
	})
	res.Versions = outVersions
	if res.Latest == "" && len(res.Versions) > 0 {
		res.Latest = res.Versions[0].Version
	}
	return res
}

func lastNonEmptyLine(s string) string {
	lines := strings.Split(s, "\n")
	for i := len(lines) - 1; i >= 0; i-- {
		if t := strings.TrimSpace(lines[i]); t != "" {
			return t
		}
	}
	return ""
}

/* ------------------------------ nvm / Node.js ------------------------------ */

type nodeDistEntry struct {
	Version string `json:"version"`
	Date    string `json:"date"`
	LTS     any    `json:"lts"`
	NPM     string `json:"npm"`
}

type nodeDistCacheEntry struct {
	entries []nodeDistEntry
	expires time.Time
	err     error
}

var (
	nodeDistMu    sync.Mutex
	nodeDistCache *nodeDistCacheEntry
	// Overridable in tests.
	nodeDistURL     = "https://nodejs.org/dist/index.json"
	nodeHTTPClient  = &http.Client{Timeout: 3 * time.Second}
	nodeDistTTL     = 10 * time.Minute
	nodeDistMaxSize = int64(4 << 20)
)

func fetchNodeDist(refresh bool) ([]nodeDistEntry, error) {
	nodeDistMu.Lock()
	if !refresh && nodeDistCache != nil && time.Now().Before(nodeDistCache.expires) {
		ent := nodeDistCache
		nodeDistMu.Unlock()
		return ent.entries, ent.err
	}
	nodeDistMu.Unlock()

	entries, err := fetchNodeDistRemote()
	nodeDistMu.Lock()
	nodeDistCache = &nodeDistCacheEntry{entries: entries, expires: time.Now().Add(nodeDistTTL), err: err}
	nodeDistMu.Unlock()
	return entries, err
}

func fetchNodeDistRemote() ([]nodeDistEntry, error) {
	resp, err := nodeHTTPClient.Get(nodeDistURL)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode != 200 {
		return nil, fmt.Errorf("nodejs.org 返回 HTTP %d", resp.StatusCode)
	}
	var entries []nodeDistEntry
	dec := json.NewDecoder(http.MaxBytesReader(nil, resp.Body, nodeDistMaxSize))
	if err := dec.Decode(&entries); err != nil {
		return nil, err
	}
	if len(entries) == 0 {
		return nil, errors.New("nodejs.org 返回空列表")
	}
	return entries, nil
}

func ltsCodename(e nodeDistEntry) string {
	if s, ok := e.LTS.(string); ok {
		return s
	}
	return ""
}

func normalizeNodeVersion(v string) string { return strings.TrimPrefix(strings.TrimSpace(v), "v") }

// staticLTSFallback is used when nodejs.org is unreachable. It still exposes
// the well-known nvm LTS aliases and major lines so users can pick a version.
func staticLTSFallback() (ltsNames []LTSLine, quick []string) {
	ltsNames = []LTSLine{
		{Name: "lts/krypton", Major: 24, Label: "v24 (Krypton LTS)"},
		{Name: "lts/jod", Major: 22, Label: "v22 (Jod LTS)"},
		{Name: "lts/iron", Major: 20, Label: "v20 (Iron LTS)"},
		{Name: "lts/hydrogen", Major: 18, Label: "v18 (Hydrogen LTS)"},
	}
	quick = []string{"lts/*", "lts/krypton", "lts/jod", "lts/iron", "lts/hydrogen", "22", "20", "18", "node"}
	return
}

func queryNvmVersions() *VersionsResult {
	res := &VersionsResult{Versions: []VersionOption{}}
	entries, err := fetchNodeDist(false)
	if err != nil || len(entries) == 0 {
		ltsNames, quick := staticLTSFallback()
		res.LTSNames = ltsNames
		res.QuickOptions = quick
		res.Note = "无法连接 nodejs.org 获取完整版本列表，已回退为静态推荐选项（lts/* 等仍可正常安装）。"
		return res
	}

	// Entries are newest-first in index.json. Collect distinct LTS codenames.
	// Newest stable (non-prerelease) release overall.
	for _, e := range entries {
		v := normalizeNodeVersion(e.Version)
		if v != "" && !strings.Contains(v, "-") {
			res.Latest = v
			break
		}
	}
	codenameOrder := []string{}
	codenameMajor := map[string]int{}
	ltsByCode := map[string][]nodeDistEntry{}
	current := []nodeDistEntry{}
	for _, e := range entries {
		v := normalizeNodeVersion(e.Version)
		if v == "" || strings.Contains(v, "-") {
			continue // skip pre-releases like 27.0.0-alpha.0.4.0
		}
		code := ltsCodename(e)
		if code == "" {
			if len(current) < 5 {
				current = append(current, e)
			}
			continue
		}
		if _, ok := ltsByCode[code]; !ok {
			codenameOrder = append(codenameOrder, code)
			if p := parseSemver(v); p.ok {
				codenameMajor[code] = p.major
			}
		}
		if len(ltsByCode[code]) < 6 {
			ltsByCode[code] = append(ltsByCode[code], e)
		}
	}
	if len(codenameOrder) == 0 {
		ltsNames, quick := staticLTSFallback()
		res.LTSNames = ltsNames
		res.QuickOptions = quick
		res.Note = "nodejs.org 版本数据异常，已回退为静态推荐选项。"
		return res
	}

	// ltsNames: up to 6 recent LTS lines.
	for i, code := range codenameOrder {
		if i >= 6 {
			break
		}
		major := codenameMajor[code]
		res.LTSNames = append(res.LTSNames, LTSLine{
			Name:  "lts/" + strings.ToLower(code),
			Major: major,
			Label: fmt.Sprintf("v%d (%s LTS)", major, code),
		})
	}

	versions := make([]VersionOption, 0, 40)
	latestLtsSet := false
	// Latest 2 LTS lines: up to 6 patch versions each; older LTS lines:
	// latest 2 patch versions each (so every ltsNames entry has real versions).
	for i, code := range codenameOrder {
		limit := 2
		if i < 2 {
			limit = 6
		}
		for j, e := range ltsByCode[code] {
			if j >= limit || len(versions) >= 30 {
				break
			}
			opt := VersionOption{
				Version:  normalizeNodeVersion(e.Version),
				Codename: code,
				IsLTS:    true,
			}
			if !latestLtsSet {
				opt.IsLatestLts = true
				latestLtsSet = true
			}
			versions = append(versions, opt)
		}
	}
	// Latest Current releases.
	for _, e := range current {
		if len(versions) >= 40 {
			break
		}
		v := normalizeNodeVersion(e.Version)
		if v != "" {
			versions = append(versions, VersionOption{Version: v})
		}
	}
	// If the newest LTS is also the newest stable release, Latest points there.
	res.Versions = versions

	// Quick options: lts/*, recent LTS aliases, common majors, node (current).
	quick := []string{"lts/*"}
	for i, code := range codenameOrder {
		if i >= 4 {
			break
		}
		quick = append(quick, "lts/"+strings.ToLower(code))
	}
	for i, code := range codenameOrder {
		if i >= 4 {
			break
		}
		if m := codenameMajor[code]; m > 0 {
			quick = append(quick, strconv.Itoa(m))
		}
	}
	quick = append(quick, "node")
	res.QuickOptions = quick
	return res
}

/* ------------------------------ apt ------------------------------ */

// parseAptVersions parses `apt-cache madison <pkg>` and `apt-cache policy <pkg>`.
func parseAptVersions(madison, policy string) (candidate string, versions []VersionOption) {
	candidate = parseAptCandidate(policy)
	seen := map[string]int{}
	for _, line := range lineSplitRe.Split(madison, -1) {
		parts := strings.Split(line, "|")
		if len(parts) < 2 {
			continue
		}
		ver := strings.TrimSpace(parts[1])
		if ver == "" {
			continue
		}
		repo := ""
		if len(parts) > 2 {
			repo = strings.TrimSpace(parts[2])
			repo = strings.TrimSuffix(repo, " Packages")
			// Keep just the suite/component tail for compact display.
			fields := strings.Fields(repo)
			if len(fields) >= 2 {
				repo = fields[len(fields)-2] + "/" + fields[len(fields)-1]
			}
		}
		if idx, ok := seen[ver]; ok {
			if repo != "" && !strings.Contains(versions[idx].Repo, repo) {
				if versions[idx].Repo == "" {
					versions[idx].Repo = repo
				} else {
					versions[idx].Repo += " · " + repo
				}
			}
			continue
		}
		seen[ver] = len(versions)
		versions = append(versions, VersionOption{Version: ver, Repo: repo})
	}
	// Fallback: parse policy Version table lines (" *** 1.2.3 500" / "     1.2.3 500").
	if len(versions) == 0 && policy != "" {
		inTable := false
		for _, line := range lineSplitRe.Split(policy, -1) {
			if strings.Contains(line, "Version table:") {
				inTable = true
				continue
			}
			if !inTable {
				continue
			}
			trimmed := strings.TrimSpace(line)
			if trimmed == "" || strings.HasPrefix(trimmed, "***") && len(strings.Fields(trimmed)) < 2 {
				continue
			}
			t := strings.TrimPrefix(trimmed, "***")
			fields := strings.Fields(t)
			if len(fields) == 0 {
				continue
			}
			ver := fields[0]
			if _, ok := seen[ver]; ok {
				continue
			}
			if !looksLikeAptVersion(ver) {
				continue
			}
			seen[ver] = len(versions)
			versions = append(versions, VersionOption{Version: ver})
		}
	}
	if candidate != "" {
		if _, ok := seen[candidate]; !ok {
			versions = append([]VersionOption{{Version: candidate}}, versions...)
		}
	}
	if len(versions) > 30 {
		versions = versions[:30]
	}
	for i := range versions {
		if candidate != "" && versions[i].Version == candidate {
			versions[i].IsLatest = true
		}
	}
	return candidate, versions
}

var aptVersionRe = regexp.MustCompile(`^[0-9][A-Za-z0-9.+~:-]*$`)

func looksLikeAptVersion(s string) bool {
	if s == "" || strings.ContainsAny(s, " *") {
		return false
	}
	// Policy table version lines have a priority number after the version;
	// we already took the first field. Reject repo URL lines.
	if strings.Contains(s, "://") || strings.HasPrefix(s, "/") {
		return false
	}
	return aptVersionRe.MatchString(s)
}

func parseAptCandidate(policy string) string {
	for _, line := range lineSplitRe.Split(policy, -1) {
		t := strings.TrimSpace(line)
		if strings.HasPrefix(t, "Candidate:") {
			return strings.TrimSpace(strings.TrimPrefix(t, "Candidate:"))
		}
	}
	return ""
}

func queryAptVersions(conn *sshpkg.Conn, tool *InstallerTool) *VersionsResult {
	res := &VersionsResult{Versions: []VersionOption{}}
	if conn == nil || conn.Client == nil {
		res.Error = "SSH 连接不可用"
		return res
	}
	cmd := ShellPrefix + `if ! command -v apt-cache >/dev/null 2>&1; then echo '__NEBULA_NO_APT__'; exit 0; fi; ` +
		`echo '__MADISON__'; apt-cache madison ` + Quote(tool.Pkg) + ` 2>/dev/null || true; ` +
		`echo '__POLICY__'; apt-cache policy ` + Quote(tool.Pkg) + ` 2>/dev/null || true`
	out, err := conn.Exec(cmd, 15*time.Second, 512*1024)
	if err != nil {
		res.Error = "查询 apt 版本失败：" + err.Error()
		return res
	}
	if strings.Contains(out.Stdout, "__NEBULA_NO_APT__") {
		res.Error = "目标主机未安装 apt-cache，无法查询可用版本"
		return res
	}
	madison, policy := "", ""
	if idx := strings.Index(out.Stdout, "__POLICY__"); idx >= 0 {
		madison = out.Stdout[:idx]
		policy = out.Stdout[idx+len("__POLICY__"):]
	} else {
		policy = out.Stdout
	}
	if idx := strings.Index(madison, "__MADISON__"); idx >= 0 {
		madison = madison[idx+len("__MADISON__"):]
	}
	cand, versions := parseAptVersions(madison, policy)
	res.Candidate = cand
	res.Latest = cand
	res.Versions = versions
	if len(versions) == 0 {
		res.Note = "apt 源中未找到该软件包的可用版本（可先 apt-get update 或留空使用默认安装）。"
	}
	return res
}

// FilterVersionOptions applies the optional ?q= substring filter.
func FilterVersionOptions(opts []VersionOption, q string) []VersionOption {
	q = strings.ToLower(strings.TrimSpace(q))
	if q == "" {
		return opts
	}
	out := make([]VersionOption, 0, len(opts))
	for _, o := range opts {
		if strings.Contains(strings.ToLower(o.Version), q) ||
			strings.Contains(strings.ToLower(o.Tag), q) ||
			strings.Contains(strings.ToLower(o.Codename), q) {
			out = append(out, o)
		}
	}
	return out
}
