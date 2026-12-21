#!/usr/bin/env bash
# fake-worker.sh — 模拟 wenyu-bots worker 回调协议的测试脚本（shell agent 任务 spec 中调用）。
#
# 读取运行环境：WENYU_API、WENYU_TOKEN、WENYU_DISPATCH_ID、WENYU_TASK_ID（以及可选的 WENYU_RUN_ID、WENYU_PROMPT）
# 模式由 FAKE_MODE 或第一个参数指定：
#   succeed        打印进度 → /worker/report {outcome:"succeeded", summary}
#   fail-delete    打印失败信息 → /worker/report {outcome:"failed", error:{code:"delete_failed", message:"删除失败：工作区目录被占用"}}
#   ask            打印进度 → POST /worker/ask（question/options/waitMs）→ 输出结果 JSON
#   sleep <sec>    后台起子进程 sleep（验证进程组终止，无残留）
#   report         仅调用 /worker/report
#   heartbeat      调用 /worker/heartbeat
#   progress       调用 /worker/progress
#   spec [taskId]  调用 GET /worker/tasks/{taskId}/spec
#
# 缺少 curl 时使用仓库内 scripts/fixtures/wenyu/worker-call.mjs（node 内置 fetch）。
# 用法示例：
#   FAKE_MODE=succeed sh /abs/path/fake-worker.sh
#   FAKE_MODE=ask FAKE_QUESTION='请确认继续?' FAKE_WAIT_MS=8000 sh /abs/path/fake-worker.sh
set -u

MODE="${1:-${FAKE_MODE:-succeed}}"
HERE="$(cd "$(dirname "$0")" && pwd)"
API="${WENYU_API:-}"
TOKEN="${WENYU_TOKEN:-}"
DISPATCH="${WENYU_DISPATCH_ID:-}"
NODE_BIN="${NODE_BIN:-node}"

call() {
  # call <method> <path> [json_body]
  local method="$1" path="$2" body="${3:-}"
  if command -v curl >/dev/null 2>&1 && [ -n "$API" ]; then
    if [ -n "$body" ]; then
      curl -sS -m 40 -X "$method" \
        -H "X-Wenyu-Worker-Token: $TOKEN" \
        -H "Content-Type: application/json" \
        -d "$body" "$API$path"
    else
      curl -sS -m 40 -X "$method" -H "X-Wenyu-Worker-Token: $TOKEN" "$API$path"
    fi
  else
    "$NODE_BIN" "$HERE/worker-call.mjs" "$method" "$path" "$body"
  fi
}

json_escape() {
  printf '%s' "$1" | sed -e 's/\\/\\\\/g' -e 's/"/\\"/g' | tr '\n\r\t' '   '
}

progress() {
  local phase="${1:-work}" note="${2:-running}"
  call POST /worker/progress "{\"phase\":\"$(json_escape "$phase")\",\"note\":\"$(json_escape "$note")\"}" >/dev/null 2>&1 || true
}

echo "fake-worker start mode=$MODE dispatch=$DISPATCH task=${WENYU_TASK_ID:-}"
echo "prompt-bytes=${#WENYU_PROMPT:-0}"

case "$MODE" in
  succeed|report)
    progress "${FAKE_PHASE:-implement}" "working"
    summary="${FAKE_SUMMARY:-任务完成：fake-worker ok}"
    report_id="${FAKE_REPORT_ID:-rep-${DISPATCH:-x}-$RANDOM}"
    body="{\"reportId\":\"$report_id\",\"outcome\":\"succeeded\",\"summary\":\"$(json_escape "$summary")\",\"filesModified\":[\"README.md\"],\"exitCode\":0}"
    out="$(call POST /worker/report "$body")"
    echo "report: $out"
    ;;
  fail-delete)
    progress "delete" "尝试删除工作区"
    body='{"reportId":"rep-del-'"${DISPATCH:-x}"'","outcome":"failed","summary":"删除失败","error":{"code":"delete_failed","message":"删除失败：工作区目录被占用"}}'
    out="$(call POST /worker/report "$body")"
    echo "report: $out"
    ;;
  ask)
    progress "ask" "等待用户回复"
    q="$(json_escape "${FAKE_QUESTION:-请确认继续?}")"
    wait_ms="${FAKE_WAIT_MS:-8000}"
    body="{\"question\":\"$q\",\"options\":[{\"value\":\"yes\",\"label\":\"是\"},{\"value\":\"no\",\"label\":\"否\"}],\"waitMs\":$wait_ms}"
    out="$(call POST /worker/ask "$body")"
    echo "ask: $out"
    ;;
  sleep)
    sec="${FAKE_SLEEP_SEC:-20}"
    echo "sleeping $sec"
    sleep "$sec" &
    child=$!
    echo "child=$child"
    wait "$child"
    echo "woke"
    ;;
  heartbeat)
    out="$(call POST /worker/heartbeat "{\"dispatchId\":\"${DISPATCH}\"}")"
    echo "heartbeat: $out"
    ;;
  progress)
    progress "${FAKE_PHASE:-custom}" "${FAKE_NOTE:-note}"
    echo "progress sent"
    ;;
  spec)
    tid="${2:-${WENYU_TASK_ID:-}}"
    out="$(call GET "/worker/tasks/$tid/spec")"
    echo "spec: $out"
    ;;
  *)
    echo "unknown FAKE_MODE=$MODE" >&2
    exit 2
    ;;
esac

exit "${FAKE_EXIT:-0}"
