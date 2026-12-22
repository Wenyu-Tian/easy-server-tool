#!/usr/bin/env node
/**
 * NEBULA Console (Go) — NEBULA Deploy 产物上传管线验收脚本（分段/断点上传、去重缓存、大包、CLI 上传器）
 *
 * 覆盖：
 *   1. 服务端分段上传 API：init（uploadId/chunkSize）→ 分块 PUT（乱序、幂等重传、冲突 409、大小/序号/哈希校验）
 *      → 断点续传查询（missing/received）→ 未传完 complete 409 → complete 合并 + 整体 sha256 + 解压/bundle 校验
 *      → 写入 <DEPLOY_ROOT>/var/lib/nebula/artifacts 内容寻址仓库 → JSON artifactId 发布
 *   2. 去重缓存：上传前 query 已存在（init 自动跳过/客户端跳过）、forceUpload 重复内容 complete deduplicated、
 *      产物仓库只存 1 份、重复发布会 noop 不新建版本、跨应用复用同一产物
 *   3. 校验失败：整体 sha256 不符（422 ND_E_BUNDLE_HASH_MISMATCH）与包内 artifact 被篡改（422）→ 清理临时文件/分块、
 *      不写入产物仓库、upload 状态 failed
 *   4. abort 与过期清理：abort 后拒绝分块/complete、幂等 abort；会话过期（410）、/console/uploads/cleanup
 *      清理过期会话/孤儿临时文件、磁盘配额与大小上限（ND_E_QUOTA / ND_E_TOO_LARGE）
 *   5. 鉴权：无令牌 401、reader 令牌 403、作用域令牌 403 ND_E_TOKEN_SCOPE；未知 uploadId 404
 *   6. 本地 CLI 上传器：大产物（32MB 随机文件）自动分段上传、断线重试（flaky 代理断连首块）、进度输出、
 *      断点续传（预传部分分块后 CLI 只补传剩余）、去重跳过上传、小包仍走单请求 multipart
 *
 * 用法：node scripts/verify-deploy-upload.mjs [--skip-build] [--keep-data] [--port 3223] [--bin /tmp/nebula-deploy-upload-verify]
 */
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import nodeHttp from "node:http";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import zlib from "node:zlib";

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
const SKIP_BUILD = flag("--skip-build");
const KEEP_DATA = flag("--keep-data");
const PORT = Number(opt("--port", process.env.DEPLOY_UPLOAD_PORT || 3223));
const BASE = `http://127.0.0.1:${PORT}`;
const BIN = opt("--bin", "/tmp/nebula-deploy-upload-verify");
const LOG_PATH = opt("--log", "/tmp/dp-upload-verify.log");
let baseDir = "";

/* ------------------------------ 结果记录 ------------------------------ */
const results = [];
function record(name, ok, detail = "") {
  results.push({ name, ok: Boolean(ok), detail });
  console.log(`  ${ok ? "\x1b[32m✔ PASS\x1b[0m" : "\x1b[31m✘ FAIL\x1b[0m"}  ${name}${detail ? ` — ${detail}` : ""}`);
}
async function step(name, fn) {
  try {
    const detail = await fn();
    record(name, true, typeof detail === "string" ? detail : "");
    return true;
  } catch (err) {
    record(name, false, err instanceof Error ? err.message : String(err));
    return false;
  }
}
function assert(cond, msg) {
  if (!cond) throw new Error(msg || "断言失败");
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sha256 = (data) => crypto.createHash("sha256").update(data).digest("hex");
const sha256File = (p) =>
  new Promise((resolve, reject) => {
    const h = crypto.createHash("sha256");
    const s = fs.createReadStream(p);
    s.on("data", (d) => h.update(d));
    s.on("end", () => resolve(h.digest("hex")));
    s.on("error", reject);
  });

/* ------------------------------ HTTP ------------------------------ */
async function http(method, p, body, headers = {}) {
  const isForm = body instanceof FormData;
  const isBuf = Buffer.isBuffer(body) || body instanceof Uint8Array;
  const res = await fetch(BASE + p, {
    method,
    headers: {
      ...(body !== undefined && !isForm && !isBuf ? { "Content-Type": "application/json" } : {}),
      ...headers,
    },
    body: body === undefined ? undefined : isForm || isBuf ? body : JSON.stringify(body),
    signal: AbortSignal.timeout(120000),
  });
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    /* non-json */
  }
  return { status: res.status, data, text };
}
const consoleApi = (method, p, body) => http(method, `/api/plugins/nebula-deploy/api/console${p}`, body);
const agentApi = (method, p, body, token) =>
  http(method, `/api/plugins/nebula-deploy/api/agent${p}`, body, token ? { Authorization: `Bearer ${token}` } : {});

function agentPath(p) {
  return `/api/plugins/nebula-deploy/api/agent${p}`;
}
async function putChunk(token, uploadId, idx, buf, extra = {}) {
  const headers = { "Content-Type": "application/octet-stream", ...(token ? { Authorization: `Bearer ${token}` } : {}) };
  if (extra.chunkSha) headers["X-Chunk-Sha256"] = extra.chunkSha;
  const res = await fetch(BASE + agentPath(`/uploads/${uploadId}/chunks/${idx}`) + (extra.query || ""), {
    method: extra.method || "PUT",
    headers,
    body: buf,
    signal: AbortSignal.timeout(60000),
  });
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    /* ignore */
  }
  return { status: res.status, data, text };
}
async function uploadAllChunks(token, uploadId, buf, chunkSize, skip = []) {
  const total = Math.ceil(buf.length / chunkSize);
  const skipSet = new Set(skip);
  for (let i = 0; i < total; i++) {
    if (skipSet.has(i)) continue;
    const part = buf.subarray(i * chunkSize, Math.min(buf.length, (i + 1) * chunkSize));
    const r = await putChunk(token, uploadId, i, part, { chunkSha: sha256(part) });
    assert(r.status === 200 && r.data?.ok, `分块 ${i} 上传失败：${r.status} ${r.text.slice(0, 160)}`);
  }
}

/* ------------------------------ 进程管理 ------------------------------ */
function runCmd(cmd, cmdArgs, optsIn = {}) {
  return new Promise((resolve) => {
    const child = spawn(cmd, cmdArgs, { cwd: optsIn.cwd || ROOT, env: { ...process.env, ...(optsIn.env || {}) }, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    let err = "";
    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        /* ignore */
      }
    }, optsIn.timeout || 300000);
    child.stdout.on("data", (d) => (out += d.toString()));
    child.stderr.on("data", (d) => (err += d.toString()));
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout: out, stderr: err });
    });
    child.on("error", (e) => {
      clearTimeout(timer);
      resolve({ code: -1, stdout: out, stderr: err + String(e) });
    });
  });
}

let serverProc = null;
let dataDir = null;
let deployRoot = null;
let homeDir = null;
const tmpDirs = [];

