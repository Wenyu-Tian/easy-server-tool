#!/usr/bin/env bash
# fake-agent.sh — 模拟 claude / codex CLI 的流式输出，供 verify-wenyu-runtime.mjs 离线测试。
#
# 行为：
#   - 读取 stdin 中的 prompt（或 FAKE_AGENT_PROMPT）
#   - 向 stdout 输出 claude stream-json / codex jsonl 混合行（init / 增量文本 / tool_use / usage / result）
#   - 可选输出半行、超长行、非法 JSON、ANSI 控制符（FAKE_AGENT_NOISE=1）
#   - 默认打印环境变量 ANTHROPIC_API_KEY / CONSOLE_ENCRYPTION_KEY / WENYU_TOKEN（验证脱敏与白名单）
#   - 支持 --version 快速返回（doctor 探测）
#   - FAKE_AGENT_EXIT=<code> 控制退出码；FAKE_AGENT_SLEEP=<sec> 模拟长任务（测超时/取消）
#
# 环境变量：
#   FAKE_AGENT_KIND=claude|codex   输出协议（默认 claude）
#   FAKE_AGENT_FLAVOR=<name>       若参数含 --output-format stream-json 或 exec --json 自动判定
#   FAKE_AGENT_RESULT_TEXT=<text>  result 文本（默认 "ok"）
#   FAKE_AGENT_NOISE=1             插入半行/超长行/非法 JSON/ANSI
#   FAKE_AGENT_PRINT_ENV=1         打印敏感 env（默认 1）
#   FAKE_AGENT_SLEEP=<sec>         在 result 前 sleep（模拟长任务；不做子进程组残留测试时用）
#   FAKE_AGENT_RATE_LIMIT=1        stderr 输出 RATE_LIMITED 并以 1 退出
#   FAKE_AGENT_DELETE_FAILED=1     stderr 输出 delete_failed 并以 1 退出
set -u

ARGS="$*"
if [ "${1:-}" = "--version" ] || [ "${1:-}" = "-v" ] || [ "${1:-}" = "--help" ]; then
  case "${FAKE_AGENT_KIND:-claude}" in
    codex) echo "codex-cli 0.179.0" ;;
    *) echo "2.1.352 (Claude Code)" ;;
  esac
  exit 0
fi

KIND="${FAKE_AGENT_KIND:-claude}"
case "$ARGS" in
  *"exec --json"*|*" exec "*)
    if [ "$KIND" = "claude" ] && [ -z "${FAKE_AGENT_KIND:-}" ]; then KIND="codex"; fi
    ;;
esac

PROMPT=""
if [ "${FAKE_AGENT_PROMPT:-}" != "" ]; then
  PROMPT="$FAKE_AGENT_PROMPT"
elif [ ! -t 0 ]; then
  PROMPT="$(cat 2>/dev/null || true)"
fi

RESULT_TEXT="${FAKE_AGENT_RESULT_TEXT:-ok}"

emit_env_leak() {
  if [ "${FAKE_AGENT_PRINT_ENV:-1}" = "1" ]; then
    local key="${ANTHROPIC_API_KEY:-}"
    local enc="${CONSOLE_ENCRYPTION_KEY:-}"
    local tok="${WENYU_TOKEN:-}"
    echo "env-probe ANTHROPIC_API_KEY=[$key] CONSOLE_ENCRYPTION_KEY=[$enc] WENYU_TOKEN=[$tok]"
  fi
}

case "$KIND" in
  codex)
    echo '{"type":"thread.started","thread_id":"thr_fake_0001"}'
    echo '{"type":"turn.started"}'
    if [ "${FAKE_AGENT_SLEEP:-0}" != "0" ]; then sleep "$FAKE_AGENT_SLEEP"; fi
    if [ "${FAKE_AGENT_NOISE:-0}" = "1" ]; then
      echo '{"type":"item.completed","item":{"type":"reasoning","text":"partial'
      awk 'BEGIN{printf "{\"type\":\"item.completed\",\"item\":{\"text\":\""; for(i=0;i<6000;i++)printf "y"; print "\"}}"}'
      echo 'not-json-at-all'
      printf '\033[31mansi-colored\033[0m\n'
    fi
    emit_env_leak
    echo '{"type":"item.completed","item":{"type":"agent_message","text":"'"$RESULT_TEXT"'"}}'
    echo '{"type":"turn.completed","usage":{"input_tokens":12,"output_tokens":34}}'
    ;;
  *)
    echo '{"type":"system","subtype":"init","session_id":"11111111-2222-3333-4444-555555555555","tools":["Bash","Read"],"model":"fake-model"}'
    echo '{"type":"stream_event","event":{"type":"content_block_delta","delta":{"type":"text_delta","text":"he"}}}'
    echo '{"type":"stream_event","event":{"type":"content_block_delta","delta":{"type":"text_delta","text":"llo"}}}'
    if [ "${FAKE_AGENT_SLEEP:-0}" != "0" ]; then sleep "$FAKE_AGENT_SLEEP"; fi
    if [ "${FAKE_AGENT_NOISE:-0}" = "1" ]; then
      echo '{"type":"assistant","message":{"content":[{"type":"text","text":"half'
      awk 'BEGIN{printf "{\"type\":\"assistant\",\"message\":{\"content\":[{\"type\":\"text\",\"text\":\""; for(i=0;i<5000;i++)printf "z"; print "\"}]}}"}'
      echo '{"type":"totally-unknown","x":'
      echo 'garbage line'
      printf '\033[32mANSI\033[0m and \033]52;c;ZGF0YQ==\007 osc-52\n'
    fi
    emit_env_leak
    echo '{"type":"assistant","message":{"content":[{"type":"text","text":"'"$RESULT_TEXT"'"},{"type":"tool_use","id":"tu_1","name":"Bash","input":{"command":"echo hi"}}]}}'
    echo '{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"tu_1","content":"hi"}]}}'
    echo '{"type":"result","subtype":"success","is_error":false,"result":"'"$RESULT_TEXT"'","session_id":"11111111-2222-3333-4444-555555555555","usage":{"input_tokens":12,"output_tokens":34},"total_cost_usd":0.0012}'
    ;;
esac

if [ "${FAKE_AGENT_RATE_LIMIT:-0}" = "1" ]; then
  echo "RATE_LIMITED: try again later" >&2
  exit 1
fi
if [ "${FAKE_AGENT_DELETE_FAILED:-0}" = "1" ]; then
  echo "delete_failed: cannot remove worktree" >&2
  exit 1
fi
exit "${FAKE_AGENT_EXIT:-0}"
