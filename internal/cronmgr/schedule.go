package cronmgr

import (
	"errors"
	"fmt"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"time"
)

// ErrComplexCron is returned when a cron expression cannot be represented as a
// single systemd OnCalendar expression (e.g. both day-of-month and day-of-week
// are restricted, which cron treats as OR while systemd treats as AND).
var ErrComplexCron = errors.New(`复杂表达式请直接填写 systemd OnCalendar（例如 "*-*-* 03:30:00" 或 "Mon..Fri 09:00"）`)

// ErrInvalidCron marks a syntactically invalid cron expression.
var ErrInvalidCron = errors.New("Cron 表达式不合法")

type cronFieldSpec struct {
	name     string
	min      int
	max      int // wildcard upper bound
	bound    int // explicit value upper bound (weekday allows 7)
	countAll int
	names    map[string]int
	weekday  bool
}

var (
	monthNames = map[string]int{
		"JAN": 1, "FEB": 2, "MAR": 3, "APR": 4, "MAY": 5, "JUN": 6,
		"JUL": 7, "AUG": 8, "SEP": 9, "OCT": 10, "NOV": 11, "DEC": 12,
	}
	dowNames = map[string]int{
		"SUN": 0, "MON": 1, "TUE": 2, "WED": 3, "THU": 4, "FRI": 5, "SAT": 6,
	}
	specMinute = cronFieldSpec{name: "分钟", min: 0, max: 59, bound: 59, countAll: 60}
	specHour   = cronFieldSpec{name: "小时", min: 0, max: 23, bound: 23, countAll: 24}
	specDOM    = cronFieldSpec{name: "日", min: 1, max: 31, bound: 31, countAll: 31}
	specMonth  = cronFieldSpec{name: "月", min: 1, max: 12, bound: 12, countAll: 12, names: monthNames}
	specDOW    = cronFieldSpec{name: "星期", min: 0, max: 6, bound: 7, countAll: 7, names: dowNames, weekday: true}
)

func invalidCron(format string, args ...any) error {
	return fmt.Errorf("%w：%s", ErrInvalidCron, fmt.Sprintf(format, args...))
}

func tokenToNum(tok string, spec cronFieldSpec) (int, error) {
	tok = strings.TrimSpace(tok)
	if tok == "" {
		return 0, invalidCron("%s字段为空", spec.name)
	}
	if v, err := strconv.Atoi(tok); err == nil {
		return v, nil
	}
	if spec.names != nil {
		if v, ok := spec.names[strings.ToUpper(tok)]; ok {
			return v, nil
		}
	}
	return 0, invalidCron("%s字段包含无法识别的值 %q", spec.name, tok)
}

// parseCronField parses one cron field into a sorted, de-duplicated value list
// plus whether the field matches every possible value.
func parseCronField(raw string, spec cronFieldSpec) ([]int, bool, error) {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return nil, false, invalidCron("%s字段为空", spec.name)
	}
	if strings.Contains(raw, "?") {
		return nil, false, invalidCron("%s字段不支持 ? 通配符", spec.name)
	}
	set := map[int]bool{}
	for _, part := range strings.Split(raw, ",") {
		if part == "" {
			return nil, false, invalidCron("%s字段存在空的列表项", spec.name)
		}
		base := part
		step := 1
		if strings.Contains(part, "/") {
			segs := strings.Split(part, "/")
			if len(segs) != 2 || segs[0] == "" || segs[1] == "" {
				return nil, false, invalidCron("%s字段步长写法不合法：%q", spec.name, part)
			}
			base = segs[0]
			n, err := strconv.Atoi(segs[1])
			if err != nil || n <= 0 {
				return nil, false, invalidCron("%s字段步长必须为正整数：%q", spec.name, part)
			}
			if n > spec.bound {
				// Step larger than the range is allowed but only hits the start value.
				n = spec.bound
			}
			step = n
		}
		var start, end int
		switch {
		case base == "*":
			start, end = spec.min, spec.max
		case strings.Contains(base, "-"):
			segs := strings.Split(base, "-")
			if len(segs) != 2 || segs[0] == "" || segs[1] == "" {
				return nil, false, invalidCron("%s字段范围写法不合法：%q", spec.name, base)
			}
			a, err := tokenToNum(segs[0], spec)
			if err != nil {
				return nil, false, err
			}
			b, err := tokenToNum(segs[1], spec)
			if err != nil {
				return nil, false, err
			}
			if spec.weekday && a > b && b == 0 {
				// e.g. FRI-SUN / 5-0 → 5-7
				b = 7
			}
			if a < spec.min || a > spec.bound || b < spec.min || b > spec.bound {
				return nil, false, invalidCron("%s字段超出取值范围 %d-%d：%q", spec.name, spec.min, spec.max, base)
			}
			if a > b {
				return nil, false, invalidCron("%s字段范围起点大于终点：%q", spec.name, base)
			}
			start, end = a, b
		default:
			v, err := tokenToNum(base, spec)
			if err != nil {
				return nil, false, err
			}
			if v < spec.min || v > spec.bound {
				return nil, false, invalidCron("%s字段超出取值范围 %d-%d：%q", spec.name, spec.min, spec.max, base)
			}
			if strings.Contains(part, "/") {
				// "5/10" means 5..max/10
				start, end = v, spec.max
			} else {
				start, end = v, v
			}
		}
		for v := start; v <= end; v += step {
			val := v
			if spec.weekday && val == 7 {
				val = 0
			}
			if val < spec.min || val > spec.bound {
				return nil, false, invalidCron("%s字段超出取值范围：%q", spec.name, part)
			}
			set[val] = true
		}
	}
	vals := make([]int, 0, len(set))
	for v := range set {
		vals = append(vals, v)
	}
	sort.Ints(vals)
	if len(vals) == 0 {
		return nil, false, invalidCron("%s字段没有任何有效取值", spec.name)
	}
	return vals, len(vals) == spec.countAll, nil
}

