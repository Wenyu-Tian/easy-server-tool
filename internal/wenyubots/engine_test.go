package wenyubots

import (
	"encoding/json"
	"strings"
	"testing"
	"time"
)

// --- planner tests (pure) ---

func TestPlanFromMessageSingle(t *testing.T) {
	p, err := wyPlanFromMessage("修复登录页面的按钮样式", "", 8)
	if err != nil {
		t.Fatalf("unexpected err: %v", err)
	}
	if len(p.Tasks) != 1 {
		t.Fatalf("want 1 task, got %d", len(p.Tasks))
	}
	if p.Tasks[0].Key != "t1" {
		t.Fatalf("want key t1, got %q", p.Tasks[0].Key)
	}
	if p.Tasks[0].Spec != "修复登录页面的按钮样式" {
		t.Fatalf("unexpected spec %q", p.Tasks[0].Spec)
	}
	if len(p.Tasks[0].DependsOn) != 0 {
		t.Fatalf("single task must have no deps, got %v", p.Tasks[0].DependsOn)
	}
}

func TestPlanFromMessageParallel(t *testing.T) {
	p, err := wyPlanFromMessage("@parallel 3 检查 A/B/C", "", 8)
	if err != nil {
		t.Fatalf("unexpected err: %v", err)
	}
	if len(p.Tasks) != 3 {
		t.Fatalf("want 3 tasks, got %d", len(p.Tasks))
	}
	for i, task := range p.Tasks {
		wantKey := "t" + wyItoa(i+1)
		if task.Key != wantKey {
			t.Errorf("task %d key = %q, want %q", i, task.Key, wantKey)
		}
		if len(task.DependsOn) != 0 {
			t.Errorf("parallel task %d must have no deps, got %v", i, task.DependsOn)
		}
		if !strings.Contains(task.Spec, "检查 A/B/C") {
			t.Errorf("task %d spec = %q, want goal", i, task.Spec)
		}
	}
}

func TestPlanFromMessageParallelTooMany(t *testing.T) {
	if _, err := wyPlanFromMessage("@parallel 9 做很多事", "", 8); err == nil {
		t.Fatal("want error when N > maxTasks")
	}
	if _, err := wyPlanFromMessage("@parallel 0 无事", "", 8); err == nil {
		t.Fatal("want error for N=0")
	}
}

func TestPlanFromMessageStep(t *testing.T) {
	p, err := wyPlanFromMessage("@step 安装依赖 | 运行测试 | 构建产物", "", 8)
	if err != nil {
		t.Fatalf("unexpected err: %v", err)
	}
	if len(p.Tasks) != 3 {
		t.Fatalf("want 3 tasks, got %d", len(p.Tasks))
	}
	wantTitles := []string{"安装依赖", "运行测试", "构建产物"}
	for i, task := range p.Tasks {
		if task.Title != wantTitles[i] {
			t.Errorf("task %d title = %q, want %q", i, task.Title, wantTitles[i])
		}
		if i == 0 {
			if len(task.DependsOn) != 0 {
				t.Errorf("first step must not depend, got %v", task.DependsOn)
			}
		} else if len(task.DependsOn) != 1 || task.DependsOn[0] != "t"+wyItoa(i) {
			t.Errorf("task %d deps = %v, want [t%d]", i, task.DependsOn, i)
		}
	}
}

func TestPlanFromMessageList(t *testing.T) {
	msg := "第一步 读取代码\n第二步 修改代码\n第三步 运行测试 (parallel)\n第四步 总结结果"
	p, err := wyPlanFromMessage(msg, "", 8)
	if err != nil {
		t.Fatalf("unexpected err: %v", err)
	}
	if len(p.Tasks) != 4 {
		t.Fatalf("want 4 tasks, got %d", len(p.Tasks))
	}
	// t1 no deps
	if len(p.Tasks[0].DependsOn) != 0 {
		t.Errorf("t1 deps = %v, want none", p.Tasks[0].DependsOn)
	}
	// t2 depends on t1
	if len(p.Tasks[1].DependsOn) != 1 || p.Tasks[1].DependsOn[0] != "t1" {
		t.Errorf("t2 deps = %v, want [t1]", p.Tasks[1].DependsOn)
	}
	// t3 has (parallel) marker: no deps and marker stripped from title/spec
	if len(p.Tasks[2].DependsOn) != 0 {
		t.Errorf("t3 deps = %v, want none", p.Tasks[2].DependsOn)
	}
	if strings.Contains(p.Tasks[2].Title, "parallel") {
		t.Errorf("t3 title still contains marker: %q", p.Tasks[2].Title)
	}
	// t4 depends on previous (t3)
	if len(p.Tasks[3].DependsOn) != 1 || p.Tasks[3].DependsOn[0] != "t3" {
		t.Errorf("t4 deps = %v, want [t3]", p.Tasks[3].DependsOn)
	}
}

