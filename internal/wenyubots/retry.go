package wenyubots

import (
	"math/rand"
	"strings"
	"time"
)

// wyBackoffSteps is the retry backoff schedule (attempt 1 → 1s, 2 → 4s, ≥3 → 15s).
var wyBackoffSteps = []time.Duration{1 * time.Second, 4 * time.Second, 15 * time.Second}

// wyRateLimitBackoff is used when the worker/runtime reports rate_limited.
const wyRateLimitBackoff = 5 * time.Second

// wyRetryJitterMax is the upper bound of the random jitter added to every backoff.
const wyRetryJitterMax = 300 * time.Millisecond

// wyRetryJitter returns a pseudo-random duration in [0, wyRetryJitterMax].
func wyRetryJitter() time.Duration {
	if wyRetryJitterMax <= 0 {
		return 0
	}
	return time.Duration(rand.Int63n(int64(wyRetryJitterMax) + 1))
}

// wyBaseBackoff returns the deterministic schedule entry for an attempt number.
func wyBaseBackoff(attempt int) time.Duration {
	if attempt < 1 {
		attempt = 1
	}
	idx := attempt - 1
	if idx >= len(wyBackoffSteps) {
		idx = len(wyBackoffSteps) - 1
	}
	return wyBackoffSteps[idx]
}

// wyComputeBackoff returns the delay before the next attempt for the given error
// code and attempt number (contract: [1s,4s,15s][min(attempt-1,2)] + jitter,
// rate_limited → 5s + jitter).
func wyComputeBackoff(errorCode string, attempt int) time.Duration {
	if wyIsRateLimited(errorCode) {
		return wyRateLimitBackoff + wyRetryJitter()
	}
	return wyBaseBackoff(attempt) + wyRetryJitter()
}

func wyIsRateLimited(code string) bool {
	c := wyNormErrCode(code)
	return c == "rate_limited" || c == "rate_limit" || c == "ratelimited" || c == "429"
}

// wyNormErrCode lowercases and trims an error code.
func wyNormErrCode(code string) string {
	return strings.ToLower(strings.TrimSpace(code))
}

// wyFailurePolicy is the classification outcome for a failed / timed-out run.
type wyFailurePolicy struct {
	Code      string
	Message   string
	Retryable bool
	Permanent bool
	RateLimit bool
}

// wyPermanentCodes are never automatically retried.
var wyPermanentCodes = map[string]bool{
	"permanent":           true,
	"delete_failed":       true,
	"auth":                true,
	"auth_failed":         true,
	"permission":          true,
	"permission_denied":   true,
	"needs_login":         true,
	"binary_missing":      true,
	"invalid_spec":        true,
	"path_escape":         true,
	"disk_full":           true,
	"worktree_conflict":   true,
	"merge_conflict":      true,
	"verification_failed": true,
	"tests_failed":        true,
	"push_failed":         true,
	"cancelled":           true,
	"user_cancelled":      true,
}

// wyClassifyFailure maps an error code + message from RunResult onto the retry policy.
//   - timed_out → retryable unless exhausted
//   - permanent / delete_failed / auth → no automatic retry
//   - rate_limited → retryable with the 5s backoff
//   - anything else → retryable (transient)
func wyClassifyFailure(code, msg string) wyFailurePolicy {
	c := wyNormErrCode(code)
	m := strings.TrimSpace(msg)
	switch {
	case c == "" || c == "failed" || c == "error" || c == "transient":
		if m == "" {
			m = "worker 执行失败"
		}
		return wyFailurePolicy{Code: wyOrDefault(c, "failed"), Message: m, Retryable: true}
	case c == "timed_out" || c == "timeout" || c == "task_timeout":
		if m == "" {
			m = "任务执行超时"
		}
		return wyFailurePolicy{Code: "timed_out", Message: m, Retryable: true}
	case wyIsRateLimited(c):
		if m == "" {
			m = "请求被限流"
		}
		return wyFailurePolicy{Code: "rate_limited", Message: m, Retryable: true, RateLimit: true}
	case wyPermanentCodes[c]:
		if m == "" {
			m = wyDefaultErrorMessage(c)
		}
		norm := c
		if norm == "permanent" {
			norm = "permanent"
		}
		return wyFailurePolicy{Code: norm, Message: m, Retryable: false, Permanent: true}
	default:
		if m == "" {
			m = "worker 执行失败：" + c
		}
		return wyFailurePolicy{Code: c, Message: m, Retryable: true}
	}
}

// wyIsPermanentError reports whether an error code is never retried automatically.
func wyIsPermanentError(code string) bool {
	c := wyNormErrCode(code)
	if c == "timed_out" || c == "timeout" || wyIsRateLimited(c) {
		return false
	}
	return wyPermanentCodes[c]
}

// wyDefaultErrorMessage is the Chinese message shown for well-known error codes.
func wyDefaultErrorMessage(code string) string {
	switch wyNormErrCode(code) {
	case "timed_out", "timeout":
		return "任务执行超时"
	case "rate_limited":
		return "请求被限流"
	case "delete_failed":
		return "删除失败"
	case "push_failed":
		return "推送失败"
	case "auth", "auth_failed", "permission_denied", "needs_login":
		return "需要授权"
	case "merge_conflict":
		return "合并冲突"
	case "permanent":
		return "任务失败（不可重试）"
	case "host_restart":
		return "宿主重启导致任务中断"
	case "cancelled", "user_cancelled":
		return "任务已取消"
	case "dependency_failed":
		return "依赖任务失败"
	default:
		return "任务失败"
	}
}

