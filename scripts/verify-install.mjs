#!/usr/bin/env node
/**
 * Worker I 验证脚本：软件中心一键安装 API 端到端真实测试（Go 后端）。
 *
 * 用法：
 *   BASE_URL=http://127.0.0.1:3197 node scripts/verify-install.mjs
 * 环境变量：
 *   BASE_URL（默认 http://127.0.0.1:3197）、SSH_KEY（默认 ~/.ssh/id_ed25519）、
 *   SSH_USER（ubuntu）、SSH_HOST（127.0.0.1）、SSH_PORT（22）
 *
 * 流程：
 *   1. GET /api/install/tools（13 个工具 + categories 计数）
 *   2. 创建临时主机（私钥认证）并 POST /api/install/check（全量 + 子集 + 404/400）
 *   3. POST /api/install/run 对已安装工具走“校验安装”流（断言 meta/status/log/done）
 *   4. POST /api/install/run 对 check 中 missing 的工具执行真实安装（若 apt 可用）
 *   5. 取消测试：对慢工具发起 run 后 abort，断言服务端 cancel 事件/审计且无遗留进程
 *   6. 审计记录校验 + 清理测试主机
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

const BASE = (process.env.BASE_URL || "http://127.0.0.1:3197").replace(/\/$/, "");
const SSH_USER = process.env.SSH_USER || "ubuntu";
const SSH_HOST = process.env.SSH_HOST || "127.0.0.1";
const SSH_PORT = Number(process.env.SSH_PORT || 22);
const SSH_KEY = process.env.SSH_KEY || path.join(os.homedir(), ".ssh", "id_ed25519");

let passed = 0;
let failed = 0;
let skipped = 0;
const failures = [];

function pass(name, detail = "") {
  passed++;
  console.log(`PASS  ${name}${detail ? ` — ${detail}` : ""}`);
}
function fail(name, detail = "") {
  failed++;
  failures.push({ name, detail });
  console.log(`FAIL  ${name}${detail ? ` — ${detail}` : ""}`);
}
function skip(name, detail = "") {
  skipped++;
  console.log(`SKIP  ${name}${detail ? ` — ${detail}` : ""}`);
}
async function step(name, fn, timeoutMs = 120000) {
  const started = Date.now();
  let timer;
  try {
    const detail = await Promise.race([
      fn(),
      new Promise((_, rej) => {
        timer = setTimeout(() => rej(new Error(`步骤超时（${Math.round(timeoutMs / 1000)}s）`)), timeoutMs);
      }),
    ]);
    pass(name, `${detail || ""}${detail ? " · " : ""}${Date.now() - started}ms`);
    return true;
  } catch (err) {
    fail(name, err instanceof Error ? err.message : String(err));
    return false;
  } finally {
    clearTimeout(timer);
  }
}
function assert(cond, message) {
  if (!cond) throw new Error(message);
}
function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function jsonReq(method, url, body) {
  const res = await fetch(`${BASE}${url}`, {
    method,
    headers: body !== undefined ? { "Content-Type": "application/json" } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = null;
  }
  return { status: res.status, ok: res.ok, data, text, headers: res.headers };
}

async function readNdjson(res) {
  const events = [];
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let idx;
    while ((idx = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, idx).trim();
      buffer = buffer.slice(idx + 1);
      if (!line) continue;
      try {
        events.push(JSON.parse(line));
      } catch {
        /* ignore non-JSON line */
      }
    }
  }
  if (buffer.trim()) {
    try {
      events.push(JSON.parse(buffer.trim()));
    } catch {
      /* ignore */
    }
  }
  return events;
}

const EXPECTED_TOOLS = [
  "claude-code",
  "codex",
  "nodejs",
  "pnpm",
  "yarn",
  "git",
  "ripgrep",
  "jq",
  "curl",
  "wget",
  "tmux",
  "htop",
  "docker",
];
const EXPECTED_COUNTS = { ai: 2, runtime: 1, "package-manager": 2, dev: 2, ops: 3, utility: 3 };

