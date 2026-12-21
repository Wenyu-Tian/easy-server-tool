#!/usr/bin/env node
/**
 * NEBULA Console（Go 后端）— 终端 WebSocket 网关端到端验证脚本。
 *
 * 用法：
 *   node scripts/verify-terminal.mjs                      # 自动构建并启动临时 Go 服务（PORT=3199，DATA_DIR=/tmp/nebula-t-data）
 *   node scripts/verify-terminal.mjs --no-start --base-url http://127.0.0.1:3199
 *   node scripts/verify-terminal.mjs --keep               # 测试完保留临时目录
 *
 * 覆盖：
 *   1. 创建 127.0.0.1 私钥主机（~/.ssh/id_ed25519）
 *   2. 连接 /ws/terminal → ready/status/data，输入 echo hello 验证回显
 *   3. 等待若干秒触发多次 shell 心跳与 WS Ping；断言 heartbeat 帧 ≥2、输出无 NUL
 *   4. 空闲后输入 echo after-idle 仍可用
 *   5. JSON ping/pong（回显 ts=123）
 *   6. resize 后 stty size 输出 "30 100"
 *   7. disconnect → exit 帧、/api/sessions 记录（closed、hasLog、日志含 hello）、审计 connect/disconnect
 *   8. 缺 hostId → 关闭码 4400；不存在 hostId → 4404；错误凭证 → error 帧中文提示
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

// 优先使用 ws 包（可观测协议层 ping 控制帧）；未安装时退回 Node 22+ 内置 WebSocket。
let WSImpl = globalThis.WebSocket;
let HAS_WS_PKG = false;
try {
  const mod = await import("ws");
  WSImpl = mod.default || mod.WebSocket;
  HAS_WS_PKG = true;
} catch {
  /* ws 未安装：使用内置 WebSocket */
}
const WebSocket = WSImpl;
const WS_OPEN = HAS_WS_PKG ? WebSocket.OPEN : 1;

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");

const args = process.argv.slice(2);
const flag = (name) => args.includes(name);
const opt = (name, def) => {
  const i = args.indexOf(name);
  if (i >= 0 && i + 1 < args.length) return args[i + 1];
  const eq = args.find((a) => a.startsWith(`${name}=`));
  return eq ? eq.slice(name.length + 1) : def;
};

const NO_START = flag("--no-start");
const KEEP = flag("--keep");
const PORT = Number(opt("--port", "3199"));
const BASE = opt("--base-url", `http://127.0.0.1:${PORT}`);
const WS_URL = BASE.replace(/^http/, "ws") + "/ws/terminal";
const DATA_DIR = opt("--data-dir", `/tmp/nebula-t-data`);
const BIN = opt("--bin", "/tmp/nebula-t");

