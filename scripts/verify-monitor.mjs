#!/usr/bin/env node
/**
 * NEBULA Console — 内置 monitor-center 插件后端端到端真实验收脚本（Go + SSH + 本地 Webhook 接收服务）。
 *
 * 覆盖：
 *   1. 插件注册：/api/plugins 含 monitor-center（builtin=true/native/默认启用）、contributions 含面板与 fail2ban 工具
 *   2. 本地 webhook 接收服务（127.0.0.1:18120）记录 payload
 *   3. 监控目标：POST /targets（测试模式允许短间隔），POST /collect-now → /hosts、/series、/overview 数据合理
 *   4. 通知渠道：创建 webhook、测试发送 nebula.test、无效 URL 400
 *   5. 告警规则：mem_percent>0 触发（webhook firing / 历史 notified ok / 冷却期内不重复通知）、
 *      host_down（错误端口主机）、process_missing、site_down（失败 URL 触发 / 正常 URL 不触发）、nginx_down（active 不触发）、
 *      /rules/{id}/test、更新阈值不再触发、删除规则
 *   6. 清理：DELETE /targets、/rules、/channels、/alerts；审计包含 plugin/error 记录
 *   7. fail2ban：GET /f2b/status 真实状态（只读）；非法参数 400；若本机 fail2ban active 仅做只读与安全 no-op 测试
 *      （不对 sshd 执行 ban）
 *
 * 用法：node scripts/verify-monitor.mjs [--skip-build]
 * 环境变量：MONITOR_VERIFY_PORT（3208）、MONITOR_WEBHOOK_PORT（18120）
 */
import { spawn } from "node:child_process";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const args = process.argv.slice(2);
const SKIP_BUILD = args.includes("--skip-build");
const PORT = Number(process.env.MONITOR_VERIFY_PORT || 3208);
const BASE = `http://127.0.0.1:${PORT}`;
const HOOK_PORT = Number(process.env.MONITOR_WEBHOOK_PORT || 18120);
const SERVER_BIN = "/tmp/nebula-monitor-verify";
const SERVER_LOG = "/tmp/nebula-monitor-verify-server.log";
const SSH_USER = process.env.SSH_USER || "ubuntu";
const SSH_HOST = "127.0.0.1";
const SSH_KEY_FILE = process.env.SSH_KEY || path.join(os.homedir(), ".ssh", "id_ed25519");

let passed = 0;
let failed = 0;
const failures = [];
let serverProc = null;
let hookServer = null;
let dataDir = null;
let hostId = "";
let badHostId = "";
let targetId = "";
const received = [];

function pass(name, detail = "") {
  passed++;
  console.log(`PASS  ${name}${detail ? ` — ${detail}` : ""}`);
}
function fail(name, detail = "") {
  failed++;
  failures.push({ name, detail });
  console.log(`FAIL  ${name}${detail ? ` — ${detail}` : ""}`);
}
async function step(name, fn, timeoutMs = 90000) {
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
function assert(cond, msg) {
  if (!cond) throw new Error(msg);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function isPortOpen(port, host = "127.0.0.1") {
  return new Promise((resolve) => {
    const s = net.connect({ port, host });
    const done = (ok) => {
      s.destroy();
      resolve(ok);
    };
    s.setTimeout(700);
    s.once("connect", () => done(true));
    s.once("timeout", () => done(false));
    s.once("error", () => done(false));
  });
}

function runCmd(cmd, cmdArgs, { timeout = 300000 } = {}) {
  return new Promise((resolve) => {
    const child = spawn(cmd, cmdArgs, { cwd: ROOT, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    let err = "";
    let settled = false;
    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        /* ignore */
      }
    }, timeout);
    child.stdout.on("data", (d) => (out += d.toString()));
    child.stderr.on("data", (d) => (err += d.toString()));
    const finish = (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code, stdout: out, stderr: err });
    };
    child.on("close", (code) => finish(code));
    child.on("error", (e) => {
      err += String(e);
      finish(-1);
    });
  });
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
  return { status: res.status, ok: res.ok, data, text };
}
const mApi = (method, p, body) => jsonReq(method, `/api/plugins/monitor-center/api${p}`, body);