func allValues(lo, hi int) []int {
	out := make([]int, 0, hi-lo+1)
	for v := lo; v <= hi; v++ {
		out = append(out, v)
	}
	return out
}

func fmtNum(v, width int) string {
	return fmt.Sprintf("%0*d", width, v)
}

// compactField renders a sorted value list in systemd calendar field syntax:
// `*`, `a`, `a..b`, `a/step`, `a..b/step` or a comma list.
func compactField(vals []int, lo, hi, width int) string {
	if len(vals) == hi-lo+1 {
		return "*"
	}
	if len(vals) == 1 {
		return fmtNum(vals[0], width)
	}
	contiguous := true
	for i := 1; i < len(vals); i++ {
		if vals[i] != vals[i-1]+1 {
			contiguous = false
			break
		}
	}
	if contiguous {
		return fmtNum(vals[0], width) + ".." + fmtNum(vals[len(vals)-1], width)
	}
	// Arithmetic progression with a constant step > 1 (only for 3+ values so
	// short lists like "1,15" keep their readable comma form).
	step := vals[1] - vals[0]
	if step > 1 && len(vals) >= 3 {
		ap := true
		for i := 2; i < len(vals); i++ {
			if vals[i]-vals[i-1] != step {
				ap = false
				break
			}
		}
		if ap {
			if vals[len(vals)-1]+step > hi {
				// Runs to the upper bound → systemd's `start/step` form.
				return fmtNum(vals[0], width) + "/" + strconv.Itoa(step)
			}
			return fmtNum(vals[0], width) + ".." + fmtNum(vals[len(vals)-1], width) + "/" + strconv.Itoa(step)
		}
	}
	parts := make([]string, len(vals))
	for i, v := range vals {
		parts[i] = fmtNum(v, width)
	}
	return strings.Join(parts, ",")
}

var weekdayNames = []string{"Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"}

// compactWeekday renders weekday values (0=Sun..6=Sat) as a systemd calendar
// weekday prefix (Mon..Sun ordering, no wrap-around ranges).
func compactWeekday(vals []int) string {
	if len(vals) == 7 {
		return ""
	}
	// Week order Mon(1)..Sat(6), Sun(0) → index (v+6)%7.
	ordered := make([]int, 0, len(vals))
	for _, v := range vals {
		ordered = append(ordered, (v+6)%7)
	}
	sort.Ints(ordered)
	nameOf := func(idx int) string {
		// idx 0=Mon ... 5=Sat, 6=Sun
		if idx == 6 {
			return "Sun"
		}
		return weekdayNames[idx+1]
	}
	contiguous := true
	for i := 1; i < len(ordered); i++ {
		if ordered[i] != ordered[i-1]+1 {
			contiguous = false
			break
		}
	}
	if contiguous {
		if len(ordered) == 1 {
			return nameOf(ordered[0])
		}
		return nameOf(ordered[0]) + ".." + nameOf(ordered[len(ordered)-1])
	}
	parts := make([]string, len(ordered))
	for i, idx := range ordered {
		parts[i] = nameOf(idx)
	}
	return strings.Join(parts, ",")
}