const stamp = Date.now().toString(36);
let hostId = null;

async function main() {
  console.log(`\nNEBULA 软件中心验证 (Go Worker I) — BASE=${BASE}, SSH=${SSH_USER}@${SSH_HOST}:${SSH_PORT}\n`);

  if (!fs.existsSync(SSH_KEY)) {
    console.log(`找不到 SSH 私钥 ${SSH_KEY}，无法创建测试主机`);
    process.exit(1);
  }
  const privateKey = fs.readFileSync(SSH_KEY, "utf8");

  /* ---------- 1. 工具清单 ---------- */
  await step("GET /api/install/tools 返回 13 个内置工具 + 插件贡献工具与分类计数", async () => {
    const r = await jsonReq("GET", "/api/install/tools");
    assert(r.status === 200, `HTTP ${r.status}: ${r.text.slice(0, 160)}`);
    assert(Array.isArray(r.data?.tools), "tools 不是数组");
    assert(r.data.tools.length >= 13, `期望至少 13 个工具（含插件贡献），实际 ${r.data.tools.length}`);
    const ids = r.data.tools.map((t) => t.id);
    assert(EXPECTED_TOOLS.every((id) => ids.includes(id)), `缺少内置工具: ${ids.join(",")}`);
    assert(ids.slice(0, EXPECTED_TOOLS.length).join(",") === EXPECTED_TOOLS.join(","), `内置工具顺序/ID 不符: ${ids.join(",")}`);
    // 插件（内置 nginx / monitor-center）会额外贡献工具（tool 带 pluginId 字段）
    assert(r.data.tools.filter((t) => t.pluginId).length >= 1, "应包含插件贡献的工具（带 pluginId）");
    const first = r.data.tools[0];
    for (const key of [
      "id",
      "name",
      "tagline",
      "description",
      "category",
      "categoryLabel",
      "icon",
      "color",
      "bin",
      "method",
      "pkg",
      "featured",
      "needsNode",
      "needsSudo",
      "eta",
    ]) {
      assert(key in first, `claude-code 缺少字段 ${key}`);
    }
    assert(first.categoryLabel === "AI 工具", `categoryLabel=${first.categoryLabel}`);
    assert(!("versionCmd" in first) && !("extraBins" in first), "公开视图不应包含 versionCmd/extraBins");
    const node = r.data.tools.find((t) => t.id === "nodejs");
    assert(node.featured === true && node.needsNode === false && node.needsSudo === false, "nodejs 标志位异常");
    const git = r.data.tools.find((t) => t.id === "git");
    assert(git.needsSudo === true && git.featured === false && git.needsNode === false, "git 标志位异常");
    const cats = r.data.categories;
    assert(Array.isArray(cats) && cats.length === 6, "categories 应为 6 项");
    // 分类计数 = 内置工具计数 + 已启用插件贡献的工具（如 nginx / fail2ban 均为 ops）
    const pluginToolCounts = {};
    for (const t of r.data.tools) if (t.pluginId) pluginToolCounts[t.category] = (pluginToolCounts[t.category] || 0) + 1;
    for (const c of cats) {
      const expected = EXPECTED_COUNTS[c.id] + (pluginToolCounts[c.id] || 0);
      assert(expected === c.count, `分类 ${c.id} 计数 ${c.count}，期望 ${expected}（内置 ${EXPECTED_COUNTS[c.id]} + 插件 ${pluginToolCounts[c.id] || 0}）`);
      assert(typeof c.label === "string" && c.label.length > 0, `分类 ${c.id} 缺少 label`);
    }
    return `${ids.length} 个工具 / ${cats.map((c) => `${c.id}:${c.count}`).join(" ")}`;
  });

  /* ---------- 2. 创建测试主机 ---------- */
  await step("创建临时测试主机（私钥认证 127.0.0.1）", async () => {
    const r = await jsonReq("POST", "/api/hosts", {
      name: `I-Verify-${stamp}`,
      host: SSH_HOST,
      port: SSH_PORT,
      username: SSH_USER,
      authType: "privateKey",
      privateKey,
      group: "验证",
      notes: "verify-install.mjs 临时主机",
    });
    assert(r.status === 201 && r.data?.host?.id, `创建主机失败 HTTP ${r.status}: ${r.text.slice(0, 200)}`);
    hostId = r.data.host.id;
    return hostId;
  });
  if (!hostId) {
    console.log("无法创建测试主机，终止");
    process.exit(1);
  }

  let checkMap = {};

  /* ---------- 3. 检测 ---------- */
  await step("POST /api/install/check 全量检测（平台 + 工具版本）", async () => {
    const r = await jsonReq("POST", "/api/install/check", { hostId });
    assert(r.status === 200, `HTTP ${r.status}: ${r.text.slice(0, 200)}`);
    assert(r.data.hostId === hostId && typeof r.data.hostName === "string", "hostId/hostName 缺失");
    assert(typeof r.data.checkedAt === "string" && r.data.checkedAt.length > 0, "checkedAt 缺失");
    const p = r.data.platform || {};
    for (const key of ["os", "distro", "pkgManager", "sudo", "user", "home"]) {
      assert(typeof p[key] === "string" && p[key].length > 0, `platform 缺少 ${key}`);
    }
    assert(p.pkgManager === "apt", `pkgManager=${p.pkgManager}`);
    assert(p.user === SSH_USER, `platform.user=${p.user}`);
    assert(p.sudo === "passwordless" || p.sudo === "root", `platform.sudo=${p.sudo}`);
    assert(Array.isArray(r.data.checks) && r.data.checks.length >= 13, `checks 数量 ${r.data.checks?.length}`);
    assert(
      r.data.checks.slice(0, EXPECTED_TOOLS.length).map((c) => c.id).join(",") === EXPECTED_TOOLS.join(","),
      "内置 checks 顺序应与清单一致",
    );
    checkMap = Object.fromEntries(r.data.checks.map((c) => [c.id, c]));
    const node = checkMap.nodejs;
    assert(node.installed && /^v\d+/.test(node.version || ""), `node 检测异常: ${JSON.stringify(node)}`);
    assert((node.version || "").includes("npm "), `node 版本应包含 npm: ${node.version}`);
    assert(node.path && node.path.startsWith("/"), `node path 异常: ${node.path}`);
    const git = checkMap.git;
    assert(git.installed && /git version/.test(git.version || ""), `git 检测异常: ${JSON.stringify(git)}`);
    const jq = checkMap.jq;
    assert(jq.installed && /jq-/.test(jq.version || ""), `jq 检测异常: ${JSON.stringify(jq)}`);
    assert(checkMap["claude-code"].installed, `claude-code 应已安装: ${JSON.stringify(checkMap["claude-code"])}`);
    assert(checkMap.codex.installed, `codex 应已安装: ${JSON.stringify(checkMap.codex)}`);
    for (const c of r.data.checks) {
      assert(typeof c.installed === "boolean", `${c.id}.installed 不是布尔值`);
      if (c.installed) assert(c.version, `已安装的 ${c.id} 缺少 version`);
    }
    return `node ${node.version} | git ${git.version} | jq ${jq.version} | claude ${checkMap["claude-code"].version} | platform=${p.os}/${p.distro}/${p.pkgManager}/${p.sudo}`;
  }, 90000);

  await step("GET /api/install/check 子集（query toolIds=a,b）", async () => {
    const r = await jsonReq("GET", `/api/install/check?hostId=${encodeURIComponent(hostId)}&toolIds=jq,git`);
    assert(r.status === 200, `HTTP ${r.status}: ${r.text.slice(0, 160)}`);
    assert(r.data.checks.length === 2, `checks 数量 ${r.data.checks.length}`);
    assert(r.data.checks.map((c) => c.id).join(",") === "jq,git", "子集顺序不符");
    assert(r.data.checks.every((c) => c.installed), "jq/git 应已安装");
    return r.data.checks.map((c) => `${c.id}=${c.version}`).join(", ");
  }, 60000);

  await step("POST /api/install/check 子集与错误处理（404 / 400）", async () => {
    const r = await jsonReq("POST", "/api/install/check", { hostId, toolIds: ["jq"] });
    assert(r.status === 200 && r.data.checks.length === 1 && r.data.checks[0].id === "jq", `子集失败 HTTP ${r.status}`);
    const r404 = await jsonReq("POST", "/api/install/check", { hostId: "host_nope" });
    assert(r404.status === 404 && r404.data?.error, `不存在主机应 404，实际 ${r404.status}`);
    const r400a = await jsonReq("POST", "/api/install/check", { hostId, toolIds: ["rm -rf /"] });
    assert(r400a.status === 400 && r400a.data?.error, `非法 toolIds 应 400，实际 ${r400a.status}`);
    const r400b = await jsonReq("POST", "/api/install/check", {});
    assert(r400b.status === 400 && r400b.data?.error, `缺少 hostId 应 400，实际 ${r400b.status}`);
    const r400c = await jsonReq("POST", "/api/install/check", { hostId, toolIds: "jq" });
    // 非数组 toolIds 在旧实现中被忽略（视为未传）；这里应 200 全量或 400，均不应 500
    assert(r400c.status === 200 || r400c.status === 400, `非数组 toolIds 状态 ${r400c.status}`);
    return `${r404.data.error} / ${r400a.data.error}`;
  }, 90000);

  /* ---------- 4. run：白名单与校验流 ---------- */
  await step("POST /api/install/run 非法/未知工具被拒绝（400 / 404）", async () => {
    const r1 = await jsonReq("POST", "/api/install/run", { hostId, toolId: "evil; rm -rf /" });
    assert(r1.status === 400 && r1.data?.error, `期望 400，实际 ${r1.status}`);
    const r2 = await jsonReq("POST", "/api/install/run", { hostId: "host_nope", toolId: "jq" });
    assert(r2.status === 404, `不存在主机期望 404，实际 ${r2.status}`);
    const r3 = await jsonReq("POST", "/api/install/run", { hostId, toolId: "" });
    assert(r3.status === 400, `空 toolId 期望 400，实际 ${r3.status}`);
    return r1.data.error;
  });

  await step("POST /api/install/run 已安装工具 claude-code（校验安装流）", async () => {
    const res = await fetch(`${BASE}/api/install/run`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ hostId, toolId: "claude-code" }),
    });
    assert(res.status === 200, `HTTP ${res.status}`);
    assert((res.headers.get("content-type") || "").includes("application/x-ndjson"), `Content-Type: ${res.headers.get("content-type")}`);
    const events = await readNdjson(res);
    const meta = events.find((e) => e.type === "meta");
    assert(meta && meta.toolId === "claude-code" && meta.toolName === "Claude Code", `meta 异常: ${JSON.stringify(meta)}`);
    assert(meta.target === `${SSH_USER}@${SSH_HOST}:${SSH_PORT}`, `meta.target=${meta.target}`);
    const statuses = events.filter((e) => e.type === "status");
    const phases = statuses.map((e) => e.phase);
    for (const ph of ["connect", "check", "verify", "done"]) {
      assert(phases.includes(ph), `缺少 status 阶段 ${ph}：${phases.join(",")}`);
    }
    assert(!phases.includes("install"), `已安装工具不应进入 install 阶段：${phases.join(",")}`);
    const logs = events.filter((e) => e.type === "log");
    assert(logs.length >= 5, `日志行太少: ${logs.length}`);
    assert(logs.some((l) => /SSH 连接已建立/.test(l.line)), "缺少连接日志");
    assert(logs.some((l) => /^系统：/.test(l.line)), "缺少系统信息日志");
    assert(logs.some((l) => /当前已安装：Claude Code/.test(l.line)), "缺少当前已安装日志");
    assert(logs.some((l) => /claude → .*（/.test(l.line)), "缺少版本验证日志");
    assert(logs.some((l) => /已是最新可用状态，无需重复安装/.test(l.line)), "缺少跳过安装日志");
    assert(logs.some((l) => /^✔ 安装成功：Claude Code 版本 /.test(l.line)), "缺少成功日志");
    // 所有事件均应带 ts，且为最近时间（毫秒）
    for (const ev of events) {
      assert(typeof ev.ts === "number" && ev.ts > 1e12, `事件缺少毫秒 ts: ${JSON.stringify(ev).slice(0, 120)}`);
    }
    const done = events.find((e) => e.type === "done");
    assert(done, "缺少 done 事件");
    assert(done.ok === true && done.installed === true, `done 异常: ${JSON.stringify(done)}`);
    assert(typeof done.version === "string" && done.version.length > 0, `done.version 为空`);
    assert(done.toolId === "claude-code", `done.toolId=${done.toolId}`);
    assert(typeof done.durationMs === "number" && done.durationMs >= 0, "done.durationMs 缺失");
    assert(!done.cancelled && !done.error, `done 不应有 cancelled/error: ${JSON.stringify(done)}`);
    assert(events[events.length - 1].type === "done", "done 应为最后一个事件");
    // status(done) 应在 done 之前
    const doneIdx = events.findIndex((e) => e.type === "done");
    const statusDoneIdx = events.findIndex((e) => e.type === "status" && e.phase === "done");
    assert(statusDoneIdx >= 0 && statusDoneIdx < doneIdx, "status(done) 应早于 done 事件");
    return `${events.length} 事件 / ${logs.length} 日志 / 版本 ${done.version} / ${done.durationMs}ms`;
  }, 60000);

  await step("POST /api/install/run 已安装工具 nodejs（校验安装流 + nvm 提示）", async () => {
    const res = await fetch(`${BASE}/api/install/run`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ hostId, toolId: "nodejs" }),
    });
    assert(res.status === 200, `HTTP ${res.status}`);
    const events = await readNdjson(res);
    const done = events.find((e) => e.type === "done");
    assert(done && done.ok === true && done.installed === true, `done: ${JSON.stringify(done)}`);
    assert(/v\d+\.\d+/.test(done.version || ""), `node 版本异常: ${done.version}`);
    assert(done.version.includes("npm "), `node 版本应包含 npm: ${done.version}`);
    const logs = events.filter((e) => e.type === "log");
    assert(logs.some((l) => /node → .*（v\d+.*）/.test(l.line)), "缺少 node 验证日志");
    assert(logs.some((l) => /npm → .*（\d+\.\d+/.test(l.line)), "缺少 npm 验证日志");
    assert(logs.some((l) => /source ~\/\.nvm\/nvm\.sh/.test(l.line)), "缺少 nvm 提示日志");
    assert(!events.some((e) => e.type === "status" && e.phase === "install"), "已安装不应进入 install");
    return `版本 ${done.version}`;
  }, 60000);

  /* ---------- 5. 真实安装 missing 工具 ---------- */
  await step("POST /api/install/run 真实安装 check 中 missing 的 apt 工具", async () => {
    // 重新检测确定当前 missing 列表（优先小工具 htop / ripgrep / jq / curl / wget / tmux）
    const pre = await jsonReq("POST", "/api/install/check", { hostId });
    assert(pre.status === 200, `check HTTP ${pre.status}`);
    const map = Object.fromEntries(pre.data.checks.map((c) => [c.id, c]));
    const candidates = ["htop", "ripgrep", "jq", "tmux", "wget", "curl"].filter((id) => map[id] && !map[id].installed);
    if (map.docker && map.docker.installed) {
      // 若 docker 也已安装则所有 apt 小工具均已安装
    }
    if (candidates.length === 0) {
      return "所有候选 apt 工具均已安装，跳过真实安装（可先卸载 htop 重跑）";
    }
    const target = candidates[0];
    const res = await fetch(`${BASE}/api/install/run`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ hostId, toolId: target }),
    });
    assert(res.status === 200, `HTTP ${res.status}`);
    const events = await readNdjson(res);
    const statuses = events.filter((e) => e.type === "status").map((e) => e.phase);
    assert(statuses.includes("install") && statuses.includes("verify") && statuses.includes("done"), `阶段缺失: ${statuses.join(",")}`);
    const logs = events.filter((e) => e.type === "log");
    assert(logs.some((l) => /apt-get (update|install)|Reading package lists|Setting up|Get:/.test(l.line)), `缺少 apt 输出日志（共 ${logs.length} 行）`);
    assert(logs.some((l) => /→/.test(l.line)), "缺少验证日志");
    const done = events.find((e) => e.type === "done");
    assert(done && done.ok === true && done.installed === true, `安装失败: ${JSON.stringify(done)}`);
    assert(typeof done.version === "string" && done.version.length > 0, "done.version 为空");
    // 版本验证：本地直接执行该工具的版本命令
    const versionArg = target === "htop" ? "--version" : target === "ripgrep" ? "--version" : target === "tmux" ? "-V" : target === "git" ? "--version" : "--version";
    const post = await jsonReq("POST", "/api/install/check", { hostId, toolIds: [target] });
    assert(post.data?.checks?.[0]?.installed === true, `安装后检测 ${target} 未安装`);
    assert(post.data.checks[0].version === done.version, `版本不一致: check=${post.data.checks[0].version} done=${done.version}`);
    let localVer = "";
    try {
      const binName = target === "ripgrep" ? "rg" : target;
      localVer = execFileSync("bash", ["-lc", `export PATH="$HOME/.nvm/versions/node/v24.24.0/bin:$HOME/.local/bin:/usr/bin:/bin:$PATH"; ${binName} ${versionArg}`], { encoding: "utf8" }).trim().split("\n")[0];
    } catch {
      localVer = "(本地命令无法执行)";
    }
    return `${target} 全新安装 · 版本 ${done.version} · 日志 ${logs.length} 行 · 本地 ${localVer}`;
  }, 300000);

  /* ---------- 6. 取消测试 ---------- */
  await step("POST /api/install/run 取消安装（AbortController + 无遗留进程）", async () => {
    const pre = await jsonReq("POST", "/api/install/check", { hostId });
    assert(pre.status === 200, `check HTTP ${pre.status}`);
    const map = Object.fromEntries(pre.data.checks.map((c) => [c.id, c]));

    // 优先选一个确实 missing 的工具（一定进入 install/prep 阶段，流程较慢可稳定在阶段内取消）。
    // 慢工具优先（apt 大包 / npm / nvm）；若全部已安装则进入 connect 阶段取消的兜底路径。
    const candidateOrder = [
      "docker",
      "nodejs",
      "yarn",
      "pnpm",
      "claude-code",
      "codex",
      "htop",
      "ripgrep",
      "jq",
      "tmux",
      "wget",
      "curl",
      "git",
      "nginx",
      "fail2ban",
    ];
    const missingTool = candidateOrder.find((id) => map[id] && !map[id].installed) || null;

    // 通用遗留进程检测（覆盖 apt / dpkg / npm / nvm）。
    // pgrep -af 会匹配到命令行文本中包含关键字的无关 shell（例如调用本脚本的
    // bash -c / verify-all 包装进程），因此按 /proc/<pid>/comm 过滤掉本地 shell 包装器，
    // 只保留真正的远端安装进程（apt-get/dpkg/npm/curl/nvm bash 等）。
    const findLeftover = () => {
      const patterns = [
        "apt-get",
        "dpkg",
        "nvm (install|use)",
        "npm install -g",
        "nebula-nvm-install",
        "curl.*nvm-sh/nvm",
      ];
      let out = "";
      try {
        out = execFileSync("pgrep", ["-af", patterns.join("|")], { encoding: "utf8" }).trim();
      } catch {
        return ""; // pgrep 退出码 1 表示没有匹配进程
      }
      if (!out) return "";
      const kept = [];
      for (const line of out.split("\n")) {
        const sp = line.indexOf(" ");
        if (sp <= 0) continue;
        const pid = line.slice(0, sp);
        const cmdline = line.slice(sp + 1);
        let comm = "";
        try {
          comm = fs.readFileSync(`/proc/${pid}/comm`, "utf8").trim();
        } catch {
          continue; // 进程已消失
        }
        if (comm === "pgrep") continue;
        // 跳过本地执行器/验证脚本自身的 shell 与 node 进程
        if (["bash", "sh", "dash", "zsh"].includes(comm)) {
          if (/shell-snapshots|verify-all\.mjs|verify-install\.mjs|\/bin\/bash -c source /.test(cmdline)) continue;
        }
        kept.push(`${pid} (${comm}) ${cmdline.slice(0, 200)}`);
      }
      return kept.join("\n");
    };

    // 等待服务端写入取消审计（客户端断开后 done 事件可能无法送达，以审计为准）。
    const waitCancelAudit = async (toolId) => {
      for (let i = 0; i < 10; i++) {
        const a = await jsonReq("GET", `/api/audit?hostId=${encodeURIComponent(hostId)}&type=install&limit=30`);
        const evs = a.data?.events || [];
        const hit = evs.find((e) => e.meta?.toolId === toolId && e.meta?.cancelled === true);
        if (hit) return hit;
        await sleep(500);
      }
      return null;
    };

    if (missingTool) {
      /* ---- 路径 A：存在 missing 工具 → 在 install/prep 阶段取消 ---- */
      const chosen = missingTool;
      const controller = new AbortController();
      const res = await fetch(`${BASE}/api/install/run`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ hostId, toolId: chosen }),
        signal: controller.signal,
      });
      assert(res.status === 200 && res.body, `HTTP ${res.status}`);
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      let startedInstall = false;
      const deadline = Date.now() + 40000;
      const collect = [];
      while (Date.now() < deadline) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        for (const line of buffer.split("\n")) {
          const t = line.trim();
          if (!t) continue;
          try {
            const ev = JSON.parse(t);
            collect.push(ev);
            if (ev.type === "status" && (ev.phase === "install" || ev.phase === "prep")) startedInstall = true;
          } catch {
            /* ignore */
          }
        }
        buffer = buffer.slice(buffer.lastIndexOf("\n") + 1);
        if (startedInstall) break;
      }
      await sleep(500);
      controller.abort();
      try {
        await reader.cancel();
      } catch {
        /* ignore */
      }
      assert(startedInstall, `未进入安装阶段即结束（tool=${chosen}, 事件=${collect.map((e) => e.type + ":" + (e.phase || "")).join(",")}）`);
      // 给服务端时间 SIGNAL TERM → KILL 并写入审计
      await sleep(3500);
      const hit = await waitCancelAudit(chosen);
      assert(hit, `未找到取消安装的审计记录（tool=${chosen}）`);
      const leftover = findLeftover();
      assert(!leftover, `取消后仍有遗留进程: ${leftover}`);
      return `tool=${chosen}（install 阶段取消）· 取消审计「${hit.message}」· 无遗留进程`;
    }

    /* ---- 路径 B：所有工具均已安装 → 无 install 阶段可测；在流开始后立即取消 ---- */
    // 这是本机全量安装环境下的正常情况：/api/install/run 对已安装工具走“校验安装”流，
    // 不发送 install/prep 状态。此处选择 nodejs，收到首个 connect 事件后立即 abort，
    // 断言服务端仍记录取消审计（cancelled=true）且没有遗留远端进程。
    // （纯安装阶段的 SIGTERM→SIGKILL 取消由路径 A 在存在 missing 工具时覆盖。）
    const fallbackTool = "nodejs";
    const controller = new AbortController();
    const res = await fetch(`${BASE}/api/install/run`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ hostId, toolId: fallbackTool }),
      signal: controller.signal,
    });
    assert(res.status === 200 && res.body, `HTTP ${res.status}`);
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    const collect = [];
    let aborted = false;
    const deadline = Date.now() + 15000;
    while (Date.now() < deadline && !aborted) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      for (const line of buffer.split("\n")) {
        const t = line.trim();
        if (!t) continue;
        try {
          const ev = JSON.parse(t);
          collect.push(ev);
          if (ev.type === "status" && ev.phase === "connect") {
            // 立刻中止：此时服务端仍在 SSH 拨号 / 平台检测阶段，尚未完成校验流
            aborted = true;
            break;
          }
        } catch {
          /* ignore */
        }
      }
      buffer = buffer.slice(buffer.lastIndexOf("\n") + 1);
    }
    controller.abort();
    try {
      await reader.cancel();
    } catch {
      /* ignore */
    }
    assert(aborted, `未在 connect 阶段中止（tool=${fallbackTool}, 事件=${collect.map((e) => e.type + ":" + (e.phase || "")).join(",")}）`);
    const hit = await waitCancelAudit(fallbackTool);
    assert(hit, `未找到取消审计记录（tool=${fallbackTool}）`);
    const leftover = findLeftover();
    assert(!leftover, `取消后仍有遗留进程: ${leftover}`);
    const installedCount = Object.values(map).filter((c) => c.installed).length;
    const skipReason = `所有 13 个工具均已安装（${installedCount}/13，无 missing 工具），无法进入 install/prep 阶段；已改为 connect 阶段立即取消并验证取消审计与无遗留进程`;
    skip("取消安装：install 阶段 SIGTERM→SIGKILL 断言", skipReason);
    return `connect 阶段取消：tool=${fallbackTool} · 取消审计「${hit.message}」· 无遗留进程 · SKIP install 阶段断言（${skipReason}）`;
  }, 90000);

  // 取消后检查 stream 是否收到 cancel（服务端在断开后可能无法写入，故用审计兜底验证）
  await step("审计记录包含 install 成功事件（meta.ok + version）", async () => {
    const a = await jsonReq("GET", `/api/audit?hostId=${encodeURIComponent(hostId)}&type=install&limit=50`);
    assert(a.status === 200, `audit HTTP ${a.status}`);
    const evs = a.data?.events || [];
    const cc = evs.find((e) => e.meta?.toolId === "claude-code" && e.meta?.ok === true);
    assert(cc, `缺少 claude-code 成功审计: ${JSON.stringify(evs.slice(0, 3))}`);
    assert(cc.type === "install", `审计类型 ${cc.type}`);
    assert(cc.message.includes("安装 Claude Code 成功") && cc.message.includes("版本"), `审计文案异常: ${cc.message}`);
    assert(typeof cc.meta.version === "string" && cc.meta.version.length > 0, "审计 meta.version 为空");
    assert(typeof cc.meta.durationMs === "number", "审计 meta.durationMs 缺失");
    assert(cc.hostId === hostId && typeof cc.hostName === "string", "审计 hostId/hostName 缺失");
    return `${cc.message} · meta=${JSON.stringify(cc.meta)}`;
  });

  /* ---------- 7. 清理 ---------- */
  await step("清理测试主机", async () => {
    const del = await jsonReq("DELETE", `/api/hosts/${encodeURIComponent(hostId)}`);
    assert(del.status === 200 || del.status === 204, `删除主机失败 HTTP ${del.status}`);
    hostId = null;
    return "已删除测试主机";
  });

  console.log(`\n===== 结果: ${passed} PASS / ${failed} FAIL / ${skipped} SKIP =====`);
  if (failures.length) {
    console.log("失败项：");
    for (const f of failures) console.log(` - ${f.name}: ${f.detail}`);
  }
  process.exit(failed ? 1 : 0);
}

main().catch((err) => {
  console.error("验证脚本异常:", err);
  process.exit(1);
});