async function waitForServer(timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${BASE}/api/health`, { signal: AbortSignal.timeout(2500) });
      if (res.status === 200) return true;
    } catch {
      /* retry */
    }
    await sleep(250);
  }
  return false;
}

async function startServer() {
  if (await isPortOpen(PORT)) throw new Error(`端口 ${PORT} 已被占用`);
  if (!SKIP_BUILD || !fs.existsSync(SERVER_BIN)) {
    console.log("[server] 正在构建前端与 Go 二进制…");
    const web = await runCmd("npm", ["run", "build:web"], { timeout: 300000 });
    if (web.code !== 0) throw new Error(`前端构建失败：\n${(web.stderr || web.stdout).slice(-1200)}`);
    const goBuild = await runCmd("go", ["build", "-o", SERVER_BIN, "./cmd/nebula"]);
    if (goBuild.code !== 0) throw new Error(`Go 构建失败：\n${(goBuild.stderr || goBuild.stdout).slice(-1500)}`);
  }
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "nebula-monitor-verify-data-"));
  const logFd = fs.openSync(SERVER_LOG, "w");
  console.log(`[server] 启动 ${SERVER_BIN} -port ${PORT} -data-dir ${dataDir}`);
  serverProc = spawn(SERVER_BIN, ["-port", String(PORT), "-data-dir", dataDir], {
    cwd: ROOT,
    env: { ...process.env, NEBULA_AUTH_DISABLED: "1", NEBULA_MONITOR_TEST: "1" },
    stdio: ["ignore", logFd, logFd],
    detached: true,
  });
  if (!(await waitForServer())) {
    let lg = "";
    try {
      lg = fs.readFileSync(SERVER_LOG, "utf8").slice(-1500);
    } catch {
      /* ignore */
    }
    throw new Error(`服务启动超时：${lg}`);
  }
}

async function stopServer() {
  if (!serverProc) return;
  try {
    process.kill(-serverProc.pid, "SIGTERM");
  } catch {
    try {
      serverProc.kill("SIGTERM");
    } catch {
      /* ignore */
    }
  }
  const proc = serverProc;
  serverProc = null;
  await new Promise((resolve) => {
    const t = setTimeout(() => {
      try {
        process.kill(-proc.pid, "SIGKILL");
      } catch {
        /* ignore */
      }
      resolve();
    }, 2500);
    proc.once("exit", () => {
      clearTimeout(t);
      resolve();
    });
  });
}

function startHookServer() {
  return new Promise((resolve, reject) => {
    hookServer = http.createServer((req, res) => {
      let body = "";
      req.on("data", (c) => (body += c.toString()));
      req.on("end", () => {
        let json = null;
        try {
          json = JSON.parse(body);
        } catch {
          json = null;
        }
        received.push({ method: req.method, url: req.url, headers: req.headers, body: json, raw: body, ts: Date.now() });
        if (req.url === "/fail") {
          res.writeHead(500, { "Content-Type": "text/plain" });
          res.end("hook failure");
          return;
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
      });
    });
    hookServer.once("error", reject);
    hookServer.listen(HOOK_PORT, "127.0.0.1", () => resolve());
  });
}

async function cleanup() {
  try {
    if (hostId) {
      for (const p of ["/rules", "/channels", "/targets", "/alerts"]) {
        if (p === "/alerts") {
          await mApi("DELETE", p).catch(() => {});
        }
      }
      const rules = await mApi("GET", "/rules").catch(() => null);
      for (const r of rules?.data?.rules || []) {
        await mApi("DELETE", `/rules/${r.id}`).catch(() => {});
      }
      const chs = await mApi("GET", "/channels").catch(() => null);
      for (const c of chs?.data?.channels || []) {
        await mApi("DELETE", `/channels/${c.id}`).catch(() => {});
      }
      const tgs = await mApi("GET", "/targets").catch(() => null);
      for (const t of tgs?.data?.targets || []) {
        await mApi("DELETE", `/targets/${t.hostId}`).catch(() => {});
      }
      await jsonReq("DELETE", `/api/hosts/${hostId}`).catch(() => {});
      if (badHostId) await jsonReq("DELETE", `/api/hosts/${badHostId}`).catch(() => {});
    }
  } catch {
    /* ignore */
  }
  await stopServer();
  if (hookServer) {
    await new Promise((r) => hookServer.close(() => r()));
    hookServer = null;
  }
  if (dataDir) {
    try {
      fs.rmSync(dataDir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
  console.log("[cleanup] 已清理测试目标/规则/渠道/主机、临时数据目录、webhook 服务与控制台进程");
}

async function main() {
  fs.mkdirSync(path.dirname(SERVER_BIN), { recursive: true });
  try {
    await startHookServer();
    await startServer();
  } catch (err) {
    fail("启动临时控制台服务/webhook 接收服务", err instanceof Error ? err.message : String(err));
    await cleanup();
    process.exitCode = 1;
    return;
  }
  const api = (method, p, body) => jsonReq(method, p, body);

  /* 1. 插件注册 */
  await step("内置插件 monitor-center 已注册（builtin=true、native、默认启用）", async () => {
    const r = await api("GET", "/api/plugins");
    assert(r.status === 200, `status=${r.status}`);
    const p = (r.data.plugins || []).find((x) => x.id === "monitor-center");
    assert(p, "插件列表缺少 monitor-center");
    assert(p.builtin === true && p.enabled === true && p.backendMode === "native", `plugin=${JSON.stringify(p)}`);
    return `builtin=${p.builtin} enabled=${p.enabled} backend=${p.backendMode}`;
  });
  await step("/api/plugins/contributions 含 monitor-center 面板与 fail2ban 工具", async () => {
    const r = await api("GET", "/api/plugins/contributions");
    assert(r.status === 200, `status=${r.status}`);
    const panel = (r.data.panels || []).find((x) => x.id === "monitor-center");
    assert(panel && panel.type === "native" && panel.entry === "MonitorCenterPanel", `panel=${JSON.stringify(panel)}`);
    const tool = (r.data.tools || []).find((x) => x.id === "fail2ban");
    assert(tool && tool.method === "apt" && tool.pkg === "fail2ban", `tool=${JSON.stringify(tool)}`);
    return `panel=${panel.id}/${panel.entry} tool=${tool.id}(${tool.method}/${tool.pkg})`;
  });
  await step("native API 根路由与基础错误（缺 hostId 400 / 不存在主机 404 / 非法输入 400）", async () => {
    const root = await mApi("GET", "/");
    assert(root.status === 200 && root.data.plugin === "monitor-center", `root=${root.status}`);
    const a = await mApi("GET", "/hosts");
    assert(a.status === 400, `缺 hostId 应 400，实际 ${a.status}`);
    const b = await mApi("GET", "/hosts?hostId=does-not-exist");
    assert(b.status === 404, `不存在主机应 404，实际 ${b.status} ${b.text}`);
    const c = await mApi("POST", "/targets", { hostId: "x", intervalSec: 0 });
    assert(c.status === 404, `不存在主机 404 实际 ${c.status}`);
    const d = await mApi("POST", "/channels", { name: "bad", type: "webhook", url: "ftp://x" });
    assert(d.status === 400, `无效 URL 应 400，实际 ${d.status}`);
    const e = await mApi("POST", "/channels", { name: "bad2", type: "webhook", url: "http://127.0.0.1/a b" });
    assert(e.status === 400, `含空格 URL 应 400，实际 ${e.status}`);
    return `root ok · 400=${a.data.error} · 404=${b.data.error} · badURL=${d.data.error}`;
  });

  /* 2. 创建测试主机 */
  try {
    const key = fs.readFileSync(SSH_KEY_FILE, "utf8");
    const created = await api("POST", "/api/hosts", {
      name: "监控验证测试主机",
      host: SSH_HOST,
      port: 22,
      username: SSH_USER,
      authType: "privateKey",
      privateKey: key,
      group: "测试环境",
      notes: "verify-monitor.mjs 临时主机",
    });
    assert(created.status === 201 && created.data?.host?.id, `创建主机失败：${created.status} ${created.text}`);
    hostId = created.data.host.id;
    targetId = hostId;
    const bad = await api("POST", "/api/hosts", {
      name: "监控离线测试主机",
      host: "127.0.0.1",
      port: 1,
      username: SSH_USER,
      authType: "privateKey",
      privateKey: key,
      group: "测试环境",
      notes: "verify-monitor.mjs 离线主机（SSH 端口 1 无服务）",
    });
    assert(bad.status === 201 && bad.data?.host?.id, `创建离线主机失败：${bad.status} ${bad.text}`);
    badHostId = bad.data.host.id;
    pass("创建 127.0.0.1 测试主机与离线测试主机（端口 1）", `hostId=${hostId} badHostId=${badHostId}`);
  } catch (err) {
    fail("创建测试主机", err instanceof Error ? err.message : String(err));
    await cleanup();
    process.exitCode = 1;
    return;
  }

  /* 3. 监控目标与采集 */
  await step("POST /targets 添加监控目标（intervalSec=5 测试模式允许；intervalSec=0 默认 60）", async () => {
    const r = await mApi("POST", "/targets", { hostId, intervalSec: 5, enabled: true, name: "本机" });
    assert(r.status === 200 && r.data.ok === true, `save target=${r.status} ${r.text}`);
    assert(r.data.target.intervalSec === 5 && r.data.target.enabled === true, `target=${JSON.stringify(r.data.target)}`);
    const r2 = await mApi("POST", "/targets", { hostId, intervalSec: 0, enabled: true });
    assert(r2.status === 200 && r2.data.target.intervalSec === 60, `默认间隔应为 60：${r2.text}`);
    const r3 = await mApi("POST", "/targets", { hostId, intervalSec: 5, enabled: true, name: "本机" });
    assert(r3.status === 200, "重新设置 intervalSec=5 失败");
    const list = await mApi("GET", "/targets");
    assert(list.status === 200 && list.data.targets.length === 1, `targets=${list.text}`);
    return `target interval=${r3.data.target.intervalSec}s hostName=${r3.data.hostName}`;
  });

  await step("POST /collect-now → 指标合理（cpu/mem/disk/load/uptime/processCount/topCpu 非空）", async () => {
    const r = await mApi("POST", "/collect-now", { hostId });
    assert(r.status === 200 && r.data.metrics, `collect-now=${r.status} ${r.text.slice(0, 300)}`);
    const m = r.data.metrics;
    assert(typeof m.cpuPercent === "number" && m.cpuPercent >= 0 && m.cpuPercent <= 100, `cpuPercent=${m.cpuPercent}`);
    assert(m.memTotal > 0 && m.memPercent > 0 && m.memPercent <= 100, `mem=${m.memPercent} total=${m.memTotal}`);
    assert(m.diskTotal > 0 && m.diskPercent > 0 && m.diskPercent <= 100, `disk=${m.diskPercent}`);
    assert(m.load1 >= 0 && m.load5 >= 0 && m.load15 >= 0, `load=${m.load1}/${m.load5}/${m.load15}`);
    assert(m.uptimeSec > 0, `uptime=${m.uptimeSec}`);
    assert(m.processCount > 0, `processCount=${m.processCount}`);
    assert(Array.isArray(m.topCpu) && m.topCpu.length > 0 && m.topCpu[0].comm, `topCpu=${JSON.stringify(m.topCpu)}`);
    assert(Array.isArray(m.topMem) && m.topMem.length > 0, `topMem=${JSON.stringify(m.topMem)}`);
    assert(m.diskMount === "/", `diskMount=${m.diskMount}`);
    assert(m.cpuCores >= 1 && typeof m.loadPerCore === "number", `cores=${m.cpuCores}`);
    assert(r.data.series.length >= 1, `series=${r.data.series.length}`);
    return `cpu=${m.cpuPercent}% mem=${m.memPercent}% disk=${m.diskPercent}% load=${m.load1}/${m.load5}/${m.load15} cores=${m.cpuCores} uptime=${Math.round(m.uptimeSec)}s procs=${m.processCount} top=${m.topCpu[0].comm}`;
  });

  await step("GET /hosts?hostId= 与 GET /series?range=1h 返回本次采样与趋势点", async () => {
    const h = await mApi("GET", `/hosts?hostId=${hostId}`);
    assert(h.status === 200 && h.data.metrics && !h.data.error, `hosts=${h.status} ${h.text.slice(0, 200)}`);
    const s = await mApi("GET", `/series?hostId=${hostId}&range=1h`);
    assert(s.status === 200 && Array.isArray(s.data.series) && s.data.series.length >= 1, `series=${s.text.slice(0, 200)}`);
    const pt = s.data.series[s.data.series.length - 1];
    assert(typeof pt.ts === "number" && typeof pt.cpu === "number" && typeof pt.mem === "number" && typeof pt.disk === "number" && typeof pt.load1 === "number", `point=${JSON.stringify(pt)}`);
    const bad = await mApi("GET", `/series?hostId=${hostId}&range=99h`);
    assert(bad.status === 400, `非法 range 应 400，实际 ${bad.status}`);
    return `series=${s.data.series.length} 点 · 最新 ts=${pt.ts} cpu=${pt.cpu}`;
  });

  await step("GET /overview → targets/rules/channels/alertsToday/latestPerHost 汇总更新", async () => {
    const r = await mApi("GET", "/overview");
    assert(r.status === 200, `overview=${r.status}`);
    assert(r.data.targets.length === 1 && r.data.targets[0].hostId === hostId, `targets=${JSON.stringify(r.data.targets)}`);
    assert(r.data.latestPerHost.length === 1 && r.data.latestPerHost[0].metrics.cpu >= 0, `latestPerHost=${JSON.stringify(r.data.latestPerHost)}`);
    assert(typeof r.data.rules.total === "number" && typeof r.data.rules.enabled === "number", `rules=${JSON.stringify(r.data.rules)}`);
    assert(Array.isArray(r.data.channels), "channels 应为数组");
    assert(typeof r.data.alertsToday === "number", "alertsToday 应为数字");
    return `targets=${r.data.targets.length} latest=${r.data.latestPerHost.length} rules=${r.data.rules.total} alertsToday=${r.data.alertsToday}`;
  });

  /* 4. 通知渠道 */
  let channelCountBefore = 0;
  await step("POST /channels 创建 webhook 渠道 + POST /channels/{id}/test 收到 nebula.test payload", async () => {
    channelCountBefore = received.length;
    const r = await mApi("POST", "/channels", {
      name: "test-webhook",
      type: "webhook",
      url: `http://127.0.0.1:${HOOK_PORT}/hook`,
      method: "POST",
      headers: { "X-Nebula-Test": "verify" },
      enabled: true,
    });
    assert(r.status === 201 && r.data.channel?.id, `create channel=${r.status} ${r.text}`);
    const id = r.data.channel.id;
    const t = await mApi("POST", `/channels/${id}/test`);
    assert(t.status === 200 && t.data.ok === true, `channel test=${t.status} ${t.text}`);
    const hits = received.slice(channelCountBefore);
    assert(hits.length === 1, `webhook 应收到 1 条测试请求，实际 ${hits.length}`);
    assert(hits[0].body?.event === "nebula.test", `event=${hits[0].body?.event}`);
    assert(hits[0].headers["x-nebula-test"] === "verify", `自定义 header 未发送：${hits[0].headers["x-nebula-test"]}`);
    assert(String(hits[0].headers["content-type"] || "").includes("application/json"), `Content-Type=${hits[0].headers["content-type"]}`);
    // browser channel
    const br = await mApi("POST", "/channels", { name: "浏览器站内通知", type: "browser", enabled: true });
    assert(br.status === 201, `browser channel=${br.status} ${br.text}`);
    const bt = await mApi("POST", `/channels/${br.data.channel.id}/test`);
    assert(bt.status === 200 && bt.data.ok === true, `browser test=${bt.status}`);
    return `channel=${id} event=${hits[0].body.event} test=${t.data.message}`;
  });

  /* 5. 告警规则 */
  let firingRuleId = "";
  await step("规则校验：非法指标 / 负数阈值 / 进程名注入 / site_down 缺 URL 均返回 400 中文错误", async () => {
    const bads = [
      [{ name: "x", metric: "nope", comparator: ">", threshold: 1 }, "指标"],
      [{ name: "x", metric: "cpu_percent", comparator: ">", threshold: -1 }, "负数"],
      [{ name: "x", metric: "process_missing", comparator: "down", target: { processName: "a;rm -rf /" } }, "进程名"],
      [{ name: "x", metric: "site_down", comparator: "down" }, "URL"],
      [{ name: "x", metric: "site_down", comparator: "down", target: { url: "javascript:alert(1)" } }, "http"],
      [{ name: "x", metric: "cpu_percent", comparator: ">", threshold: 150 }, "100"],
      [{ name: "", metric: "cpu_percent", comparator: ">", threshold: 10 }, "名称"],
    ];
    const msgs = [];
    for (const [body, kw] of bads) {
      const r = await mApi("POST", "/rules", body);
      assert(r.status === 400, `期望 400，实际 ${r.status} ${r.text}`);
      assert(typeof r.data?.error === "string" && r.data.error.includes(kw), `错误信息应含「${kw}」：${r.data?.error}`);
      msgs.push(r.data.error);
    }
    return msgs.map((m) => m.slice(0, 22)).join(" | ");
  });

  await step("规则 mem_percent > 0 触发：webhook 收到 firing payload、history notified ok、审计记录", async () => {
    const r = await mApi("POST", "/rules", {
      name: "mem-high-test",
      metric: "mem_percent",
      comparator: ">",
      threshold: 0,
      severity: "warning",
      cooldownSec: 5,
      enabled: true,
    });
    assert(r.status === 201 && r.data.rule?.id, `create rule=${r.status} ${r.text}`);
    firingRuleId = r.data.rule.id;
    const before = received.length;
    const c = await mApi("POST", "/collect-now", { hostId });
    assert(c.status === 200 && c.data.metrics, `collect=${c.status}`);
    await sleep(300);
    const hits = received.slice(before).filter((h) => h.body?.event === "nebula.alert");
    assert(hits.length === 1, `应收到 1 条 firing webhook，实际 ${hits.length}`);
    const p = hits[0].body;
    assert(p.status === "firing", `status=${p.status}`);
    assert(p.ruleName === "mem-high-test" && p.ruleId === firingRuleId, `ruleName=${p.ruleName} id=${p.ruleId}`);
    assert(p.metric === "mem_percent" && p.value > 0 && p.threshold === 0, `metric=${p.metric} value=${p.value} threshold=${p.threshold}`);
    assert(p.hostId === hostId && p.severity === "warning" && p.message && typeof p.ts === "number", `payload=${JSON.stringify(p)}`);
    const hist = await mApi("GET", "/alerts?limit=50");
    assert(hist.status === 200 && hist.data.history.length >= 1, `history=${hist.text.slice(0, 200)}`);
    const rec = hist.data.history.find((h) => h.ruleId === firingRuleId && h.status === "firing");
    assert(rec, "history 缺少 firing 记录");
    assert(rec.notified.length >= 2, `notified=${JSON.stringify(rec.notified)}`);
    assert(rec.notified.every((n) => n.ok === true), `notified 应全部 ok：${JSON.stringify(rec.notified)}`);
    assert(rec.message && rec.severity === "warning", `rec=${JSON.stringify(rec)}`);
    return `alert=${rec.id} value=${p.value}% notified=${rec.notified.length} 渠道(ok)`;
  });

  await step("冷却期内再次 collect-now 不重复通知（webhook 计数不变）", async () => {
    const before = received.length;
    const c = await mApi("POST", "/collect-now", { hostId });
    assert(c.status === 200, `collect=${c.status}`);
    await sleep(300);
    const hits = received.slice(before).filter((h) => h.body?.event === "nebula.alert");
    assert(hits.length === 0, `冷却期内不应重复通知，实际收到 ${hits.length}`);
    const hist = await mApi("GET", `/alerts?ruleId=${firingRuleId}`);
    assert(hist.data.history.filter((h) => h.status === "firing").length === 1, `history 应只有 1 条 firing：${hist.data.history.length}`);
    return "冷却生效：webhook 0 条新通知，history 保持 1 条";
  });

  await step("POST /rules/{id}/test 立即评估：触发（一次采样，不写 history）", async () => {
    const r = await mApi("POST", `/rules/${firingRuleId}/test`, { hostId });
    assert(r.status === 200 && r.data.ok === true, `test=${r.status} ${r.text}`);
    assert(r.data.triggered === true && r.data.metric === "mem_percent" && r.data.value > 0, `test=${JSON.stringify(r.data)}`);
    const hist = await mApi("GET", `/alerts?ruleId=${firingRuleId}`);
    assert(hist.data.history.length === 1, `test 不应写入 history：${hist.data.history.length}`);
    return `triggered=true value=${r.data.value}% message=${r.data.message}`;
  });

  await step("更新规则 threshold 为 101（改为 PATCH 101 无效 → 改用 mem_percent >= 100 或 comparator 变化）→ 不再新告警", async () => {
    // mem_percent 阈值上限为 100：用 comparator "<" 100 无法避免触发；改为更新为比较符 "<=" 且阈值 0（不触发）
    const u = await mApi("PATCH", `/rules/${firingRuleId}`, {
      name: "mem-low-test",
      metric: "mem_percent",
      comparator: "<=",
      threshold: 0,
      severity: "warning",
      cooldownSec: 1,
      enabled: true,
    });
    assert(u.status === 200 && u.data.rule.comparator === "<=", `update=${u.status} ${u.text}`);
    // 冷却已过期（cooldownSec=1），再等待 1.2s 后采集，不应新增告警
    await sleep(1200);
    const before = received.length;
    const c = await mApi("POST", "/collect-now", { hostId });
    assert(c.status === 200, `collect=${c.status}`);
    await sleep(300);
    const hits = received.slice(before).filter((h) => h.body?.event === "nebula.alert");
    assert(hits.length === 0, `阈值不满足后不应触发，实际 ${hits.length}`);
    const hist = await mApi("GET", `/alerts?ruleId=${firingRuleId}&status=firing`);
    assert(hist.data.history.length === 1, `firing history 不应增加：${hist.data.history.length}`);
    return `更新为 mem_percent <= 0 后不再触发（条件：${u.data.rule.condition}）`;
  });

  await step("host_down 规则（离线主机 127.0.0.1:1）→ collect-now 返回 error 且告警触发", async () => {
    const r = await mApi("POST", "/rules", {
      name: "bad-host-down",
      metric: "host_down",
      comparator: "down",
      severity: "critical",
      cooldownSec: 60,
      enabled: true,
      hostId: badHostId,
    });
    assert(r.status === 201, `create host_down=${r.status} ${r.text}`);
    const before = received.length;
    const c = await mApi("POST", "/collect-now", { hostId: badHostId });
    assert(c.status === 200 && c.data.error && !c.data.metrics, `离线主机 collect-now=${c.status} ${c.text.slice(0, 200)}`);
    await sleep(300);
    const hits = received.slice(before).filter((h) => h.body?.event === "nebula.alert" && h.body.metric === "host_down");
    assert(hits.length === 1 && hits[0].body.status === "firing", `host_down webhook=${JSON.stringify(hits.map((h) => h.body))}`);
    assert(hits[0].body.hostId === badHostId && hits[0].body.severity === "critical", `payload=${JSON.stringify(hits[0].body)}`);
    const hist = await mApi("GET", `/alerts?ruleId=${r.data.rule.id}`);
    assert(hist.data.history.length === 1, `host_down history=${hist.data.history.length}`);
    // 正常主机采集不应触发该 hostId 限定的规则
    await mApi("POST", "/collect-now", { hostId });
    const hist2 = await mApi("GET", `/alerts?ruleId=${r.data.rule.id}`);
    assert(hist2.data.history.length === 1, `正常主机不应触发 badHostId 规则：${hist2.data.history.length}`);
    return `error=${String(c.data.error).slice(0, 60)} · critical 告警已触发`;
  });

  await step("process_missing 规则（不存在的进程名）→ 触发；更新为已存在进程 nginx → 不触发", async () => {
    const r = await mApi("POST", "/rules", {
      name: "proc-missing-test",
      metric: "process_missing",
      comparator: "down",
      severity: "warning",
      cooldownSec: 60,
      enabled: true,
      target: { processName: "definitely-not-running-xyz" },
    });
    assert(r.status === 201, `create proc rule=${r.status} ${r.text}`);
    const before = received.length;
    const c = await mApi("POST", "/collect-now", { hostId });
    assert(c.status === 200, `collect=${c.status}`);
    await sleep(250);
    let hits = received.slice(before).filter((h) => h.body?.event === "nebula.alert" && h.body.ruleName === "proc-missing-test");
    assert(hits.length === 1 && hits[0].body.metric === "process_missing" && hits[0].body.value === 1, `proc webhook=${JSON.stringify(hits.map((h) => h.body))}`);
    // 更新为存在的进程
    const u = await mApi("PATCH", `/rules/${r.data.rule.id}`, {
      name: "proc-missing-test",
      metric: "process_missing",
      comparator: "down",
      severity: "warning",
      cooldownSec: 60,
      enabled: true,
      target: { processName: "sshd" },
    });
    assert(u.status === 200, `patch proc=${u.status} ${u.text}`);
    const t = await mApi("POST", `/rules/${r.data.rule.id}/test`, { hostId });
    assert(t.status === 200 && t.data.triggered === false, `process_missing(sshd) 应不触发：${t.text}`);
    return `缺失进程触发 value=1 · sshd 存在不触发`;
  });

  await step("site_down 规则：失败 URL http://127.0.0.1:1/ 触发；本地 webhook 端口（运行中）不触发", async () => {
    const rBad = await mApi("POST", "/rules", {
      name: "site-down-test",
      metric: "site_down",
      comparator: "down",
      severity: "warning",
      cooldownSec: 60,
      enabled: true,
      target: { url: "http://127.0.0.1:1/" },
    });
    assert(rBad.status === 201, `create site rule=${rBad.status} ${rBad.text}`);
    const rGood = await mApi("POST", "/rules", {
      name: "site-up-test",
      metric: "site_down",
      comparator: "down",
      severity: "warning",
      cooldownSec: 60,
      enabled: true,
      target: { url: `http://127.0.0.1:${HOOK_PORT}/hook` },
    });
    assert(rGood.status === 201, `create site good rule=${rGood.status} ${rGood.text}`);
    const tBad = await mApi("POST", `/rules/${rBad.data.rule.id}/test`, { hostId });
    assert(tBad.status === 200 && tBad.data.triggered === true, `site bad test=${tBad.text}`);
    const tGood = await mApi("POST", `/rules/${rGood.data.rule.id}/test`, { hostId });
    assert(tGood.status === 200 && tGood.data.triggered === false, `site good test=${tGood.text}`);
    const before = received.length;
    const c = await mApi("POST", "/collect-now", { hostId });
    assert(c.status === 200, `collect=${c.status}`);
    await sleep(250);
    const hits = received.slice(before).filter((h) => h.body?.event === "nebula.alert" && h.body.metric === "site_down");
    assert(hits.length === 1 && hits[0].body.ruleName === "site-down-test", `site_down webhook=${JSON.stringify(hits.map((h) => h.body))}`);
    return `site_down 失败 URL 触发 · 本地服务 ${HOOK_PORT} 不触发`;
  });

  await step("nginx_down 规则：本机 nginx active → 测试与采集均不触发", async () => {
    const r = await mApi("POST", "/rules", {
      name: "nginx-down-test",
      metric: "nginx_down",
      comparator: "down",
      severity: "critical",
      cooldownSec: 60,
      enabled: true,
    });
    assert(r.status === 201, `create nginx rule=${r.status} ${r.text}`);
    const t = await mApi("POST", `/rules/${r.data.rule.id}/test`, { hostId });
    assert(t.status === 200 && t.data.triggered === false, `nginx_down 应不触发（nginx active）：${t.text}`);
    const before = received.length;
    await mApi("POST", "/collect-now", { hostId });
    await sleep(250);
    const hits = received.slice(before).filter((h) => h.body?.event === "nebula.alert" && h.body.metric === "nginx_down");
    assert(hits.length === 0, `nginx active 不应触发：${hits.length}`);
    // 设为 != 比较符可反向验证采集值 0
    const u = await mApi("PATCH", `/rules/${r.data.rule.id}`, {
      name: "nginx-down-test",
      metric: "nginx_down",
      comparator: "!=",
      severity: "info",
      cooldownSec: 60,
      enabled: false,
    });
    assert(u.status === 200, `patch nginx rule=${u.status}`);
    return `nginx active → nginx_down 不触发`;
  });

  await step("DELETE /rules/{id} 删除规则 → /rules 列表减少；删除不存在 404", async () => {
    const list = await mApi("GET", "/rules");
    const before = list.data.rules.length;
    assert(before >= 5, `规则数=${before}`);
    const del = await mApi("DELETE", `/rules/${firingRuleId}`);
    assert(del.status === 200 && del.data.ok === true, `delete=${del.status} ${del.text}`);
    const list2 = await mApi("GET", "/rules");
    assert(list2.data.rules.length === before - 1, `删除后规则数=${list2.data.rules.length}`);
    const again = await mApi("DELETE", `/rules/${firingRuleId}`);
    assert(again.status === 404, `再次删除应 404，实际 ${again.status}`);
    return `${before} → ${list2.data.rules.length}`;
  });

  await step("告警历史筛选（severity / ruleId / since / limit）与 DELETE /alerts 清空", async () => {
    const all = await mApi("GET", "/alerts?limit=100");
    assert(all.status === 200 && all.data.history.length >= 4, `history=${all.data.history.length}`);
    const crit = await mApi("GET", "/alerts?severity=critical");
    assert(crit.data.history.length >= 1 && crit.data.history.every((h) => h.severity === "critical"), `critical=${crit.data.history.length}`);
    const future = await mApi("GET", `/alerts?since=${Math.floor(Date.now() / 1000) + 3600}`);
    assert(future.data.history.length === 0, `since 过滤=${future.data.history.length}`);
    const lim = await mApi("GET", "/alerts?limit=2");
    assert(lim.data.history.length === 2, `limit=2 实际 ${lim.data.history.length}`);
    assert(Array.isArray(all.data.latest) && all.data.latest.length <= 20, `latest=${all.data.latest?.length}`);
    const total = all.data.history.length;
    const clr = await mApi("DELETE", "/alerts");
    assert(clr.status === 200 && clr.data.cleared === total, `clear=${clr.status} ${clr.text}`);
    const after = await mApi("GET", "/alerts");
    assert(after.data.history.length === 0, `清空后 history=${after.data.history.length}`);
    return `清除 ${total} 条告警历史`;
  });

  await step("GET /f2b/status 返回真实 fail2ban 状态（只读，不修改系统 sshd jail）", async () => {
    const r = await mApi("GET", `/f2b/status?hostId=${hostId}`);
    assert(r.status === 200, `f2b status=${r.status} ${r.text.slice(0, 300)}`);
    const d = r.data;
    assert(typeof d.installed === "boolean" && typeof d.active === "boolean", `flags=${JSON.stringify(d)}`);
    assert(Array.isArray(d.jails), "jails 应为数组");
    assert(typeof d.bannedTotal === "number", "bannedTotal 应为数字");
    if (!d.installed) return `installed=false error=${d.error}`;
    if (!d.active) return `installed=true active=false state=${d.state} error=${d.error}`;
    assert(d.jails.length >= 1, `active 但无 jail：${JSON.stringify(d)}`);
    const j = d.jails[0];
    assert(typeof j.name === "string" && typeof j.currentlyBanned === "number" && typeof j.totalBanned === "number", `jail=${JSON.stringify(j)}`);
    const detail = await mApi("GET", `/f2b/jail?hostId=${hostId}&jail=${encodeURIComponent(j.name)}`);
    assert(detail.status === 200 && detail.data.jail === j.name, `jail detail=${detail.status} ${detail.text.slice(0, 200)}`);
    const cfg = await mApi("GET", `/f2b/config?hostId=${hostId}`);
    assert(cfg.status === 200 && typeof cfg.data.path === "string", `f2b config=${cfg.status}`);
    return `installed=true version=${d.version} active=${d.active} jails=${d.jails.map((x) => `${x.name}(banned=${x.currentlyBanned},bantime=${x.bantime})`).join(",")} bannedTotal=${d.bannedTotal}`;
  });

  await step("fail2ban 参数校验：非法 IP/jail/系统 jail ban 均 400；只读无副作用", async () => {
    const bads = [
      [{ hostId, action: "ban", jail: "sshd", ip: "192.0.2.123" }, "系统 jail"],
      [{ hostId, action: "ban", jail: "test", ip: "127.0.0.1" }, "回环"],
      [{ hostId, action: "ban", jail: "test", ip: "not-an-ip" }, "IP"],
      [{ hostId, action: "ban", jail: "bad jail", ip: "192.0.2.5" }, "jail"],
      [{ hostId, action: "unban", jail: "sshd", ip: "1.2.3.4;id" }, "IP"],
      [{ hostId, action: "delete-everything" }, "不支持"],
      [{ hostId, action: "reload; rm -rf /" }, "不支持"],
    ];
    const msgs = [];
    for (const [body, kw] of bads) {
      const r = await mApi("POST", "/f2b/action", body);
      assert(r.status === 400, `期望 400，实际 ${r.status} ${r.text}`);
      assert(r.data?.error?.includes(kw), `错误应含「${kw}」：${r.data?.error}`);
      msgs.push(r.data.error.slice(0, 28));
    }
    return msgs.join(" | ");
  });

  await step("审计记录包含监控规则/渠道/告警触发（type=plugin/error）", async () => {
    const r = await api("GET", "/api/audit?limit=300");
    assert(r.status === 200, `audit=${r.status}`);
    const events = r.data.events || r.data.items || r.data.audit || [];
    const mon = events.filter((e) => String(e.message || "").includes("监控:") || String(e.message || "").includes("告警触发") || String(e.message || "").includes("告警恢复"));
    assert(mon.length >= 5, `监控审计记录过少（${mon.length}）：${mon.map((e) => e.message).join(" | ")}`);
    const types = new Set(mon.map((e) => e.type));
    assert(types.has("plugin"), `审计 type 应含 plugin：${[...types].join(",")}`);
    for (const kw of ["创建告警规则", "创建通知渠道", "添加监控目标", "告警触发", "删除告警规则", "清空告警历史"]) {
      assert(mon.some((e) => String(e.message).includes(kw)), `审计缺少「${kw}」记录`);
    }
    const trig = mon.find((e) => String(e.message).includes("告警触发"));
    assert(trig?.meta?.plugin === "monitor-center", `审计 meta.plugin=${JSON.stringify(trig?.meta)}`);
    return `${mon.length} 条监控审计（type=${[...types].join("/")}）`;
  });

  await cleanup();

  console.log("\n================ monitor-center 验证汇总 ================");
  console.log(`PASS: ${passed}  FAIL: ${failed}`);
  if (failures.length) {
    for (const f of failures) console.log(`  ✗ ${f.name} — ${f.detail}`);
  }
  process.exitCode = failed === 0 ? 0 : 1;
}

main().catch(async (err) => {
  console.error("未捕获错误：", err);
  fail("未捕获错误", err instanceof Error ? err.message : String(err));
  await cleanup();
  console.log(`PASS: ${passed}  FAIL: ${failed}`);
  process.exitCode = 1;
});