// cronToOnCalendar converts a 5-field cron expression into a systemd
// OnCalendar expression. Unsupported/complex combinations return ErrComplexCron.
func cronToOnCalendar(expr string) (string, error) {
	fields := strings.Fields(strings.TrimSpace(expr))
	if len(fields) != 5 {
		return "", invalidCron("必须为 5 段（分 时 日 月 周），当前 %d 段", len(fields))
	}
	mins, minAll, err := parseCronField(fields[0], specMinute)
	if err != nil {
		return "", err
	}
	hours, hourAll, err := parseCronField(fields[1], specHour)
	if err != nil {
		return "", err
	}
	doms, domAll, err := parseCronField(fields[2], specDOM)
	if err != nil {
		return "", err
	}
	months, monAll, err := parseCronField(fields[3], specMonth)
	if err != nil {
		return "", err
	}
	dows, dowAll, err := parseCronField(fields[4], specDOW)
	if err != nil {
		return "", err
	}
	if !domAll && !dowAll {
		return "", ErrComplexCron
	}
	monthPart := "*"
	if !monAll {
		monthPart = compactField(months, 1, 12, 2)
	}
	domPart := "*"
	if !domAll {
		domPart = compactField(doms, 1, 31, 2)
	}
	dowPrefix := ""
	if !dowAll {
		if wd := compactWeekday(dows); wd != "" {
			dowPrefix = wd + " "
		}
	}
	hourPart := "*"
	if !hourAll {
		hourPart = compactField(hours, 0, 23, 2)
	}
	minPart := "*"
	if !minAll {
		minPart = compactField(mins, 0, 59, 2)
	}
	return fmt.Sprintf("%s*-%s-%s %s:%s:00", dowPrefix, monthPart, domPart, hourPart, minPart), nil
}

/* ------------------------------ validation ------------------------------ */

var onCalendarAllowedRe = regexp.MustCompile(`^[A-Za-z0-9*:/.,+\- _]+$`)

// ValidateOnCalendarSyntax performs cheap local structure validation before
// the expression is sent to the target host for systemd-analyze validation.
func ValidateOnCalendarSyntax(expr string) error {
	expr = strings.TrimSpace(expr)
	if expr == "" {
		return errors.New("OnCalendar 表达式不能为空")
	}
	if len(expr) > 200 {
		return errors.New("OnCalendar 表达式过长（最多 200 字符）")
	}
	if strings.ContainsAny(expr, "\r\n\x00") {
		return errors.New("OnCalendar 表达式不能包含换行或控制字符")
	}
	if strings.HasPrefix(expr, "-") {
		return errors.New("OnCalendar 表达式不能以 - 开头")
	}
	if strings.Contains(expr, "%") {
		return errors.New("OnCalendar 表达式不能包含 %")
	}
	if !onCalendarAllowedRe.MatchString(expr) {
		return errors.New("OnCalendar 表达式包含非法字符（仅支持字母、数字、空格及 * : / . , + - _）")
	}
	lower := strings.ToLower(expr)
	switch lower {
	case "minutely", "hourly", "daily", "midnight", "weekly", "monthly", "yearly", "annually", "quarterly", "semiannually":
		return nil
	}
	if strings.HasPrefix(expr, "@") {
		return errors.New("OnCalendar 不支持 @ 前缀写法，请使用如 daily / Mon..Fri 09:00 / *-*-* 03:30:00")
	}
	return nil
}

// ParseCalendarAnalysis extracts the normalized form and next elapse time from
// `systemd-analyze calendar` output (run with LC_ALL=C TZ=UTC).
func ParseCalendarAnalysis(out string) (normalized string, next time.Time, hasNext bool) {
	for _, raw := range strings.Split(strings.ReplaceAll(out, "\r\n", "\n"), "\n") {
		line := strings.TrimSpace(raw)
		if strings.HasPrefix(line, "Normalized form:") {
			normalized = strings.TrimSpace(strings.TrimPrefix(line, "Normalized form:"))
		}
		if strings.HasPrefix(line, "Next elapse:") {
			val := strings.TrimSpace(strings.TrimPrefix(line, "Next elapse:"))
			if t, ok := parseSystemdUTC(val); ok {
				next, hasNext = t, true
			}
		}
	}
	return
}

