package ngstats

import (
	"math"
	"sort"
	"strings"
	"time"
)

// RangeSpec defines the time window and bucket size for a range key.
type RangeSpec struct {
	Key         string
	Duration    time.Duration // 0 for "all"
	Bucket      time.Duration // 0 for adaptive ("all")
	BucketLabel string
}

// ParseRange normalizes a range query parameter; empty defaults to "24h".
func ParseRange(raw string) (RangeSpec, bool) {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "", "24h":
		return RangeSpec{Key: "24h", Duration: 24 * time.Hour, Bucket: time.Hour, BucketLabel: "1 小时"}, true
	case "1h":
		return RangeSpec{Key: "1h", Duration: time.Hour, Bucket: time.Minute, BucketLabel: "1 分钟"}, true
	case "6h":
		return RangeSpec{Key: "6h", Duration: 6 * time.Hour, Bucket: 5 * time.Minute, BucketLabel: "5 分钟"}, true
	case "7d":
		return RangeSpec{Key: "7d", Duration: 7 * 24 * time.Hour, Bucket: 6 * time.Hour, BucketLabel: "6 小时"}, true
	case "all":
		return RangeSpec{Key: "all", Duration: 0, Bucket: 0, BucketLabel: "自适应"}, true
	}
	return RangeSpec{}, false
}

// TrendBucket is one time bucket in the trend series.
type TrendBucket struct {
	Bucket         string `json:"bucket"`
	Requests       int    `json:"requests"`
	Errors         int    `json:"errors"`
	Bytes          int64  `json:"bytes"`
	UniqueVisitors int    `json:"uniqueVisitors"`
}

// CodeCount is a status code distribution entry.
type CodeCount struct {
	Code  int `json:"code"`
	Count int `json:"count"`
}

// MethodCount is a HTTP method distribution entry.
type MethodCount struct {
	Method string `json:"method"`
	Count  int    `json:"count"`
}

// PathStat is one top-path row.
type PathStat struct {
	Path   string  `json:"path"`
	Count  int     `json:"count"`
	Bytes  int64   `json:"bytes"`
	Errors int     `json:"errors"`
	Share  float64 `json:"share"`
}

// RefererStat is one top-referer row.
type RefererStat struct {
	Referer string  `json:"referer"`
	Count   int     `json:"count"`
	Share   float64 `json:"share"`
}

// UAStat is one top user-agent row.
type UAStat struct {
	UA    string  `json:"ua"`
	Count int     `json:"count"`
	Share float64 `json:"share"`
}

// IPStat is one top-IP row.
type IPStat struct {
	IP      string  `json:"ip"`
	Count   int     `json:"count"`
	Bytes   int64   `json:"bytes"`
	Share   float64 `json:"share"`
	Private bool    `json:"private,omitempty"`
}

// BrowserShare is a browser family share (Chrome/Firefox/...).
type BrowserShare struct {
	Name  string  `json:"name"`
	Count int     `json:"count"`
	Share float64 `json:"share"`
}

// AnalyzeOptions controls Analyze.
type AnalyzeOptions struct {
	Range   RangeSpec
	Now     time.Time
	Limit   int    // top list size (default 10, max 100)
	Source  string // "all" | "web"
	Paths   []string
	Notices []string
}

// AnalyzeResult is the response of GET /analyze.
type AnalyzeResult struct {
	Range              string         `json:"range"`
	RangeLabel         string         `json:"rangeLabel"`
	GeneratedAt        string         `json:"generatedAt"`
	SourcePaths        []string       `json:"sourcePaths"`
	Source             string         `json:"source"`
	WindowStart        string         `json:"windowStart,omitempty"`
	WindowEnd          string         `json:"windowEnd,omitempty"`
	BucketSeconds      int            `json:"bucketSeconds"`
	TotalRequests      int            `json:"totalRequests"`
	LinesParsed        int            `json:"linesParsed"`
	LinesSkipped       int            `json:"linesSkipped"`
	Truncated          bool           `json:"truncated"`
	UniqueVisitors     int            `json:"uniqueVisitors"`
	BandwidthBytes     int64          `json:"bandwidthBytes"`
	AvgBytesPerRequest float64        `json:"avgBytesPerRequest"`
	RequestsPerSec     float64        `json:"requestsPerSec"`
	ErrorRate          float64        `json:"errorRate"`
	StatusClasses      map[string]int `json:"statusClasses"`
	StatusCodes        []CodeCount    `json:"statusCodes"`
	MethodDist         []MethodCount  `json:"methodDist"`
	TopPaths           []PathStat     `json:"topPaths"`
	TopReferers        []RefererStat  `json:"topReferers"`
	TopUserAgents      []UAStat       `json:"topUserAgents"`
	TopIps             []IPStat       `json:"topIps"`
	Trend              []TrendBucket  `json:"trend"`
	BotShare           float64        `json:"botShare"`
	BotRequests        int            `json:"botRequests"`
	BrowserRequests    int            `json:"browserRequests"`
	Browsers           []BrowserShare `json:"browsers"`
	Notices            []string       `json:"notices"`
}

