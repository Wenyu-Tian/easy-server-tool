package wenyubots

import (
	"fmt"
	"regexp"
	"strconv"
	"strings"
)

const (
	wyPlanDefaultMaxTasks = 8
	wyPlanHardMaxTasks    = 32
	wyPlanCycleErr        = "计划存在循环依赖"
)

var (
	reParallelCmd = regexp.MustCompile(`^@parallel\s+(\d+)\s*(.*)$`)
	reStepCmd     = regexp.MustCompile(`^@step\s+(.+)$`)
	reListPrefix  = regexp.MustCompile(`^(?:[-*•]|\d+[.)、])\s+`)
	reParallelTag = regexp.MustCompile(`(?i)\s*[\(（]\s*parallel\s*[\)）]\s*$`)
	reWorkerTag   = regexp.MustCompile(`(?i)^\[(?:worker|并行|parallel)\]\s*`)
)

// wyPlanFromMessage turns a chat message into a PlanSpec using rule templates (doc 07 §3.4):
//
//   - `@parallel N <goal>` → N independent tasks with the same goal
//   - `@step a | b | c`     → a chain; task i depends on task i-1
//   - multi-line list       → one task per non-empty line; each line depends on the
//     previous one unless it ends with `(parallel)`
//   - otherwise             → a single task
func wyPlanFromMessage(message, objective string, maxTasks int) (PlanSpec, error) {
	if maxTasks <= 0 {
		maxTasks = wyPlanDefaultMaxTasks
	}
	msg := strings.TrimSpace(message)
	goal := strings.TrimSpace(objective)
	if msg == "" {
		if goal == "" {
			return PlanSpec{}, wyErr("消息内容为空，无法生成计划")
		}
		return wySingleTaskPlan(goal, goal), nil
	}

	// 1) @parallel N <goal>
	if m := reParallelCmd.FindStringSubmatch(msg); m != nil {
		n, err := strconv.Atoi(m[1])
		if err != nil || n <= 0 {
			return PlanSpec{}, wyErr("并行任务数量必须为正整数")
		}
		if n > maxTasks {
			return PlanSpec{}, wyErr("任务数 %d 超过上限 %d", n, maxTasks)
		}
		subject := strings.TrimSpace(m[2])
		if subject == "" {
			subject = goal
		}
		if subject == "" {
			return PlanSpec{}, wyErr("@parallel 需要指定目标")
		}
		tasks := make([]PlanTask, 0, n)
		for i := 1; i <= n; i++ {
			tasks = append(tasks, PlanTask{
				Key:   fmt.Sprintf("t%d", i),
				Title: fmt.Sprintf("%s（%d/%d）", wyTruncate(subject, 60), i, n),
				Spec:  subject,
				Role:  "worker",
			})
		}
		return PlanSpec{Tasks: tasks}, wyCheckPlanCycles(tasks)
	}

	// 2) @step a | b | c
	if m := reStepCmd.FindStringSubmatch(msg); m != nil {
		parts := wySplitStepParts(m[1])
		if len(parts) == 0 {
			return PlanSpec{}, wyErr("@step 需要至少一个步骤")
		}
		if len(parts) > maxTasks {
			return PlanSpec{}, wyErr("任务数 %d 超过上限 %d", len(parts), maxTasks)
		}
		tasks := make([]PlanTask, 0, len(parts))
		for i, p := range parts {
			t := PlanTask{
				Key:   fmt.Sprintf("t%d", i+1),
				Title: wyTruncate(p, 60),
				Spec:  p,
				Role:  "worker",
			}
			if i > 0 {
				t.DependsOn = []string{fmt.Sprintf("t%d", i)}
			}
			tasks = append(tasks, t)
		}
		return PlanSpec{Tasks: tasks}, wyCheckPlanCycles(tasks)
	}

	// 3) multi-line list
	rawLines := strings.Split(strings.ReplaceAll(msg, "\r\n", "\n"), "\n")
	lines := make([]string, 0, len(rawLines))
	for _, ln := range rawLines {
		ln = strings.TrimSpace(ln)
		if ln == "" {
			continue
		}
		ln = reListPrefix.ReplaceAllString(ln, "")
		ln = reWorkerTag.ReplaceAllString(ln, "")
		ln = strings.TrimSpace(ln)
		if ln != "" {
			lines = append(lines, ln)
		}
	}
	if len(lines) <= 1 {
		text := goal
		if len(lines) == 1 {
			text = lines[0]
		}
		return wySingleTaskPlan(msg, text), nil
	}
	if len(lines) > maxTasks {
		return PlanSpec{}, wyErr("任务数 %d 超过上限 %d", len(lines), maxTasks)
	}
	tasks := make([]PlanTask, 0, len(lines))
	for i, ln := range lines {
		parallel := false
		if loc := reParallelTag.FindStringIndex(ln); loc != nil {
			parallel = true
			ln = strings.TrimSpace(ln[:loc[0]])
		}
		if ln == "" {
			return PlanSpec{}, wyErr("第 %d 行任务内容为空", i+1)
		}
		t := PlanTask{
			Key:   fmt.Sprintf("t%d", i+1),
			Title: wyTruncate(ln, 60),
			Spec:  ln,
			Role:  "worker",
		}
		if i > 0 && !parallel {
			t.DependsOn = []string{fmt.Sprintf("t%d", i)}
		}
		tasks = append(tasks, t)
	}
	return PlanSpec{Tasks: tasks}, wyCheckPlanCycles(tasks)
}