func TestPlanFromMessageNumberedList(t *testing.T) {
	msg := "1. 编译后端\n2. 编译前端\n- 打包镜像"
	p, err := wyPlanFromMessage(msg, "", 8)
	if err != nil {
		t.Fatalf("unexpected err: %v", err)
	}
	if len(p.Tasks) != 3 {
		t.Fatalf("want 3 tasks, got %d", len(p.Tasks))
	}
	if p.Tasks[0].Title != "编译后端" || p.Tasks[1].Title != "编译前端" || p.Tasks[2].Title != "打包镜像" {
		t.Fatalf("unexpected titles: %+v", p.Tasks)
	}
}

func TestValidatePlanSpec(t *testing.T) {
	// valid explicit plan with defaults filled
	plan := PlanSpec{Tasks: []PlanTask{
		{Key: "a", Title: "A"},
		{Key: "b", Title: "B", DependsOn: []string{"a"}},
		{Title: "C", DependsOn: []string{"b"}},
	}}
	tasks, err := wyValidatePlan(plan, 8)
	if err != nil {
		t.Fatalf("unexpected err: %v", err)
	}
	if len(tasks) != 3 {
		t.Fatalf("want 3 tasks, got %d", len(tasks))
	}
	if tasks[2].Key != "t3" {
		t.Errorf("missing key should default to t3, got %q", tasks[2].Key)
	}
	if tasks[0].Spec != "A" {
		t.Errorf("empty spec should default to title, got %q", tasks[0].Spec)
	}
	if tasks[0].OnDepFail != "fail" {
		t.Errorf("onDepFail default want fail, got %q", tasks[0].OnDepFail)
	}

	cases := []struct {
		name string
		plan PlanSpec
		max  int
		want string
	}{
		{"empty", PlanSpec{}, 8, "至少"},
		{"dup key", PlanSpec{Tasks: []PlanTask{{Key: "a", Title: "A"}, {Key: "a", Title: "B"}}}, 8, "重复"},
		{"missing dep", PlanSpec{Tasks: []PlanTask{{Key: "a", Title: "A", DependsOn: []string{"zz"}}}}, 8, "不存在"},
		{"empty title", PlanSpec{Tasks: []PlanTask{{Key: "a", Title: "  "}}}, 8, "标题"},
		{"too many", PlanSpec{Tasks: []PlanTask{{Key: "1", Title: "1"}, {Key: "2", Title: "2"}, {Key: "3", Title: "3"}}}, 2, "上限"},
		{"self cycle", PlanSpec{Tasks: []PlanTask{{Key: "a", Title: "A", DependsOn: []string{"a"}}}}, 8, "循环依赖"},
		{"cycle", PlanSpec{Tasks: []PlanTask{
			{Key: "a", Title: "A", DependsOn: []string{"c"}},
			{Key: "b", Title: "B", DependsOn: []string{"a"}},
			{Key: "c", Title: "C", DependsOn: []string{"b"}},
		}}, 8, "循环依赖"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			_, err := wyValidatePlan(tc.plan, tc.max)
			if err == nil {
				t.Fatalf("want error containing %q, got nil", tc.want)
			}
			if !strings.Contains(err.Error(), tc.want) {
				t.Fatalf("error %q does not contain %q", err.Error(), tc.want)
			}
		})
	}
}

