#!/usr/bin/env node
/**
 * 网盘 / 对象存储（Storage）Go 后端端到端验证脚本。
 *
 * 用法：
 *   node scripts/verify-storage.mjs              # 自动构建 /tmp/nebula-s，启动 s3rver + 服务，跑完清理
 *   node scripts/verify-storage.mjs --no-build   # 复用已构建的 /tmp/nebula-s
 *
 * 前置：
 *   - 本机 127.0.0.1:22 可通过 ~/.ssh/id_ed25519 免密登录 ubuntu
 *   - s3rver 安装于 /tmp/nebula-s3rver-tool/node_modules/s3rver（Node 包）
 *   - Node 24 需要 NODE_OPTIONS=--openssl-legacy-provider 才能让 s3rver 的分页 token（DES）工作
 */
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const BIN = "/tmp/nebula-s";
const DATA_DIR = "/tmp/nebula-s-data";
const PORT = Number(process.env.PORT || 3194);
const BASE = `http://127.0.0.1:${PORT}`;
let S3_PORT = Number(process.env.S3_PORT || 4568);
const S3_DATA = "/tmp/nebula-s3-data";
const S3RVER_BIN = "/tmp/nebula-s3rver-tool/node_modules/s3rver/bin/s3rver.js";
const SRC_DIR = "/tmp/nebula-s-src";
const DST_DIR = "/tmp/nebula-s-dst";
const BUCKET = "nebula-test";
const args = new Set(process.argv.slice(2));
const NO_BUILD = args.has("--no-build");

const results = [];
function check(name, ok, detail = "") {
  results.push({ name, ok: Boolean(ok), detail });
  console.log(`${ok ? "\x1b[32mPASS\x1b[0m" : "\x1b[31mFAIL\x1b[0m"}  ${name}${detail ? ` — ${detail}` : ""}`);
}
function assert(name, cond, detail = "") {
  check(name, cond, cond ? "" : detail);
  return Boolean(cond);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function api(method, p, body, headers = {}) {
  const res = await fetch(`${BASE}${p}`, {
    method,
    headers: body !== undefined ? { "Content-Type": "application/json", ...headers } : headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  let json = null;
  try {
    json = await res.json();
  } catch {
    /* ignore */
  }
  return { status: res.status, json };
}

function isPortOpen(port) {
  return new Promise((resolve) => {
    const s = net.connect({ port, host: "127.0.0.1" });
    s.once("connect", () => {
      s.destroy();
      resolve(true);
    });
    s.once("error", () => resolve(false));
  });
}

async function waitPort(port, timeoutMs = 10000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await isPortOpen(port)) return true;
    await sleep(120);
  }
  return false;
}

/* ------------------------------ 进程管理 ------------------------------ */

let serverProc = null;
let s3rverProc = null;

function startS3rver() {
  fs.rmSync(S3_DATA, { recursive: true, force: true });
  fs.mkdirSync(S3_DATA, { recursive: true });
  const logFd = fs.openSync("/tmp/nebula-s3rver.log", "w");
  s3rverProc = spawn(
    process.execPath,
    [S3RVER_BIN, "-d", S3_DATA, "-a", "127.0.0.1", "-p", String(S3_PORT), "--silent", "--configure-bucket", BUCKET],
    {
      env: { ...process.env, NODE_OPTIONS: `${process.env.NODE_OPTIONS || ""} --openssl-legacy-provider`.trim() },
      stdio: ["ignore", logFd, logFd],
      detached: false,
    },
  );
}

function startServer() {
  const logFd = fs.openSync("/tmp/nebula-s.log", "w");
  serverProc = spawn(BIN, [], {
    env: {
      ...process.env,
      DATA_DIR,
      PORT: String(PORT),
      HOST: "127.0.0.1",
      NEBULA_AUTH_DISABLED: "1",
      NEBULA_STORAGE_TEST_MODE: "1",
      STORAGE_SCHEDULER_INTERVAL_MS: "500",
      NEBULA_WEB_DIR: path.join(ROOT, "dist", "web"),
    },
    stdio: ["ignore", logFd, logFd],
    detached: false,
  });
}

async function stopProc(proc) {
  if (!proc) return;
  try {
    proc.kill("SIGTERM");
  } catch {
    /* ignore */
  }
  for (let i = 0; i < 30; i++) {
    if (proc.exitCode !== null) return;
    await sleep(100);
  }
  try {
    proc.kill("SIGKILL");
  } catch {
    /* ignore */
  }
}

async function waitHealth(timeoutMs = 10000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const r = await api("GET", "/api/health");
      if (r.status === 200 && r.json?.ok) return true;
    } catch {
      /* retry */
    }
    await sleep(150);
  }
  return false;
}