func wySingleTaskPlan(objective, spec string) PlanSpec {
	title := wyTruncate(strings.TrimSpace(objective), 60)
	if title == "" {
		title = "执行任务"
	}
	if strings.TrimSpace(spec) == "" {
		spec = objective
	}
	return PlanSpec{Tasks: []PlanTask{{
		Key:   "t1",
		Title: title,
		Spec:  spec,
		Role:  "worker",
	}}}
}

// wySplitStepParts splits a @step command body on `|` / `｜`, trimming each part.
func wySplitStepParts(s string) []string {
	s = strings.ReplaceAll(s, "｜", "|")
	raw := strings.Split(s, "|")
	out := make([]string, 0, len(raw))
	for _, p := range raw {
		p = strings.TrimSpace(p)
		if p != "" {
			out = append(out, p)
		}
	}
	return out
}

// wyNormalizePlan fills defaults and trims explicit plan input.
func wyNormalizePlan(p PlanSpec) []PlanTask {
	tasks := make([]PlanTask, 0, len(p.Tasks))
	for i, t := range p.Tasks {
		t.Key = strings.TrimSpace(t.Key)
		if t.Key == "" {
			t.Key = fmt.Sprintf("t%d", i+1)
		}
		t.Title = strings.TrimSpace(t.Title)
		if t.Spec == "" {
			t.Spec = t.Title
		}
		t.OnDepFail = wyNormalizeOnDepFail(t.OnDepFail)
		deps := make([]string, 0, len(t.DependsOn))
		for _, d := range t.DependsOn {
			d = strings.TrimSpace(d)
			if d != "" {
				deps = append(deps, d)
			}
		}
		t.DependsOn = deps
		if t.TimeoutMs < 0 {
			t.TimeoutMs = 0
		}
		tasks = append(tasks, t)
	}
	return tasks
}

func wyNormalizeOnDepFail(v string) string {
	switch strings.ToLower(strings.TrimSpace(v)) {
	case "block", "blocked":
		return "block"
	case "skip", "skipped":
		return "skip"
	case "fail", "failed", "":
		return "fail"
	default:
		return "fail"
	}
}