func TestCheckPlanCyclesPath(t *testing.T) {
	tasks := []PlanTask{
		{Key: "a", Title: "A", DependsOn: []string{"b"}},
		{Key: "b", Title: "B", DependsOn: []string{"a"}},
	}
	err := wyCheckPlanCycles(tasks)
	if err == nil {
		t.Fatal("want cycle error")
	}
	if !strings.HasPrefix(err.Error(), "计划存在循环依赖") {
		t.Fatalf("unexpected error: %v", err)
	}
	if !strings.Contains(err.Error(), "→") {
		t.Fatalf("cycle error should show a path: %v", err)
	}
	// DAG passes
	ok := []PlanTask{
		{Key: "a", Title: "A"},
		{Key: "b", Title: "B", DependsOn: []string{"a"}},
		{Key: "c", Title: "C", DependsOn: []string{"a"}},
		{Key: "d", Title: "D", DependsOn: []string{"b", "c"}},
	}
	if err := wyCheckPlanCycles(ok); err != nil {
		t.Fatalf("DAG reported as cycle: %v", err)
	}
}

// --- retry / backoff tests (pure) ---

func TestBaseBackoffSchedule(t *testing.T) {
	want := []time.Duration{1 * time.Second, 4 * time.Second, 15 * time.Second, 15 * time.Second, 15 * time.Second}
	for i, w := range want {
		if got := wyBaseBackoff(i + 1); got != w {
			t.Errorf("wyBaseBackoff(%d) = %v, want %v", i+1, got, w)
		}
	}
	if got := wyBaseBackoff(0); got != time.Second {
		t.Errorf("wyBaseBackoff(0) = %v, want 1s", got)
	}
}

func TestComputeBackoffBounds(t *testing.T) {
	for attempt := 1; attempt <= 4; attempt++ {
		got := wyComputeBackoff("transient", attempt)
		base := wyBaseBackoff(attempt)
		if got < base || got > base+wyRetryJitterMax {
			t.Errorf("wyComputeBackoff(transient,%d) = %v, want within [%v,%v]", attempt, got, base, base+wyRetryJitterMax)
		}
	}
	rl := wyComputeBackoff("rate_limited", 1)
	if rl < wyRateLimitBackoff || rl > wyRateLimitBackoff+wyRetryJitterMax {
		t.Errorf("rate_limited backoff = %v, want 5s + jitter", rl)
	}
}

func TestClassifyFailure(t *testing.T) {
	cases := []struct {
		code      string
		retryable bool
		perm      bool
		wantCode  string
	}{
		{"timed_out", true, false, "timed_out"},
		{"failed", true, false, "failed"},
		{"transient", true, false, "transient"},
		{"rate_limited", true, false, "rate_limited"},
		{"permanent", false, true, "permanent"},
		{"delete_failed", false, true, "delete_failed"},
		{"auth", false, true, "auth"},
		{"worker_spawn_failed", true, false, "worker_spawn_failed"},
		{"cancelled", false, true, "cancelled"},
	}
	for _, tc := range cases {
		p := wyClassifyFailure(tc.code, "")
		if p.Code != tc.wantCode {
			t.Errorf("wyClassifyFailure(%q).Code = %q, want %q", tc.code, p.Code, tc.wantCode)
		}
		if p.Retryable != tc.retryable {
			t.Errorf("wyClassifyFailure(%q).Retryable = %v, want %v", tc.code, p.Retryable, tc.retryable)
		}
		if p.Permanent != tc.perm {
			t.Errorf("wyClassifyFailure(%q).Permanent = %v, want %v", tc.code, p.Permanent, tc.perm)
		}
		if p.Message == "" {
			t.Errorf("wyClassifyFailure(%q) produced empty message", tc.code)
		}
	}
	// custom message preserved
	p := wyClassifyFailure("timed_out", "超时 30 分钟")
	if p.Message != "超时 30 分钟" {
		t.Errorf("message not preserved: %q", p.Message)
	}
	// unknown code keeps its code
	p = wyClassifyFailure("disk_weird", "奇怪错误")
	if p.Code != "disk_weird" || p.Message != "奇怪错误" || !p.Retryable {
		t.Errorf("unknown code classification unexpected: %+v", p)
	}
}

func TestShouldRetry(t *testing.T) {
	if !ShouldRetry("failed", 1, 3) {
		t.Error("attempt 1/3 transient should retry")
	}
	if ShouldRetry("failed", 3, 3) {
		t.Error("attempt 3/3 should not retry")
	}
	if ShouldRetry("delete_failed", 1, 3) {
		t.Error("permanent error must not retry")
	}
	if ShouldRetry("auth", 1, 3) {
		t.Error("auth error must not retry")
	}
	if !ShouldRetry("rate_limited", 2, 3) {
		t.Error("rate_limited should retry while attempts remain")
	}
	if !ShouldRetry("timed_out", 1, 3) {
		t.Error("timed_out should retry while attempts remain")
	}
	if !ShouldRetry("failed", 1, 0) {
		t.Error("zero maxAttempts should default to 3")
	}
}