const results = [];
function record(name, ok, detail = "") {
  results.push({ name, ok, detail });
  console.log(`${ok ? "✅ PASS" : "❌ FAIL"}  ${name}${detail ? ` — ${detail}` : ""}`);
}
function assert(name, cond, detail = "") {
  record(name, !!cond, detail);
  if (!cond) throw new Error(`断言失败: ${name}${detail ? ` — ${detail}` : ""}`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function api(pathname, init = {}) {
  const res = await fetch(BASE + pathname, {
    ...init,
    headers: { "Content-Type": "application/json", ...(init.headers || {}) },
  });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    /* ignore */
  }
  return { status: res.status, json, text };
}

function startServer() {
  try {
    fs.rmSync(DATA_DIR, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
  const build = spawn("go", ["build", "-o", BIN, "./cmd/nebula"], { cwd: ROOT, stdio: "inherit" });
  const buildDone = new Promise((resolve, reject) => {
    build.on("exit", (code) => (code === 0 ? resolve() : reject(new Error(`go build 失败 (exit ${code})`))));
  });
  return buildDone.then(() => {
    const child = spawn(BIN, [], {
      cwd: ROOT,
      env: {
        ...process.env,
        DATA_DIR,
        PORT: String(PORT),
        HOST: "127.0.0.1",
        NEBULA_AUTH_DISABLED: "1",
        SSH_KEEPALIVE_INTERVAL_MS: "2000",
        SSH_KEEPALIVE_COUNT_MAX: "3",
        SHELL_HEARTBEAT_INTERVAL_MS: "1500",
        WS_PING_INTERVAL_MS: "1000",
        WS_PONG_TIMEOUT_MS: "15000",
        SESSION_IDLE_TIMEOUT_MS: "300000",
        SESSION_RECORDING: "true",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let log = "";
    child.stdout.on("data", (d) => (log += d.toString()));
    child.stderr.on("data", (d) => (log += d.toString()));
    return { child, log: () => log };
  });
}

async function waitHealth(timeoutMs = 15000) {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    try {
      const r = await fetch(BASE + "/api/health");
      if (r.ok) return await r.json();
    } catch {
      /* retry */
    }
    await sleep(200);
  }
  throw new Error("服务未在限定时间内就绪");
}

/** 打开一个 WS 连接并收集所有帧/关闭信息。 */
function openWS(query) {
  const ws = new WebSocket(`${WS_URL}${query}`);
  ws.binaryType = "arraybuffer";
  const frames = [];
  const rawText = [];
  const pings = [];
  let closeInfo = null;
  let opened = false;
  const closeListeners = [];
  const onOpen = (ev) => {
    opened = true;
    if (ev && typeof ev === "object" && !ev.type) opened = true;
  };
  const onMessage = (ev) => {
    if (ev === undefined) return;
    // ws 包回调签名: (data, isBinary)；内置 WebSocket 为 MessageEvent
    let data, isBinary = false;
    if (ev && typeof ev === "object" && "data" in ev && typeof ev.type === "string") {
      data = ev.data;
      if (data instanceof ArrayBuffer) isBinary = true;
      else if (typeof data !== "string") {
        try {
          data = Buffer.from(data).toString("utf8");
        } catch {
          data = String(data);
        }
      }
    } else {
      data = ev;
      if (typeof data !== "string") {
        try {
          data = Buffer.from(data).toString("utf8");
        } catch {
          data = String(data);
        }
      }
    }
    if (isBinary) return;
    const text = data.toString("utf8");
    rawText.push(text);
    try {
      frames.push(JSON.parse(text));
    } catch {
      /* ignore */
    }
  };
  const onClose = (ev) => {
    closeInfo = { code: ev.code, reason: (ev.reason || "").toString() };
    for (const fn of closeListeners.splice(0)) fn(closeInfo);
  };
  const onError = () => {
    /* close handler records it */
  };
  if (HAS_WS_PKG) {
    ws.on("open", onOpen);
    ws.on("message", (data, isBinary) => {
      if (isBinary || Buffer.isBuffer(data) || data instanceof ArrayBuffer) {
        // 文字帧仍按 UTF-8 解析协议 JSON
      }
      onMessage(data);
    });
    ws.on("ping", (d) => pings.push(d.toString()));
    ws.on("close", onClose);
    ws.on("error", onError);
  } else {
    ws.addEventListener("open", onOpen);
    ws.addEventListener("message", (ev) => onMessage(ev));
    ws.addEventListener("close", (ev) => onClose(ev));
    ws.addEventListener("error", onError);
  }
  return {
    ws,
    frames,
    rawText,
    pings,
    get closeInfo() {
      return closeInfo;
    },
    get opened() {
      return opened;
    },
    waitFor(pred, timeoutMs = 10000, label = "") {
      return new Promise((resolve, reject) => {
        const start = Date.now();
        const tick = () => {
          const hit = frames.find(pred);
          if (hit) return resolve(hit);
          if (closeInfo && !frames.some(pred) && Date.now() - start > 500) {
            return reject(new Error(`等待帧超时(${label})，连接已关闭 code=${closeInfo.code}`));
          }
          if (Date.now() - start > timeoutMs) {
            return reject(new Error(`等待帧超时(${label})，已收帧: ${frames.map((f) => f.type).join(",")}`));
          }
          setTimeout(tick, 40);
        };
        tick();
      });
    },
    waitClose(timeoutMs = 10000) {
      return new Promise((resolve, reject) => {
        if (closeInfo) return resolve(closeInfo);
        const t = setTimeout(() => reject(new Error("等待关闭超时")), timeoutMs);
        closeListeners.push((info) => {
          clearTimeout(t);
          resolve(info);
        });
      });
    },
    send(obj) {
      ws.send(JSON.stringify(obj));
    },
    dataText() {
      return frames
        .filter((f) => f.type === "data")
        .map((f) => f.data)
        .join("");
    },
    close() {
      try {
        ws.close();
      } catch {
        /* ignore */
      }
    },
  };
}

async function waitForOutput(conn, substr, timeoutMs = 8000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (conn.dataText().includes(substr)) return true;
    await sleep(60);
  }
  return false;
}

let serverLogRef = "";

async function main() {
  let server = null;
  let hostId = null;
  let badHostId = null;
  try {
    if (!NO_START) {
      server = await startServer();
      await waitHealth();
      record("启动 Go 服务", true, BIN);
    } else {
      await waitHealth();
    }

    // ---- 0. 创建主机 ----
    const key = fs.readFileSync(path.join(os.homedir(), ".ssh", "id_ed25519"), "utf8");
    const created = await api("/api/hosts", {
      method: "POST",
      body: JSON.stringify({
        name: "local-ssh-test",
        host: "127.0.0.1",
        port: 22,
        username: "ubuntu",
        authType: "privateKey",
        privateKey: key,
      }),
    });
    hostId = created.json?.host?.id;
    assert("创建 127.0.0.1 测试主机", created.status === 201 && !!hostId, `status=${created.status} id=${hostId}`);

    // 错误凭证主机
    const bad = await api("/api/hosts", {
      method: "POST",
      body: JSON.stringify({
        name: "local-bad-cred",
        host: "127.0.0.1",
        port: 22,
        username: "ubuntu",
        authType: "password",
        password: "definitely-wrong-password",
      }),
    });
    badHostId = bad.json?.host?.id;
    assert("创建错误凭证主机", bad.status === 201 && !!badHostId, `id=${badHostId}`);

    // ---- 1. 参数/主机错误处理 ----
    {
      const c = openWS("");
      const info = await c.waitClose(8000);
      assert("缺 hostId → WS 关闭码 4400", info.code === 4400, `code=${info.code} reason=${info.reason}`);
    }
    {
      const c = openWS("?hostId=host_does_not_exist");
      const errFrame = await c.waitFor((f) => f.type === "error", 8000, "404 error frame").catch(() => null);
      const info = await c.waitClose(8000);
      assert("不存在 hostId → WS 关闭码 4404", info.code === 4404, `code=${info.code} reason=${info.reason}`);
      assert("不存在 hostId → 收到 error 帧", !!errFrame && !!errFrame.message, errFrame?.message || "");
    }
    {
      const c = openWS(`?hostId=${badHostId}`);
      const errFrame = await c.waitFor((f) => f.type === "error", 15000, "auth error frame").catch(() => null);
      const statusFrame = await c.waitFor((f) => f.type === "status" && f.status === "error", 5000, "error status").catch(() => null);
      const info = await c.waitClose(8000);
      const zh = /[\u4e00-\u9fff]/.test(errFrame?.message || "");
      assert("错误凭证 → error 帧含中文提示", !!errFrame && zh, errFrame?.message || "(无)");
      assert("错误凭证 → status=error 帧", !!statusFrame, statusFrame?.message || "");
      assert("错误凭证 → 连接被关闭", !!info, `code=${info?.code}`);
      const sessionsAfterBad = await api("/api/sessions?limit=20");
      const badSess = sessionsAfterBad.json?.sessions?.find((s) => s.hostId === badHostId);
      assert("错误凭证 → 会话记录 status=error", !!badSess && badSess.status === "error", badSess ? `status=${badSess.status} reason=${badSess.closeReason}` : "无记录");
    }

    // ---- 2. 正常终端会话 ----
    const conn = openWS(`?hostId=${hostId}&cols=120&rows=32`);
    const ready = await conn.waitFor((f) => f.type === "ready", 15000, "ready");
    assert("收到 ready 帧", !!ready.sessionId?.startsWith("sess_") && !!ready.startedAt && ready.host?.id === hostId, `sessionId=${ready.sessionId}`);
    assert(
      "ready.heartbeat 参数正确",
      ready.heartbeat?.sshKeepaliveMs === 2000 && ready.heartbeat?.shellIntervalMs === 1500 && ready.heartbeat?.wsPingMs === 1000,
      JSON.stringify(ready.heartbeat)
    );
    const statusConnecting = conn.frames.find((f) => f.type === "status" && f.status === "connecting");
    const statusConnected = await conn.waitFor((f) => f.type === "status" && f.status === "connected", 5000, "status connected");
    assert("收到 status connecting → connected", !!statusConnecting && !!statusConnected, "");
    const sessionId = ready.sessionId;

    await sleep(400);
    conn.send({ type: "input", data: "echo hello-$((40+2))\n" });
    // 远端回显会先出现输入文本 "echo hello-$((40+2))"，必须等到命令真正执行后的输出 "hello-42"。
    const gotHello = await waitForOutput(conn, "hello-42", 8000);
    assert("输入 echo hello 输出含 hello-42", gotHello, JSON.stringify(conn.dataText().slice(-160)));

    // ---- 3. 心跳保活（shell NUL + WS ping） ----
    await sleep(400);
    const hbBefore = conn.frames.filter((f) => f.type === "heartbeat").length;
    const pingsBefore = conn.pings.length;
    const dataIdxBefore = conn.frames.filter((f) => f.type === "data").length;
    await sleep(4800);
    const heartbeats = conn.frames.filter((f) => f.type === "heartbeat");
    assert("等待 ~4.8s 后收到 ≥2 次 shell heartbeat 帧", heartbeats.length - hbBefore >= 2, `count=${heartbeats.length} last=${JSON.stringify(heartbeats.at(-1))}`);
    assert(
      "heartbeat 帧字段完整且计数递增",
      heartbeats.every((h) => typeof h.ts === "number" && typeof h.count === "number" && h.intervalMs === 1500) &&
        heartbeats.length >= 2 &&
        heartbeats[heartbeats.length - 1].count > heartbeats[0].count,
      `counts=${heartbeats.map((h) => h.count).join(",")}`
    );
    if (HAS_WS_PKG) {
      assert("WS Ping 控制帧已发送", conn.pings.length > pingsBefore, `pings=${conn.pings.length}`);
    } else {
      record("WS Ping 控制帧已发送（跳过：内置 WebSocket 不可观测协议层 ping；连接存活说明 pong 已被回应）", true, `readyState=${conn.ws.readyState}`);
    }
    const allData = conn.frames.filter((f) => f.type === "data").map((f) => f.data);
    const dataWithNul = allData.filter((d) => d.includes("\x00"));
    assert("data 帧不含 NUL 字节", dataWithNul.length === 0, `含 NUL 的帧数=${dataWithNul.length}`);
    // 心跳窗口内（快照之后）不应出现任何新增的可见输出。
    const idleData = conn.frames
      .filter((f) => f.type === "data")
      .slice(dataIdxBefore)
      .map((f) => f.data)
      .join("");
    const stripTerm = (t) =>
      t
        .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "") // OSC (含 BEL 结尾的标题序列)
        .replace(/\x1b[[\]()#;?]*(?:[0-9]{1,4}(?:;[0-9]{0,4})*)?[0-9A-ORZcf-nqry=><]/g, "") // CSI / 其他 ESC 序列
        .replace(/[\r\n]/g, "");
    const idleVisible = stripTerm(idleData);
    assert(
      "心跳期间无多余可见字符/乱码输出",
      idleVisible.length === 0 && !idleData.includes("\x00") && !idleData.includes("\uFFFD"),
      `idleData=${JSON.stringify(idleData.slice(0, 120))}`
    );
    assert("连接仍处于打开状态", conn.ws.readyState === WS_OPEN, `readyState=${conn.ws.readyState}`);

    // ---- 4. 空闲后仍可输入 ----
    conn.send({ type: "input", data: "echo after-idle\n" });
    const gotAfter = await waitForOutput(conn, "after-idle", 8000);
    assert("空闲后输入 echo after-idle 输出正常", gotAfter, "");

    // ---- 5. JSON ping/pong ----
    conn.send({ type: "ping", ts: 123 });
    const pong = await conn.waitFor((f) => f.type === "pong", 5000, "pong");
    assert("JSON ping → pong 回显 ts=123 且含 serverTs", pong.ts === 123 && typeof pong.serverTs === "number", JSON.stringify(pong));

    // ---- 6. resize ----
    conn.send({ type: "resize", cols: 100, rows: 30 });
    await sleep(200);
    conn.send({ type: "input", data: "stty size\n" });
    const gotSize = await waitForOutput(conn, "30 100", 8000);
    assert("resize 100x30 后 stty size 输出 30 100", gotSize, JSON.stringify(conn.dataText().slice(-120)));

    // ---- 7. 主动 disconnect ----
    conn.send({ type: "disconnect" });
    const exitFrame = await conn.waitFor((f) => f.type === "exit", 8000, "exit").catch(() => null);
    const closeInfo = await conn.waitClose(8000);
    assert("disconnect → 收到 exit 帧", !!exitFrame, JSON.stringify(exitFrame));
    assert("disconnect → WS 正常关闭", closeInfo.code === 1000 || closeInfo.code === 1001, `code=${closeInfo.code} reason=${closeInfo.reason}`);

    // 持久化是同步完成的，稍等一小会儿以便审计/日志落库。
    await sleep(300);
    const sessions = await api("/api/sessions?limit=50");
    const sess = sessions.json?.sessions?.find((s) => s.id === sessionId);
    assert("GET /api/sessions 含该会话记录", !!sess, sess ? JSON.stringify(sess) : "无记录");
    assert("会话 status=closed 且 closeReason 合理", sess.status === "closed" && !!sess.closeReason, `status=${sess.status} reason=${sess.closeReason}`);
    assert("会话 hasLog=true 且字节统计 > 0", sess.hasLog === true && sess.bytesIn > 0 && sess.bytesOut > 0, `bytesIn=${sess.bytesIn} bytesOut=${sess.bytesOut}`);
    assert("会话 endedAt 已写入", !!sess.endedAt, sess.endedAt || "");
    assert("活动会话列表已清空", (sessions.json?.active || []).length === 0, `active=${(sessions.json?.active || []).length}`);

    const logRes = await api(`/api/sessions/${sessionId}/log`);
    const logOut = logRes.json?.output || "";
    assert("会话日志包含 hello 与 after-idle", logOut.includes("hello") && logOut.includes("after-idle"), `logLen=${logOut.length}`);
    const logHasNul = logOut.includes("\x00");
    assert("会话日志不含心跳 NUL 字节", !logHasNul, "");
    assert("会话日志包含 resize 后 stty 输出", logOut.includes("30 100"), "");

    const audit = await api("/api/audit?limit=100");
    const events = audit.json?.events || [];
    const connectEv = events.find((e) => (e.type === "connect") && e.meta?.sessionId === sessionId);
    const disconnectEv = events.find((e) => (e.type === "disconnect") && e.meta?.sessionId === sessionId);
    assert("审计含 connect 事件", !!connectEv, connectEv?.message || "");
    assert("审计含 disconnect 事件（含时长/字节）", !!disconnectEv && typeof disconnectEv.meta?.durationSec === "number" && disconnectEv.meta?.bytesIn > 0, disconnectEv?.message || "");
    const errEv = events.find((e) => e.type === "error" && e.hostId === badHostId);
    assert("审计含错误凭证的 error 事件", !!errEv, errEv?.message || "");

    // ---- 8. 多标签独立会话（并发两个 WS） ----
    const c1 = openWS(`?hostId=${hostId}&cols=80&rows=24`);
    const c2 = openWS(`?hostId=${hostId}&cols=90&rows=28`);
    const [r1, r2] = await Promise.all([
      c1.waitFor((f) => f.type === "ready", 15000, "ready1"),
      c2.waitFor((f) => f.type === "ready", 15000, "ready2"),
    ]);
    assert("两个并发会话 sessionId 不同", r1.sessionId !== r2.sessionId, `${r1.sessionId} vs ${r2.sessionId}`);
    await sleep(300);
    c1.send({ type: "input", data: "echo tag-one\n" });
    c2.send({ type: "input", data: "echo tag-two\n" });
    const [o1, o2] = await Promise.all([waitForOutput(c1, "tag-one", 8000), waitForOutput(c2, "tag-two", 8000)]);
    assert("多标签输出互不干扰", o1 && o2 && !c1.dataText().includes("tag-two") && !c2.dataText().includes("tag-one"), "");
    // 管理员终止其中一个
    await sleep(100);
    const del = await api(`/api/sessions/${r1.sessionId}`, { method: "DELETE" });
    assert("DELETE /api/sessions/{id} 可终止活动会话", del.status === 200, `status=${del.status}`);
    const exit1 = await c1.waitFor((f) => f.type === "exit", 8000, "exit1").catch(() => null);
    assert("被终止会话收到 exit 帧", !!exit1, exit1?.reason || "");
    c2.send({ type: "input", data: "echo still-alive\n" });
    const alive = await waitForOutput(c2, "still-alive", 8000);
    assert("另一标签会话不受影响", alive, "");
    c2.send({ type: "disconnect" });
    await c2.waitClose(5000);

    const active = await api("/api/dashboard/overview");
    assert("dashboard overview 可访问且 sessions.activeList 为数组", active.status === 200 && Array.isArray(active.json?.sessions?.activeList), `status=${active.status}`);
  } finally {
    if (server) {
      try {
        server.child.kill("SIGTERM");
      } catch {
        /* ignore */
      }
      await sleep(300);
      try {
        server.child.kill("SIGKILL");
      } catch {
        /* ignore */
      }
      serverLogRef = server.log();
      if (flag("--verbose")) console.log("---- server log ----\n" + serverLogRef);
    }
    if (server && !KEEP) {
      try {
        fs.rmSync(DATA_DIR, { recursive: true, force: true });
      } catch {
        /* ignore */
      }
    }
  }
}

main()
  .then(() => {
    const failed = results.filter((r) => !r.ok);
    console.log(`\n==== 终端网关验证结果：${results.length - failed.length}/${results.length} 通过 ====`);
    process.exit(failed.length ? 1 : 0);
  })
  .catch((err) => {
    const failed = results.filter((r) => !r.ok);
    console.error(`\n==== 终端网关验证失败（${results.length - failed.length}/${results.length} 通过）====`);
    console.error(err?.stack || String(err));
    if (serverLogRef) {
      try {
        console.error("---- server log (last 2000 chars) ----\n" + serverLogRef.slice(-2000));
      } catch {
        /* ignore */
      }
    }
    process.exit(1);
  });

