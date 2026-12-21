#!/usr/bin/env node
/**
 * NEBULA Console — 安全加固端到端验证（SSH 主机密钥 TOFU / 安全头 / 审计脱敏 / 请求体限制）
 *
 * 覆盖：
 *   1. accept-new：创建 127.0.0.1 测试主机 → /test 成功 → /hostkey 有 SHA256: 指纹且 trusted → /api/hosts 带 hostKeyFingerprint
 *   2. 篡改 kv 中指纹（node:sqlite 直接改 ssh_hostkeys.json 为 SHA256:AAAA…）→ /test 返回 ok:false + hostKeyMismatch + expected/actual + 中文错误
 *      → /api/files/list 也被拒绝 → POST /hostkey/trust 后恢复成功
 *   3. strict：新主机首次 /test 失败（待批准）→ trust → 成功；off：不校验仍记录
 *   4. 修改主机 port/地址后旧指纹被清除并写审计（视为新主机）
 *   5. 安全头：GET / 与 /api/health 的 CSP / Referrer-Policy / X-Frame-Options / Permissions-Policy / COOP / CORP；
 *      X-Forwarded-Proto: https → HSTS；405 JSON；未知 API 404 JSON
 *   6. 审计脱敏：创建含密码主机 + 含 SecretAccessKey 的对象存储连接 + POST /api/audit 带敏感 meta → 审计中无明文
 *   7. 超大请求体 → 400/413 中文错误且服务不崩溃
 *   8. 清理进程 / 临时数据
 *
 * 用法：node scripts/verify-security.mjs [--skip-build] [--keep-data]
 * 环境变量：SECURITY_PORT（默认 3171）
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const PORT = Number(process.env.SECURITY_PORT || 3171);
const BIN = "/tmp/nebula-security-verify";
const SERVER_LOG = "/tmp/nebula-security-verify-server.log";
const CWD_DIR = "/tmp/nebula-security-verify-cwd";
const args = process.argv.slice(2);
const SKIP_BUILD = args.includes("--skip-build");
const KEEP_DATA = args.includes("--keep-data");

const results = [];
function pass(name, detail = "") {
  results.push({ name, status: "passed", detail });
  console.log(`  ✓ ${name}${detail ? ` — ${detail}` : ""}`);
}
function fail(name, detail = "") {
  results.push({ name, status: "failed", detail });
  console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ""}`);
}
function skip(name, detail = "") {
  results.push({ name, status: "skipped", detail });
  console.log(`  - SKIP ${name}${detail ? ` — ${detail}` : ""}`);
}
function assert(cond, msg) {
  if (!cond) throw new Error(msg || "断言失败");
}
async function check(name, fn) {
  try {
    const detail = await fn();
    pass(name, typeof detail === "string" ? detail : "");
    return true;
  } catch (err) {
    fail(name, err instanceof Error ? err.message : String(err));
    return false;
  }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function runCmd(cmd, cmdArgs, { env } = {}) {
  return new Promise((resolve) => {
    const child = spawn(cmd, cmdArgs, { cwd: ROOT, env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    let err = "";
    child.stdout.on("data", (d) => (out += d.toString()));
    child.stderr.on("data", (d) => (err += d.toString()));
    child.on("close", (code) => resolve({ code, stdout: out, stderr: err }));
    child.on("error", (e) => resolve({ code: -1, stdout: out, stderr: String(e) }));
  });
}

let serverProc = null;
let dataDir = null;
let BASE = `http://127.0.0.1:${PORT}`;

async function startServer({ policy, testHooks = false }) {
  const logFd = fs.openSync(SERVER_LOG, "a");
  const env = {
    ...process.env,
    DATA_DIR: dataDir,
    PORT: String(PORT),
    HOST: "127.0.0.1",
    NEBULA_AUTH_DISABLED: "1",
    SSH_HOST_KEY_POLICY: policy,
    NEBULA_WEB_DIR: path.join(ROOT, "dist", "web"),
  };
  delete env.CONSOLE_ENCRYPTION_KEY;
  if (testHooks) env.NEBULA_TEST_HOOKS = "1";
  fs.mkdirSync(CWD_DIR, { recursive: true });
  serverProc = spawn(BIN, [], { cwd: CWD_DIR, env, stdio: ["ignore", logFd, logFd], detached: true });
  const deadline = Date.now() + 20000;
  while (Date.now() < deadline) {
    if (serverProc.exitCode !== null) throw new Error(`服务提前退出 code=${serverProc.exitCode}`);
    try {
      const r = await fetch(BASE + "/api/health", { signal: AbortSignal.timeout(2000) });
      if (r.status === 200) return;
    } catch {
      /* retry */
    }
    await sleep(150);
  }
  throw new Error("等待 /api/health 超时");
}