// Analyze filters entries by range/source and computes all statistics.
// entries is expected to be the parsed lines from the selected log files
// (closed over all time); linesSkipped is the number of unparsable lines in
// the sample.
func Analyze(entries []AccessEntry, linesSkipped int, opts AnalyzeOptions) *AnalyzeResult {
	now := opts.Now
	if now.IsZero() {
		now = time.Now()
	}
	limit := opts.Limit
	if limit <= 0 {
		limit = 10
	}
	if limit > 100 {
		limit = 100
	}
	source := strings.ToLower(strings.TrimSpace(opts.Source))
	if source == "" {
		source = "all"
	}
	spec := opts.Range
	if spec.Key == "" {
		spec, _ = ParseRange("24h")
	}

	// Determine window [start, end).
	var start, end time.Time
	bucketDur := spec.Bucket
	if spec.Key == "all" {
		var minT, maxT time.Time
		for i := range entries {
			t := entries[i].Time
			if minT.IsZero() || t.Before(minT) {
				minT = t
			}
			if maxT.IsZero() || t.After(maxT) {
				maxT = t
			}
		}
		if minT.IsZero() {
			// No data: single bucket at now (truncated to minute).
			start = now.UTC().Truncate(time.Minute)
			end = start.Add(time.Minute)
		} else {
			bucketDur = adaptiveBucket(maxT.Sub(minT), 60)
			start = minT.UTC().Truncate(bucketDur)
			end = maxT.UTC().Truncate(bucketDur).Add(bucketDur)
			if !end.After(maxT) {
				end = end.Add(bucketDur)
			}
		}
	} else {
		// Align the window end up to the next bucket boundary so buckets are
		// neatly aligned to wall-clock multiples.
		end = now.UTC().Truncate(bucketDur).Add(bucketDur)
		start = end.Add(-spec.Duration)
		// Number of buckets = duration/bucket.
	}
	if bucketDur <= 0 {
		bucketDur = time.Minute
	}
	nBuckets := int(end.Sub(start) / bucketDur)
	if nBuckets < 1 {
		nBuckets = 1
	}

	// Filter entries.
	filtered := make([]AccessEntry, 0, len(entries))
	for i := range entries {
		e := &entries[i]
		if spec.Key != "all" {
			if e.Time.Before(start) || !e.Time.Before(end) {
				continue
			}
		}
		if source == "web" && !e.IsBrowser {
			continue
		}
		filtered = append(filtered, *e)
	}

	res := &AnalyzeResult{
		Range:         spec.Key,
		RangeLabel:    spec.RangeLabel(),
		GeneratedAt:   now.UTC().Format(time.RFC3339),
		SourcePaths:   append([]string{}, opts.Paths...),
		Source:        source,
		StatusClasses: map[string]int{"2xx": 0, "3xx": 0, "4xx": 0, "5xx": 0},
		StatusCodes:   []CodeCount{},
		MethodDist:    []MethodCount{},
		TopPaths:      []PathStat{},
		TopReferers:   []RefererStat{},
		TopUserAgents: []UAStat{},
		TopIps:        []IPStat{},
		Trend:         []TrendBucket{},
		Browsers:      []BrowserShare{},
		Notices:       append([]string{}, opts.Notices...),
	}
	if res.Notices == nil {
		res.Notices = []string{}
	}
	res.WindowStart = start.UTC().Format(time.RFC3339)
	res.WindowEnd = end.UTC().Format(time.RFC3339)
	res.BucketSeconds = int(bucketDur / time.Second)
	res.LinesParsed = len(entries)
	res.LinesSkipped = linesSkipped

	type aggStr struct {
		count int
		bytes int64
		errs  int
	}
	pathMap := map[string]*aggStr{}
	refMap := map[string]*aggStr{}
	uaMap := map[string]*aggStr{}
	ipMap := map[string]*aggStr{}
	codeMap := map[int]int{}
	methodMap := map[string]int{}
	browserMap := map[string]int{}
	visitors := map[string]struct{}{}
	bucketReqs := make([]int, nBuckets)
	bucketErrs := make([]int, nBuckets)
	bucketBytes := make([]int64, nBuckets)
	bucketVisitors := make([]map[string]struct{}, nBuckets)
	for i := range bucketVisitors {
		bucketVisitors[i] = map[string]struct{}{}
	}

	trendStart := start
	for i := range filtered {
		e := &filtered[i]
		res.TotalRequests++
		res.BandwidthBytes += e.Bytes
		isErr := e.Status >= 400
		if isErr {
			res.ErrorRate += 1
		}
		cls := statusClass(e.Status)
		res.StatusClasses[cls]++
		codeMap[e.Status]++
		methodMap[e.Method]++
		visitors[e.IP] = struct{}{}
		if e.IsBotOrAgent {
			res.BotRequests++
		}
		if e.IsBrowser {
			res.BrowserRequests++
		}
		browserMap[e.UALabel]++
		inc := func(m map[string]*aggStr, key string) *aggStr {
			a := m[key]
			if a == nil {
				a = &aggStr{}
				m[key] = a
			}
			return a
		}
		pa := inc(pathMap, e.Path)
		pa.count++
		pa.bytes += e.Bytes
		if isErr {
			pa.errs++
		}
		inc(refMap, e.Referer).count++
		inc(uaMap, e.UAorDash()).count++
		ia := inc(ipMap, e.IP)
		ia.count++
		ia.bytes += e.Bytes

		// Trend bucket.
		bi := int(e.Time.Sub(trendStart) / bucketDur)
		if bi < 0 {
			bi = 0
		}
		if bi >= nBuckets {
			bi = nBuckets - 1
		}
		bucketReqs[bi]++
		if isErr {
			bucketErrs[bi]++
		}
		bucketBytes[bi] += e.Bytes
		bucketVisitors[bi][e.IP] = struct{}{}
	}

	res.UniqueVisitors = len(visitors)
	if res.TotalRequests > 0 {
		res.AvgBytesPerRequest = round2(float64(res.BandwidthBytes) / float64(res.TotalRequests))
		res.ErrorRate = round4(res.ErrorRate / float64(res.TotalRequests))
		res.BotShare = round4(float64(res.BotRequests) / float64(res.TotalRequests))
	}
	windowSecs := end.Sub(start).Seconds()
	if spec.Key == "all" {
		// Use the actual data span (min..end), falling back to the full window.
		if res.TotalRequests > 0 {
			windowSecs = end.Sub(start).Seconds()
		}
	}
	if windowSecs <= 0 {
		windowSecs = 1
	}
	res.RequestsPerSec = round4(float64(res.TotalRequests) / windowSecs)

	for code, c := range codeMap {
		res.StatusCodes = append(res.StatusCodes, CodeCount{Code: code, Count: c})
	}
	sort.Slice(res.StatusCodes, func(i, j int) bool {
		if res.StatusCodes[i].Count != res.StatusCodes[j].Count {
			return res.StatusCodes[i].Count > res.StatusCodes[j].Count
		}
		return res.StatusCodes[i].Code < res.StatusCodes[j].Code
	})
	for m, c := range methodMap {
		res.MethodDist = append(res.MethodDist, MethodCount{Method: m, Count: c})
	}
	sort.Slice(res.MethodDist, func(i, j int) bool {
		if res.MethodDist[i].Count != res.MethodDist[j].Count {
			return res.MethodDist[i].Count > res.MethodDist[j].Count
		}
		return res.MethodDist[i].Method < res.MethodDist[j].Method
	})

	total := float64(res.TotalRequests)
	if total <= 0 {
		total = 1
	}
	// Top paths
	for p, a := range pathMap {
		res.TopPaths = append(res.TopPaths, PathStat{Path: p, Count: a.count, Bytes: a.bytes, Errors: a.errs, Share: round4(float64(a.count) / total)})
	}
	sort.Slice(res.TopPaths, func(i, j int) bool {
		if res.TopPaths[i].Count != res.TopPaths[j].Count {
			return res.TopPaths[i].Count > res.TopPaths[j].Count
		}
		if res.TopPaths[i].Bytes != res.TopPaths[j].Bytes {
			return res.TopPaths[i].Bytes > res.TopPaths[j].Bytes
		}
		return res.TopPaths[i].Path < res.TopPaths[j].Path
	})
	if len(res.TopPaths) > limit {
		res.TopPaths = res.TopPaths[:limit]
	}
	// Top referers
	for r, a := range refMap {
		res.TopReferers = append(res.TopReferers, RefererStat{Referer: r, Count: a.count, Share: round4(float64(a.count) / total)})
	}
	sort.Slice(res.TopReferers, func(i, j int) bool {
		if res.TopReferers[i].Count != res.TopReferers[j].Count {
			return res.TopReferers[i].Count > res.TopReferers[j].Count
		}
		return res.TopReferers[i].Referer < res.TopReferers[j].Referer
	})
	if len(res.TopReferers) > limit {
		res.TopReferers = res.TopReferers[:limit]
	}
	// Top user agents
	for u, a := range uaMap {
		res.TopUserAgents = append(res.TopUserAgents, UAStat{UA: u, Count: a.count, Share: round4(float64(a.count) / total)})
	}
	sort.Slice(res.TopUserAgents, func(i, j int) bool {
		if res.TopUserAgents[i].Count != res.TopUserAgents[j].Count {
			return res.TopUserAgents[i].Count > res.TopUserAgents[j].Count
		}
		return res.TopUserAgents[i].UA < res.TopUserAgents[j].UA
	})
	// Dominant list should be within limit; compute share before truncation.
	if len(res.TopUserAgents) > limit {
		res.TopUserAgents = res.TopUserAgents[:limit]
	}
	// Top IPs
	for ip, a := range ipMap {
		res.TopIps = append(res.TopIps, IPStat{IP: ip, Count: a.count, Bytes: a.bytes, Share: round4(float64(a.count) / total), Private: IsPrivateIP(ip)})
	}
	sort.Slice(res.TopIps, func(i, j int) bool {
		if res.TopIps[i].Count != res.TopIps[j].Count {
			return res.TopIps[i].Count > res.TopIps[j].Count
		}
		if res.TopIps[i].Bytes != res.TopIps[j].Bytes {
			return res.TopIps[i].Bytes > res.TopIps[j].Bytes
		}
		return res.TopIps[i].IP < res.TopIps[j].IP
	})
	if len(res.TopIps) > limit {
		res.TopIps = res.TopIps[:limit]
	}
	// Browsers
	for name, c := range browserMap {
		res.Browsers = append(res.Browsers, BrowserShare{Name: name, Count: c, Share: round4(float64(c) / total)})
	}
	sort.Slice(res.Browsers, func(i, j int) bool {
		if res.Browsers[i].Count != res.Browsers[j].Count {
			return res.Browsers[i].Count > res.Browsers[j].Count
		}
		return res.Browsers[i].Name < res.Browsers[j].Name
	})

	// Trend series (all buckets, including empty ones, ascending).
	for i := 0; i < nBuckets; i++ {
		bt := start.Add(time.Duration(i) * bucketDur)
		res.Trend = append(res.Trend, TrendBucket{
			Bucket:         bt.UTC().Format(time.RFC3339),
			Requests:       bucketReqs[i],
			Errors:         bucketErrs[i],
			Bytes:          bucketBytes[i],
			UniqueVisitors: len(bucketVisitors[i]),
		})
	}
	if source == "web" {
		res.Notices = append(res.Notices, "当前仅统计浏览器类 User-Agent（source=web），已排除 bot / curl 等非浏览器请求。")
	}
	return res
}