async function pollJob(jobId, predicate, timeoutMs = 30000) {
  const start = Date.now();
  let last = null;
  while (Date.now() - start < timeoutMs) {
    const r = await api("GET", `/api/storage/transfer/${encodeURIComponent(jobId)}`);
    if (r.status === 200 && r.json?.job) {
      last = r.json.job;
      if (predicate(last)) return last;
    }
    await sleep(150);
  }
  return last;
}

async function browseAll(connId, prefix, bucket = BUCKET) {
  const all = [];
  let token = "";
  let guard = 0;
  const folders = [];
  const objects = [];
  do {
    const qs = new URLSearchParams({ prefix, bucket });
    if (token) qs.set("continuationToken", token);
    const r = await api("GET", `/api/storage/connections/${connId}/browse?${qs.toString()}`);
    if (r.status !== 200) throw new Error(`browse 失败: ${r.status} ${JSON.stringify(r.json)}`);
    folders.push(...(r.json.folders || []));
    objects.push(...(r.json.objects || []));
    all.push(r.json);
    token = r.json.nextToken || "";
    guard += 1;
    if (guard > 50) break;
  } while (token);
  return { folders, objects, pages: all };
}

async function listAllKeys(connId, prefix, bucket = BUCKET) {
  const qs = new URLSearchParams({ prefix, delimiter: "", bucket, maxKeys: "1000" });
  const r = await api("GET", `/api/storage/connections/${connId}/browse?${qs.toString()}`);
  return (r.json?.objects || []).map((o) => o.key);
}

/* ------------------------------ 主流程 ------------------------------ */

const cleanup = {
  connIds: [],
  backupIds: [],
  hostIds: [],
};

async function cleanupAll() {
  for (const id of cleanup.backupIds) {
    try {
      await api("DELETE", `/api/storage/backups/${encodeURIComponent(id)}`);
    } catch {
      /* ignore */
    }
  }
  for (const id of cleanup.connIds) {
    try {
      await api("DELETE", `/api/storage/connections/${encodeURIComponent(id)}`);
    } catch {
      /* ignore */
    }
  }
  for (const id of cleanup.hostIds) {
    try {
      await api("DELETE", `/api/hosts/${encodeURIComponent(id)}`);
    } catch {
      /* ignore */
    }
  }
  await stopProc(serverProc);
  serverProc = null;
  await stopProc(s3rverProc);
  s3rverProc = null;
  for (const dir of [DATA_DIR, S3_DATA, SRC_DIR, DST_DIR, "/tmp/nebula-s-dst2"]) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
}