// parseSystemdUTC parses systemctl/systemd-analyze timestamps emitted with
// TZ=UTC, e.g. "Tue 2026-12-22 03:30:00 UTC" or "... 03:30:00.123456 UTC".
func parseSystemdUTC(s string) (time.Time, bool) {
	s = strings.TrimSpace(s)
	if s == "" || s == "n/a" {
		return time.Time{}, false
	}
	s = strings.TrimSuffix(s, " UTC")
	s = strings.TrimSuffix(s, " GMT")
	// Strip weekday prefix if present.
	if len(s) > 4 && s[3] == ' ' && !(s[0] >= '0' && s[0] <= '9') {
		s = s[4:]
	}
	layouts := []string{
		"2006-01-02 15:04:05.999999",
		"2006-01-02 15:04:05",
		"2006-01-02 15:04",
	}
	for _, l := range layouts {
		if t, err := time.ParseInLocation(l, s, time.UTC); err == nil {
			return t, true
		}
	}
	return time.Time{}, false
}

/* ------------------------------ human descriptions ------------------------------ */

var cnWeekdayByValue = map[int]string{
	0: "周日", 1: "周一", 2: "周二", 3: "周三", 4: "周四", 5: "周五", 6: "周六",
}

func joinInts(vals []int, sep string) string {
	parts := make([]string, len(vals))
	for i, v := range vals {
		parts[i] = strconv.Itoa(v)
	}
	return strings.Join(parts, sep)
}

func formatHM(h, m int) string {
	return fmt.Sprintf("%02d:%02d", h, m)
}

func weekdayCN(vals []int) string {
	// values 0=Sun..6=Sat
	if len(vals) == 5 && vals[0] == 1 && vals[4] == 5 {
		return "周一至周五"
	}
	if len(vals) == 2 && vals[0] == 0 && vals[1] == 6 {
		return "周六、周日"
	}
	names := make([]string, len(vals))
	for i, v := range vals {
		names[i] = cnWeekdayByValue[v]
	}
	return strings.Join(names, "、")
}

func isFullAP(vals []int, lo, hi int) (step int, ok bool) {
	if len(vals) < 2 {
		return 0, false
	}
	step = vals[1] - vals[0]
	if step <= 0 {
		return 0, false
	}
	if vals[0] != lo {
		return 0, false
	}
	idx := 0
	for v := lo; v <= hi; v += step {
		if idx >= len(vals) || vals[idx] != v {
			return 0, false
		}
		idx++
	}
	if idx != len(vals) {
		return 0, false
	}
	return step, true
}