// RangeLabel returns a human label for the range.
func (r RangeSpec) RangeLabel() string {
	switch r.Key {
	case "1h":
		return "最近 1 小时"
	case "6h":
		return "最近 6 小时"
	case "24h":
		return "最近 24 小时"
	case "7d":
		return "最近 7 天"
	case "all":
		return "全部"
	}
	return r.Key
}

// UAorDash normalizes an empty UA to "-".
func (e *AccessEntry) UAorDash() string {
	if strings.TrimSpace(e.UserAgent) == "" {
		return "-"
	}
	return e.UserAgent
}

func statusClass(code int) string {
	switch {
	case code >= 500:
		return "5xx"
	case code >= 400:
		return "4xx"
	case code >= 300:
		return "3xx"
	case code >= 200:
		return "2xx"
	default:
		return "other"
	}
}

// adaptiveBucket picks a "nice" bucket duration for the given data span so the
// series has at most maxBuckets buckets.
func adaptiveBucket(span time.Duration, maxBuckets int) time.Duration {
	candidates := []time.Duration{
		time.Minute, 2 * time.Minute, 5 * time.Minute, 10 * time.Minute, 15 * time.Minute, 30 * time.Minute,
		time.Hour, 2 * time.Hour, 3 * time.Hour, 6 * time.Hour, 12 * time.Hour,
		24 * time.Hour, 2 * 24 * time.Hour, 7 * 24 * time.Hour, 14 * 24 * time.Hour, 30 * 24 * time.Hour,
		90 * 24 * time.Hour, 180 * 24 * time.Hour, 365 * 24 * time.Hour, 730 * 24 * time.Hour,
	}
	if span <= 0 {
		return time.Hour
	}
	for _, c := range candidates {
		if int(math.Ceil(span.Seconds()/c.Seconds())) <= maxBuckets {
			return c
		}
	}
	c := 365 * 24 * time.Hour
	for int(math.Ceil(span.Seconds()/c.Seconds())) > maxBuckets {
		c *= 2
	}
	return c
}

func round2(v float64) float64 { return math.Round(v*100) / 100 }
func round4(v float64) float64 { return math.Round(v*10000) / 10000 }