async function stopServer() {
  if (!serverProc) return;
  const proc = serverProc;
  serverProc = null;
  try {
    process.kill(-proc.pid, "SIGTERM");
  } catch {
    try {
      proc.kill("SIGTERM");
    } catch {
      /* ignore */
    }
  }
  await new Promise((resolve) => {
    const t = setTimeout(() => {
      try {
        process.kill(-proc.pid, "SIGKILL");
      } catch {
        /* ignore */
      }
      resolve();
    }, 3000);
    proc.once("exit", () => {
      clearTimeout(t);
      resolve();
    });
  });
  await sleep(250);
}

async function http(method, p, body, extraHeaders = {}) {
  const res = await fetch(BASE + p, {
    method,
    headers: {
      ...(body !== undefined && typeof body !== "string" ? { "Content-Type": "application/json" } : {}),
      ...extraHeaders,
    },
    body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
    signal: AbortSignal.timeout(20000),
  });
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    /* non-json */
  }
  return { status: res.status, data, text, headers: res.headers };
}

function readKV(key) {
  const db = new DatabaseSync(path.join(dataDir, "nebula.db"));
  try {
    const row = db.prepare("SELECT value FROM kv WHERE key=?").get(key);
    return row ? JSON.parse(row.value) : null;
  } finally {
    db.close();
  }
}

function writeKV(key, value) {
  const db = new DatabaseSync(path.join(dataDir, "nebula.db"));
  try {
    db.prepare(
      "INSERT INTO kv(key,value,updated_at) VALUES(?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at",
    ).run(key, JSON.stringify(value), new Date().toISOString());
  } finally {
    db.close();
  }
}

function sshKey() {
  return fs.readFileSync(path.join(os.homedir(), ".ssh", "id_ed25519"), "utf8");
}

async function createKeyHost(name, port = 22) {
  const r = await http("POST", "/api/hosts", {
    name,
    host: "127.0.0.1",
    port,
    username: "ubuntu",
    authType: "privateKey",
    privateKey: sshKey(),
    group: "安全验证",
  });
  assert(r.status === 201 && r.data?.host?.id, `创建主机失败：${r.status} ${r.text.slice(0, 200)}`);
  return r.data.host;
}