func TestDueAt(t *testing.T) {
	now := time.Date(2026, 1, 2, 3, 4, 5, 0, time.UTC)
	if !wyDueAt("", now) {
		t.Error("empty retry_at should be due")
	}
	if !wyDueAt("not-a-date", now) {
		t.Error("invalid retry_at should be due")
	}
	if wyDueAt(wyTimeISO(now.Add(5*time.Second)), now) {
		t.Error("future retry_at should not be due")
	}
	if !wyDueAt(wyTimeISO(now.Add(-time.Second)), now) {
		t.Error("past retry_at should be due")
	}
	if !wyDueAt(wyTimeISO(now), now) {
		t.Error("equal retry_at should be due")
	}
}

// --- status derivation tests (pure) ---

func TestAggregateRunStatus(t *testing.T) {
	mk := func(statuses ...string) []TaskRow {
		out := make([]TaskRow, 0, len(statuses))
		for i, s := range statuses {
			out = append(out, TaskRow{ID: "t" + wyItoa(i+1), Title: "任务" + wyItoa(i+1), Status: s})
		}
		return out
	}
	if got := wyAggregateRunStatus(mk(TaskCompleted, TaskCompleted)); got != RunCompleted {
		t.Errorf("all completed → %s, want completed", got)
	}
	if got := wyAggregateRunStatus(mk(TaskCompleted, TaskFailed)); got != RunPartialFail {
		t.Errorf("partial → %s, want partial_failed", got)
	}
	if got := wyAggregateRunStatus(mk(TaskCompleted, TaskBlocked)); got != RunPartialFail {
		t.Errorf("completed+blocked → %s, want partial_failed", got)
	}
	if got := wyAggregateRunStatus(mk(TaskFailed, TaskBlocked)); got != RunFailed {
		t.Errorf("all failed → %s, want failed", got)
	}
	if got := wyAggregateRunStatus(mk(TaskCompleted, TaskDispatched)); got != RunRunning {
		t.Errorf("non-terminal present → %s, want running", got)
	}
	if got := wyAggregateRunStatus(nil); got != RunFailed {
		t.Errorf("no tasks → %s, want failed", got)
	}
}

func TestAllTasksTerminal(t *testing.T) {
	if !wyAllTasksTerminal([]TaskRow{{Status: TaskCompleted}, {Status: TaskFailed}, {Status: TaskBlocked}}) {
		t.Error("completed/failed/blocked should all be terminal")
	}
	for _, s := range []string{TaskPending, TaskReady, TaskDispatched} {
		if wyAllTasksTerminal([]TaskRow{{Status: TaskCompleted}, {Status: s}}) {
			t.Errorf("%s must not be terminal", s)
		}
	}
	if !wyAllTasksTerminal(nil) {
		t.Error("empty task list is vacuously terminal")
	}
}

func TestSummarizeRun(t *testing.T) {
	run := RunRow{ID: "run_1", Objective: "构建 Web 控制台"}
	tasks := []TaskRow{
		{Title: "实现 API", Status: TaskCompleted, ResultSummary: "完成接口"},
		{Title: "编写测试", Status: TaskFailed, ErrorCode: "delete_failed", ErrorMsg: "删除失败：目标被占用"},
		{Title: "部署", Status: TaskBlocked, ErrorMsg: "依赖任务失败"},
	}
	md, summary := wySummarizeRun(run, tasks, RunPartialFail)
	if !strings.Contains(md, "✓ 实现 API：完成接口") {
		t.Errorf("missing completed line in result_md:\n%s", md)
	}
	if !strings.Contains(md, "✗ 编写测试：删除失败：目标被占用") {
		t.Errorf("missing failed line in result_md:\n%s", md)
	}
	if !strings.Contains(md, "✗ 部署：依赖任务失败") {
		t.Errorf("missing blocked line in result_md:\n%s", md)
	}
	if !strings.Contains(summary, "部分失败") || !strings.Contains(summary, "1/3") {
		t.Errorf("unexpected summary: %q", summary)
	}
	md2, summary2 := wySummarizeRun(run, []TaskRow{{Title: "A", Status: TaskCompleted}}, RunCompleted)
	if !strings.Contains(md2, "运行完成") || !strings.Contains(summary2, "1/1") {
		t.Errorf("completed summary unexpected: %q / %q", md2, summary2)
	}
}

