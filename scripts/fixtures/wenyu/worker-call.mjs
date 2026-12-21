#!/usr/bin/env node
// worker-call.mjs — 在 wenyu-bots shell 任务内调用 worker 回调 API 的最小辅助脚本。
// 用法：node worker-call.mjs <METHOD> <path> [json_body]
// 环境：WENYU_API（如 http://127.0.0.1:3091/api/plugins/wenyu-bots/api）、WENYU_TOKEN（worker 令牌）
// 输出：响应体（失败时也打印 HTTP 状态到 stderr 并以 0 退出，便于测试脚本读取响应）
const [, , method = "GET", p = "/", body = ""] = process.argv;
const base = (process.env.WENYU_API || "").replace(/\/+$/, "");
const token = process.env.WENYU_TOKEN || "";
if (!base) {
  console.error("WENYU_API not set");
  process.exit(2);
}
try {
  const res = await fetch(base + p, {
    method: method.toUpperCase(),
    headers: {
      "X-Wenyu-Worker-Token": token,
      ...(body ? { "Content-Type": "application/json" } : {}),
    },
    body: body || undefined,
    signal: AbortSignal.timeout(45000),
  });
  const text = await res.text();
  process.stdout.write(`${res.status} ${text}\n`);
} catch (err) {
  console.error("worker-call error:", err instanceof Error ? err.message : String(err));
  process.exit(1);
}