func wyOrDefault(v, def string) string {
	if v == "" {
		return def
	}
	return v
}

// ShouldRetry decides whether a failed task attempt should be retried now,
// given the attempt number that just failed and the task's max_attempts.
func ShouldRetry(code string, attempt, maxAttempts int) bool {
	if maxAttempts <= 0 {
		maxAttempts = wyDefaultMaxAttempts
	}
	if attempt >= maxAttempts {
		return false
	}
	return !wyIsPermanentError(code)
}

// wyRetryAtISO computes the retry_at timestamp for the next attempt.
func wyRetryAtISO(now time.Time, code string, attempt int) string {
	return wyTimeISO(now.Add(wyComputeBackoff(code, attempt)))
}

// wyDueAt reports whether retry_at has arrived (empty or unparsable → due).
func wyDueAt(retryAt string, now time.Time) bool {
	if strings.TrimSpace(retryAt) == "" {
		return true
	}
	t, ok := wyParseTime(retryAt)
	if !ok {
		return true
	}
	return !t.After(now)
}

// --- result summary / aggregation helpers (pure) ---

// wyAggregateRunStatus derives the terminal run status from its tasks:
// all completed → completed; some completed → partial_failed; otherwise failed.
func wyAggregateRunStatus(tasks []TaskRow) string {
	if len(tasks) == 0 {
		return RunFailed
	}
	completed := 0
	nonTerminal := 0
	for _, t := range tasks {
		switch t.Status {
		case TaskCompleted:
			completed++
		case TaskFailed, TaskBlocked:
		default:
			nonTerminal++
		}
	}
	if nonTerminal > 0 {
		return RunRunning
	}
	if completed == len(tasks) {
		return RunCompleted
	}
	if completed > 0 {
		return RunPartialFail
	}
	return RunFailed
}

// wyAllTasksTerminal reports whether every task is completed/failed/blocked.
func wyAllTasksTerminal(tasks []TaskRow) bool {
	for _, t := range tasks {
		switch t.Status {
		case TaskCompleted, TaskFailed, TaskBlocked:
		default:
			return false
		}
	}
	return true
}

// wyTaskStatusMark returns ✓ / ✗ / ○ for a task in the result summary.
func wyTaskStatusMark(status string) string {
	switch status {
	case TaskCompleted:
		return "✓"
	case TaskFailed, TaskBlocked:
		return "✗"
	default:
		return "○"
	}
}

// wyTaskResultLine formats one task line for the result summary.
func wyTaskResultLine(t TaskRow) string {
	var b strings.Builder
	b.WriteString(wyTaskStatusMark(t.Status))
	b.WriteString(" ")
	b.WriteString(t.Title)
	detail := strings.TrimSpace(t.ResultSummary)
	if detail == "" && t.ErrorMsg != "" {
		detail = t.ErrorMsg
	}
	if detail == "" {
		detail = t.Status
	}
	detail = strings.Join(strings.Fields(detail), " ")
	detail = wyTruncate(detail, 200)
	if detail != "" {
		b.WriteString("：")
		b.WriteString(detail)
	}
	return b.String()
}

// wySummarizeRun builds result_md and a short summary line for a terminal run.
func wySummarizeRun(run RunRow, tasks []TaskRow, status string) (resultMD string, summary string) {
	counts := TaskSummary{Total: len(tasks)}
	for _, t := range tasks {
		switch t.Status {
		case TaskCompleted:
			counts.Completed++
		case TaskFailed:
			counts.Failed++
		case TaskBlocked:
			counts.Blocked++
		default:
			counts.Pending++
		}
	}
	headline := wyRunStatusHeadline(status)
	var b strings.Builder
	b.WriteString("## ")
	b.WriteString(headline)
	b.WriteString("：")
	b.WriteString(wyTruncate(run.Objective, 80))
	b.WriteString("\n\n")
	for _, t := range tasks {
		b.WriteString("- ")
		b.WriteString(wyTaskResultLine(t))
		b.WriteString("\n")
	}
	summary = headline + "：完成 " + wyItoa(counts.Completed) + "/" + wyItoa(counts.Total)
	if counts.Failed+counts.Blocked > 0 {
		summary += "，失败 " + wyItoa(counts.Failed)
		if counts.Blocked > 0 {
			summary += "，阻塞 " + wyItoa(counts.Blocked)
		}
	}
	return strings.TrimRight(b.String(), "\n"), summary
}

func wyRunStatusHeadline(status string) string {
	switch status {
	case RunCompleted:
		return "运行完成"
	case RunPartialFail:
		return "运行部分失败"
	case RunFailed:
		return "运行失败"
	case RunCancelled:
		return "运行已取消"
	default:
		return "运行状态"
	}
}

func wyItoa(n int) string {
	if n == 0 {
		return "0"
	}
	neg := n < 0
	if neg {
		n = -n
	}
	var buf [20]byte
	i := len(buf)
	for n > 0 {
		i--
		buf[i] = byte('0' + n%10)
		n /= 10
	}
	if neg {
		i--
		buf[i] = '-'
	}
	return string(buf[i:])
}

func wyTaskSummary(tasks []TaskRow) TaskSummary {
	s := TaskSummary{Total: len(tasks)}
	for _, t := range tasks {
		switch t.Status {
		case TaskCompleted:
			s.Completed++
		case TaskFailed:
			s.Failed++
		case TaskBlocked:
			s.Blocked++
		case TaskReady, TaskDispatched:
			s.Active++
		default:
			s.Pending++
		}
	}
	return s
}