func TestTaskSummaryOf(t *testing.T) {
	tasks := []TaskRow{
		{Status: TaskCompleted}, {Status: TaskFailed}, {Status: TaskBlocked},
		{Status: TaskReady}, {Status: TaskDispatched}, {Status: TaskPending},
	}
	s := wyTaskSummary(tasks)
	if s.Total != 6 || s.Completed != 1 || s.Failed != 1 || s.Blocked != 1 || s.Active != 2 || s.Pending != 1 {
		t.Errorf("unexpected summary: %+v", s)
	}
}

// --- approval gating / answer interpretation ---

func TestNeedPlanApproval(t *testing.T) {
	if wyNeedPlanApproval("auto", 1) {
		t.Error("auto with single task should not require approval")
	}
	if !wyNeedPlanApproval("auto", 2) {
		t.Error("auto with >1 tasks should require approval")
	}
	if !wyNeedPlanApproval("always", 1) {
		t.Error("always should require approval even for 1 task")
	}
	if wyNeedPlanApproval("never", 5) {
		t.Error("never should not require approval")
	}
	if !wyNeedPlanApproval("", 3) {
		t.Error("empty mode defaults to auto")
	}
}

func TestShouldApprovePlan(t *testing.T) {
	yes := []map[string]any{
		{"choice": "approve"},
		{"text": "批准"},
		{"text": "allow"},
		{"choice": "yes"},
		{"text": "APPROVE this"},
		{"text": "同意"},
	}
	for _, a := range yes {
		if !wyShouldApprovePlan(a) {
			t.Errorf("expected approve for %v", a)
		}
	}
	no := []map[string]any{
		{"choice": "reject"},
		{"text": "拒绝"},
		{"text": "deny"},
		{"choice": "no"},
		{"text": "reject the plan"},
		{},
		nil,
	}
	for _, a := range no {
		if wyShouldApprovePlan(a) {
			t.Errorf("expected reject for %v", a)
		}
	}
}

func TestNormalizeOnDepFail(t *testing.T) {
	cases := map[string]string{
		"":        "fail",
		"fail":    "fail",
		"block":   "block",
		"blocked": "block",
		"skip":    "skip",
		"skipped": "skip",
		"weird":   "fail",
		"BLOCK":   "block",
	}
	for in, want := range cases {
		if got := wyNormalizeOnDepFail(in); got != want {
			t.Errorf("wyNormalizeOnDepFail(%q) = %q, want %q", in, got, want)
		}
	}
}

// --- prompt builder / view helpers ---

func TestBuildPrompt(t *testing.T) {
	task := TaskRow{Title: "实现 API", Spec: "编写 /runs 路由", Acceptance: "go test 通过"}
	run := RunRow{Objective: "构建控制台"}
	bot := &engineBot{Name: "简单bot", Agent: "claude"}
	ws := &engineWorkspace{Path: "/tmp/ws", Branch: "main"}
	prompt := wyBuildPrompt(task, run, bot, ws, "/tmp/ws")
	for _, want := range []string{"简单bot", "构建控制台", "实现 API", "编写 /runs 路由", "go test 通过", "/tmp/ws", "main", "/worker/report"} {
		if !strings.Contains(prompt, want) {
			t.Errorf("prompt missing %q:\n%s", want, prompt)
		}
	}
}

func TestMessageToMapAndMarshal(t *testing.T) {
	m := MessageRow{
		Seq: 7, ID: "msg_1", ChatID: "chat_1", RunID: "run_1", Role: "bot", Kind: "result",
		Priority: "normal", Body: "hello", PayloadJSON: `{"k":"v"}`, CreatedAt: "2026-01-01T00:00:00.000Z",
	}
	b, err := json.Marshal(m)
	if err != nil {
		t.Fatalf("marshal: %v", err)
	}
	var obj map[string]any
	if err := json.Unmarshal(b, &obj); err != nil {
		t.Fatalf("unmarshal: %v", err)
	}
	if obj["text"] != "hello" {
		t.Errorf("JSON text = %v, want hello", obj["text"])
	}
	if _, hasBody := obj["body"]; hasBody {
		t.Errorf("MessageRow JSON should not contain body key: %v", obj)
	}
	payload, _ := obj["payload"].(map[string]any)
	if payload == nil || payload["k"] != "v" {
		t.Errorf("payload = %v, want map with k=v", obj["payload"])
	}
	for _, k := range []string{"seq", "id", "chatId", "role", "kind", "priority", "runId", "taskId", "dispatchId", "clientMsgId", "createdAt"} {
		if _, ok := obj[k]; !ok {
			t.Errorf("message JSON missing key %q", k)
		}
	}
}