function spawnServer() {
  const logFd = fs.openSync(LOG_PATH, "a");
  serverProc = spawn(BIN, ["-port", String(PORT), "-data-dir", dataDir], {
    cwd: path.join(baseDir, "cwd"),
    env: {
      ...process.env,
      NEBULA_AUTH_DISABLED: "1",
      NEBULA_WEB_DIR: path.join(ROOT, "dist", "web"),
      NEBULA_DEPLOY_RUNTIME: "fake",
      NEBULA_DEPLOY_FAKE: "1",
      NEBULA_DEPLOY_ROOT: deployRoot,
      NEBULA_DEPLOY_SERVER_IP: "203.0.113.30",
      NEBULA_DEPLOY_MAX_BUNDLE_MB: "256",
      NEBULA_DEPLOY_MAX_SINGLE_MB: "256",
      NEBULA_DEPLOY_MAX_UPLOAD_MB: "256",
      NEBULA_DEPLOY_ARTIFACT_QUOTA_MB: "100",
      NEBULA_DEPLOY_UPLOAD_TTL_MIN: "60",
      TMPDIR: path.join(baseDir, "tmp"),
    },
    stdio: ["ignore", logFd, logFd],
    detached: true,
  });
}
async function waitForServer(timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${BASE}/api/health`, { signal: AbortSignal.timeout(2000) });
      if (res.status === 200) return true;
    } catch {
      /* retry */
    }
    await sleep(250);
  }
  return false;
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
        proc.kill("SIGKILL");
      } catch {
        /* ignore */
      }
      resolve();
    }, 5000);
    proc.once("exit", () => {
      clearTimeout(t);
      resolve();
    });
  });
  await sleep(200);
}

async function startServer() {
  if (!SKIP_BUILD || !fs.existsSync(BIN)) {
    console.log("[build] 构建 Go 二进制…");
    const b = await runCmd("go", ["build", "-o", BIN, "./cmd/nebula"]);
    if (b.code !== 0) throw new Error(`Go 构建失败：\n${(b.stderr || b.stdout).slice(-1500)}`);
  }
  baseDir = fs.mkdtempSync(path.join(os.tmpdir(), "dp-upload-verify-"));
  tmpDirs.push(baseDir);
  dataDir = path.join(baseDir, "data");
  deployRoot = path.join(baseDir, "root");
  homeDir = path.join(baseDir, "home");
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(deployRoot, { recursive: true });
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(path.join(baseDir, "tmp"), { recursive: true });
  fs.mkdirSync(path.join(baseDir, "cwd"), { recursive: true });
  spawnServer();
  const ok = await waitForServer();
  if (!ok) {
    let lg = "";
    try {
      lg = fs.readFileSync(LOG_PATH, "utf8").slice(-2000);
    } catch {
      /* ignore */
    }
    throw new Error(`服务启动超时：${lg}`);
  }
  console.log(`[server] 已启动：${BASE} · DATA_DIR=${dataDir} · DEPLOY_ROOT=${deployRoot}`);
}

/* ------------------------------ CLI / 项目辅助 ------------------------------ */
function cli(cwd, cliArgs, extraEnv = {}) {
  return runCmd(BIN, cliArgs, {
    cwd,
    env: { HOME: homeDir, NEBULA_DEPLOY_PROJECT_DIR: cwd, TMPDIR: path.join(baseDir, "tmp"), ...extraEnv },
    timeout: 180000,
  });
}
async function cliJson(cwd, cliArgs, extraEnv = {}) {
  const r = await cli(cwd, [...cliArgs, "--json"], extraEnv);
  let data = null;
  try {
    data = JSON.parse(r.stdout.trim());
  } catch {
    /* ignore */
  }
  return { code: r.code, data, stdout: r.stdout, stderr: r.stderr };
}
function appDirOf(name) {
  return path.join(deployRoot, "var", "lib", "nebula", "users", "admin", "apps", name);
}
function artifactsRoot() {
  return path.join(deployRoot, "var", "lib", "nebula", "artifacts");
}
function artifactBlobPath(sha) {
  return path.join(artifactsRoot(), "sha256", sha.slice(0, 2), `${sha}.ndpack`);
}
function artifactBlobFiles() {
  const out = [];
  const root = path.join(artifactsRoot(), "sha256");
  if (!fs.existsSync(root)) return out;
  for (const p of fs.readdirSync(root)) {
    const dir = path.join(root, p);
    if (!fs.statSync(dir).isDirectory()) continue;
    for (const f of fs.readdirSync(dir)) if (f.endsWith(".ndpack")) out.push(path.join(dir, f));
  }
  return out;
}

function makeStaticProject(name, { blobBytes = 0, blobSeed = 1 } = {}) {
  const projects = path.join(baseDir, "projects");
  fs.mkdirSync(projects, { recursive: true });
  const dir = fs.mkdtempSync(path.join(projects, `${name}-`));
  fs.writeFileSync(path.join(dir, "index.html"), `<!doctype html><html><body><h1>${name}</h1></body></html>`);
  fs.writeFileSync(path.join(dir, "nebula.config.json"), JSON.stringify({ app: name }));
  if (blobBytes > 0) {
    fs.mkdirSync(path.join(dir, "assets"), { recursive: true });
    const buf = Buffer.alloc(blobBytes);
    crypto.randomFillSync(buf, 0, blobBytes);
    // Deterministic first byte so different fixtures don't collide accidentally; random content for incompressibility.
    buf[0] = blobSeed & 0xff;
    fs.writeFileSync(path.join(dir, "assets", "blob.bin"), buf);
  }
  return dir;
}

async function packProject(dir) {
  const p = await cliJson(dir, ["pack"]);
  assert(p.code === 0 && p.data?.ok, `pack 失败：${p.stderr || p.stdout}`);
  return p.data;
}
async function resolveApp(token, name, stack = "static") {
  const r = await agentApi("POST", "/apps/resolve", { name, environment: "prod", stack }, token);
  assert(r.status === 200 && r.data?.app?.appId, `resolve_app 失败：${r.status} ${r.text.slice(0, 160)}`);
  return r.data.app.appId;
}

/* ------------------------------ flaky 代理（验证 CLI 断线重试） ------------------------------ */
function startFlakyProxy() {
  const stats = { requests: 0, chunkPuts: 0, dropped: 0 };
  const server = nodeHttp.createServer((req, res) => {
    stats.requests++;
    const isChunk0 = req.method === "PUT" && /\/uploads\/[^/]+\/chunks\/0$/.test(req.url || "");
    if (isChunk0) stats.chunkPuts++;
    if (isChunk0 && stats.dropped === 0) {
      stats.dropped++;
      // Simulate a dropped connection before forwarding: the client must retry this chunk.
      req.socket.destroy();
      return;
    }
    if (req.method === "PUT" && /\/uploads\/[^/]+\/chunks\//.test(req.url || "")) stats.chunkPuts++;
    const upstream = nodeHttp.request(
      { host: "127.0.0.1", port: PORT, method: req.method, path: req.url, headers: { ...req.headers, host: `127.0.0.1:${PORT}` } },
      (up) => {
        res.writeHead(up.statusCode || 502, up.headers);
        up.pipe(res);
      },
    );
    upstream.on("error", () => {
      try {
        res.destroy();
      } catch {
        /* ignore */
      }
    });
    req.pipe(upstream);
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      resolve({ url: `http://127.0.0.1:${addr.port}`, stats, close: () => new Promise((r) => server.close(() => r())) });
    });
  });
}