// DescribeCron renders a human readable Chinese description for common cron
// expressions. It returns "" when the expression cannot be summarized nicely.
func DescribeCron(expr string) string {
	fields := strings.Fields(strings.TrimSpace(expr))
	if len(fields) != 5 {
		return ""
	}
	mins, minAll, err := parseCronField(fields[0], specMinute)
	if err != nil {
		return ""
	}
	hours, hourAll, err := parseCronField(fields[1], specHour)
	if err != nil {
		return ""
	}
	doms, domAll, err := parseCronField(fields[2], specDOM)
	if err != nil {
		return ""
	}
	months, monAll, err := parseCronField(fields[3], specMonth)
	if err != nil {
		return ""
	}
	dows, dowAll, err := parseCronField(fields[4], specDOW)
	if err != nil {
		return ""
	}
	if !domAll && !dowAll {
		return ""
	}

	// Monthly (specific day(s) of month, wildcard weekday).
	if !domAll {
		dayStr := joinInts(doms, "、")
		if monAll && len(hours) == 1 && !hourAll && len(mins) == 1 && !minAll {
			return fmt.Sprintf("每月 %s 日 %s", dayStr, formatHM(hours[0], mins[0]))
		}
		if monAll && minAll && hourAll {
			return fmt.Sprintf("每月 %s 日每分钟", dayStr)
		}
		if monAll && len(hours) == 1 && !hourAll && minAll {
			return fmt.Sprintf("每月 %s 日 %02d 点每分钟", dayStr, hours[0])
		}
		if !monAll && len(hours) == 1 && !hourAll && len(mins) == 1 && !minAll {
			return fmt.Sprintf("每年 %s 月 %s 日 %s", joinInts(months, "、"), dayStr, formatHM(hours[0], mins[0]))
		}
		return ""
	}

	// Weekly (specific weekday(s)).
	if !dowAll {
		wd := weekdayCN(dows)
		if len(hours) == 1 && !hourAll && len(mins) == 1 && !minAll && monAll {
			return fmt.Sprintf("每%s %s", wd, formatHM(hours[0], mins[0]))
		}
		if hourAll && minAll && monAll {
			return fmt.Sprintf("每%s每分钟", wd)
		}
		return ""
	}

	// Daily / hourly / minutely patterns (dom & dow wildcard).
	if monAll {
		if hourAll && minAll {
			return "每分钟"
		}
		if hourAll && len(mins) == 1 {
			if mins[0] == 0 {
				return "每小时整点"
			}
			return fmt.Sprintf("每小时第 %d 分钟", mins[0])
		}
		if hourAll && len(mins) > 1 {
			if step, ok := isFullAP(mins, 0, 59); ok {
				if step == 1 {
					return "每分钟"
				}
				return fmt.Sprintf("每 %d 分钟", step)
			}
			if len(mins) <= 8 {
				return fmt.Sprintf("每小时第 %s 分钟", joinInts(mins, "、"))
			}
			return ""
		}
		if len(hours) == 1 && minAll {
			return fmt.Sprintf("每天 %02d 点每分钟", hours[0])
		}
		if len(hours) == 1 && len(mins) > 1 {
			if step, ok := isFullAP(mins, 0, 59); ok {
				if step == 1 {
					return fmt.Sprintf("每天 %02d 点每分钟", hours[0])
				}
				return fmt.Sprintf("每天 %02d 点内每 %d 分钟", hours[0], step)
			}
			if len(mins) <= 6 {
				times := make([]string, len(mins))
				for i, m := range mins {
					times[i] = formatHM(hours[0], m)
				}
				return "每天 " + strings.Join(times, "、")
			}
			return ""
		}
		if len(mins) == 1 {
			if len(hours) <= 6 {
				times := make([]string, len(hours))
				for i, h := range hours {
					times[i] = formatHM(h, mins[0])
				}
				return "每天 " + strings.Join(times, "、")
			}
			return ""
		}
		return ""
	}

	// Specific months but wildcard day/weekday: humanize common single-time case.
	if len(hours) == 1 && len(mins) == 1 {
		return fmt.Sprintf("每年 %s 月每天 %s", joinInts(months, "、"), formatHM(hours[0], mins[0]))
	}
	return ""
}

func cnWeekdayName(en string) string {
	switch en {
	case "Mon":
		return "周一"
	case "Tue":
		return "周二"
	case "Wed":
		return "周三"
	case "Thu":
		return "周四"
	case "Fri":
		return "周五"
	case "Sat":
		return "周六"
	case "Sun":
		return "周日"
	}
	return ""
}

func describeWeekdaySpec(spec string) string {
	spec = strings.TrimSpace(spec)
	if spec == "" {
		return ""
	}
	parts := strings.Split(spec, ",")
	out := make([]string, 0, len(parts))
	for _, p := range parts {
		p = strings.TrimSpace(p)
		if strings.Contains(p, "..") {
			segs := strings.SplitN(p, "..", 2)
			a, b := cnWeekdayName(segs[0]), cnWeekdayName(segs[1])
			if a == "" || b == "" {
				return ""
			}
			if segs[0] == segs[1] {
				out = append(out, a)
			} else {
				out = append(out, a+"至"+b)
			}
			continue
		}
		n := cnWeekdayName(p)
		if n == "" {
			return ""
		}
		out = append(out, n)
	}
	return strings.Join(out, "、")
}

