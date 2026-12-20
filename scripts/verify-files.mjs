#!/usr/bin/env node
/**
 * Worker F 验证脚本：SFTP 文件管理 API 端到端测试（Go 后端）。
 *
 * 用法：
 *   BASE_URL=http://127.0.0.1:3198 node scripts/verify-files.mjs
 * 环境变量：BASE_URL、SSH_USER(ubuntu)、SSH_HOST(127.0.0.1)、SSH_PORT(22)、SSH_KEY(~/.ssh/id_ed25519)
 *
 * 覆盖：list（/tmp、子目录、默认主目录、~/、showHidden、自然排序、符号链接）、
 * download（原样回读、inline、中文 RFC5987、目录 400、不存在 404）、
 * upload（多文件流式、中文文件名与内容、字段名任意）、
 * mkdir（201/409/400/404）、rename（newName / newPath / 409 / 子目录 400）、
 * delete（文件、递归目录、不跟随符号链接、禁止 /）、
 * zip（目录递归 + 解压内容比对 + 中文名 + 单文件 + 禁止 /）、
 * 错误场景（不存在主机、错误路径）、审计类型写入。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

const BASE = (process.env.BASE_URL || "http://127.0.0.1:3198").replace(/\/+$/, "");
const SSH_USER = process.env.SSH_USER || "ubuntu";
const SSH_HOST = process.env.SSH_HOST || "127.0.0.1";
const SSH_PORT = Number(process.env.SSH_PORT || 22);
const SSH_KEY = process.env.SSH_KEY || path.join(os.homedir(), ".ssh", "id_ed25519");

const stamp = Date.now().toString(36);
const TEST_DIR = "/tmp/nebula-f-test";
const RUN_DIR = `${TEST_DIR}/${stamp}`;
const ZIP_DIR = path.join(os.tmpdir(), `nebula-f-zip-${stamp}`);

let passed = 0;
let failed = 0;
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
async function step(name, fn) {
  const started = Date.now();
  try {
    const detail = await fn();
    pass(name, `${detail || ""}${detail ? " · " : ""}${Date.now() - started}ms`);
    return true;
  } catch (err) {
    fail(name, err instanceof Error ? err.message : String(err));
    return false;
  }
}
function assert(cond, message) {
  if (!cond) throw new Error(message);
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

let hostId = null;
let otherHostId = null; // used for cross-checks, deleted at the end

async function cleanup() {
  try {
    fs.rmSync(ZIP_DIR, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
  try {
    fs.rmSync(RUN_DIR, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
  try {
    fs.rmSync(TEST_DIR, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
  for (const id of [hostId, otherHostId]) {
    if (!id) continue;
    try {
      await fetch(`${BASE}/api/hosts/${encodeURIComponent(id)}`, { method: "DELETE" });
    } catch {
      /* ignore */
    }
  }
}