async function main() {
  fs.rmSync(DATA_DIR, { recursive: true, force: true });
  fs.rmSync(SRC_DIR, { recursive: true, force: true });
  fs.rmSync(DST_DIR, { recursive: true, force: true });
  if (!NO_BUILD) {
    const build = spawnSync("go", ["build", "-o", BIN, "./cmd/nebula"], { cwd: ROOT, encoding: "utf8" });
    if (build.status !== 0) {
      console.error(build.stdout, build.stderr);
      check("go build -o /tmp/nebula-s ./cmd/nebula", false, "构建失败");
      return;
    }
  }
  check("go build", true);

  if (!fs.existsSync(S3RVER_BIN)) {
    check("s3rver 可用", false, `未找到 ${S3RVER_BIN}`);
    return;
  }
  // 端口 4568 可能被并行 worker 的 s3rver 占用：若未显式指定 S3_PORT 且端口已被占用，则挑选空闲端口。
  if (!process.env.S3_PORT && (await isPortOpen(S3_PORT))) {
    let picked = 0;
    for (let p = 4569; p < 4620; p++) {
      if (!(await isPortOpen(p))) {
        picked = p;
        break;
      }
    }
    if (picked) {
      console.log(`INFO  端口 ${S3_PORT} 已被占用，改用空闲端口 ${picked}`);
      S3_PORT = picked;
    }
  }
  startS3rver();
  const s3up = await waitPort(S3_PORT);
  const s3alive = s3rverProc && s3rverProc.exitCode === null;
  if (!assert("启动 s3rver（127.0.0.1:" + S3_PORT + "）", s3up && s3alive, s3alive ? "端口未监听" : "s3rver 进程已退出（端口冲突？）")) return;

  startServer();
  const healthy = await waitHealth();
  if (!assert("服务启动 /api/health", healthy, "健康检查超时")) return;

  /* ---------- 准备测试主机 ---------- */
  const privateKey = fs.readFileSync(path.join(os.homedir(), ".ssh", "id_ed25519"), "utf8");
  let r = await api("POST", "/api/hosts", {
    name: "storage-test-host",
    host: "127.0.0.1",
    port: 22,
    username: "ubuntu",
    authType: "privateKey",
    privateKey,
  });
  if (!assert("创建 127.0.0.1 测试主机", r.status === 201 && r.json?.host?.id, JSON.stringify(r.json))) return;
  const hostId = r.json.host.id;
  cleanup.hostIds.push(hostId);

  /* ---------- 1. 连接 CRUD 与测试 ---------- */
  const connPayload = {
    name: "verify-s3",
    provider: "custom",
    endpoint: `http://127.0.0.1:${S3_PORT}`,
    region: "us-east-1",
    accessKeyId: "S3RVER",
    secretAccessKey: "S3RVER",
    bucket: BUCKET,
    forcePathStyle: true,
  };
  r = await api("POST", "/api/storage/connections", connPayload);
  const conn = r.json?.connection;
  if (!assert("POST /connections → 201 { connection }", r.status === 201 && conn?.id?.startsWith("scn_") && conn?.hasSecret === true, `${r.status} ${JSON.stringify(r.json).slice(0, 200)}`)) return;
  cleanup.connIds.push(conn.id);
  assert("创建响应不含 secretAccessKey", !("secretAccessKey" in (conn || {})) && !JSON.stringify(r.json).includes("secretAccessKey"));
  assert("默认 color（custom=#22d3ee）", conn.color === "#22d3ee", conn.color);

  // 校验错误
  r = await api("POST", "/api/storage/connections", { name: "", provider: "nope" });
  assert("无效连接 → 400 { error, errors }", r.status === 400 && Array.isArray(r.json?.errors) && r.json.errors.length > 0 && /[\u4e00-\u9fa5]/.test(r.json?.error || ""), `${r.status} ${JSON.stringify(r.json)}`);

  r = await api("GET", "/api/storage/connections");
  const list = r.json?.connections || [];
  const found = list.find((c) => c.id === conn.id);
  assert("GET /connections → { connections } 且不泄露 secret", r.status === 200 && found && found.hasSecret === true && !("secretAccessKey" in found) && !JSON.stringify(r.json).includes("secretAccessKey"), JSON.stringify(r.json).slice(0, 200));
  // 数据库中 Secret 必须为 AES-GCM 密文（enc:v1: 前缀），派生密钥保存在 meta 表
  {
    const { DatabaseSync } = await import("node:sqlite");
    const db = new DatabaseSync(path.join(DATA_DIR, "nebula.db"));
    let secretCol = "";
    try {
      secretCol = db.prepare("SELECT secret_access_key FROM storage_connections WHERE id = ?").get(conn.id)?.secret_access_key || "";
    } finally {
      db.close();
    }
    assert("Secret 在 SQLite 中加密存储（enc:v1: 密文）", secretCol.startsWith("enc:v1:") && !secretCol.includes("S3RVER"), secretCol.slice(0, 30));
  }

  r = await api("GET", `/api/storage/connections/${conn.id}`);
  assert("GET /connections/{id} → { connection }", r.status === 200 && r.json?.connection?.id === conn.id && r.json?.connection?.hasSecret === true);

  // PATCH keepSecret
  r = await api("PATCH", `/api/storage/connections/${conn.id}`, { name: "verify-s3-renamed", notes: "keep", keepSecret: true });
  assert("PATCH keepSecret 保留密钥", r.status === 200 && r.json?.connection?.name === "verify-s3-renamed" && r.json?.connection?.hasSecret === true && r.json?.connection?.notes === "keep", JSON.stringify(r.json).slice(0, 200));

  // 草稿测试
  r = await api("POST", "/api/storage/connections/test", { ...connPayload, name: "draft" });
  assert("POST /connections/test（草稿）→ ok + latencyMs", r.status === 200 && r.json?.ok === true && typeof r.json?.latencyMs === "number", JSON.stringify(r.json));

  // 已保存连接测试
  r = await api("POST", `/api/storage/connections/${conn.id}/test`);
  assert("POST /connections/{id}/test → ok + connection.lastStatus=online", r.status === 200 && r.json?.ok === true && r.json?.connection?.lastStatus === "online" && typeof r.json?.connection?.lastCheckedAt === "string" && r.json?.error === undefined, JSON.stringify(r.json).slice(0, 300));

  // buckets
  r = await api("GET", `/api/storage/connections/${conn.id}/buckets`);
  assert("GET /buckets → { buckets, canList, bucket }", r.status === 200 && r.json?.canList === true && Array.isArray(r.json?.buckets) && r.json.buckets.includes(BUCKET) && r.json?.bucket === BUCKET, JSON.stringify(r.json));

  /* ---------- 2. 对象浏览与操作 ---------- */
  // 上传（含中文文件名 + 子目录）
  const form = new FormData();
  form.append("file", new Blob(["你好，对象存储!\nline2\n"], { type: "text/plain" }), "中文 文件.txt");
  const upRes = await fetch(`${BASE}/api/storage/connections/${conn.id}/upload?prefix=docs&bucket=${BUCKET}`, { method: "POST", body: form });
  const upJson = await upRes.json();
  assert("POST /upload multipart → { ok, count, uploaded }", upRes.status === 200 && upJson?.ok === true && upJson?.count === 1 && upJson?.uploaded?.[0]?.key === "docs/中文 文件.txt" && upJson?.uploaded?.[0]?.size > 0, JSON.stringify(upJson));
  const uploadedKey = upJson?.uploaded?.[0]?.key || "docs/中文 文件.txt";

  // browse 看到
  r = await api("GET", `/api/storage/connections/${conn.id}/browse?prefix=docs&bucket=${BUCKET}`);
  const seenObj = (r.json?.objects || []).find((o) => o.key === uploadedKey);
  assert("browse 看到上传对象（connectionId/bucket/prefix/objects）", r.status === 200 && r.json?.connectionId === conn.id && r.json?.prefix === "docs/" && seenObj && seenObj.size === upJson?.uploaded?.[0]?.size && seenObj?.lastModified && seenObj?.etag, JSON.stringify(r.json).slice(0, 300));

  // download 内容一致
  let dlRes = await fetch(`${BASE}/api/storage/connections/${conn.id}/download?key=${encodeURIComponent(uploadedKey)}&bucket=${BUCKET}`);
  let dlText = await dlRes.text();
  assert("GET /download 内容一致 + Content-Disposition", dlRes.status === 200 && dlText === "你好，对象存储!\nline2\n" && /attachment/.test(dlRes.headers.get("content-disposition") || ""), `${dlRes.status} ${dlText.slice(0, 40)} ${dlRes.headers.get("content-disposition")}`);

  // presign 后直接 GET
  r = await api("POST", `/api/storage/connections/${conn.id}/presign`, { key: uploadedKey, bucket: BUCKET, expiresSec: 600, download: true });
  const presign = r.json;
  assert("POST /presign → { url, expiresAt, expiresSec, key, bucket }", r.status === 200 && typeof presign?.url === "string" && presign?.expiresSec === 600 && presign?.key === uploadedKey && presign?.bucket === BUCKET && typeof presign?.expiresAt === "string", JSON.stringify(r.json).slice(0, 200));
  let presignOk = false;
  let presignBody = "";
  if (presign?.url) {
    const pr = await fetch(presign.url);
    presignBody = await pr.text();
    presignOk = pr.status === 200 && presignBody === dlText && /attachment/.test(pr.headers.get("content-disposition") || "");
  }
  assert("presign URL 直接 GET 成功", presignOk, presignBody.slice(0, 60));

  // mkdir
  r = await api("POST", `/api/storage/connections/${conn.id}/mkdir`, { prefix: "docs", name: "子目录", bucket: BUCKET });
  assert("POST /mkdir → 201 { ok, key }", r.status === 201 && r.json?.ok === true && r.json?.key === "docs/子目录/", JSON.stringify(r.json));
  const mkdirKey = r.json?.key || "docs/子目录/";
  r = await api("GET", `/api/storage/connections/${conn.id}/browse?prefix=docs&bucket=${BUCKET}`);
  assert("browse 看到新建文件夹", (r.json?.folders || []).some((f) => f.prefix === "docs/子目录/" && f.name === "子目录"), JSON.stringify(r.json?.folders));

  // 上传第二文件用于重命名目录
  const form2 = new FormData();
  form2.append("file", new Blob(["nested-content\n"], { type: "text/plain" }), "nested.txt");
  const up2 = await (await fetch(`${BASE}/api/storage/connections/${conn.id}/upload?prefix=docs/子目录&bucket=${BUCKET}`, { method: "POST", body: form2 })).json();
  assert("上传到中文子目录", up2?.ok === true && up2?.uploaded?.[0]?.key === "docs/子目录/nested.txt", JSON.stringify(up2));

  // rename 文件
  r = await api("POST", `/api/storage/connections/${conn.id}/rename`, { fromKey: uploadedKey, toKey: "docs/renamed.txt", bucket: BUCKET });
  assert("POST /rename 单对象 → { ok, fromKey, toKey, copied:1 }", r.status === 200 && r.json?.ok === true && r.json?.copied === 1 && r.json?.toKey === "docs/renamed.txt", JSON.stringify(r.json));
  dlRes = await fetch(`${BASE}/api/storage/connections/${conn.id}/download?key=${encodeURIComponent("docs/renamed.txt")}&bucket=${BUCKET}`);
  assert("重命名后内容可下载", dlRes.status === 200 && (await dlRes.text()) === dlText);
  let oldStatus = (await fetch(`${BASE}/api/storage/connections/${conn.id}/download?key=${encodeURIComponent(uploadedKey)}&bucket=${BUCKET}`)).status;
  assert("重命名后旧 key 不存在", oldStatus === 404, `旧 key 状态 ${oldStatus}`);

  // rename 目录（前缀批量）
  r = await api("POST", `/api/storage/connections/${conn.id}/rename`, { fromKey: "docs/子目录/", toKey: "docs/子目录2/", bucket: BUCKET });
  assert("POST /rename 目录前缀 → copied>=1", r.status === 200 && r.json?.ok === true && r.json?.copied >= 1, JSON.stringify(r.json));
  const keysAfterDirRename = await listAllKeys(conn.id, "docs/子目录2/");
  assert("目录重命名后对象在新前缀下", keysAfterDirRename.includes("docs/子目录2/nested.txt") && !keysAfterDirRename.some((k) => k.startsWith("docs/子目录/")), JSON.stringify(keysAfterDirRename));

  // 分页（s3rver 需 --openssl-legacy-provider 才支持 continuation token）
  for (let i = 1; i <= 3; i++) {
    const f = new FormData();
    f.append("file", new Blob([`page-${i}\n`]), `p${i}.txt`);
    await fetch(`${BASE}/api/storage/connections/${conn.id}/upload?prefix=page&bucket=${BUCKET}`, { method: "POST", body: f });
  }
  const b1 = await api("GET", `/api/storage/connections/${conn.id}/browse?prefix=page&maxKeys=2&bucket=${BUCKET}`);
  const b2 = b1.json?.nextToken
    ? await api("GET", `/api/storage/connections/${conn.id}/browse?prefix=page&maxKeys=2&bucket=${BUCKET}&continuationToken=${encodeURIComponent(b1.json.nextToken)}`)
    : { status: 0, json: null };
  const allPageKeys = [...(b1.json?.objects || []), ...(b2.json?.objects || [])].map((o) => o.key);
  assert("browse 分页 token（truncated + nextToken）", b1.status === 200 && b1.json?.truncated === true && Boolean(b1.json?.nextToken) && b2.status === 200 && b2.json?.objects?.length >= 1 && allPageKeys.includes("page/p1.txt") && allPageKeys.includes("page/p3.txt"), `b1=${JSON.stringify(b1.json).slice(0, 160)} b2=${JSON.stringify(b2.json).slice(0, 160)}`);

  // delete（展开目录前缀）
  r = await api("POST", `/api/storage/connections/${conn.id}/delete`, { keys: ["docs/"], recursive: true, bucket: BUCKET });
  assert("POST /delete 递归删除目录前缀 → { ok, deleted, expandedKeys, keys }", r.status === 200 && r.json?.ok === true && r.json?.deleted >= 3 && r.json?.expandedKeys >= 3 && Array.isArray(r.json?.keys) && r.json.keys[0] === "docs/", JSON.stringify(r.json));
  r = await api("GET", `/api/storage/connections/${conn.id}/browse?prefix=docs&delimiter=&bucket=${BUCKET}`);
  assert("删除后 docs 前缀为空", r.status === 200 && (r.json?.objects || []).length === 0 && (r.json?.folders || []).length === 0, JSON.stringify(r.json).slice(0, 200));
  // 清理 page 前缀
  await api("POST", `/api/storage/connections/${conn.id}/delete`, { keys: ["page/"], recursive: true, bucket: BUCKET });

  /* ---------- 3. 远程主机 ↔ 对象存储 互传 ---------- */
  // 准备源目录：2 文件 + 子目录
  fs.mkdirSync(path.join(SRC_DIR, "sub"), { recursive: true });
  fs.writeFileSync(path.join(SRC_DIR, "a.txt"), "alpha content\n");
  fs.writeFileSync(path.join(SRC_DIR, "b.bin"), Buffer.from([0, 1, 2, 3, 255, 0x41, 0x42]));
  fs.writeFileSync(path.join(SRC_DIR, "sub", "c.txt"), "nested 中文\n");
  try {
    fs.symlinkSync(path.join(SRC_DIR, "a.txt"), path.join(SRC_DIR, "link.txt"));
  } catch {
    /* ignore */
  }

  r = await api("GET", `/api/storage/remote/list?hostId=${encodeURIComponent(hostId)}&path=${encodeURIComponent(SRC_DIR)}`);
  const names = (r.json?.entries || []).map((e) => e.name);
  assert("GET /remote/list → { hostId, hostName, path, parent, home, entries }", r.status === 200 && r.json?.hostId === hostId && r.json?.path === SRC_DIR && r.json?.parent === "/tmp" && Array.isArray(r.json?.entries) && names.includes("a.txt") && names.includes("sub") && (r.json.entries.find((e) => e.name === "sub")?.type === "dir") && (r.json.entries.find((e) => e.name === "a.txt")?.type === "file"), JSON.stringify(r.json).slice(0, 300));
  r = await api("GET", `/api/storage/remote/list?hostId=${encodeURIComponent(hostId)}&path=${encodeURIComponent("/tmp/no-such-dir-storage-xyz")}`);
  assert("remote/list 不存在路径 → 404 中文", r.status === 404 && /远程路径不存在/.test(r.json?.error || ""), `${r.status} ${r.json?.error}`);

  // to-cloud
  r = await api("POST", "/api/storage/transfer", {
    direction: "to-cloud",
    connectionId: conn.id,
    hostId,
    remotePath: SRC_DIR,
    prefix: "backup/run1",
    bucket: BUCKET,
  });
  const job1 = r.json?.job;
  assert("POST /transfer to-cloud → 202 { job }", r.status === 202 && /^job_[0-9a-f]{16}$/.test(job1?.id || "") && job1?.status === "queued" && job1?.type === "transfer" && job1?.direction === "to-cloud", `${r.status} ${JSON.stringify(r.json).slice(0, 200)}`);
  const done1 = await pollJob(job1.id, (j) => j.status === "success" || j.status === "failed" || j.status === "canceled");
  assert("to-cloud 任务 success（3 文件，跳过符号链接）", done1?.status === "success" && done1?.stats?.filesOk === 3 && done1?.stats?.filesFailed === 0 && done1?.totalFiles === 3 && done1?.completedFiles === 3 && done1?.transferredBytes === done1?.totalBytes && done1?.endedAt && Array.isArray(done1?.logs) && done1.logs.some((l) => l.level === "warn" && /符号链接/.test(l.message)), JSON.stringify({ s: done1?.status, stats: done1?.stats, logs: done1?.logs?.length }));

  const cloudKeys = await listAllKeys(conn.id, "backup/run1/");
  assert("browse 确认桶内有 3 个对象", cloudKeys.includes("backup/run1/a.txt") && cloudKeys.includes("backup/run1/b.bin") && cloudKeys.includes("backup/run1/sub/c.txt") && !cloudKeys.some((k) => k.endsWith("link.txt")), JSON.stringify(cloudKeys));

  // to-host
  r = await api("POST", "/api/storage/transfer", {
    direction: "to-host",
    connectionId: conn.id,
    hostId,
    remotePath: DST_DIR,
    prefix: "backup/run1",
    bucket: BUCKET,
  });
  const job2 = r.json?.job;
  assert("POST /transfer to-host → 202 { job }", r.status === 202 && job2?.direction === "to-host" && job2?.status === "queued", `${r.status} ${JSON.stringify(r.json).slice(0, 200)}`);
  const done2 = await pollJob(job2.id, (j) => j.status === "success" || j.status === "failed" || j.status === "canceled");
  assert("to-host 任务 success（3 文件）", done2?.status === "success" && done2?.stats?.filesOk === 3 && done2?.stats?.filesFailed === 0 && done2?.completedFiles === 3, JSON.stringify({ s: done2?.status, stats: done2?.stats, err: done2?.error }));

  const cmp1 = fs.readFileSync(path.join(DST_DIR, "a.txt"), "utf8") === fs.readFileSync(path.join(SRC_DIR, "a.txt"), "utf8");
  const cmp2 = Buffer.compare(fs.readFileSync(path.join(DST_DIR, "b.bin")), fs.readFileSync(path.join(SRC_DIR, "b.bin"))) === 0;
  const cmp3 = fs.readFileSync(path.join(DST_DIR, "sub", "c.txt"), "utf8") === fs.readFileSync(path.join(SRC_DIR, "sub", "c.txt"), "utf8");
  assert("桶→远程主机 内容一致（含子目录）", cmp1 && cmp2 && cmp3, `a=${cmp1} b=${cmp2} c=${cmp3}`);

  // 列表 / 单任务 / 校验
  r = await api("GET", "/api/storage/transfer?limit=10");
  const jobs = r.json?.jobs || [];
  assert("GET /transfer?limit= → { jobs } 含两个任务且倒序", r.status === 200 && jobs.some((j) => j.id === job1.id) && jobs.some((j) => j.id === job2.id) && jobs[0]?.createdAt >= jobs[jobs.length - 1]?.createdAt, JSON.stringify(jobs.map((j) => j.id)));
  r = await api("GET", `/api/storage/transfer/${job1.id}`);
  assert("GET /transfer/{jobId} → { job }", r.status === 200 && r.json?.job?.id === job1.id && r.json.job.stats.filesOk === 3);
  r = await api("GET", "/api/storage/transfer/job_missing");
  assert("GET 不存在任务 → 404", r.status === 404 && /[\u4e00-\u9fa5]/.test(r.json?.error || ""));

  // 失败任务（路径不存在）
  r = await api("POST", "/api/storage/transfer", { direction: "to-cloud", connectionId: conn.id, hostId, remotePath: "/tmp/nebula-s-missing-dir", prefix: "x", bucket: BUCKET });
  const jf = r.json?.job;
  const doneF = await pollJob(jf?.id, (j) => j.status === "failed" || j.status === "success" || j.status === "canceled");
  assert("不存在远程路径 → job failed + 中文 error + logs", doneF?.status === "failed" && /远程路径不存在/.test(doneF?.error || "") && (doneF?.logs || []).some((l) => l.level === "error"), JSON.stringify({ s: doneF?.status, e: doneF?.error }));

  // 取消：大文件传输中取消
  const bigDir = "/tmp/nebula-s-bigsrc";
  fs.rmSync(bigDir, { recursive: true, force: true });
  fs.mkdirSync(bigDir, { recursive: true });
  for (let i = 1; i <= 3; i++) fs.writeFileSync(path.join(bigDir, `f${i}.bin`), Buffer.alloc(3 * 1024 * 1024, i));
  let cancelOk = false;
  let cancelDetail = "";
  for (let attempt = 0; attempt < 3 && !cancelOk; attempt++) {
    r = await api("POST", "/api/storage/transfer", { direction: "to-cloud", connectionId: conn.id, hostId, remotePath: bigDir, prefix: "cancel-test", bucket: BUCKET });
    const jc = r.json?.job;
    await sleep(120 + attempt * 80);
    const c = await api("POST", `/api/storage/transfer/${jc.id}/cancel`);
    const doneC = await pollJob(jc.id, (j) => j.status === "canceled" || j.status === "success" || j.status === "failed", 15000);
    cancelDetail = `${c.status} ${doneC?.status}`;
    cancelOk = c.status === 200 && doneC?.status === "canceled";
  }
  assert("活动任务 cancel → canceled", cancelOk, cancelDetail);
  await api("POST", `/api/storage/connections/${conn.id}/delete`, { keys: ["cancel-test/"], recursive: true, bucket: BUCKET });
  fs.rmSync(bigDir, { recursive: true, force: true });

  /* ---------- 4. 定时备份 + 调度器 ---------- */
  // 校验：intervalMinutes 下限（测试模式=1）
  r = await api("POST", "/api/storage/backups", { name: "bad", connectionId: conn.id, hostId, remotePath: SRC_DIR, prefix: "x", intervalMinutes: 0 });
  assert("备份 intervalMinutes 下限校验（中文 errors）", r.status === 400 && /少于 1 分钟/.test(r.json?.error || "") && Array.isArray(r.json?.errors), `${r.status} ${JSON.stringify(r.json)}`);

  r = await api("POST", "/api/storage/backups", {
    name: "verify-backup",
    enabled: true,
    connectionId: conn.id,
    hostId,
    remotePath: SRC_DIR,
    prefix: "scheduled/bk1",
    intervalMinutes: 1,
  });
  const backup = r.json?.backup;
  assert("POST /backups → 201 { backup }", r.status === 201 && /^bkp_[0-9a-f]{16}$/.test(backup?.id || "") && backup?.enabled === true && backup?.lastStatus === "idle" && typeof backup?.nextRunAt === "string" && backup?.intervalMinutes === 1, `${r.status} ${JSON.stringify(r.json).slice(0, 300)}`);
  if (backup?.id) cleanup.backupIds.push(backup.id);

  r = await api("GET", "/api/storage/backups");
  const sched = r.json?.scheduler;
  assert("GET /backups → { backups, scheduler }（testMode + intervalMs=500）", r.status === 200 && Array.isArray(r.json?.backups) && r.json.backups.some((b) => b.id === backup.id) && sched?.intervalMs === 500 && sched?.testMode === true && sched?.minIntervalMinutes === 1 && typeof sched?.startedAt === "string" && sched?.activeBackups === 0, JSON.stringify({ sched, n: r.json?.backups?.length }));

  // 立即运行
  r = await api("POST", `/api/storage/backups/${backup.id}/run`);
  const runJob = r.json?.job;
  assert("POST /backups/{id}/run → 202 { backup, job }", r.status === 202 && r.json?.backup?.lastStatus === "running" && runJob?.type === "backup" && runJob?.backupId === backup.id && runJob?.direction === "to-cloud" && runJob?.status === "queued", `${r.status} ${JSON.stringify(r.json).slice(0, 300)}`);
  const doneB = await pollJob(runJob?.id, (j) => j.status === "success" || j.status === "failed" || j.status === "canceled");
  assert("备份 job 完成 success", doneB?.status === "success" && doneB?.stats?.filesOk === 3 && doneB?.type === "backup" && doneB?.backupId === backup.id, JSON.stringify({ s: doneB?.status, stats: doneB?.stats, err: doneB?.error }));

  const bkKeys = await listAllKeys(conn.id, "scheduled/bk1/");
  assert("备份对象存在于桶中", bkKeys.includes("scheduled/bk1/a.txt") && bkKeys.includes("scheduled/bk1/sub/c.txt"), JSON.stringify(bkKeys));

  // 等待 backup 状态更新
  let bkState = null;
  for (let i = 0; i < 40; i++) {
    const g = await api("GET", `/api/storage/backups/${backup.id}`);
    if (g.json?.backup?.lastStatus === "success") {
      bkState = g.json.backup;
      break;
    }
    await sleep(150);
  }
  assert("backup.lastStatus=success + lastRunAt/lastMessage/nextRunAt", bkState?.lastStatus === "success" && Boolean(bkState?.lastRunAt) && /成功上传 3 个文件/.test(bkState?.lastMessage || "") && typeof bkState?.nextRunAt === "string", JSON.stringify(bkState));

  // PATCH 暂停 → nextRunAt=null
  r = await api("PATCH", `/api/storage/backups/${backup.id}`, { enabled: false });
  assert("PATCH /backups/{id} 停用 → nextRunAt=null", r.status === 200 && r.json?.backup?.enabled === false && r.json?.backup?.nextRunAt === null, JSON.stringify(r.json).slice(0, 200));
  r = await api("PATCH", `/api/storage/backups/${backup.id}`, { enabled: true });
  assert("PATCH 启用 → 重新计算 nextRunAt", r.status === 200 && r.json?.backup?.enabled === true && typeof r.json?.backup?.nextRunAt === "string", JSON.stringify(r.json?.backup));

  // 调度器自动触发：把 next_run_at 改到过去（直接写测试库），等调度器 tick
  const tickJob = await triggerSchedulerViaDb(backup.id);
  assert("调度器自动触发到期备份（backupId 关联）", Boolean(tickJob) && tickJob.type === "backup" && tickJob.backupId === backup.id, tickJob ? `${tickJob.id} ${tickJob.status}` : "未触发");
  if (tickJob) {
    const dt = await pollJob(tickJob.id, (j) => j.status !== "queued" && j.status !== "running");
    assert("调度器备份任务完成", dt?.status === "success" || dt?.status === "failed", `${dt?.status} ${dt?.error || ""}`);
  }

  /* ---------- 5. 审计 ---------- */
  r = await api("GET", "/api/audit?limit=200");
  const events = r.json?.events || [];
  const types = new Set(events.map((e) => e.type));
  const has = (type, re) => events.some((e) => e.type === type && re.test(e.message || ""));
  assert("审计含 storage 事件", types.has("storage") && has("storage", /verify-s3|定时备份|远程传输|分享链接/), JSON.stringify([...types]));
  assert("审计含 file-upload / file-download / mkdir / rename / delete / test", has("file-upload", /verify-s3|verify-s3-renamed/) && has("file-download", /renamed\.txt/) && has("mkdir", /子目录/) && has("rename", /renamed\.txt/) && has("delete", /删除对象存储/) && has("test", /测试成功/), JSON.stringify([...types]));

  /* ---------- 6. 清理验证接口 ---------- */
  r = await api("DELETE", `/api/storage/backups/${backup.id}`);
  cleanup.backupIds = cleanup.backupIds.filter((x) => x !== backup.id);
  assert("DELETE /backups/{id} → { ok, id }", r.status === 200 && r.json?.ok === true && r.json?.id === backup.id, JSON.stringify(r.json));
  r = await api("DELETE", `/api/storage/connections/${conn.id}`);
  cleanup.connIds = cleanup.connIds.filter((x) => x !== conn.id);
  assert("DELETE /connections/{id} → { ok, id }", r.status === 200 && r.json?.ok === true && r.json?.id === conn.id, JSON.stringify(r.json));
  r = await api("GET", `/api/storage/connections/${conn.id}`);
  assert("删除后 GET 连接 → 404", r.status === 404);
  r = await api("DELETE", `/api/hosts/${hostId}`);
  cleanup.hostIds = cleanup.hostIds.filter((x) => x !== hostId);
  assert("删除测试主机", r.status === 200 && r.json?.ok === true);
}