func TestNeedToMap(t *testing.T) {
	n := NeedRow{
		ID: "need_1", BotID: "bot_1", Kind: "plan_approval", Title: "计划待审批",
		OptionsJSON: `[{"value":"approve","label":"批准"},{"value":"reject","label":"拒绝"}]`,
		Status:      "pending",
	}
	m := needToMap(n)
	if m["question"] != "计划待审批" {
		t.Errorf("question = %v, want title", m["question"])
	}
	opts, ok := m["options"].([]map[string]any)
	if !ok || len(opts) != 2 || opts[0]["value"] != "approve" || opts[0]["label"] != "批准" {
		t.Errorf("unexpected options: %#v", m["options"])
	}
	// string options promoted
	if got := wyParseNeedOptions(`["a","b"]`); len(got) != 2 || got[1]["value"] != "b" || got[1]["label"] != "b" {
		t.Errorf("string option promotion failed: %#v", got)
	}
	// malformed options → empty list
	if got := wyParseNeedOptions(`not json`); len(got) != 0 {
		t.Errorf("malformed options should be empty, got %#v", got)
	}
	// need JSON uses no optionsJson raw key
	b, _ := json.Marshal(n)
	var obj map[string]any
	_ = json.Unmarshal(b, &obj)
	if _, ok := obj["optionsJson"]; ok {
		t.Error("NeedRow JSON should not expose optionsJson")
	}
}

func TestTruncateAndLogHelpers(t *testing.T) {
	if got := wyTruncate("你好世界", 2); got != "你好" {
		t.Errorf("wyTruncate = %q", got)
	}
	if got := wyTruncate("abc", 10); got != "abc" {
		t.Errorf("wyTruncate long limit = %q", got)
	}
	if got := wyTailBytes("abcdef", 3); got != "def" {
		t.Errorf("wyTailBytes = %q", got)
	}
	if got := wyTailBytes("ab", 5); got != "ab" {
		t.Errorf("wyTailBytes short = %q", got)
	}
	log := wyAppendLog("first", "second", 10)
	if len(log) > 10 {
		t.Errorf("wyAppendLog exceeded max: %d", len(log))
	}
	if !strings.HasSuffix(log, "second") {
		t.Errorf("wyAppendLog should keep tail: %q", log)
	}
}

func TestVerifyHelpers(t *testing.T) {
	raw := wyVerifyJSONFor("go test ./...", 0)
	if got := wyVerifyCmdOf(raw); got != "go test ./..." {
		t.Errorf("wyVerifyCmdOf = %q", got)
	}
	if wyVerifyCmdOf("") != "" {
		t.Error("empty verify should yield empty cmd")
	}
	if wyVerifyCmdOf(`"make test"`) != "make test" {
		t.Error("string verify_json should parse")
	}
}

func TestSettingsNormalized(t *testing.T) {
	s := EngineSettings{}.normalized()
	if s.MaxWorkers != 4 || s.MaxAttempts != 3 || s.TaskTimeoutMs != 1800000 || s.RequirePlanApproval != "auto" {
		t.Errorf("defaults unexpected: %+v", s)
	}
	s = EngineSettings{MaxWorkers: 99, RequirePlanApproval: "ALWAYS"}.normalized()
	if s.MaxWorkers != 10 {
		t.Errorf("MaxWorkers cap = %d, want 10", s.MaxWorkers)
	}
	if s.RequirePlanApproval != "always" {
		t.Errorf("RequirePlanApproval = %q, want always", s.RequirePlanApproval)
	}
	s = EngineSettings{RequirePlanApproval: "never"}.normalized()
	if s.RequirePlanApproval != "never" {
		t.Errorf("RequirePlanApproval = %q, want never", s.RequirePlanApproval)
	}
}