/* ------------------------------ 主流程 ------------------------------ */
async function main() {
  let flaky = null;
  try {
    await startServer();

    const tokRes = await consoleApi("POST", "/tokens", { name: "upload-verify", tier: "deployer", apps: ["*"], expiresInDays: 90 });
    assert(tokRes.status === 201 && tokRes.data?.token, `创建令牌失败：${tokRes.status} ${tokRes.text.slice(0, 160)}`);
    const token = tokRes.data.token;
    const readerRes = await consoleApi("POST", "/tokens", { name: "upload-reader", tier: "reader", apps: ["*"], expiresInDays: 30 });
    assert(readerRes.status === 201 && readerRes.data?.token, "创建 reader 令牌失败");
    const readerToken = readerRes.data.token;
    const scopedRes = await consoleApi("POST", "/tokens", { name: "upload-scoped", tier: "deployer", apps: ["app_0000000000000000"], expiresInDays: 30 });
    assert(scopedRes.status === 201 && scopedRes.data?.token, "创建 scoped 令牌失败");
    const scopedToken = scopedRes.data.token;
    const cliTokRes = await consoleApi("POST", "/tokens", { name: "upload-cli", tier: "deployer", apps: ["*"], expiresInDays: 90 });
    assert(cliTokRes.status === 201 && cliTokRes.data?.token, "创建 CLI 令牌失败");
    const cliToken = cliTokRes.data.token;

    let midApp = "";
    let midDir = "";
    let midPkg = "";
    let midSha = "";
    let midSize = 0;
    let midBundle = null;
    let midUploadId = "";
    let midBytes = null;
    let bigPkgInfo = null;

    await step("鉴权与缓存查询：无令牌 401 / reader 403 / 作用域 403 / 未知 artifact exists=false", async () => {
      midDir = makeStaticProject("upload-mid", { blobBytes: 1024 * 1024, blobSeed: 11 });
      const pack = await packProject(midDir);
      midPkg = pack.packagePath;
      midBundle = JSON.parse(fs.readFileSync(pack.bundlePath, "utf8"));
      midBytes = fs.readFileSync(midPkg);
      midSha = sha256(midBytes);
      midSize = midBytes.length;
      midApp = await resolveApp(token, "upload-mid");
      const noTok = await agentApi("POST", "/uploads/init", { appId: midApp, size: midSize, sha256: midSha });
      assert(noTok.status === 401 && noTok.data?.code === "ND_E_UNAUTHORIZED", `无令牌应 401：${noTok.status} ${noTok.text.slice(0, 120)}`);
      const rd = await agentApi("POST", "/uploads/init", { appId: midApp, size: midSize, sha256: midSha }, readerToken);
      assert(rd.status === 403 && rd.data?.code === "ND_E_FORBIDDEN", `reader 应 403：${rd.status} ${rd.text.slice(0, 120)}`);
      const sc = await agentApi("POST", "/uploads/init", { appId: midApp, size: midSize, sha256: midSha }, scopedToken);
      assert(sc.status === 403 && sc.data?.code === "ND_E_TOKEN_SCOPE", `作用域令牌应 403 ND_E_TOKEN_SCOPE：${sc.status} ${sc.text.slice(0, 120)}`);
      const q = await agentApi("GET", `/artifacts/${midSha}`, undefined, readerToken);
      assert(q.status === 200 && q.data?.exists === false, `未上传应 exists=false：${q.text.slice(0, 120)}`);
      const badSha = await agentApi("GET", "/artifacts/not-a-sha", undefined, token);
      assert(badSha.status === 400 && badSha.data?.code === "ND_E_VALIDATION", `非法 sha 应 400：${badSha.status}`);
      const unknown = await agentApi("GET", "/uploads/upl_0000000000000000", undefined, token);
      assert(unknown.status === 404 && unknown.data?.code === "ND_E_UPLOAD_NOT_FOUND", `未知 uploadId 应 404：${unknown.status} ${unknown.text.slice(0, 120)}`);
      return `鉴权 401/403/scope、exists=false、未知 uploadId 正常（包 ${(midSize / 1024).toFixed(0)}KB）`;
    });

    await step("分段上传：init → 乱序/幂等/冲突/大小/序号/分块哈希校验 → 断点查询 → 未传完拒绝 complete → complete 校验并入库", async () => {
      const init = await agentApi("POST", "/uploads/init", { appId: midApp, fileName: "mid.ndpack", size: midSize, sha256: midSha, chunkSize: 65536 }, token);
      assert(init.status === 201 && init.data?.ok, `init 失败：${init.status} ${init.text.slice(0, 200)}`);
      midUploadId = init.data.uploadId;
      assert(/^upl_[0-9a-f]{16}$/.test(midUploadId), `uploadId 格式异常：${midUploadId}`);
      assert(init.data.chunkSize === 65536 && init.data.totalChunks === Math.ceil(midSize / 65536), `chunkSize/totalChunks 异常：${JSON.stringify(init.data)}`);
      assert(init.data.alreadyExists === false && init.data.resumed === false, "新会话不应 alreadyExists/resumed");
      const total = init.data.totalChunks;
      const chunkSize = init.data.chunkSize;

      const st0 = await agentApi("GET", `/uploads/${midUploadId}`, undefined, token);
      assert(st0.status === 200 && st0.data.status === "open" && st0.data.receivedChunks === 0 && st0.data.missing.length === total, `初始状态异常：${st0.text.slice(0, 160)}`);

      // out-of-order chunk 2
      const c2 = midBytes.subarray(2 * chunkSize, 3 * chunkSize);
      const p2 = await putChunk(token, midUploadId, 2, c2, { chunkSha: sha256(c2) });
      assert(p2.status === 200 && p2.data.ok && p2.data.deduplicated === false && p2.data.receivedChunks === 1, `分块 2 上传异常：${p2.status} ${p2.text.slice(0, 140)}`);
      // idempotent repeat
      const p2b = await putChunk(token, midUploadId, 2, c2, { chunkSha: sha256(c2) });
      assert(p2b.status === 200 && p2b.data.deduplicated === true && p2b.data.receivedChunks === 1, `幂等重传异常：${p2b.status} ${p2b.text.slice(0, 140)}`);
      // conflicting content same index
      const evil = Buffer.from(c2);
      evil[0] ^= 0xff;
      const p2c = await putChunk(token, midUploadId, 2, evil);
      assert(p2c.status === 409 && p2c.data?.code === "ND_E_UPLOAD_CHUNK_CONFLICT", `冲突分块应 409：${p2c.status} ${p2c.text.slice(0, 120)}`);
      // wrong chunk size (short)
      const short0 = midBytes.subarray(0, 100);
      const ps = await putChunk(token, midUploadId, 0, short0);
      assert(ps.status === 400 && ps.data?.code === "ND_E_UPLOAD_CHUNK_SIZE", `分块大小不符应 400 ND_E_UPLOAD_CHUNK_SIZE：${ps.status} ${ps.text.slice(0, 120)}`);
      // oversized chunk
      const big0 = Buffer.alloc(chunkSize + 100, 7);
      const pb = await putChunk(token, midUploadId, 0, big0);
      assert(pb.status === 413 && pb.data?.code === "ND_E_TOO_LARGE", `超大分块应 413 ND_E_TOO_LARGE：${pb.status} ${pb.text.slice(0, 120)}`);
      // invalid index
      const badIdx = await putChunk(token, midUploadId, total, Buffer.alloc(10));
      assert(badIdx.status === 400 && badIdx.data?.code === "ND_E_VALIDATION", `越界序号应 400：${badIdx.status}`);
      // wrong chunk hash header
      const c0 = midBytes.subarray(0, chunkSize);
      const badHash = await putChunk(token, midUploadId, 0, c0, { chunkSha: "0".repeat(64) });
      assert(badHash.status === 422 && badHash.data?.code === "ND_E_UPLOAD_CHUNK_HASH", `分块哈希不符应 422：${badHash.status} ${badHash.text.slice(0, 120)}`);
      // resume query reflects chunk 2 only
      const st1 = await agentApi("GET", `/uploads/${midUploadId}`, undefined, token);
      assert(st1.status === 200 && st1.data.receivedChunks === 1 && !st1.data.missing.includes(2) && st1.data.missing.includes(0) && st1.data.missing.includes(1), `断点查询异常：${JSON.stringify(st1.data.missing)}`);
      // complete before all chunks -> 409 ND_E_UPLOAD_INCOMPLETE with missing
      const early = await agentApi("POST", `/uploads/${midUploadId}/complete`, {}, token);
      assert(early.status === 409 && early.data?.code === "ND_E_UPLOAD_INCOMPLETE", `未传完应 409 ND_E_UPLOAD_INCOMPLETE：${early.status} ${early.text.slice(0, 140)}`);
      assert(Array.isArray(early.data.details?.missing) && early.data.details.missing.includes(0) && !early.data.details.missing.includes(2), `missing 列表异常：${JSON.stringify(early.data.details)}`);
      // upload remaining (some via POST method to cover alias)
      await uploadAllChunks(token, midUploadId, midBytes, chunkSize, [2]);
      const cLast = midBytes.subarray((total - 1) * chunkSize);
      // re-PUT last chunk via POST is idempotent
      const postDup = await putChunk(token, midUploadId, total - 1, cLast, { method: "POST" });
      assert(postDup.status === 200 && postDup.data.deduplicated === true, `POST 幂等分块异常：${postDup.status} ${postDup.text.slice(0, 120)}`);
      const comp = await agentApi("POST", `/uploads/${midUploadId}/complete`, {}, token);
      assert(comp.status === 200 && comp.data?.ok && comp.data.status === "completed", `complete 失败：${comp.status} ${comp.text.slice(0, 220)}`);
      assert(comp.data.sha256 === midSha && comp.data.artifactId === midSha, `complete sha/artifactId 不符：${JSON.stringify(comp.data)}`);
      assert(comp.data.bundleId === midBundle.bundleId, `bundleId 不符：${comp.data.bundleId} vs ${midBundle.bundleId}`);
      assert(comp.data.verified === true && comp.data.deduplicated === false && comp.data.storedBytes === midSize, `complete 字段异常：${JSON.stringify(comp.data)}`);
      assert(comp.data.bundle?.name === "upload-mid" && comp.data.bundle?.stack === "static" && comp.data.bundle?.artifacts === midBundle.artifacts.length, `bundle 摘要异常：${JSON.stringify(comp.data.bundle)}`);
      // upload staging dir removed, blob written and byte-identical
      assert(!fs.existsSync(path.join(deployRoot, "var", "lib", "nebula", "deploy", "uploads", midUploadId)), "完成后应清理分块临时目录");
      const blob = artifactBlobPath(midSha);
      assert(fs.existsSync(blob), `产物仓库缺少 blob：${blob}`);
      assert(fs.statSync(blob).size === midSize && (await sha256File(blob)) === midSha, "产物仓库 blob 内容与上传包不一致");
      assert((fs.statSync(blob).mode & 0o222) === 0, "产物仓库 blob 应为只读");
      // idempotent repeat complete
      const comp2 = await agentApi("POST", `/uploads/${midUploadId}/complete`, {}, token);
      assert(comp2.status === 200 && comp2.data.idempotent === true && comp2.data.artifactId === midSha, `重复 complete 应幂等：${comp2.status} ${comp2.text.slice(0, 140)}`);
      // deploy from artifactId (JSON)
      const dep = await agentApi("POST", `/apps/${midApp}/deploy`, { artifactId: midSha }, token);
      assert(dep.status === 200 && dep.data?.status === "succeeded" && dep.data.version === 1, `artifactId 发布失败：${dep.status} ${dep.text.slice(0, 260)}`);
      const relBlob = path.join(appDirOf("upload-mid"), "releases", "v1", "artifacts", "dist", "assets", "blob.bin");
      assert(fs.existsSync(relBlob), "releases/v1/artifacts/dist/assets/blob.bin 缺失");
      const srcBlob = path.join(midDir, "assets", "blob.bin");
      assert((await sha256File(relBlob)) === (await sha256File(srcBlob)), "发布后的产物内容与源文件不一致");
      // status of completed upload
      const stDone = await agentApi("GET", `/uploads/${midUploadId}`, undefined, token);
      assert(stDone.status === 200 && stDone.data.status === "completed" && stDone.data.artifactId === midSha, `完成态查询异常：${stDone.text.slice(0, 160)}`);
      return `uploadId=${midUploadId} totalChunks=${total} sha=${midSha.slice(0, 12)}… → 发布 v1 成功`;
    });

    await step("去重缓存：query 已存在 / init 自动跳过 / forceUpload 去重 / 重复发布 noop / 跨应用复用 / 控制台统计", async () => {
      const q = await agentApi("GET", `/artifacts/${midSha}`, undefined, token);
      assert(q.status === 200 && q.data.exists === true && q.data.artifactId === midSha && q.data.bundleId === midBundle.bundleId && q.data.sizeBytes === midSize, `artifact query 异常：${q.text.slice(0, 200)}`);
      const filesBefore = artifactBlobFiles().length;
      assert(filesBefore === 1, `产物仓库应只有 1 个 blob，实际 ${filesBefore}`);
      // init without forceUpload -> alreadyExists, no upload session created
      const skip = await agentApi("POST", "/uploads/init", { appId: midApp, size: midSize, sha256: midSha }, token);
      assert(skip.status === 200 && skip.data.alreadyExists === true && skip.data.dedupe === true && skip.data.uploadId === "" && skip.data.artifactId === midSha, `init 去重应自动跳过：${skip.status} ${skip.text.slice(0, 200)}`);
      // forceUpload -> full upload again, complete deduplicated
      const init2 = await agentApi("POST", "/uploads/init", { appId: midApp, size: midSize, sha256: midSha, chunkSize: 262144, forceUpload: true }, token);
      assert(init2.status === 201 && init2.data.uploadId && init2.data.uploadId !== midUploadId, `forceUpload init 异常：${init2.status} ${init2.text.slice(0, 160)}`);
      await uploadAllChunks(token, init2.data.uploadId, midBytes, init2.data.chunkSize);
      const comp = await agentApi("POST", `/uploads/${init2.data.uploadId}/complete`, {}, token);
      assert(comp.status === 200 && comp.data.ok && comp.data.deduplicated === true && comp.data.storedBytes === 0 && comp.data.artifactId === midSha, `重复内容 complete 应去重不重复存储：${comp.status} ${comp.text.slice(0, 220)}`);
      assert(comp.data.bundleId === midBundle.bundleId, "去重 complete 应复用已存 bundleId");
      assert(artifactBlobFiles().length === 1, `去重后产物仓库仍应只有 1 个 blob，实际 ${artifactBlobFiles().length}`);
      // deploy same artifact again -> noop, no new release
      const again = await agentApi("POST", `/apps/${midApp}/deploy`, { artifactId: midSha }, token);
      assert(again.status === 200 && again.data?.status === "noop" && again.data.version === 1, `重复发布应 noop：${again.status} ${again.text.slice(0, 220)}`);
      const rels = fs.readdirSync(path.join(appDirOf("upload-mid"), "releases")).filter((n) => !n.startsWith("."));
      assert(rels.length === 1 && rels[0] === "v1", `重复发布不应新建版本：${JSON.stringify(rels)}`);
      // cross-app reuse of cached artifact (no new blob)
      const stgRes = await agentApi("POST", "/apps/resolve", { name: "upload-mid", environment: "staging", stack: "static" }, token);
      assert(stgRes.status === 200 && stgRes.data?.app?.appId && stgRes.data.app.name === "upload-mid-staging", `staging 应用解析失败：${stgRes.text.slice(0, 160)}`);
      const app2 = stgRes.data.app.appId;
      const dep2 = await agentApi("POST", `/apps/${app2}/deploy`, { artifactId: midSha }, token);
      assert(dep2.status === 200 && dep2.data?.status === "succeeded" && dep2.data.version === 1, `跨应用复用产物发布失败：${dep2.status} ${dep2.text.slice(0, 220)}`);
      assert(artifactBlobFiles().length === 1, "跨应用复用不应复制产物 blob");
      // console stats
      const art = await consoleApi("GET", "/artifacts");
      assert(art.status === 200 && art.data.stats?.artifactCount === 1 && art.data.stats.totalBytes === midSize && art.data.stats.quotaBytes === 100 << 20, `console artifacts 统计异常：${JSON.stringify(art.data?.stats)}`);
      assert(art.data.items[0].dedupeHits >= 2, `dedupeHits 应累计：${art.data.items[0].dedupeHits}`);
      const ups = await consoleApi("GET", "/uploads");
      assert(ups.status === 200 && ups.data.items.some((u) => u.uploadId === midUploadId && u.status === "completed") && ups.data.items.some((u) => u.deduplicated === true), "console uploads 列表缺少记录");
      return `blob 1 份复用；init 跳过；forceUpload dedupe=true；重复发布 noop；跨应用复用 v1；dedupeHits=${art.data.items[0].dedupeHits}`;
    });

    await step("校验失败：整体 sha256 不符 → 422 ND_E_BUNDLE_HASH_MISMATCH 并清理；篡改包内文件 → 422；不写入产物仓库", async () => {
      const blobsBefore = artifactBlobFiles().length;
      // (a) overall sha mismatch: upload corrupted bytes under expected sha
      const init = await agentApi("POST", "/uploads/init", { appId: midApp, size: midSize, sha256: midSha, chunkSize: 131072, forceUpload: true }, token);
      assert(init.status === 201 && init.data.uploadId, `init 失败：${init.status} ${init.text.slice(0, 160)}`);
      const uid = init.data.uploadId;
      const tampered = Buffer.from(midBytes);
      tampered[tampered.length - 1] ^= 0xff;
      // upload chunks without per-chunk hash so only overall sha catches the corruption
      const cs = init.data.chunkSize;
      for (let i = 0; i < init.data.totalChunks; i++) {
        const part = tampered.subarray(i * cs, Math.min(tampered.length, (i + 1) * cs));
        const r = await putChunk(token, uid, i, part);
        assert(r.status === 200, `分块 ${i} 上传失败：${r.status} ${r.text.slice(0, 120)}`);
      }
      const comp = await agentApi("POST", `/uploads/${uid}/complete`, {}, token);
      assert(comp.status === 422 && comp.data?.code === "ND_E_BUNDLE_HASH_MISMATCH", `整体哈希不符应 422 ND_E_BUNDLE_HASH_MISMATCH：${comp.status} ${comp.text.slice(0, 200)}`);
      assert(comp.data.details?.scope === "artifact" && comp.data.details.expectedSha256 === midSha && comp.data.details.actualSha256 !== midSha, `哈希错误 details 异常：${JSON.stringify(comp.data.details)}`);
      assert(!fs.existsSync(path.join(deployRoot, "var", "lib", "nebula", "deploy", "uploads", uid)), "哈希失败后应清理分块目录");
      const st = await agentApi("GET", `/uploads/${uid}`, undefined, token);
      assert(st.status === 200 && st.data.status === "failed" && st.data.errorCode === "ND_E_BUNDLE_HASH_MISMATCH", `失败会话状态异常：${st.text.slice(0, 200)}`);
      const afterPut = await putChunk(token, uid, 0, midBytes.subarray(0, cs));
      assert(afterPut.status === 409 && afterPut.data?.code === "ND_E_UPLOAD_STATUS", `失败会话不应再接受分块：${afterPut.status} ${afterPut.text.slice(0, 120)}`);
      const afterComp = await agentApi("POST", `/uploads/${uid}/complete`, {}, token);
      assert(afterComp.status === 409 && afterComp.data?.code === "ND_E_UPLOAD_STATUS", `失败会话 complete 应 409：${afterComp.status} ${afterComp.text.slice(0, 120)}`);

      // (b) valid overall sha256 but tampered artifact inside package -> extraction/verify fails
      const smallDir = makeStaticProject("upload-tamper", { blobBytes: 0 });
      const smallPack = await packProject(smallDir);
      const smallBundleRaw = fs.readFileSync(smallPack.bundlePath);
      const badTar = zlib.gzipSync(
        buildTarRaw({
          "bundle.json": smallBundleRaw,
          "artifacts/dist/index.html": Buffer.from("<!doctype html><h1>tampered-by-attacker</h1>"),
        }),
      );
      const badSha = sha256(badTar);
      const initB = await agentApi("POST", "/uploads/init", { size: badTar.length, sha256: badSha, chunkSize: 65536 }, token);
      assert(initB.status === 201 && initB.data.uploadId, `init(tampered) 失败：${initB.status} ${initB.text.slice(0, 160)}`);
      await uploadAllChunks(token, initB.data.uploadId, badTar, initB.data.chunkSize);
      const compB = await agentApi("POST", `/uploads/${initB.data.uploadId}/complete`, {}, token);
      assert(compB.status === 422 && ["ND_E_BUNDLE_HASH_MISMATCH", "ND_E_BUNDLE_INVALID"].includes(compB.data?.code), `篡改包应 422：${compB.status} ${compB.text.slice(0, 200)}`);
      assert(!fs.existsSync(artifactBlobPath(badSha)), "校验失败不应写入产物仓库");
      assert(!fs.existsSync(path.join(deployRoot, "var", "lib", "nebula", "deploy", "uploads", initB.data.uploadId)), "篡改包失败后应清理分块目录");
      assert(artifactBlobFiles().length === blobsBefore, `产物仓库 blob 数不应变化：${artifactBlobFiles().length} vs ${blobsBefore}`);
      // no leftover verify temp dirs
      const tmpRoot = path.join(deployRoot, "var", "lib", "nebula", "deploy", "tmp");
      const leftovers = fs.existsSync(tmpRoot) ? fs.readdirSync(tmpRoot).filter((n) => n.startsWith("upload-verify-")) : [];
      assert(leftovers.length === 0, `校验临时目录未清理：${JSON.stringify(leftovers)}`);
      return "整体 sha 不符 422 + 包内篡改 422，临时目录/分块清理干净、产物仓库未污染";
    });

    await step("abort / 过期会话清理 / 配额与大小上限 / 孤儿临时文件清理", async () => {
      // abort
      const init = await agentApi("POST", "/uploads/init", { appId: midApp, size: midSize, sha256: midSha, chunkSize: 131072, forceUpload: true }, token);
      assert(init.status === 201 && init.data.uploadId, `init(abort) 失败：${init.status}`);
      const uid = init.data.uploadId;
      await uploadAllChunks(token, uid, midBytes, init.data.chunkSize, Array.from({ length: init.data.totalChunks - 2 }, (_, i) => i));
      const ab = await agentApi("POST", `/uploads/${uid}/abort`, {}, token);
      assert(ab.status === 200 && ab.data.ok && ab.data.status === "aborted", `abort 失败：${ab.status} ${ab.text.slice(0, 140)}`);
      assert(!fs.existsSync(path.join(deployRoot, "var", "lib", "nebula", "deploy", "uploads", uid)), "abort 后应清理分块目录");
      const putAfter = await putChunk(token, uid, 0, midBytes.subarray(0, 131072));
      assert(putAfter.status === 409 && putAfter.data?.code === "ND_E_UPLOAD_ABORTED", `abort 后分块应 409 ND_E_UPLOAD_ABORTED：${putAfter.status} ${putAfter.text.slice(0, 120)}`);
      const compAfter = await agentApi("POST", `/uploads/${uid}/complete`, {}, token);
      assert(compAfter.status === 409 && compAfter.data?.code === "ND_E_UPLOAD_ABORTED", `abort 后 complete 应 409：${compAfter.status} ${compAfter.text.slice(0, 120)}`);
      const ab2 = await agentApi("POST", `/uploads/${uid}/abort`, {}, token);
      assert(ab2.status === 200 && ab2.data.alreadyAborted === true, `重复 abort 应幂等：${ab2.status} ${ab2.text.slice(0, 120)}`);
      const stAb = await agentApi("GET", `/uploads/${uid}`, undefined, token);
      assert(stAb.status === 200 && stAb.data.status === "aborted", `abort 状态查询异常：${stAb.text.slice(0, 140)}`);

      // expiry via cleanup: create session, upload 1 chunk, backdate expires_at, run console cleanup
      const initE = await agentApi("POST", "/uploads/init", { size: midSize, sha256: midSha, chunkSize: 262144, forceUpload: true }, token);
      assert(initE.status === 201 && initE.data.uploadId, `init(expire) 失败：${initE.status}`);
      const uidE = initE.data.uploadId;
      const p0 = await putChunk(token, uidE, 0, midBytes.subarray(0, 262144));
      assert(p0.status === 200, "过期测试分块上传失败");
      const db = new DatabaseSync(path.join(dataDir, "nebula.db"));
      db.prepare("UPDATE nd_uploads SET expires_at=? WHERE id=?").run("2020-01-01T00:00:00.000Z", uidE);
      db.close();
      const cl = await consoleApi("POST", "/uploads/cleanup", {});
      assert(cl.status === 200 && cl.data.ok && cl.data.result.expiredUploads >= 1, `cleanup 未标记过期会话：${cl.text.slice(0, 200)}`);
      assert(!fs.existsSync(path.join(deployRoot, "var", "lib", "nebula", "deploy", "uploads", uidE)), "cleanup 后过期会话分块目录应删除");
      const stExp = await agentApi("GET", `/uploads/${uidE}`, undefined, token);
      assert(stExp.status === 410 && stExp.data?.code === "ND_E_UPLOAD_EXPIRED", `过期会话查询应 410：${stExp.status} ${stExp.text.slice(0, 140)}`);
      const putExp = await putChunk(token, uidE, 1, midBytes.subarray(262144, 524288));
      assert(putExp.status === 410 && putExp.data?.code === "ND_E_UPLOAD_EXPIRED", `过期会话分块应 410：${putExp.status} ${putExp.text.slice(0, 140)}`);

      // lazy expiry on status access (without cleanup endpoint)
      const initE2 = await agentApi("POST", "/uploads/init", { size: midSize, sha256: midSha, chunkSize: 262144, forceUpload: true }, token);
      assert(initE2.status === 201 && initE2.data.uploadId, `init(expire2) 失败：${initE2.status}`);
      const db2 = new DatabaseSync(path.join(dataDir, "nebula.db"));
      db2.prepare("UPDATE nd_uploads SET expires_at=? WHERE id=?").run("2020-01-01T00:00:00.000Z", initE2.data.uploadId);
      db2.close();
      const stExp2 = await agentApi("GET", `/uploads/${initE2.data.uploadId}`, undefined, token);
      assert(stExp2.status === 410 && stExp2.data?.code === "ND_E_UPLOAD_EXPIRED", `懒过期状态查询应 410：${stExp2.status} ${stExp2.text.slice(0, 140)}`);

      // orphan temp file + orphan upload dir cleanup (backdated mtime)
      const artRoot = artifactsRoot();
      const staleTmp = path.join(artRoot, ".tmp-stale-test-" + Date.now());
      fs.writeFileSync(staleTmp, "old-temp");
      const oldTime = new Date(Date.now() - 3 * 3600 * 1000);
      fs.utimesSync(staleTmp, oldTime, oldTime);
      const orphanDir = path.join(deployRoot, "var", "lib", "nebula", "deploy", "uploads", "upl_orphan_" + Date.now());
      fs.mkdirSync(orphanDir, { recursive: true });
      fs.writeFileSync(path.join(orphanDir, "0.part"), "x");
      fs.utimesSync(orphanDir, oldTime, oldTime);
      const cl2 = await consoleApi("POST", "/uploads/cleanup", {});
      assert(cl2.status === 200 && cl2.data.result.removedTempFiles >= 1 && cl2.data.result.removedStaleUploadDirs >= 1, `孤儿清理计数异常：${JSON.stringify(cl2.data.result)}`);
      assert(!fs.existsSync(staleTmp) && !fs.existsSync(orphanDir), "孤儿临时文件/目录应被清理");

      // size limit (max upload 256MB) and quota (100MB, existing artifact ~1MB)
      const tooBig = await agentApi("POST", "/uploads/init", { size: 300 * 1024 * 1024, sha256: "a".repeat(64) }, token);
      assert(tooBig.status === 413 && tooBig.data?.code === "ND_E_TOO_LARGE", `超过上传上限应 413 ND_E_TOO_LARGE：${tooBig.status} ${tooBig.text.slice(0, 140)}`);
      const quota = await agentApi("POST", "/uploads/init", { size: 110 * 1024 * 1024, sha256: "b".repeat(64) }, token);
      assert(quota.status === 413 && quota.data?.code === "ND_E_QUOTA" && quota.data.details?.scope === "artifacts", `超过磁盘配额应 413 ND_E_QUOTA：${quota.status} ${quota.text.slice(0, 160)}`);
      const badChunk = await agentApi("POST", "/uploads/init", { size: midSize, sha256: midSha, chunkSize: 1024, forceUpload: true }, token);
      assert(badChunk.status === 400 && badChunk.data?.code === "ND_E_VALIDATION", `非法 chunkSize 应 400：${badChunk.status} ${badChunk.text.slice(0, 120)}`);
      return "abort 幂等、过期 410 + cleanup、孤儿清理、ND_E_TOO_LARGE/ND_E_QUOTA 校验通过";
    });

    await step("本地 CLI 大包上传：32MB 随机文件自动分段 + flaky 代理断线重试 + 进度输出 + 发布", async () => {
      const bigDir = makeStaticProject("upload-big", { blobBytes: 32 * 1024 * 1024, blobSeed: 33 });
      const login = await cliJson(bigDir, ["login", "--server", BASE, "--token", cliToken]);
      assert(login.code === 0 && login.data?.ok, `CLI login 失败：${login.stderr}`);
      const pack = await packProject(bigDir);
      const pkgPath = pack.packagePath;
      const st = fs.statSync(pkgPath);
      assert(st.size > 20 * 1024 * 1024, `大包应 >20MB，实际 ${(st.size / 1048576).toFixed(1)}MB`);
      const srcBlobSha = await sha256File(path.join(bigDir, "assets", "blob.bin"));

      flaky = await startFlakyProxy();
      const r = await cliJson(bigDir, ["deploy", "--package", pkgPath, "--server", flaky.url]);
      assert(r.code === 0, `大包 deploy 失败（exit=${r.code}）：${(r.stdout || r.stderr).slice(0, 600)}`);
      const d = r.data;
      assert(d?.status === "succeeded" && d.version === 1, `大包发布应成功 v1：${JSON.stringify(d).slice(0, 300)}`);
      const up = d.upload || {};
      assert(up.chunked === true && !up.single, `大包应走分段上传：${JSON.stringify(up)}`);
      const pkgByteSha = await sha256File(pkgPath);
      assert(up.sizeBytes === st.size && up.sha256 === pkgByteSha && up.artifactId, `upload 信息异常：${JSON.stringify(up)}`);
      assert(up.artifactId === pkgByteSha, "artifactId 应为产物内容 sha256");
      assert(up.totalChunks >= 2 && up.uploadedChunks === up.totalChunks, `分块数异常：${JSON.stringify(up)}`);
      assert(up.deduplicated === false && up.resumed === false, `首次大包上传不应去重/续传：${JSON.stringify(up)}`);
      assert(flaky.stats.dropped === 1, `flaky 代理应丢弃一次分块请求：${JSON.stringify(flaky.stats)}`);
      assert(flaky.stats.chunkPuts >= up.totalChunks + 1, `断线后应重试分块（chunkPuts=${flaky.stats.chunkPuts}, total=${up.totalChunks}）`);
      assert(/上传中/.test(r.stderr) && /重试/.test(r.stderr), `CLI 应输出进度与重试提示：${r.stderr.slice(-500)}`);
      const relBlob = path.join(appDirOf("upload-big"), "releases", "v1", "artifacts", "dist", "assets", "blob.bin");
      assert(fs.existsSync(relBlob) && fs.statSync(relBlob).size === 32 * 1024 * 1024, "releases 大文件缺失或大小不符");
      assert((await sha256File(relBlob)) === srcBlobSha, "发布后 32MB 文件 sha256 与源文件不一致");
      assert(fs.existsSync(artifactBlobPath(up.artifactId)), "大包产物应写入产物仓库");
      bigPkgInfo = { dir: bigDir, pkgPath, sha: up.artifactId, size: st.size, uploadId: up.uploadId };
      const statsSummary = `chunkPuts=${flaky.stats.chunkPuts} dropped=${flaky.stats.dropped}`;
      await flaky.close();
      flaky = null;
      return `32MB 包 ${up.totalChunks} 块，断线重试后发布成功（${statsSummary}，stderr 含进度/重试）`;
    });

    await step("本地 CLI 去重跳过上传 & 小包仍走单请求 multipart", async () => {
      assert(bigPkgInfo, "前置大包测试未完成");
      const before = await consoleApi("GET", "/uploads");
      const beforeCount = before.data.items.length;
      const r = await cliJson(bigPkgInfo.dir, ["deploy", "--package", bigPkgInfo.pkgPath]);
      assert(r.code === 0, `重复大包 deploy 失败：${(r.stdout || r.stderr).slice(0, 400)}`);
      assert(r.data?.status === "noop", `相同产物重复发布应 noop：${JSON.stringify(r.data).slice(0, 200)}`);
      const up = r.data.upload || {};
      assert(up.chunked === true && up.skippedUpload === true && up.deduplicated === true && up.artifactId === bigPkgInfo.sha, `CLI 应先 query 已存在并跳过上传：${JSON.stringify(up)}`);
      assert(!r.data.uploadId && !up.uploadId, "跳过上传不应创建新会话");
      const after = await consoleApi("GET", "/uploads");
      assert(after.data.items.length === beforeCount, `跳过上传不应新增 upload 会话：${beforeCount} → ${after.data.items.length}`);
      // artifact blob still 1 for this sha
      assert(fs.existsSync(artifactBlobPath(bigPkgInfo.sha)), "大包 blob 应保留");

      // small project normal deploy -> single multipart request, no upload session
      const smallDir = makeStaticProject("upload-small");
      const login = await cliJson(smallDir, ["login", "--server", BASE, "--token", cliToken]);
      assert(login.code === 0, "small login 失败");
      const beforeU = (await consoleApi("GET", "/uploads")).data.items.length;
      const d = await cliJson(smallDir, ["deploy"]);
      assert(d.code === 0 && d.data?.status === "succeeded" && d.data.version === 1, `小包单请求发布失败：${(d.stdout || d.stderr).slice(0, 400)}`);
      assert(d.data.upload?.chunked === false && d.data.upload?.single === true, `小包应走单请求：${JSON.stringify(d.data.upload)}`);
      const afterU = (await consoleApi("GET", "/uploads")).data.items.length;
      assert(afterU === beforeU, "小包单请求不应创建上传会话");
      return `重复大包跳过上传（noop）；小包单请求发布 v1 成功且未创建分段会话`;
    });

    await step("本地 CLI 断点续传：预传部分分块后 deploy 仅补传剩余分块并完成发布", async () => {
      const dir = makeStaticProject("upload-resume", { blobBytes: 12 * 1024 * 1024, blobSeed: 55 });
      const login = await cliJson(dir, ["login", "--server", BASE, "--token", cliToken]);
      assert(login.code === 0, "resume login 失败");
      const pack = await packProject(dir);
      const pkgPath = pack.packagePath;
      const pkgBuf = fs.readFileSync(pkgPath);
      const sha = await sha256File(pkgPath);
      const size = pkgBuf.length;
      const appId = await resolveApp(cliToken, "upload-resume");
      const chunkSize = 1048576;
      const init = await agentApi("POST", "/uploads/init", { appId, fileName: "resume.ndpack", size, sha256: sha, chunkSize, forceUpload: true }, cliToken);
      assert(init.status === 201 && init.data.uploadId, `resume init 失败：${init.status} ${init.text.slice(0, 160)}`);
      const preUploadId = init.data.uploadId;
      const total = init.data.totalChunks;
      assert(total >= 8, `续传测试包应至少 8 块，实际 ${total}`);
      const preChunks = 4;
      for (let i = preChunks - 1; i >= 0; i--) {
        const part = pkgBuf.subarray(i * chunkSize, (i + 1) * chunkSize);
        const pr = await putChunk(cliToken, preUploadId, i, part, { chunkSha: sha256(part) });
        assert(pr.status === 200, `预传分块 ${i} 失败：${pr.status} ${pr.text.slice(0, 120)}`);
      }
      const stPre = await agentApi("GET", `/uploads/${preUploadId}`, undefined, cliToken);
      assert(stPre.status === 200 && stPre.data.receivedChunks === preChunks, `预传状态异常：${stPre.text.slice(0, 160)}`);

      const r = await cliJson(dir, ["deploy", "--package", pkgPath]);
      assert(r.code === 0, `续传 deploy 失败（exit=${r.code}）：${(r.stdout || r.stderr).slice(0, 600)}`);
      assert(r.data?.status === "succeeded" && r.data.version === 1, `续传发布应成功 v1：${JSON.stringify(r.data).slice(0, 260)}`);
      const up = r.data.upload || {};
      assert(up.chunked === true && up.resumed === true && up.uploadId === preUploadId, `CLI 应复用同一 uploadId 继续上传：${JSON.stringify(up)}`);
      assert(up.uploadedChunks === total - preChunks, `CLI 应只补传剩余 ${total - preChunks} 块，实际上传 ${up.uploadedChunks} 块`);
      assert(up.artifactId === sha && up.totalChunks === total, "续传 upload 信息异常");
      assert(/断点续传/.test(r.stderr), `CLI 应提示断点续传：${r.stderr.slice(-400)}`);
      const db = new DatabaseSync(path.join(dataDir, "nebula.db"), { readOnly: true });
      const row = db.prepare("SELECT status, received_chunks, total_chunks, artifact_sha256 FROM nd_uploads WHERE id=?").get(preUploadId);
      db.close();
      assert(row && row.status === "completed" && row.received_chunks === total && row.total_chunks === total && row.artifact_sha256 === sha, `服务端会话状态异常：${JSON.stringify(row)}`);
      const relBlob = path.join(appDirOf("upload-resume"), "releases", "v1", "artifacts", "dist", "assets", "blob.bin");
      assert(fs.existsSync(relBlob) && (await sha256File(relBlob)) === (await sha256File(path.join(dir, "assets", "blob.bin"))), "续传发布后的文件内容不一致");
      return `预传 ${preChunks}/${total} 块 → CLI 复用 ${preUploadId} 只补传 ${total - preChunks} 块并发布 v1`;
    });
  } catch (err) {
    record("脚本执行", false, err instanceof Error ? err.message : String(err));
  } finally {
    if (flaky) {
      try {
        await flaky.close();
      } catch {
        /* ignore */
      }
    }
    await stopServer();
    try {
      for (const entry of fs.readdirSync("/proc")) {
        if (!/^\d+$/.test(entry)) continue;
        const pid = Number(entry);
        if (pid === process.pid) continue;
        try {
          const envRaw = fs.readFileSync(`/proc/${pid}/environ`, "utf8");
          if (envRaw.includes(`DATA_DIR=${deployRoot}`)) process.kill(pid, "SIGKILL");
        } catch {
          /* ignore */
        }
      }
    } catch {
      /* ignore */
    }
    await sleep(150);
    if (!KEEP_DATA) {
      const rmTree = (dir) => {
        if (!dir || !fs.existsSync(dir)) return;
        const fix = (p) => {
          try {
            const st = fs.lstatSync(p);
            if (st.isDirectory()) {
              fs.chmodSync(p, 0o755);
              for (const e of fs.readdirSync(p)) fix(path.join(p, e));
            } else if (!st.isSymbolicLink()) {
              fs.chmodSync(p, 0o644);
            }
          } catch {
            /* ignore */
          }
        };
        fix(dir);
        fs.rmSync(dir, { recursive: true, force: true });
      };
      for (const d of tmpDirs) rmTree(d);
    } else {
      console.log(`[keep] 保留临时目录：${tmpDirs.join(", ")}`);
    }
  }
  const passed = results.filter((r) => r.ok).length;
  const failed = results.filter((r) => !r.ok);
  console.log(`\n[结果] ${passed}/${results.length} 通过${failed.length ? `，${failed.length} 失败` : ""}`);
  if (failed.length) {
    for (const f of failed) console.log(`  ✘ ${f.name} — ${f.detail}`);
    process.exit(1);
  }
}