/** 直接改写测试库的 next_run_at 到过去，让调度器在下一个 tick 触发。 */
async function triggerSchedulerViaDb(backupId) {
  const dbPath = path.join(DATA_DIR, "nebula.db");
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(dbPath);
  try {
    db.prepare("UPDATE storage_backups SET next_run_at = ? WHERE id = ?").run("2020-01-01T00:00:00.000Z", backupId);
  } finally {
    db.close();
  }
  const start = Date.now();
  while (Date.now() - start < 8000) {
    const r = await api("GET", "/api/storage/transfer?limit=20");
    const job = (r.json?.jobs || []).find((j) => j.backupId === backupId && j.id && j.createdAt > new Date(start - 2000).toISOString());
    if (job) return job;
    await sleep(150);
  }
  return null;
}

let exitCode = 0;
try {
  await main();
} catch (err) {
  check("验证脚本异常", false, err instanceof Error ? err.stack || err.message : String(err));
} finally {
  await cleanupAll();
}

const passed = results.filter((r) => r.ok).length;
const failed = results.length - passed;
console.log(`\n===== 摘要：${passed} PASS / ${failed} FAIL（共 ${results.length} 项）=====`);
if (failed > 0) {
  for (const r of results.filter((x) => !x.ok)) console.log(`  FAIL: ${r.name} — ${r.detail}`);
  exitCode = 1;
}
process.exit(exitCode);