async function main() {
  console.log(`\nNEBULA 文件管理 API 验证 (Worker F) — BASE=${BASE}, SSH=${SSH_USER}@${SSH_HOST}:${SSH_PORT}\n`);

  if (!fs.existsSync(SSH_KEY)) {
    console.log(`找不到 SSH 私钥 ${SSH_KEY}`);
    process.exit(1);
  }
  const privateKey = fs.readFileSync(SSH_KEY, "utf8");

  /* ---------- 0. 创建测试主机 ---------- */
  await step("创建临时测试主机（私钥认证 127.0.0.1）", async () => {
    const r = await jsonReq("POST", "/api/hosts", {
      name: `F-Verify-${stamp}`,
      host: SSH_HOST,
      port: SSH_PORT,
      username: SSH_USER,
      authType: "privateKey",
      privateKey,
      group: "验证",
      notes: "verify-files.mjs 临时主机",
    });
    assert(r.status === 201 && r.data?.host?.id, `创建主机失败 HTTP ${r.status}: ${r.text.slice(0, 200)}`);
    hostId = r.data.host.id;
    return hostId;
  });
  if (!hostId) {
    console.log("无法创建测试主机，终止");
    return;
  }

  // Error scenarios
  await step("错误场景：hostId 不存在 → 404", async () => {
    const r = await jsonReq("GET", "/api/files/list?hostId=host_not_exist&path=/tmp");
    assert(r.status === 404 && typeof r.data?.error === "string" && r.data.error.includes("主机不存在"), `实际 ${r.status} ${r.text.slice(0, 100)}`);
    const r2 = await jsonReq("GET", "/api/files/download?hostId=host_not_exist&path=/etc/hosts");
    assert(r2.status === 404 && r2.data?.error, `download 实际 ${r2.status}`);
    const r3 = await jsonReq("POST", "/api/files/mkdir", { hostId: "host_not_exist", path: "/tmp", name: "x" });
    assert(r3.status === 404 && r3.data?.error, `mkdir 实际 ${r3.status}`);
    return r.data.error;
  });

  await step("错误场景：hostId 缺失 → 400", async () => {
    const r = await jsonReq("GET", "/api/files/list?path=/tmp");
    assert(r.status === 400 && r.data?.error, `实际 ${r.status}`);
    return r.data.error;
  });

  await step("错误场景：不存在目录 → 404；文件当目录列 → 400", async () => {
    const r = await jsonReq("GET", `/api/files/list?hostId=${encodeURIComponent(hostId)}&path=/no/such/dir/${stamp}`);
    assert(r.status === 404 && r.data?.error, `实际 ${r.status}: ${r.text.slice(0, 100)}`);
    const r2 = await jsonReq("GET", `/api/files/list?hostId=${encodeURIComponent(hostId)}&path=/etc/hostname`);
    assert(r2.status === 400 && r2.data?.error, `实际 ${r2.status}: ${r2.text.slice(0, 100)}`);
    return `${r.data.error} / ${r2.data.error}`;
  });

  await step("错误场景：SFTP 认证失败 → 401/403/502 中文错误", async () => {
    const r = await jsonReq("POST", "/api/hosts", {
      name: `F-BadAuth-${stamp}`,
      host: SSH_HOST,
      port: SSH_PORT,
      username: "no-such-user-nebula",
      authType: "privateKey",
      privateKey,
    });
    assert(r.status === 201 && r.data?.host?.id, `创建坏主机失败 ${r.status}`);
    otherHostId = r.data.host.id;
    const l = await jsonReq("GET", `/api/files/list?hostId=${encodeURIComponent(otherHostId)}&path=/tmp`);
    assert(l.status >= 400 && typeof l.data?.error === "string" && l.data.error.length > 0, `实际 ${l.status}`);
    assert(/认证|失败|权限/.test(l.data.error), `错误信息不够友好: ${l.data.error}`);
    return `${l.status} ${l.data.error}`;
  });

  /* ---------- 1. list ---------- */
  await step("GET /api/files/list 列出 /tmp", async () => {
    const r = await jsonReq("GET", `/api/files/list?hostId=${encodeURIComponent(hostId)}&path=/tmp`);
    assert(r.status === 200, `HTTP ${r.status}: ${r.text.slice(0, 200)}`);
    assert(r.data.path === "/tmp", `path=${r.data.path}`);
    assert(r.data.parent === "/", `parent=${r.data.parent}`);
    assert(r.data.isRoot === false, "isRoot 应为 false");
    assert(r.data.home === `/home/${SSH_USER}`, `home=${r.data.home}`);
    assert(Array.isArray(r.data.entries) && r.data.entries.length > 0, "条目为空");
    assert(typeof r.data.total === "number" && r.data.total >= r.data.entries.length, `total=${r.data.total}`);
    for (const key of ["hostId", "hostName", "path", "parent", "home", "isRoot", "entries", "total"]) {
      assert(key in r.data, `响应缺少字段 ${key}`);
    }
    const sample = r.data.entries.find((e) => e.name === "tmp" || e.type === "dir") || r.data.entries[0];
    for (const key of ["name", "path", "type", "size", "mtime", "mode", "isHidden", "permissions"]) {
      assert(key in sample, `条目缺少字段 ${key}`);
    }
    assert(sample.permissions.length === 10, `permissions 格式异常: ${sample.permissions}`);
    assert(typeof sample.mtime === "number" && sample.mtime > 1_000_000_000_000, `mtime 应为毫秒数字: ${sample.mtime}`);
    return `${r.data.entries.length} 个条目`;
  });

  await step("GET /api/files/list 默认路径返回主目录 + ~ 与 ~/ 支持", async () => {
    const r = await jsonReq("GET", `/api/files/list?hostId=${encodeURIComponent(hostId)}`);
    assert(r.status === 200, `HTTP ${r.status}`);
    assert(r.data.path === `/home/${SSH_USER}`, `默认路径=${r.data.path}`);
    const r2 = await jsonReq("GET", `/api/files/list?hostId=${encodeURIComponent(hostId)}&path=~`);
    assert(r2.status === 200 && r2.data.path === `/home/${SSH_USER}`, `~ 路径=${r2.data.path}`);
    const r3 = await jsonReq("GET", `/api/files/list?hostId=${encodeURIComponent(hostId)}&path=~/.ssh`);
    assert(r3.status === 200 && r3.data.path === `/home/${SSH_USER}/.ssh`, `~/ 路径=${r3.data.path}, status=${r3.status}`);
    const r4 = await jsonReq("GET", `/api/files/list?hostId=${encodeURIComponent(hostId)}&path=.`);
    assert(r4.status === 200 && r4.data.path === `/home/${SSH_USER}`, `. 路径=${r4.data.path}`);
    return `${r.data.path} / ${r3.data.path}`;
  });

  await step("GET /api/files/list 根目录 isRoot + parent", async () => {
    const r = await jsonReq("GET", `/api/files/list?hostId=${encodeURIComponent(hostId)}&path=/`);
    assert(r.status === 200 && r.data.path === "/" && r.data.isRoot === true && r.data.parent === "/", `isRoot=${r.data.isRoot} parent=${r.data.parent}`);
    return `${r.data.entries.length} 项`;
  });

  /* ---------- 2. mkdir + 子目录 ---------- */
  await step("POST /api/files/mkdir 创建测试目录（多级）", async () => {
    let r = await jsonReq("POST", "/api/files/mkdir", { hostId, path: "/tmp", name: "nebula-f-test" });
    if (r.status === 409) r = await jsonReq("POST", "/api/files/mkdir", { hostId, path: "/tmp", name: "nebula-f-test" });
    assert(r.status === 201 && r.data?.ok && r.data.path === TEST_DIR, `HTTP ${r.status}: ${r.text.slice(0, 200)}`);
    assert(fs.existsSync(TEST_DIR), "本地看不到远端目录");
    const r2 = await jsonReq("POST", "/api/files/mkdir", { hostId, path: TEST_DIR, name: stamp });
    assert(r2.status === 201 && r2.data.path === RUN_DIR, `HTTP ${r2.status}: ${r2.text.slice(0, 200)}`);
    assert(fs.existsSync(RUN_DIR), "子目录不存在");
    return RUN_DIR;
  });

  await step("mkdir 已存在 → 409", async () => {
    const r = await jsonReq("POST", "/api/files/mkdir", { hostId, path: TEST_DIR, name: stamp });
    assert(r.status === 409 && r.data?.error, `期望 409，实际 ${r.status}`);
    return r.data.error;
  });

  await step("mkdir 非法名 → 400（斜杠 / ../ 空）", async () => {
    const r1 = await jsonReq("POST", "/api/files/mkdir", { hostId, path: RUN_DIR, name: "../escape" });
    assert(r1.status === 400, `../escape 期望 400，实际 ${r1.status}`);
    const r2 = await jsonReq("POST", "/api/files/mkdir", { hostId, path: RUN_DIR, name: "a/b" });
    assert(r2.status === 400, `a/b 期望 400，实际 ${r2.status}`);
    const r3 = await jsonReq("POST", "/api/files/mkdir", { hostId, path: RUN_DIR, name: "   " });
    assert(r3.status === 400, `空名期望 400，实际 ${r3.status}`);
    const r4 = await jsonReq("POST", "/api/files/mkdir", { hostId, path: RUN_DIR, name: ".." });
    assert(r4.status === 400, `.. 期望 400，实际 ${r4.status}`);
    return `${r1.data.error} / ${r2.data.error} / ${r3.data.error}`;
  });

  await step("mkdir 上级目录不存在 → 404", async () => {
    const r = await jsonReq("POST", "/api/files/mkdir", { hostId, path: `${RUN_DIR}/no-such-parent`, name: "x" });
    assert(r.status === 404 && r.data?.error, `期望 404，实际 ${r.status}`);
    return r.data.error;
  });

  /* ---------- 3. upload ---------- */
  const cnName = "测试 文件.txt";
  const cnContent = `你好，NEBULA！中文文件名与内容测试 ${stamp}\n第二行：αβγδε → ✓\n`;
  const bigContent = "0123456789abcdef".repeat(64 * 1024) + "\nEND\n"; // 1 MiB+

  await step("POST /api/files/upload 上传多文件（含中文名，任意字段名，流式）", async () => {
    const form = new FormData();
    form.append("files", new Blob([cnContent], { type: "text/plain" }), cnName);
    form.append("whatever", new Blob(["second file\n"], { type: "text/plain" }), "file with spaces (1).md");
    form.append("another", new Blob([bigContent], { type: "application/octet-stream" }), "big.bin");
    const res = await fetch(`${BASE}/api/files/upload?hostId=${encodeURIComponent(hostId)}&path=${encodeURIComponent(RUN_DIR)}`, {
      method: "POST",
      body: form,
    });
    const data = await res.json();
    assert(res.status === 201 && data.ok, `HTTP ${res.status}: ${JSON.stringify(data).slice(0, 300)}`);
    assert(data.count === 3 && data.uploaded.length === 3 && data.failed.length === 0, `count=${data.count}`);
    assert(Array.isArray(data.results) && data.results.length === 3 && data.results.every((r) => r.ok), "results 异常");
    const cn = data.uploaded.find((u) => u.name === cnName);
    assert(cn && cn.path === `${RUN_DIR}/${cnName}` && cn.size === Buffer.byteLength(cnContent), `中文项异常: ${JSON.stringify(cn)}`);
    const big = data.uploaded.find((u) => u.name === "big.bin");
    assert(big && big.size === Buffer.byteLength(bigContent), `大文件 size=${big?.size}`);
    assert(fs.readFileSync(path.join(RUN_DIR, cnName), "utf8") === cnContent, "中文文件内容不一致");
    assert(fs.readFileSync(path.join(RUN_DIR, "big.bin"), "utf8") === bigContent, "大文件内容不一致");
    return `${data.count} 个文件，最大 ${big.size} 字节`;
  });

  await step("upload 文件名路径穿越被剥离为 basename", async () => {
    const form = new FormData();
    form.append("file", new Blob(["x\n"], { type: "text/plain" }), "../../evil.txt");
    const res = await fetch(`${BASE}/api/files/upload?hostId=${encodeURIComponent(hostId)}&path=${encodeURIComponent(RUN_DIR)}`, {
      method: "POST",
      body: form,
    });
    const data = await res.json();
    assert(res.status === 201 && data.ok, `HTTP ${res.status}: ${JSON.stringify(data).slice(0, 200)}`);
    assert(data.uploaded[0].name === "evil.txt" && data.uploaded[0].path === `${RUN_DIR}/evil.txt`, `path=${data.uploaded[0].path}`);
    assert(!fs.existsSync(path.join(TEST_DIR, "evil.txt")) && fs.existsSync(path.join(RUN_DIR, "evil.txt")), "穿越文件落点异常");
    return data.uploaded[0].path;
  });

  await step("upload 目标目录不存在 → 404；非 multipart → 400", async () => {
    const form = new FormData();
    form.append("file", new Blob(["x"]), "a.txt");
    const res = await fetch(`${BASE}/api/files/upload?hostId=${encodeURIComponent(hostId)}&path=${encodeURIComponent(RUN_DIR + "/nope")}`, { method: "POST", body: form });
    const data = await res.json();
    assert(res.status === 404 && data.error, `期望 404，实际 ${res.status}`);
    const r2 = await fetch(`${BASE}/api/files/upload?hostId=${encodeURIComponent(hostId)}&path=${encodeURIComponent(RUN_DIR)}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    });
    assert(r2.status === 400, `非 multipart 期望 400，实际 ${r2.status}`);
    return `${data.error} / 非 multipart ${r2.status}`;
  });

  await step("upload 部分失败 → 207 { ok:false, count, uploaded, failed, results }", async () => {
    const form = new FormData();
    form.append("file", new Blob(["good\n"], { type: "text/plain" }), "partial-good.txt");
    form.append("file", new Blob(["bad\n"], { type: "text/plain" }), "..");
    const res = await fetch(`${BASE}/api/files/upload?hostId=${encodeURIComponent(hostId)}&path=${encodeURIComponent(RUN_DIR)}`, {
      method: "POST",
      body: form,
    });
    const data = await res.json();
    assert(res.status === 207 && data.ok === false, `期望 207，实际 ${res.status}: ${JSON.stringify(data).slice(0, 300)}`);
    assert(data.count === 1 && data.uploaded.length === 1 && data.uploaded[0].name === "partial-good.txt", `uploaded 异常: ${JSON.stringify(data.uploaded)}`);
    assert(data.failed.length === 1 && data.failed[0].error, `failed 异常: ${JSON.stringify(data.failed)}`);
    assert(data.results.length === 2 && data.results.filter((x) => x.ok).length === 1 && data.results.filter((x) => !x.ok).length === 1, "results 异常");
    assert(fs.existsSync(path.join(RUN_DIR, "partial-good.txt")), "成功文件未落盘");
    fs.rmSync(path.join(RUN_DIR, "partial-good.txt"), { force: true });
    return `207 部分成功：${data.uploaded[0].name} 成功，${data.failed[0].error}`;
  });

  await step("upload 无文件字段 → 400", async () => {
    const form = new FormData();
    form.append("note", "only a field");
    const res = await fetch(`${BASE}/api/files/upload?hostId=${encodeURIComponent(hostId)}&path=${encodeURIComponent(RUN_DIR)}`, { method: "POST", body: form });
    const data = await res.json();
    assert(res.status === 400 && data.error, `期望 400，实际 ${res.status}: ${JSON.stringify(data)}`);
    return data.error;
  });

  /* ---------- 4. list 子目录内容、排序、隐藏文件 ---------- */
  await step("list 子目录：中文名 UTF-8、自然排序、目录在前、隐藏文件", async () => {
    fs.mkdirSync(path.join(RUN_DIR, "子目录-中文"), { recursive: true });
    fs.writeFileSync(path.join(RUN_DIR, "file10.txt"), "10");
    fs.writeFileSync(path.join(RUN_DIR, "file2.txt"), "2");
    fs.writeFileSync(path.join(RUN_DIR, ".hidden-file"), "hidden\n");
    const r = await jsonReq("GET", `/api/files/list?hostId=${encodeURIComponent(hostId)}&path=${encodeURIComponent(RUN_DIR)}`);
    assert(r.status === 200, `HTTP ${r.status}`);
    const names = r.data.entries.map((e) => e.name);
    assert(names.includes(cnName), `缺少中文文件: ${names.join(", ")}`);
    assert(r.data.entries[0].type === "dir" && r.data.entries[0].name === "子目录-中文", "目录未排在前面");
    const i2 = names.indexOf("file2.txt");
    const i10 = names.indexOf("file10.txt");
    assert(i2 >= 0 && i10 >= 0 && i2 < i10, `自然排序失败: file2@${i2} file10@${i10} names=${names.join(",")}`);
    const cn = r.data.entries.find((e) => e.name === cnName);
    assert(cn.size === Buffer.byteLength(cnContent), `size=${cn.size}`);
    assert(cn.permissions.length === 10 && cn.permissions.startsWith("-"), `permissions=${cn.permissions}`);
    assert(r.data.entries.find((e) => e.name === ".hidden-file")?.isHidden === true, "隐藏文件未标记");
    assert(r.data.total === names.length, `total=${r.data.total} len=${names.length}`);

    const r0 = await jsonReq("GET", `/api/files/list?hostId=${encodeURIComponent(hostId)}&path=${encodeURIComponent(RUN_DIR)}&showHidden=0`);
    assert(r0.status === 200, `HTTP ${r0.status}`);
    assert(!r0.data.entries.some((e) => e.name === ".hidden-file"), "showHidden=0 未过滤隐藏文件");
    assert(r0.data.entries.some((e) => e.name === cnName), "showHidden=0 不应过滤普通文件");
    assert(r0.data.total === names.length, `showHidden=0 total=${r0.data.total}, 期望 ${names.length}`);
    return names.join(", ");
  });

  await step("list 符号链接：type=symlink + target", async () => {
    fs.symlinkSync("file2.txt", path.join(RUN_DIR, "link-to-file2"));
    const r = await jsonReq("GET", `/api/files/list?hostId=${encodeURIComponent(hostId)}&path=${encodeURIComponent(RUN_DIR)}`);
    assert(r.status === 200, `HTTP ${r.status}`);
    const link = r.data.entries.find((e) => e.name === "link-to-file2");
    assert(link && link.type === "symlink", `symlink 类型异常: ${JSON.stringify(link)}`);
    assert(link.target === "file2.txt", `target=${link.target}`);
    assert(link.permissions.length === 10, `permissions=${link.permissions}`);
    return `target=${link.target}`;
  });

  /* ---------- 5. download ---------- */
  await step("GET /api/files/download 下载中文文件内容一致 + Content-Disposition + Content-Type", async () => {
    const res = await fetch(`${BASE}/api/files/download?hostId=${encodeURIComponent(hostId)}&path=${encodeURIComponent(`${RUN_DIR}/${cnName}`)}`);
    assert(res.status === 200, `HTTP ${res.status}`);
    const buf = Buffer.from(await res.arrayBuffer());
    assert(buf.toString("utf8") === cnContent, "下载内容不一致");
    const cd = res.headers.get("content-disposition") || "";
    assert(cd.startsWith("attachment;"), `Content-Disposition=${cd}`);
    assert(cd.includes(`filename*=UTF-8''${encodeURIComponent(cnName)}`), `未包含 RFC5987 编码: ${cd}`);
    assert(/^text\/plain/.test(res.headers.get("content-type") || ""), `Content-Type=${res.headers.get("content-type")}`);
    return cd;
  });

  await step("GET /api/files/download 大文件回读一致（流式）", async () => {
    const res = await fetch(`${BASE}/api/files/download?hostId=${encodeURIComponent(hostId)}&path=${encodeURIComponent(`${RUN_DIR}/big.bin`)}`);
    assert(res.status === 200, `HTTP ${res.status}`);
    const buf = Buffer.from(await res.arrayBuffer());
    assert(buf.toString("utf8") === bigContent, `大文件内容不一致，长度 ${buf.length}`);
    return `${buf.length} 字节一致，${res.headers.get("transfer-encoding") || "content-length:" + res.headers.get("content-length")}`;
  });

  await step("GET /api/files/download inline=1 → inline + 扩展名 MIME", async () => {
    fs.writeFileSync(path.join(RUN_DIR, "preview.json"), JSON.stringify({ ok: true }));
    const res = await fetch(`${BASE}/api/files/download?hostId=${encodeURIComponent(hostId)}&path=${encodeURIComponent(`${RUN_DIR}/preview.json`)}&inline=1`);
    assert(res.status === 200, `HTTP ${res.status}`);
    const cd = res.headers.get("content-disposition") || "";
    assert(cd.startsWith("inline;"), `Content-Disposition=${cd}`);
    assert(/application\/json/.test(res.headers.get("content-type") || ""), `Content-Type=${res.headers.get("content-type")}`);
    const data = await res.json();
    assert(data.ok === true, "inline 内容异常");
    return `${cd} | ${res.headers.get("content-type")}`;
  });

  await step("download 目录 → 400；不存在文件 → 404", async () => {
    const r = await fetch(`${BASE}/api/files/download?hostId=${encodeURIComponent(hostId)}&path=${encodeURIComponent(RUN_DIR)}`);
    const d = await r.json();
    assert(r.status === 400 && /zip/.test(d.error || ""), `目录期望 400，实际 ${r.status}: ${JSON.stringify(d)}`);
    const r2 = await fetch(`${BASE}/api/files/download?hostId=${encodeURIComponent(hostId)}&path=${encodeURIComponent(RUN_DIR + "/no-such-file")}`);
    const d2 = await r2.json();
    assert(r2.status === 404 && d2.error, `不存在期望 404，实际 ${r2.status}`);
    return `${d.error} / ${d2.error}`;
  });

  /* ---------- 6. rename ---------- */
  await step("POST /api/files/rename 文件（newName）与目录（newPath）", async () => {
    const r = await jsonReq("POST", "/api/files/rename", { hostId, oldPath: `${RUN_DIR}/file2.txt`, newName: "renamed2.txt" });
    assert(r.status === 200 && r.data?.ok && r.data.oldPath === `${RUN_DIR}/file2.txt` && r.data.newPath === `${RUN_DIR}/renamed2.txt`, `HTTP ${r.status}: ${r.text.slice(0, 200)}`);
    assert(fs.existsSync(path.join(RUN_DIR, "renamed2.txt")) && !fs.existsSync(path.join(RUN_DIR, "file2.txt")), "文件重命名未生效");
    const r2 = await jsonReq("POST", "/api/files/rename", { hostId, oldPath: `${RUN_DIR}/子目录-中文`, newPath: `${RUN_DIR}/renamed-dir` });
    assert(r2.status === 200 && r2.data?.ok && fs.existsSync(path.join(RUN_DIR, "renamed-dir")), `目录重命名失败 HTTP ${r2.status}: ${r2.text.slice(0, 200)}`);
    assert(!fs.existsSync(path.join(RUN_DIR, "子目录-中文")), "旧目录仍存在");
    return `${r.data.newPath} + ${r2.data.newPath}`;
  });

  await step("rename 冲突 → 409；移动自身子目录 → 400；源不存在 → 404；根 → 400", async () => {
    const r1 = await jsonReq("POST", "/api/files/rename", { hostId, oldPath: `${RUN_DIR}/renamed2.txt`, newName: "big.bin" });
    assert(r1.status === 409, `冲突期望 409，实际 ${r1.status}`);
    const r2 = await jsonReq("POST", "/api/files/rename", { hostId, oldPath: `${RUN_DIR}/renamed-dir`, newPath: `${RUN_DIR}/renamed-dir/sub` });
    assert(r2.status === 400, `子目录期望 400，实际 ${r2.status}: ${r2.text.slice(0, 120)}`);
    const r3 = await jsonReq("POST", "/api/files/rename", { hostId, oldPath: `${RUN_DIR}/nope.txt`, newName: "x.txt" });
    assert(r3.status === 404, `不存在期望 404，实际 ${r3.status}`);
    const r4 = await jsonReq("POST", "/api/files/rename", { hostId, oldPath: "/", newName: "root-renamed" });
    assert(r4.status === 400, `根期望 400，实际 ${r4.status}`);
    const r5 = await jsonReq("POST", "/api/files/rename", { hostId, oldPath: `${RUN_DIR}/renamed2.txt`, newName: "../bad" });
    assert(r5.status === 400, `非法名期望 400，实际 ${r5.status}`);
    return `${r1.data.error} / ${r2.data.error} / ${r3.data.error}`;
  });

  /* ---------- 7. zip ---------- */
  await step("GET /api/files/zip 打包目录（含子目录/空目录/中文名/符号链接）并解压比对", async () => {
    const zipRoot = `${RUN_DIR}/zip-root`;
    fs.mkdirSync(path.join(zipRoot, "sub", "deep"), { recursive: true });
    fs.mkdirSync(path.join(zipRoot, "empty-dir"), { recursive: true });
    fs.writeFileSync(path.join(zipRoot, "root.txt"), "根文件内容\n");
    fs.writeFileSync(path.join(zipRoot, "中文文件.txt"), "中文内容 ✓\n");
    fs.writeFileSync(path.join(zipRoot, "sub", "deep", "nested.txt"), "nested content\n");
    fs.symlinkSync("root.txt", path.join(zipRoot, "link-root"));
    fs.writeFileSync(path.join(zipRoot, "big.bin"), bigContent);

    const res = await fetch(`${BASE}/api/files/zip?hostId=${encodeURIComponent(hostId)}&path=${encodeURIComponent(zipRoot)}`);
    if (res.status !== 200) throw new Error(`HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
    assert((res.headers.get("content-type") || "").includes("application/zip"), `Content-Type=${res.headers.get("content-type")}`);
    const cd = res.headers.get("content-disposition") || "";
    assert(cd.startsWith("attachment;") && cd.includes('filename="zip-root.zip"'), `Content-Disposition=${cd}`);
    const buf = Buffer.from(await res.arrayBuffer());
    assert(buf.length > 100 && buf[0] === 0x50 && buf[1] === 0x4b, `不是有效 zip（${buf.length} 字节）`);

    fs.mkdirSync(ZIP_DIR, { recursive: true });
    const zipPath = path.join(ZIP_DIR, "out.zip");
    fs.writeFileSync(zipPath, buf);
    const listing = execFileSync("unzip", ["-Z1", zipPath], { encoding: "utf8" });
    assert(listing.includes("zip-root/root.txt"), `缺少根文件: ${listing}`);
    assert(listing.includes("zip-root/中文文件.txt"), `中文文件名异常: ${listing}`);
    assert(listing.includes("zip-root/sub/deep/nested.txt"), `缺少嵌套文件: ${listing}`);
    assert(listing.includes("zip-root/empty-dir/"), `缺少空目录: ${listing}`);
    assert(listing.includes("zip-root/link-root"), `缺少符号链接条目: ${listing}`);
    const extractDir = path.join(ZIP_DIR, "x");
    execFileSync("unzip", ["-o", "-q", zipPath, "-d", extractDir]);
    assert(fs.readFileSync(path.join(extractDir, "zip-root", "root.txt"), "utf8") === "根文件内容\n", "root.txt 内容不一致");
    assert(fs.readFileSync(path.join(extractDir, "zip-root", "中文文件.txt"), "utf8") === "中文内容 ✓\n", "中文文件内容不一致");
    assert(fs.readFileSync(path.join(extractDir, "zip-root", "sub", "deep", "nested.txt"), "utf8") === "nested content\n", "nested.txt 内容不一致");
    assert(fs.readFileSync(path.join(extractDir, "zip-root", "big.bin"), "utf8") === bigContent, "big.bin 内容不一致");
    assert(fs.statSync(path.join(extractDir, "zip-root", "empty-dir")).isDirectory(), "空目录未解出");
    assert(fs.readlinkSync(path.join(extractDir, "zip-root", "link-root")) === "root.txt", "符号链接目标不一致");
    return `${buf.length} 字节，${listing.trim().split("\n").length} 个条目，解压内容一致`;
  });

  await step("GET /api/files/zip 单文件归档", async () => {
    const res = await fetch(`${BASE}/api/files/zip?hostId=${encodeURIComponent(hostId)}&path=${encodeURIComponent(`${RUN_DIR}/renamed2.txt`)}`);
    assert(res.status === 200, `HTTP ${res.status}`);
    const cd = res.headers.get("content-disposition") || "";
    assert(cd.includes("renamed2.txt.zip"), `Content-Disposition=${cd}`);
    const buf = Buffer.from(await res.arrayBuffer());
    assert(buf[0] === 0x50 && buf[1] === 0x4b, "不是有效 zip");
    const zipPath = path.join(ZIP_DIR, "single.zip");
    fs.writeFileSync(zipPath, buf);
    const extractDir = path.join(ZIP_DIR, "single");
    execFileSync("unzip", ["-o", "-q", zipPath, "-d", extractDir]);
    assert(fs.readFileSync(path.join(extractDir, "renamed2.txt"), "utf8") === "2", "单文件内容不一致");
    return "renamed2.txt.zip";
  });

  await step("zip 错误场景：根目录 → 400；不存在 → 404；不存在主机 → 404", async () => {
    const r1 = await fetch(`${BASE}/api/files/zip?hostId=${encodeURIComponent(hostId)}&path=%2F`);
    const d1 = await r1.json();
    assert(r1.status === 400 && d1.error, `根目录期望 400，实际 ${r1.status}`);
    const r2 = await fetch(`${BASE}/api/files/zip?hostId=${encodeURIComponent(hostId)}&path=${encodeURIComponent(`${RUN_DIR}/no-such`)}`);
    const d2 = await r2.json();
    assert(r2.status === 404 && d2.error, `不存在期望 404，实际 ${r2.status}`);
    const r3 = await fetch(`${BASE}/api/files/zip?hostId=nope&path=${encodeURIComponent(RUN_DIR)}`);
    assert(r3.status === 404, `不存在主机期望 404，实际 ${r3.status}`);
    return `${d1.error} / ${d2.error}`;
  });

  /* ---------- 8. delete ---------- */
  await step("POST /api/files/delete 删除文件与递归目录（不跟随符号链接）", async () => {
    // Symlink pointing OUTSIDE the directory should be removed without touching its target.
    const outside = `${RUN_DIR}/outside-keep.txt`;
    fs.writeFileSync(outside, "keep me\n");
    fs.symlinkSync(outside, path.join(RUN_DIR, "renamed-dir", "link-outside"));
    fs.mkdirSync(path.join(RUN_DIR, "renamed-dir", "inner"), { recursive: true });
    fs.writeFileSync(path.join(RUN_DIR, "renamed-dir", "inner", "a.txt"), "a");

    const r = await jsonReq("POST", "/api/files/delete", {
      hostId,
      paths: [`${RUN_DIR}/renamed-dir`, `${RUN_DIR}/${cnName}`, `${RUN_DIR}/file with spaces (1).md`, `${RUN_DIR}/.hidden-file`, `${RUN_DIR}/renamed-dir`],
    });
    assert(r.status === 200 && r.data?.ok === true && r.data.deleted === 4, `HTTP ${r.status}: ${r.text.slice(0, 300)}`);
    assert(Array.isArray(r.data.results) && r.data.results.length === 4 && r.data.results.every((x) => x.ok), "results 异常");
    assert(!fs.existsSync(path.join(RUN_DIR, "renamed-dir")), "目录未删除");
    assert(!fs.existsSync(path.join(RUN_DIR, cnName)), "中文文件未删除");
    assert(fs.existsSync(outside), "符号链接目标被误删！");
    return `已删除 ${r.data.deleted} 项，符号链接目标保留`;
  });

  await step("delete 禁止根目录 / 空路径 / 空数组 → 400；部分失败返回 ok:false", async () => {
    const r1 = await jsonReq("POST", "/api/files/delete", { hostId, paths: ["/"] });
    assert(r1.status === 400 && r1.data?.error, `根期望 400，实际 ${r1.status}`);
    const r2 = await jsonReq("POST", "/api/files/delete", { hostId, paths: [""] });
    assert(r2.status === 400 && r2.data?.error, `空路径期望 400，实际 ${r2.status}`);
    const r3 = await jsonReq("POST", "/api/files/delete", { hostId, paths: [] });
    assert(r3.status === 400 && r3.data?.error, `空数组期望 400，实际 ${r3.status}`);
    // Nonexistent paths are treated as already-deleted (old Node removeRemoteTree behaviour).
    const r4 = await jsonReq("POST", "/api/files/delete", { hostId, paths: [`${RUN_DIR}/never-existed`] });
    assert(r4.status === 200 && r4.data?.ok === true && r4.data.deleted === 1, `不存在路径应视为成功: ${r4.status}: ${r4.text.slice(0, 200)}`);
    return `${r1.data.error} / ${r2.data.error} / ${r3.data.error}`;
  });

  await step("delete 权限失败：只读目录内文件 → ok:false（或全失败 502）", async () => {
    const locked = `${RUN_DIR}/locked`;
    fs.mkdirSync(locked, { recursive: true });
    fs.writeFileSync(path.join(locked, "inside.txt"), "x");
    fs.chmodSync(locked, 0o555);
    try {
      const r = await jsonReq("POST", "/api/files/delete", { hostId, paths: [locked] });
      assert(r.status === 200 || r.status === 502 || r.status === 403, `意外状态 ${r.status}: ${r.text.slice(0, 150)}`);
      if (r.status === 200) {
        assert(r.data.ok === false && r.data.deleted === 0 && r.data.results[0].ok === false && r.data.results[0].error, `结果异常: ${r.text.slice(0, 200)}`);
      } else {
        assert(r.data?.error, "缺少中文错误");
      }
      return `HTTP ${r.status}${r.data?.error ? " " + r.data.error : " " + r.data.results[0].error}`;
    } finally {
      fs.chmodSync(locked, 0o755);
    }
  });

  await step("清理测试目录：/tmp/nebula-f-test 递归删除", async () => {
    const r = await jsonReq("POST", "/api/files/delete", { hostId, paths: [TEST_DIR] });
    assert(r.status === 200 && r.data?.ok === true && r.data.deleted === 1, `HTTP ${r.status}: ${r.text.slice(0, 200)}`);
    assert(!fs.existsSync(TEST_DIR), "测试目录仍存在");
    return TEST_DIR;
  });

  /* ---------- 9. 审计 ---------- */
  await step("审计：file-upload / file-download / mkdir / rename / delete 已记录", async () => {
    const r = await jsonReq("GET", `/api/audit?hostId=${encodeURIComponent(hostId)}&limit=200`);
    assert(r.status === 200 && Array.isArray(r.data?.events), `HTTP ${r.status}`);
    const types = new Set(r.data.events.map((e) => e.type));
    const need = ["file-upload", "file-download", "mkdir", "rename", "delete"];
    const missing = need.filter((t) => !types.has(t));
    assert(missing.length === 0, `缺少审计类型: ${missing.join(", ")}（已有: ${[...types].join(", ")}）`);
    // list 不应产生审计
    const before = r.data.total;
    await jsonReq("GET", `/api/files/list?hostId=${encodeURIComponent(hostId)}&path=/tmp`);
    const r2 = await jsonReq("GET", `/api/audit?hostId=${encodeURIComponent(hostId)}&limit=200`);
    assert(r2.data.total === before, `list 不应写审计: ${before} -> ${r2.data.total}`);
    return [...types].join(", ");
  });
}

main()
  .catch((err) => {
    fail("脚本异常", err instanceof Error ? err.stack || err.message : String(err));
  })
  .finally(async () => {
    await cleanup();
    console.log(`\n摘要：PASS ${passed} / FAIL ${failed}${failed ? `（${failures.map((f) => f.name).join("; ")}）` : ""}`);
    process.exit(failed === 0 && passed > 0 ? 0 : 1);
  });