async function main() {
  fs.mkdirSync(CWD_DIR, { recursive: true });
  fs.writeFileSync(SERVER_LOG, "");
  if (!SKIP_BUILD) {
    console.log("[build] go build ./cmd/nebula");
    const gb = await runCmd("go", ["build", "-o", BIN, "./cmd/nebula"]);
    if (gb.code !== 0) throw new Error(`Go 构建失败：${gb.stderr || gb.stdout}`);
    if (!fs.existsSync(path.join(ROOT, "dist", "web", "index.html"))) {
      console.log("[build] npm run build:web");
      const wb = await runCmd("npm", ["run", "build:web"], { env: { NODE_OPTIONS: "" } });
      if (wb.code !== 0) throw new Error(`前端构建失败：${wb.stderr || wb.stdout}`);
    }
  }
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "nebula-security-data-"));
  console.log(`[server] DATA_DIR=${dataDir} PORT=${PORT}`);

  try {
    /* ================= 1. accept-new ================= */
    console.log("\n[1] SSH 主机密钥 TOFU — accept-new");
    await startServer({ policy: "accept-new" });
    let hostA;
    await check("创建 127.0.0.1 主机并测试连接成功，记录 trusted 指纹", async () => {
      hostA = await createKeyHost("安全验证主机A");
      const t = await http("POST", `/api/hosts/${hostA.id}/test`);
      assert(t.status === 200 && t.data.ok === true, `test: ${t.status} ${t.text.slice(0, 200)}`);
      const k = await http("GET", `/api/hosts/${hostA.id}/hostkey`);
      assert(k.status === 200 && /^SHA256:/.test(k.data.fingerprint || ""), `hostkey=${k.text}`);
      assert(k.data.status === "trusted", `status=${k.data.status}`);
      assert(/^ssh-(ed25519|rsa)|^ecdsa-sha2-/.test(k.data.keyType || ""), `keyType=${k.data.keyType}`);
      assert(k.data.firstSeenAt && k.data.lastVerifiedAt, "缺少时间戳");
      assert(k.data.host === "127.0.0.1" && k.data.port === 22, `host/port=${k.data.host}:${k.data.port}`);
      return `fingerprint=${k.data.fingerprint} · status=${k.data.status} · keyType=${k.data.keyType}`;
    });
    await check("GET /api/hosts 与 /api/hosts/{id} 带 hostKeyFingerprint / hostKeyStatus", async () => {
      const k = await http("GET", `/api/hosts/${hostA.id}/hostkey`);
      const fp = k.data.fingerprint;
      const l = await http("GET", "/api/hosts");
      const found = (l.data.hosts || []).find((h) => h.id === hostA.id);
      assert(found && found.hostKeyFingerprint === fp && found.hostKeyStatus === "trusted", `list host=${JSON.stringify(found)}`);
      const d = await http("GET", `/api/hosts/${hostA.id}`);
      assert(d.data.host.hostKeyFingerprint === fp && d.data.host.hostKeyUpdatedAt, `detail=${d.text.slice(0, 200)}`);
      return "列表与详情已合并指纹字段";
    });
    await check("首次记录写入 sshkey 审计（已记录主机密钥指纹）", async () => {
      const a = await http("GET", `/api/audit?type=sshkey&hostId=${hostA.id}&limit=50`);
      const ev = (a.data.events || []).find((e) => (e.message || "").includes("已记录主机密钥指纹"));
      assert(ev, `audit=${a.text.slice(0, 300)}`);
      assert(/SHA256:/.test(ev.message), `message=${ev.message}`);
      return ev.message.slice(0, 80);
    });

    /* ================= 2. tamper mismatch ================= */
    console.log("\n[2] 篡改指纹 → mismatch → 拒绝连接 → 信任恢复");
    const badFP = "SHA256:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
    await check("直接篡改 SQLite kv ssh_hostkeys.json 为错误指纹", async () => {
      const kv = readKV("ssh_hostkeys.json");
      assert(kv && kv[hostA.id] && /^SHA256:/.test(kv[hostA.id].fingerprint), "kv 中无该主机指纹");
      kv[hostA.id].fingerprint = badFP;
      kv[hostA.id].status = "trusted";
      writeKV("ssh_hostkeys.json", kv);
      const k = await http("GET", `/api/hosts/${hostA.id}/hostkey`);
      assert(k.data.fingerprint === badFP, `kv 未生效：${k.text}`);
      return "kv 已改为 SHA256:AAAA…";
    });
    await check("POST /test 返回 ok:false + hostKeyMismatch + expected/actual + 中文错误", async () => {
      const t = await http("POST", `/api/hosts/${hostA.id}/test`);
      assert(t.status === 200, `HTTP ${t.status}`);
      assert(t.data.ok === false, `ok=${t.data.ok}`);
      assert(t.data.hostKeyMismatch === true, `hostKeyMismatch=${t.data.hostKeyMismatch}`);
      assert(t.data.expected === badFP, `expected=${t.data.expected}`);
      assert(/^SHA256:/.test(t.data.actual || "") && t.data.actual !== badFP, `actual=${t.data.actual}`);
      const msg = t.data.error || "";
      assert(msg.includes("主机密钥指纹不匹配！可能存在中间人攻击"), `error=${msg}`);
      assert(msg.includes(badFP) && msg.includes(t.data.actual), `error 缺期望/实际：${msg}`);
      return `actual=${t.data.actual} · 错误文案含期望/实际指纹`;
    });
    await check("SFTP /api/files/list 同样被拒绝（指纹不匹配中文错误）", async () => {
      const f = await http("GET", `/api/files/list?hostId=${hostA.id}&path=/`);
      assert(f.status >= 400, `HTTP ${f.status}`);
      assert((f.data?.error || "").includes("主机密钥指纹不匹配！可能存在中间人攻击"), `error=${f.data?.error}`);
      return `HTTP ${f.status}`;
    });
    await check("主机列表标记 mismatch 且 lastError 为指纹不匹配", async () => {
      const l = await http("GET", "/api/hosts");
      const found = (l.data.hosts || []).find((h) => h.id === hostA.id);
      assert(found.hostKeyStatus === "mismatch", `hostKeyStatus=${found.hostKeyStatus}`);
      assert((found.lastError || "").includes("主机密钥指纹不匹配"), `lastError=${found.lastError}`);
      return "hostKeyStatus=mismatch";
    });
    await check("审计记录 error/sshkey 不匹配事件（含 expected/actual meta）", async () => {
      const a = await http("GET", `/api/audit?hostId=${hostA.id}&limit=100`);
      const ev = (a.data.events || []).find((e) => (e.message || "").includes("主机密钥指纹不匹配") && (e.type === "error" || e.type === "sshkey"));
      assert(ev, `audit=${a.text.slice(0, 400)}`);
      assert(ev.meta && ev.meta.expected === badFP && /^SHA256:/.test(ev.meta.actual || ""), `meta=${JSON.stringify(ev.meta)}`);
      return `type=${ev.type} meta.expected=${ev.meta.expected.slice(0, 16)}…`;
    });
    await check("POST /hostkey/trust 后测试连接恢复成功，状态 trusted", async () => {
      const tr = await http("POST", `/api/hosts/${hostA.id}/hostkey/trust`);
      assert(tr.status === 200 && tr.data.ok === true, `trust=${tr.status} ${tr.text.slice(0, 200)}`);
      assert(tr.data.hostkey.status === "trusted", `status=${tr.data.hostkey.status}`);
      assert(!tr.data.hostkey.actualFingerprint, "mismatch 细节未清理");
      const t = await http("POST", `/api/hosts/${hostA.id}/test`);
      assert(t.data.ok === true, `retest=${t.text.slice(0, 200)}`);
      const a = await http("GET", `/api/audit?type=sshkey&hostId=${hostA.id}&limit=50`);
      assert((a.data.events || []).some((e) => (e.message || "").includes("已信任新的主机密钥指纹")), "缺少 trust 审计");
      return `trusted fingerprint=${tr.data.hostkey.fingerprint}`;
    });
    await check("DELETE /hostkey 重置指纹：清空记录，下次测试重新记录", async () => {
      const d = await http("DELETE", `/api/hosts/${hostA.id}/hostkey`);
      assert(d.status === 200 && d.data.ok === true, `reset=${d.status}`);
      assert(!d.data.hostkey.fingerprint, `reset 后仍有指纹：${d.text.slice(0, 200)}`);
      const g = await http("GET", `/api/hosts/${hostA.id}/hostkey`);
      assert(!g.data.fingerprint, `GET 仍有指纹`);
      const t = await http("POST", `/api/hosts/${hostA.id}/test`);
      assert(t.data.ok === true, `retest=${t.text.slice(0, 200)}`);
      const k = await http("GET", `/api/hosts/${hostA.id}/hostkey`);
      assert(/^SHA256:/.test(k.data.fingerprint || ""), "未重新记录");
      const a = await http("GET", `/api/audit?type=sshkey&hostId=${hostA.id}&limit=50`);
      assert((a.data.events || []).some((e) => (e.message || "").includes("已重置主机密钥指纹")), "缺少 reset 审计");
      return `重新记录 ${k.data.fingerprint}`;
    });

    /* ================= 4. host/port change ================= */
    console.log("\n[3] 修改主机 host/port → 旧指纹清除（视为新主机）");
    await check("PATCH 修改端口后指纹被清除并写审计；改回并测试后重新记录", async () => {
      const before = await http("GET", `/api/hosts/${hostA.id}/hostkey`);
      const fp = before.data.fingerprint;
      const up = await http("PATCH", `/api/hosts/${hostA.id}`, { port: 2222, keepSecret: true });
      assert(up.status === 200, `PATCH=${up.status} ${up.text.slice(0, 200)}`);
      assert(!up.data.host.hostKeyFingerprint, `port 变更后仍带指纹：${up.text.slice(0, 300)}`);
      const k = await http("GET", `/api/hosts/${hostA.id}/hostkey`);
      assert(!k.data.fingerprint, `记录未清除`);
      const a = await http("GET", `/api/audit?type=sshkey&hostId=${hostA.id}&limit=50`);
      assert((a.data.events || []).some((e) => (e.message || "").includes("主机地址已变更")), "缺少地址变更审计");
      // 改回 22 视为新主机：首次测试（accept-new）重新记录，不报 mismatch
      const back = await http("PATCH", `/api/hosts/${hostA.id}`, { port: 22, keepSecret: true });
      assert(back.status === 200, `PATCH back=${back.status}`);
      const t = await http("POST", `/api/hosts/${hostA.id}/test`);
      assert(t.data.ok === true, `改回后测试失败：${t.text.slice(0, 200)}`);
      const k2 = await http("GET", `/api/hosts/${hostA.id}/hostkey`);
      assert(k2.data.fingerprint === fp && k2.data.status === "trusted", `重新记录=${k2.text}`);
      // 仅改名不清除指纹
      const ren = await http("PATCH", `/api/hosts/${hostA.id}`, { name: "安全验证主机A-改名", keepSecret: true });
      assert(ren.data.host.hostKeyFingerprint === fp, `改名后指纹丢失：${ren.text.slice(0, 200)}`);
      return "port 变更 → 清除 + 审计；改名 → 保留";
    });

    /* ================= 5. security headers ================= */
    console.log("\n[4] HTTP 安全响应头与请求加固");
    await check("GET / 响应头含 CSP / Referrer-Policy / X-Frame-Options / Permissions-Policy / COOP / CORP", async () => {
      const r = await fetch(BASE + "/");
      const h = r.headers;
      const csp = h.get("content-security-policy") || "";
      for (const want of [
        "default-src 'self'",
        "script-src 'self'",
        "style-src 'self' 'unsafe-inline'",
        "img-src 'self' data: blob:",
        "font-src 'self' data:",
        "connect-src 'self' ws: wss:",
        "frame-src 'self'",
        "frame-ancestors 'self'",
        "base-uri 'self'",
        "form-action 'self'",
        "object-src 'none'",
      ]) {
        assert(csp.includes(want), `CSP 缺少 ${want}: ${csp}`);
      }
      assert(!csp.includes("unsafe-eval"), "CSP 不应包含 unsafe-eval");
      assert(h.get("referrer-policy") === "same-origin", `referrer-policy=${h.get("referrer-policy")}`);
      assert(h.get("x-frame-options") === "SAMEORIGIN", `x-frame-options=${h.get("x-frame-options")}`);
      assert(h.get("x-content-type-options") === "nosniff", `nosniff=${h.get("x-content-type-options")}`);
      assert(h.get("permissions-policy") === "camera=(), microphone=(), geolocation=(), payment=(), usb=()", `permissions-policy=${h.get("permissions-policy")}`);
      assert(h.get("cross-origin-opener-policy") === "same-origin-allow-popups", `coop=${h.get("cross-origin-opener-policy")}`);
      assert(h.get("cross-origin-resource-policy") === "same-origin", `corp=${h.get("cross-origin-resource-policy")}`);
      assert(!h.get("strict-transport-security"), "纯 HTTP 不应下发 HSTS");
      assert(!h.get("server"), `Server 头泄露：${h.get("server")}`);
      return "CSP 11 条指令 + Permissions-Policy + COOP/CORP + 无 HSTS(HTTP)";
    });
    await check("/api/health 带安全头 + Cache-Control: no-store；X-Forwarded-Proto: https 下发 HSTS", async () => {
      const r = await http("GET", "/api/health");
      assert(r.headers.get("content-security-policy"), "API 缺 CSP");
      assert(r.headers.get("cross-origin-opener-policy") === "same-origin-allow-popups", "API 缺 COOP");
      assert(r.headers.get("permissions-policy"), "API 缺 Permissions-Policy");
      assert((r.headers.get("cache-control") || "").includes("no-store"), `cache-control=${r.headers.get("cache-control")}`);
      const hr = await http("GET", "/api/health", undefined, { "X-Forwarded-Proto": "https" });
      assert(hr.headers.get("strict-transport-security") === "max-age=31536000; includeSubDomains", `HSTS=${hr.headers.get("strict-transport-security")}`);
      const hh = await http("GET", "/", undefined, { "X-Forwarded-Proto": "https" });
      assert(hh.headers.get("strict-transport-security"), "HTML 缺 HSTS");
      return "API 安全头 + no-store；https 转发时 HSTS 生效";
    });
    await check("不支持的 API 方法返回 JSON 405；未知 API 返回 JSON 404", async () => {
      const m = await http("PUT", `/api/hosts/${hostA.id}/hostkey/trust`, {});
      assert(m.status === 405 || m.status === 404, `PUT trust status=${m.status}`);
      assert((m.headers.get("content-type") || "").includes("application/json"), `content-type=${m.headers.get("content-type")}`);
      assert(typeof m.data?.error === "string", `非 JSON 错误：${m.text.slice(0, 100)}`);
      const ph = await http("POST", "/api/health");
      assert(ph.status === 405 || ph.status === 404, `POST health status=${ph.status}`);
      assert(typeof ph.data?.error === "string", `405 body=${ph.text.slice(0, 100)}`);
      const nf = await http("GET", "/api/no-such-endpoint");
      assert(nf.status === 404 && nf.data?.error === "接口不存在", `404=${nf.text}`);
      return `PUT trust → ${m.status} JSON；POST /api/health → ${ph.status} JSON`;
    });

    /* ================= 6. audit redaction ================= */
    console.log("\n[5] 审计脱敏与敏感数据");
    const pwSecret = "UltraSecretPw#2026";
    const skSecret = "SuperSecretAccessKey_987654321";
    await check("创建含密码主机 + 对象存储连接（含 SecretAccessKey）响应与审计均无明文", async () => {
      const h = await http("POST", "/api/hosts", {
        name: "密码审计主机",
        host: "10.20.30.40",
        port: 22,
        username: "root",
        authType: "password",
        password: pwSecret,
      });
      assert(h.status === 201, `host create=${h.status} ${h.text.slice(0, 200)}`);
      assert(!h.text.includes(pwSecret) && !h.text.includes("enc:v1:"), "主机创建响应泄露密码/密文");
      const s = await http("POST", "/api/storage/connections", {
        name: "审计对象存储连接",
        provider: "custom",
        endpoint: "https://minio.example.local",
        accessKeyId: "AKID_AUDIT_TEST",
        secretAccessKey: skSecret,
        bucket: "audit-bucket",
      });
      assert(s.status === 201 || s.status === 200, `storage create=${s.status} ${s.text.slice(0, 200)}`);
      assert(!s.text.includes(skSecret), "存储连接创建响应泄露 SecretAccessKey");
      // PATCH 更新（带新密码）同样不应泄露
      const pw2 = "AnotherSecretPw#777";
      const up = await http("PATCH", `/api/hosts/${h.data.host.id}`, { password: pw2, keepSecret: true });
      assert(up.status === 200, `PATCH=${up.status}`);
      assert(!up.text.includes(pw2), "更新响应泄露密码");
      // POST /api/audit 带敏感 meta 被脱敏
      const ev = await http("POST", "/api/audit", {
        type: "host",
        message: `手工事件 password=${pwSecret} token=tok_leak_123`,
        meta: { password: pwSecret, secretAccessKey: skSecret, passphrase: "pp-secret", token: "tok_leak_123", host: "10.20.30.40", action: "keep" },
      });
      assert(ev.status === 201, `audit create=${ev.status}`);
      assert(ev.data.event.meta.password === "***" && ev.data.event.meta.secretAccessKey === "***" && ev.data.event.meta.passphrase === "***" && ev.data.event.meta.token === "***", `meta=${JSON.stringify(ev.data.event.meta)}`);
      assert(ev.data.event.meta.host === "10.20.30.40" && ev.data.event.meta.action === "keep", "非敏感字段被破坏");
      const all = await http("GET", "/api/audit?limit=200");
      const dump = JSON.stringify(all.data);
      for (const secret of [pwSecret, pw2, skSecret, "pp-secret", "tok_leak_123", "enc:v1:"]) {
        assert(!dump.includes(secret), `审计泄露敏感值：${secret}`);
      }
      // 审计事件中应有脱敏后的 ***
      const redacted = (all.data.events || []).find((e) => e.meta && e.meta.password === "***");
      assert(redacted, "未找到脱敏后的审计事件");
      return `已脱敏 meta：password/secretAccessKey/passphrase/token → ***；message 内联密钥已掩码`;
    });

    /* ================= 7. oversized body ================= */
    console.log("\n[6] 请求体大小限制");
    await check("超大请求体（65MB）→ 400/413 中文错误，服务不崩溃", async () => {
      const big = "{\"name\":\"" + "a".repeat(65 * 1024 * 1024) + "\"}";
      const r = await http("POST", "/api/hosts", big);
      assert(r.status === 400 || r.status === 413, `status=${r.status} body=${r.text.slice(0, 120)}`);
      assert((r.data?.error || r.text).includes("请求体过大"), `error=${r.text.slice(0, 120)}`);
      const h = await http("GET", "/api/health");
      assert(h.status === 200 && h.data.ok === true, "服务在超大请求后异常");
      return `HTTP ${r.status} · ${r.data?.error || r.text.slice(0, 40)} · 服务正常`;
    });

    await stopServer();

    /* ================= 3. strict & off ================= */
    console.log("\n[7] SSH_HOST_KEY_POLICY=strict 与 off");
    await startServer({ policy: "strict" });
    await check("strict：新主机首次 /test 失败并提示需批准，hostkey 状态 pending", async () => {
      const hostS = await createKeyHost("严格模式主机");
      const t = await http("POST", `/api/hosts/${hostS.id}/test`);
      assert(t.status === 200 && t.data.ok === false, `test=${t.status} ${t.text.slice(0, 200)}`);
      assert(t.data.hostKeyUntrusted === true, `hostKeyUntrusted=${t.data.hostKeyUntrusted} body=${t.text.slice(0, 300)}`);
      assert((t.data.error || "").includes("尚未信任"), `error=${t.data.error}`);
      const k = await http("GET", `/api/hosts/${hostS.id}/hostkey`);
      assert(k.data.status === "pending", `status=${k.data.status}`);
      assert(/^SHA256:/.test(k.data.fingerprint || ""), `fingerprint=${k.data.fingerprint}`);
      // 非测试连接（files/list）也被拒绝
      const f = await http("GET", `/api/files/list?hostId=${hostS.id}&path=/`);
      assert(f.status >= 400 && (f.data?.error || "").includes("尚未信任"), `files/list=${f.status} ${f.text.slice(0, 160)}`);
      globalThis.__strictHost = hostS;
      return `untrusted · pending fingerprint=${k.data.fingerprint}`;
    });
    await check("strict：POST /hostkey/trust 后测试连接成功，状态 trusted", async () => {
      const hostS = globalThis.__strictHost;
      const tr = await http("POST", `/api/hosts/${hostS.id}/hostkey/trust`);
      assert(tr.status === 200 && tr.data.hostkey.status === "trusted", `trust=${tr.text.slice(0, 200)}`);
      const t = await http("POST", `/api/hosts/${hostS.id}/test`);
      assert(t.data.ok === true, `retest=${t.text.slice(0, 200)}`);
      return "trust 后连接成功";
    });
    await stopServer();

    await startServer({ policy: "off" });
    await check("off：不校验（错误指纹也放行），但仍记录并审计 mismatch", async () => {
      const hostO = await createKeyHost("关闭校验主机");
      const t1 = await http("POST", `/api/hosts/${hostO.id}/test`);
      assert(t1.data.ok === true, `off first test=${t1.text.slice(0, 200)}`);
      const k = await http("GET", `/api/hosts/${hostO.id}/hostkey`);
      assert(/^SHA256:/.test(k.data.fingerprint || ""), "off 未记录指纹");
      assert(k.data.policy === "off", `policy=${k.data.policy}`);
      // 篡改 kv
      const kv = readKV("ssh_hostkeys.json");
      kv[hostO.id].fingerprint = badFP;
      writeKV("ssh_hostkeys.json", kv);
      const t2 = await http("POST", `/api/hosts/${hostO.id}/test`);
      assert(t2.data.ok === true, `off 模式错误指纹不应阻止：${t2.text.slice(0, 200)}`);
      const k2 = await http("GET", `/api/hosts/${hostO.id}/hostkey`);
      assert(k2.data.status === "mismatch", `off 应记录 mismatch：${k2.text.slice(0, 200)}`);
      const a = await http("GET", `/api/audit?type=error&hostId=${hostO.id}&limit=20`);
      assert((a.data.events || []).some((e) => (e.message || "").includes("策略为 off")), `缺少 off 审计：${a.text.slice(0, 200)}`);
      return "off：连接放行，指纹记录为 mismatch 并写审计";
    });

    await check("测试钩子 NEBULA_TEST_HOOKS 未启用时 /api/_test/* 返回 404", async () => {
      const r = await http("POST", `/api/_test/hosts/x/hostkey/tamper`, {});
      assert(r.status === 404, `status=${r.status}`);
      return "404";
    });
  } finally {
    await stopServer();
    if (!KEEP_DATA && dataDir) {
      try {
        fs.rmSync(dataDir, { recursive: true, force: true });
      } catch {
        /* ignore */
      }
    }
  }

  const failed = results.filter((r) => r.status === "failed");
  const passed = results.filter((r) => r.status === "passed");
  const skipped = results.filter((r) => r.status === "skipped");
  console.log(`\n========== 安全加固端到端验证：${passed.length} PASS / ${failed.length} FAIL / ${skipped.length} SKIP ==========`);
  for (const f of failed) console.log(`  ✗ ${f.name} — ${f.detail}`);
  const reportDir = path.join(ROOT, "docs", "screenshots", "security");
  fs.mkdirSync(reportDir, { recursive: true });
  fs.writeFileSync(
    path.join(reportDir, "report-api.json"),
    JSON.stringify({ generatedAt: new Date().toISOString(), port: PORT, passed: passed.length, failed: failed.length, skipped: skipped.length, results }, null, 2),
  );
  process.exit(failed.length > 0 ? 1 : 0);
}

main().catch((err) => {
  console.error("验证脚本异常：", err);
  stopServer().finally(() => {
    if (dataDir && !KEEP_DATA) {
      try {
        fs.rmSync(dataDir, { recursive: true, force: true });
      } catch {
        /* ignore */
      }
    }
    process.exit(2);
  });
});