// DescribeOnCalendar renders a Chinese description for common OnCalendar
// expressions, preferring the systemd-analyze normalized form when provided.
func DescribeOnCalendar(expr, normalized string) string {
	raw := strings.ToLower(strings.TrimSpace(expr))
	switch raw {
	case "minutely":
		return "每分钟"
	case "hourly":
		return "每小时"
	case "daily", "midnight":
		return "每天 00:00"
	case "weekly":
		return "每周一 00:00"
	case "monthly":
		return "每月 1 日 00:00"
	case "yearly", "annually":
		return "每年 1 月 1 日 00:00"
	}
	norm := strings.TrimSpace(normalized)
	if norm == "" {
		norm = strings.TrimSpace(expr)
	}
	// A normalized expression may contain a weekday prefix before the date.
	fields := strings.Fields(norm)
	if len(fields) == 0 {
		return ""
	}
	wdSpec := ""
	dateTok := ""
	timeTok := ""
	switch len(fields) {
	case 2:
		dateTok, timeTok = fields[0], fields[1]
	case 3:
		wdSpec, dateTok, timeTok = fields[0], fields[1], fields[2]
	default:
		return ""
	}
	// Parse date: *-MM-DD
	if !strings.HasPrefix(dateTok, "*-") {
		return ""
	}
	rest := strings.TrimPrefix(dateTok, "*-")
	idx := strings.LastIndex(rest, "-")
	if idx <= 0 {
		return ""
	}
	monPart, domPart := rest[:idx], rest[idx+1:]
	if monPart == "" || domPart == "" {
		return ""
	}
	// Parse time: H:M:S (seconds must be 00 or absent)
	tp := strings.Split(timeTok, ":")
	if len(tp) < 2 || len(tp) > 3 {
		return ""
	}
	if len(tp) == 3 && tp[2] != "00" {
		return ""
	}
	hourPart, minPart := tp[0], tp[1]

	// Time description.
	timeIsHM := false
	var hm string
	minutely := false
	everyNMin := 0
	minuteOfHour := -1
	switch {
	case hourPart == "*" && minPart == "*":
		minutely = true
	case hourPart == "*" && strings.HasPrefix(minPart, "00/"):
		if n, err := strconv.Atoi(strings.TrimPrefix(minPart, "00/")); err == nil && n > 0 {
			everyNMin = n
		} else {
			return ""
		}
	case hourPart == "*" && isAllDigits(minPart):
		n, _ := strconv.Atoi(minPart)
		minuteOfHour = n
	case isAllDigits(hourPart) && isAllDigits(minPart):
		h, _ := strconv.Atoi(hourPart)
		m, _ := strconv.Atoi(minPart)
		hm = formatHM(h, m)
		timeIsHM = true
	default:
		return ""
	}

	// Monthly date.
	if hourPart != "" && domPart != "*" && monPart == "*" && wdSpec == "" {
		if timeIsHM {
			return fmt.Sprintf("每月 %s 日 %s", describeDayList(domPart), hm)
		}
		if minutely {
			return fmt.Sprintf("每月 %s 日每分钟", describeDayList(domPart))
		}
		return ""
	}
	// Yearly date.
	if monPart != "*" && domPart != "*" && wdSpec == "" {
		if timeIsHM {
			return fmt.Sprintf("每年 %s 月 %s 日 %s", describeNumList(monPart), describeDayList(domPart), hm)
		}
		return ""
	}
	if monPart == "*" && domPart != "*" {
		return ""
	}
	if domPart == "*" && monPart != "*" {
		if timeIsHM && wdSpec == "" {
			return fmt.Sprintf("每年 %s 月每天 %s", describeNumList(monPart), hm)
		}
		return ""
	}
	// domPart == "*" and monPart == "*"
	if wdSpec != "" {
		if timeIsHM {
			wd := describeWeekdaySpec(wdSpec)
			if wd == "" {
				return ""
			}
			return fmt.Sprintf("每%s %s", wd, hm)
		}
		if minutely {
			wd := describeWeekdaySpec(wdSpec)
			if wd == "" {
				return ""
			}
			return fmt.Sprintf("每%s每分钟", wd)
		}
		return ""
	}
	switch {
	case timeIsHM:
		return "每天 " + hm
	case minutely:
		return "每分钟"
	case everyNMin > 0:
		return fmt.Sprintf("每 %d 分钟", everyNMin)
	case minuteOfHour >= 0:
		if minuteOfHour == 0 {
			return "每小时整点"
		}
		return fmt.Sprintf("每小时第 %d 分钟", minuteOfHour)
	}
	return ""
}

func isAllDigits(s string) bool {
	if s == "" {
		return false
	}
	for _, r := range s {
		if r < '0' || r > '9' {
			return false
		}
	}
	return true
}

func describeNumList(spec string) string {
	parts := strings.Split(spec, ",")
	out := make([]string, 0, len(parts))
	for _, p := range parts {
		p = strings.TrimSpace(p)
		if n, err := strconv.Atoi(p); err == nil {
			out = append(out, strconv.Itoa(n))
		} else {
			return spec
		}
	}
	return strings.Join(out, "、")
}

func describeDayList(spec string) string {
	return describeNumList(spec)
}