/* ------------------------------ 最小 tar 构造（篡改包测试） ------------------------------ */
function buildTarRaw(entries) {
  const blocks = [];
  for (const [name, content] of Object.entries(entries)) {
    const data = Buffer.isBuffer(content) ? content : Buffer.from(String(content));
    const hdr = Buffer.alloc(512);
    hdr.write(name, 0, 100, "utf8");
    hdr.write("0000644\0", 100, 8, "ascii");
    hdr.write("0000000\0", 108, 8, "ascii");
    hdr.write("0000000\0", 116, 8, "ascii");
    hdr.write(data.length.toString(8).padStart(11, "0") + "\0", 124, 12, "ascii");
    hdr.write(Math.floor(Date.now() / 1000).toString(8).padStart(11, "0") + "\0", 136, 12, "ascii");
    hdr.write("        ", 148, 8, "ascii");
    hdr.write("0", 156, 1, "ascii");
    hdr.write("ustar\0", 257, 6, "ascii");
    hdr.write("00", 263, 2, "ascii");
    let sum = 0;
    for (let i = 0; i < 512; i++) sum += hdr[i];
    hdr.write(sum.toString(8).padStart(6, "0") + "\0 ", 148, 8, "ascii");
    const pad = (512 - (data.length % 512)) % 512;
    blocks.push(hdr, data, Buffer.alloc(pad));
  }
  blocks.push(Buffer.alloc(1024));
  return Buffer.concat(blocks);
}

main();