// wyValidatePlan validates an explicit plan: keys unique, deps exist, no cycle,
// ≤ maxTasks, titles non-empty. It returns the normalised tasks.
func wyValidatePlan(p PlanSpec, maxTasks int) ([]PlanTask, error) {
	if maxTasks <= 0 {
		maxTasks = wyPlanDefaultMaxTasks
	}
	tasks := wyNormalizePlan(p)
	if len(tasks) == 0 {
		return nil, wyErr("计划至少需要 1 个任务")
	}
	if len(tasks) > maxTasks {
		return nil, wyErr("任务数 %d 超过上限 %d", len(tasks), maxTasks)
	}
	seen := make(map[string]bool, len(tasks))
	for _, t := range tasks {
		if t.Key == "" {
			return nil, wyErr("任务缺少 key")
		}
		if seen[t.Key] {
			return nil, wyErr("计划中任务 key 重复：%s", t.Key)
		}
		seen[t.Key] = true
		if t.Title == "" {
			return nil, wyErr("任务「%s」标题不能为空", t.Key)
		}
	}
	for _, t := range tasks {
		for _, d := range t.DependsOn {
			if d == t.Key {
				return nil, wyErr("%s：%s → %s", wyPlanCycleErr, t.Key, t.Key)
			}
			if !seen[d] {
				return nil, wyErr("任务「%s」依赖不存在的任务：%s", t.Key, d)
			}
		}
	}
	if err := wyCheckPlanCycles(tasks); err != nil {
		return nil, err
	}
	return tasks, nil
}

// wyCheckPlanCycles runs Kahn's algorithm and returns an error mentioning a cycle
// path when the dependency graph is not a DAG.
func wyCheckPlanCycles(tasks []PlanTask) error {
	byKey := make(map[string]bool, len(tasks))
	indeg := make(map[string]int, len(tasks))
	next := make(map[string][]string, len(tasks))
	for _, t := range tasks {
		byKey[t.Key] = true
	}
	for _, t := range tasks {
		if _, ok := indeg[t.Key]; !ok {
			indeg[t.Key] = 0
		}
		for _, d := range t.DependsOn {
			if byKey[d] {
				next[d] = append(next[d], t.Key)
				indeg[t.Key]++
			}
		}
	}
	queue := make([]string, 0, len(tasks))
	for _, t := range tasks {
		if indeg[t.Key] == 0 {
			queue = append(queue, t.Key)
		}
	}
	visited := 0
	for len(queue) > 0 {
		k := queue[0]
		queue = queue[1:]
		visited++
		for _, nxt := range next[k] {
			indeg[nxt]--
			if indeg[nxt] == 0 {
				queue = append(queue, nxt)
			}
		}
	}
	if visited == len(tasks) {
		return nil
	}
	// Build a readable cycle path from the remaining nodes.
	remaining := make(map[string]bool)
	for _, t := range tasks {
		if indeg[t.Key] > 0 {
			remaining[t.Key] = true
		}
	}
	start := ""
	for _, t := range tasks {
		if remaining[t.Key] {
			start = t.Key
			break
		}
	}
	path := wyFindCyclePath(start, tasks, remaining)
	return wyErr("%s：%s", wyPlanCycleErr, strings.Join(path, " → "))
}

// wyFindCyclePath walks dependencies inside the remaining sub-graph until a node repeats.
func wyFindCyclePath(start string, tasks []PlanTask, remaining map[string]bool) []string {
	deps := make(map[string][]string, len(tasks))
	for _, t := range tasks {
		deps[t.Key] = t.DependsOn
	}
	path := []string{start}
	pos := map[string]int{start: 0}
	cur := start
	for i := 0; i < len(tasks)+2; i++ {
		nextNode := ""
		for _, d := range deps[cur] {
			if remaining[d] {
				nextNode = d
				break
			}
		}
		if nextNode == "" {
			break
		}
		if idx, ok := pos[nextNode]; ok {
			out := append([]string{}, path[idx:]...)
			out = append(out, nextNode)
			return out
		}
		pos[nextNode] = len(path)
		path = append(path, nextNode)
		cur = nextNode
	}
	return path
}
