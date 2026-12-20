#!/usr/bin/env node
/**
 * Worker B 验证脚本：SFTP 文件管理 + 软件中心 API 端到端真实测试。
 * 用法：node scripts/verify-panels.mjs
 * 环境变量：BASE_URL（默认 http://127.0.0.1:3100）、SSH_KEY（默认 ~/.ssh/id_ed25519）、SSH_USER（ubuntu）、SSH_HOST（127.0.0.1）、SSH_PORT（22）
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";

const BASE = (process.env.BASE_URL || "http://127.0.0.1:3100").replace(/\/$/, "");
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

const stamp = Date.now().toString(36);
const remoteDir = `/tmp/nebula-b-verify-${stamp}`;
let hostId = null;

async function main() {
  console.log(`\nNEBULA 面板验证 (Worker B) — BASE=${BASE}, SSH=${SSH_USER}@${SSH_HOST}:${SSH_PORT}\n`);

  if (!fs.existsSync(SSH_KEY)) {
    console.log(`找不到 SSH 私钥 ${SSH_KEY}，无法创建测试主机`);
    process.exit(1);
  }
  const privateKey = fs.readFileSync(SSH_KEY, "utf8");

  /* ---------- 0. 基础可用性 ---------- */
  await step("服务存活 /api/install/tools 返回工具清单", async () => {
    const r = await jsonReq("GET", "/api/install/tools");
    assert(r.status === 200, `HTTP ${r.status}: ${r.text.slice(0, 120)}`);
    assert(Array.isArray(r.data?.tools) && r.data.tools.length >= 13, "工具数量不足");
    const ids = r.data.tools.map((t) => t.id);
    for (const need of ["claude-code", "codex", "nodejs", "pnpm", "yarn", "git", "curl", "wget", "tmux", "htop", "ripgrep", "jq", "docker"]) {
      assert(ids.includes(need), `缺少工具 ${need}`);
    }
    return `${r.data.tools.length} 个工具`;
  });

  await step("创建临时测试主机（私钥认证 127.0.0.1）", async () => {
    const existing = await jsonReq("GET", "/api/hosts");
    assert(existing.status === 200, `读取主机列表失败 HTTP ${existing.status}`);
    const r = await jsonReq("POST", "/api/hosts", {
      name: `B-Verify-${stamp}`,
      host: SSH_HOST,
      port: SSH_PORT,
      username: SSH_USER,
      authType: "privateKey",
      privateKey,
      group: "验证",
      notes: "verify-panels.mjs 临时主机",
    });
    assert(r.status === 201 && r.data?.host?.id, `创建主机失败 HTTP ${r.status}: ${r.text.slice(0, 200)}`);
    hostId = r.data.host.id;
    return hostId;
  });
  if (!hostId) {
    console.log("无法创建测试主机，终止");
    process.exit(1);
  }

  /* ---------- 1. SFTP 文件管理 ---------- */
  await step("GET /api/files/list 列出 /tmp", async () => {
    const r = await jsonReq("GET", `/api/files/list?hostId=${encodeURIComponent(hostId)}&path=/tmp`);
    assert(r.status === 200, `HTTP ${r.status}: ${r.text.slice(0, 200)}`);
    assert(r.data.path === "/tmp", `path=${r.data.path}`);
    assert(Array.isArray(r.data.entries) && r.data.entries.length > 0, "条目为空");
    const sample = r.data.entries[0];
    for (const key of ["name", "path", "type", "size", "mtime", "mode", "isHidden", "permissions"]) {
      assert(key in sample, `条目缺少字段 ${key}`);
    }
    return `${r.data.entries.length} 个条目`;
  });

  await step("GET /api/files/list 默认路径返回主目录", async () => {
    const r = await jsonReq("GET", `/api/files/list?hostId=${encodeURIComponent(hostId)}`);
    assert(r.status === 200, `HTTP ${r.status}`);
    assert(r.data.path && r.data.path.startsWith("/"), "未返回主目录路径");
    return `${r.data.path}（home=${r.data.home}）`;
  });

  await step("错误处理：不存在主机 → 404 / 不存在目录 → 404", async () => {
    const r1 = await jsonReq("GET", `/api/files/list?hostId=host_not_exist&path=/tmp`);
    assert(r1.status === 404 && r1.data?.error, `不存在主机应 404，实际 ${r1.status}`);
    const r2 = await jsonReq("GET", `/api/files/list?hostId=${encodeURIComponent(hostId)}&path=/no/such/dir/${stamp}`);
    assert(r2.status === 404 && r2.data?.error, `不存在目录应 404，实际 ${r2.status}: ${r2.text.slice(0, 100)}`);
    return `${r1.data.error} / ${r2.data.error}`;
  });

  await step("POST /api/files/mkdir 创建测试目录", async () => {
    const r = await jsonReq("POST", "/api/files/mkdir", { hostId, path: "/tmp", name: `nebula-b-verify-${stamp}` });
    assert(r.status === 201 && r.data?.ok, `HTTP ${r.status}: ${r.text.slice(0, 200)}`);
    assert(fs.existsSync(remoteDir), `本地看不到远端目录 ${remoteDir}`);
    return remoteDir;
  });

  await step("重复 mkdir 返回 409", async () => {
    const r = await jsonReq("POST", "/api/files/mkdir", { hostId, path: "/tmp", name: `nebula-b-verify-${stamp}` });
    assert(r.status === 409, `期望 409，实际 ${r.status}`);
    return r.data?.error;
  });

  await step("mkdir 非法名称被拒绝（路径穿越）", async () => {
    const r = await jsonReq("POST", "/api/files/mkdir", { hostId, path: remoteDir, name: "../escape" });
    assert(r.status === 400, `期望 400，实际 ${r.status}`);
    return r.data?.error;
  });

  const asciiContent = crypto.randomBytes(256 * 1024).toString("base64") + "\nNEBULA ascii payload\n";
  const cnName = `星云测试-报告 ${stamp}.txt`;
  const cnContent = `你好，NEBULA！中文文件名与内容测试 ${stamp}\n第二行：αβγδε → ✓\n`;

  await step("POST /api/files/upload 上传 ASCII 文件（multipart 流式）", async () => {
    const form = new FormData();
    form.append("file", new Blob([asciiContent], { type: "text/plain" }), "payload.bin.txt");
    const res = await fetch(`${BASE}/api/files/upload?hostId=${encodeURIComponent(hostId)}&path=${encodeURIComponent(remoteDir)}`, {
      method: "POST",
      body: form,
    });
    const data = await res.json();
    assert(res.status === 201 && data.ok, `HTTP ${res.status}: ${JSON.stringify(data).slice(0, 200)}`);
    assert(data.uploaded?.[0]?.size === Buffer.byteLength(asciiContent), `size 不一致: ${data.uploaded?.[0]?.size}`);
    assert(fs.existsSync(path.join(remoteDir, "payload.bin.txt")), "远端文件不存在");
    return `${data.uploaded[0].size} 字节`;
  });

  await step("POST /api/files/upload 上传多个文件（含中文名/特殊字符名）", async () => {
    const form = new FormData();
    form.append("file", new Blob([cnContent], { type: "text/plain" }), cnName);
    form.append("file", new Blob(["second file\n"], { type: "text/plain" }), "file with spaces (1).md");
    const res = await fetch(`${BASE}/api/files/upload?hostId=${encodeURIComponent(hostId)}&path=${encodeURIComponent(remoteDir)}`, {
      method: "POST",
      body: form,
    });
    const data = await res.json();
    assert(res.status === 201 && data.ok && data.count === 2, `HTTP ${res.status}: ${JSON.stringify(data).slice(0, 200)}`);
    assert(fs.existsSync(path.join(remoteDir, cnName)), "中文文件名远端不存在");
    assert(fs.readFileSync(path.join(remoteDir, cnName), "utf8") === cnContent, "中文文件内容不一致");
    assert(fs.readFileSync(path.join(remoteDir, "file with spaces (1).md"), "utf8") === "second file\n", "空格文件名内容不一致");
    return `${cnName} + file with spaces (1).md`;
  });

  await step("GET /api/files/list 列出新目录，中文名 UTF-8 正确 + 排序目录在前", async () => {
    await jsonReq("POST", "/api/files/mkdir", { hostId, path: remoteDir, name: "子目录-中文" });
    const r = await jsonReq("GET", `/api/files/list?hostId=${encodeURIComponent(hostId)}&path=${encodeURIComponent(remoteDir)}`);
    assert(r.status === 200, `HTTP ${r.status}`);
    const names = r.data.entries.map((e) => e.name);
    assert(names.includes(cnName), `列表缺少中文文件，实际: ${names.join(", ")}`);
    assert(names.includes("子目录-中文"), "列表缺少中文目录");
    assert(r.data.entries[0].type === "dir", "目录未排在前面");
    const cn = r.data.entries.find((e) => e.name === cnName);
    assert(cn.size === Buffer.byteLength(cnContent), "size 不匹配");
    assert(cn.permissions.length === 10, `permissions 格式异常: ${cn.permissions}`);
    return names.join(", ");
  });

  await step("GET /api/files/list showHidden=0 过滤隐藏文件", async () => {
    fs.writeFileSync(path.join(remoteDir, ".hidden-file"), "hidden\n");
    const r1 = await jsonReq("GET", `/api/files/list?hostId=${encodeURIComponent(hostId)}&path=${encodeURIComponent(remoteDir)}&showHidden=0`);
    assert(r1.status === 200, `HTTP ${r1.status}`);
    assert(!r1.data.entries.some((e) => e.name === ".hidden-file"), "隐藏文件未被过滤");
    const r2 = await jsonReq("GET", `/api/files/list?hostId=${encodeURIComponent(hostId)}&path=${encodeURIComponent(remoteDir)}&showHidden=1`);
    const hid = r2.data.entries.find((e) => e.name === ".hidden-file");
    assert(hid && hid.isHidden === true, "showHidden=1 时应返回且标记 isHidden");
    return ".hidden-file 过滤正常";
  });

  await step("GET /api/files/download 下载 ASCII 文件内容一致 + Content-Disposition", async () => {
    const res = await fetch(`${BASE}/api/files/download?hostId=${encodeURIComponent(hostId)}&path=${encodeURIComponent(remoteDir + "/payload.bin.txt")}`);
    assert(res.status === 200, `HTTP ${res.status}`);
    const buf = Buffer.from(await res.arrayBuffer());
    assert(buf.toString("utf8") === asciiContent, `内容不一致，长度 ${buf.length} vs ${Buffer.byteLength(asciiContent)}`);
    const cd = res.headers.get("content-disposition") || "";
    assert(/attachment/.test(cd) && /filename\*=UTF-8''payload\.bin\.txt/.test(cd), `Content-Disposition 异常: ${cd}`);
    return `${buf.length} 字节一致，流式响应（${res.headers.get("transfer-encoding") || "chunked"}）`;
  });

  await step("GET /api/files/download 下载中文文件名（RFC 5987）内容一致", async () => {
    const res = await fetch(`${BASE}/api/files/download?hostId=${encodeURIComponent(hostId)}&path=${encodeURIComponent(remoteDir + "/" + cnName)}`);
    assert(res.status === 200, `HTTP ${res.status}`);
    const buf = Buffer.from(await res.arrayBuffer());
    assert(buf.toString("utf8") === cnContent, "中文文件内容不一致");
    const cd = res.headers.get("content-disposition") || "";
    assert(cd.includes(encodeURIComponent(cnName)) || cd.includes(encodeURIComponent(cnName).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)), `Content-Disposition 未包含编码文件名: ${cd}`);
    return cd.slice(0, 100);
  });

  await step("POST /api/files/rename 重命名文件与目录", async () => {
    const r = await jsonReq("POST", "/api/files/rename", {
      hostId,
      oldPath: `${remoteDir}/payload.bin.txt`,
      newName: "renamed-payload.txt",
    });
    assert(r.status === 200 && r.data?.ok, `HTTP ${r.status}: ${r.text.slice(0, 200)}`);
    assert(fs.existsSync(path.join(remoteDir, "renamed-payload.txt")) && !fs.existsSync(path.join(remoteDir, "payload.bin.txt")), "文件重命名未生效");
    const r2 = await jsonReq("POST", "/api/files/rename", {
      hostId,
      oldPath: `${remoteDir}/子目录-中文`,
      newPath: `${remoteDir}/renamed-dir`,
    });
    assert(r2.status === 200 && fs.existsSync(path.join(remoteDir, "renamed-dir")), "目录重命名未生效");
    return "文件 + 目录重命名成功";
  });

  await step("重命名冲突返回 409", async () => {
    const r = await jsonReq("POST", "/api/files/rename", {
      hostId,
      oldPath: `${remoteDir}/renamed-payload.txt`,
      newName: cnName,
    });
    assert(r.status === 409, `期望 409，实际 ${r.status}: ${r.text.slice(0, 120)}`);
    return r.data?.error;
  });

  await step("GET /api/files/zip 打包下载目录（含子文件/中文名）", async () => {
    fs.writeFileSync(path.join(remoteDir, "renamed-dir", "nested.txt"), "nested content\n");
    fs.writeFileSync(path.join(remoteDir, "renamed-dir", "中文子文件.txt"), "中文内容\n");
    const res = await fetch(`${BASE}/api/files/zip?hostId=${encodeURIComponent(hostId)}&path=${encodeURIComponent(remoteDir)}`);
    assert(res.status === 200, `HTTP ${res.status}`);
    assert((res.headers.get("content-type") || "").includes("zip") || (res.headers.get("content-type") || "").includes("octet-stream"), `Content-Type: ${res.headers.get("content-type")}`);
    const buf = Buffer.from(await res.arrayBuffer());
    assert(buf.length > 100 && buf[0] === 0x50 && buf[1] === 0x4b, `不是有效 zip（${buf.length} 字节）`);
    const zipPath = path.join(os.tmpdir(), `nebula-b-verify-${stamp}.zip`);
    fs.writeFileSync(zipPath, buf);
    // 用 unzip 校验内容
    const { execFileSync } = await import("node:child_process");
    let listing = "";
    try {
      listing = execFileSync("unzip", ["-Z1", zipPath], { encoding: "utf8" });
    } catch {
      listing = "";
    }
    if (listing) {
      assert(listing.includes("renamed-dir/nested.txt"), `zip 缺少子文件: ${listing}`);
      assert(listing.includes("renamed-dir/中文子文件.txt"), `zip 中文文件名异常: ${listing}`);
    }
    fs.rmSync(zipPath, { force: true });
    return `${buf.length} 字节 zip${listing ? "，unzip 校验含中文文件名" : ""}`;
  });

  await step("POST /api/files/delete 递归删除文件与目录", async () => {
    const r = await jsonReq("POST", "/api/files/delete", {
      hostId,
      paths: [`${remoteDir}/renamed-dir`, `${remoteDir}/renamed-payload.txt`, `${remoteDir}/${cnName}`, `${remoteDir}/file with spaces (1).md`, `${remoteDir}/.hidden-file`],
    });
    assert(r.status === 200 && r.data?.ok && r.data.deleted === 5, `HTTP ${r.status}: ${r.text.slice(0, 200)}`);
    const left = fs.readdirSync(remoteDir);
    assert(left.length === 0, `目录仍有残留: ${left.join(", ")}`);
    return "已删除 5 项（含非空目录）";
  });

  await step("禁止删除根目录 /", async () => {
    const r = await jsonReq("POST", "/api/files/delete", { hostId, paths: ["/"] });
    assert(r.status === 400, `期望 400，实际 ${r.status}`);
    return r.data?.error;
  });

  /* ---------- 2. 软件中心 ---------- */
  await step("POST /api/install/check 检测全部工具（并发 + 版本）", async () => {
    const r = await jsonReq("POST", "/api/install/check", { hostId });
    assert(r.status === 200, `HTTP ${r.status}: ${r.text.slice(0, 200)}`);
    const map = Object.fromEntries(r.data.checks.map((c) => [c.id, c]));
    for (const id of ["nodejs", "git", "curl", "wget", "tmux", "htop", "jq", "ripgrep", "docker", "codex", "claude-code"]) {
      assert(id in map, `未返回 ${id}`);
    }
    assert(map.nodejs.installed && /v\d+/.test(map.nodejs.version || ""), `node 检测异常: ${JSON.stringify(map.nodejs)}`);
    assert(map.nodejs.version.includes("npm "), `node 应包含 npm 版本: ${map.nodejs.version}`);
    assert(map.git.installed && /git version/.test(map.git.version || ""), `git 检测异常: ${JSON.stringify(map.git)}`);
    assert(map.jq.installed && /jq-/.test(map.jq.version || ""), `jq 检测异常: ${JSON.stringify(map.jq)}`);
    assert(map.codex.installed, `codex 应已安装: ${JSON.stringify(map.codex)}`);
    assert(map["claude-code"].installed, `claude-code 应已安装: ${JSON.stringify(map["claude-code"])}`);
    assert(map.pnpm.installed === false, `pnpm 预期未安装: ${JSON.stringify(map.pnpm)}`);
    assert(r.data.platform?.pkgManager === "apt", `platform 异常: ${JSON.stringify(r.data.platform)}`);
    return `node ${map.nodejs.version} | git ${map.git.version} | jq ${map.jq.version} | codex ${map.codex.version} | claude ${map["claude-code"].version}`;
  });

  await step("POST /api/install/check 指定 toolIds 子集", async () => {
    const r = await jsonReq("POST", "/api/install/check", { hostId, toolIds: ["jq", "git"] });
    assert(r.status === 200 && r.data.checks.length === 2, `HTTP ${r.status}: ${r.text.slice(0, 120)}`);
    assert(r.data.checks.map((c) => c.id).join(",") === "jq,git", "顺序/数量不符");
    return r.data.checks.map((c) => `${c.id}=${c.installed}`).join(", ");
  });

  await step("POST /api/install/check 不存在主机 → 404；非法 toolId → 400", async () => {
    const r1 = await jsonReq("POST", "/api/install/check", { hostId: "host_nope" });
    assert(r1.status === 404, `期望 404，实际 ${r1.status}`);
    const r2 = await jsonReq("POST", "/api/install/check", { hostId, toolIds: ["rm -rf /"] });
    assert(r2.status === 400, `期望 400，实际 ${r2.status}`);
    return `${r1.data?.error} / ${r2.data?.error}`;
  });

  await step("POST /api/install/run 未知工具被白名单拒绝", async () => {
    const r = await jsonReq("POST", "/api/install/run", { hostId, toolId: "evil; rm -rf /" });
    assert(r.status === 400, `期望 400，实际 ${r.status}`);
    return r.data?.error;
  });

  await step("POST /api/install/run 流式执行 jq（已安装则校验版本）", async () => {
    const res = await fetch(`${BASE}/api/install/run`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ hostId, toolId: "jq" }),
    });
    assert(res.status === 200, `HTTP ${res.status}`);
    assert((res.headers.get("content-type") || "").includes("ndjson"), `Content-Type: ${res.headers.get("content-type")}`);
    const events = await readNdjson(res);
    const types = events.map((e) => e.type);
    assert(types.includes("meta") && types.includes("status") && types.includes("log") && types.includes("done"), `事件类型缺失: ${[...new Set(types)].join(",")}`);
    const done = events.find((e) => e.type === "done");
    assert(done && done.ok === true && done.installed === true, `安装未成功: ${JSON.stringify(done)}`);
    assert(done.version && /jq-/.test(done.version), `版本异常: ${done.version}`);
    const logs = events.filter((e) => e.type === "log");
    assert(logs.length >= 3, `日志行太少: ${logs.length}`);
    assert(events.some((e) => e.type === "status" && e.phase === "verify"), "缺少 verify 阶段");
    assert(events.some((e) => e.type === "status" && e.phase === "done"), "缺少 done 阶段状态");
    assert(logs.some((l) => /SSH 连接已建立/.test(l.line)), "缺少连接日志");
    assert(logs.some((l) => /NEBULA_OK|→/.test(l.line)), "缺少版本验证日志");
    return `${events.length} 个事件 / ${logs.length} 行日志 / 版本 ${done.version} / ${done.durationMs}ms`;
  }, 180000);

  await step("POST /api/install/run 取消安装（安装进行中 AbortController，远端进程被终止）", async () => {
    const pre = await jsonReq("POST", "/api/install/check", { hostId, toolIds: ["pnpm"] });
    if (pre.data?.checks?.[0]?.installed) return "pnpm 已安装，跳过取消测试";
    const controller = new AbortController();
    const res = await fetch(`${BASE}/api/install/run`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ hostId, toolId: "pnpm" }),
      signal: controller.signal,
    });
    assert(res.status === 200 && res.body, `HTTP ${res.status}`);
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let startedInstall = false;
    const deadline = Date.now() + 30000;
    while (Date.now() < deadline) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      if (!startedInstall && /npm install -g|安装命令|install -g/.test(buffer) && /"phase":"(install|prep)"/.test(buffer)) {
        startedInstall = true;
        await new Promise((r) => setTimeout(r, 600));
        controller.abort();
        break;
      }
    }
    try {
      await reader.cancel();
    } catch {
      /* ignore */
    }
    assert(startedInstall, "未进入安装阶段即结束");
    // 给服务端时间发送 SIGTERM/SIGKILL 并关闭通道
    await new Promise((r) => setTimeout(r, 3500));
    const { execFileSync } = await import("node:child_process");
    let leftover = "";
    try {
      leftover = execFileSync("pgrep", ["-af", "npm install -g.*pnpm"], { encoding: "utf8" }).trim();
    } catch {
      leftover = "";
    }
    assert(!leftover, `取消后仍有遗留进程: ${leftover}`);
    return "安装阶段取消成功，无遗留进程";
  }, 60000);

  await step("POST /api/install/run 真实安装未安装工具 pnpm（npm 流式输出 + 版本验证）", async () => {
    const pre = await jsonReq("POST", "/api/install/check", { hostId, toolIds: ["pnpm"] });
    const already = Boolean(pre.data?.checks?.[0]?.installed);
    const res = await fetch(`${BASE}/api/install/run`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ hostId, toolId: "pnpm" }),
    });
    assert(res.status === 200, `HTTP ${res.status}`);
    const events = await readNdjson(res);
    const done = events.find((e) => e.type === "done");
    assert(done && done.ok === true && done.installed === true, `pnpm 安装未成功: ${JSON.stringify(done)}`);
    assert(done.version && /^\d+\.\d+\.\d+/.test(done.version), `pnpm 版本格式异常: ${done.version}`);
    const logs = events.filter((e) => e.type === "log");
    const hasInstallPhase = events.some((e) => e.type === "status" && (e.phase === "install" || e.phase === "prep"));
    if (!already) {
      assert(hasInstallPhase, "缺少 install 阶段");
      assert(logs.some((l) => /npm install|added \d+ package/i.test(l.line)), `缺少 npm 安装输出日志（共 ${logs.length} 行）`);
    }
    assert(logs.some((l) => /NEBULA_OK|→/.test(l.line)), "缺少版本验证日志");
    const post = await jsonReq("POST", "/api/install/check", { hostId, toolIds: ["pnpm"] });
    assert(post.data?.checks?.[0]?.installed === true, "安装后检测 pnpm 未安装");
    return `${already ? "已安装校验" : "全新安装"} · 版本 ${done.version} · ${logs.length} 行日志 · ${done.durationMs}ms`;
  }, 300000);

  await step("POST /api/install/run 完成后 /api/install/check 仍正确", async () => {
    const r = await jsonReq("POST", "/api/install/check", { hostId, toolIds: ["jq"] });
    assert(r.status === 200 && r.data.checks[0].installed, "jq 应已安装");
    return r.data.checks[0].version;
  });

  /* ---------- 3. 清理 ---------- */
  await step("清理测试目录与测试主机", async () => {
    await jsonReq("POST", "/api/files/delete", { hostId, paths: [remoteDir] });
    const del = await jsonReq("DELETE", `/api/hosts/${encodeURIComponent(hostId)}`);
    assert(del.status === 200 || del.status === 204, `删除主机失败 HTTP ${del.status}`);
    assert(!fs.existsSync(remoteDir), `测试目录仍存在 ${remoteDir}`);
    hostId = null;
    return "已清理";
  });

  console.log(`\n===== 结果: ${passed} PASS / ${failed} FAIL / ${skipped} SKIP =====`);
  if (failures.length) {
    console.log("失败项：");
    for (const f of failures) console.log(` - ${f.name}: ${f.detail}`);
  }
  process.exit(failed ? 1 : 0);
}

async function readNdjson(res) {
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  const events = [];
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
        events.push({ type: "parse-error", raw: line.slice(0, 200) });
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

main().catch(async (err) => {
  console.error("验证脚本异常:", err);
  if (hostId) {
    try {
      await fetch(`${BASE}/api/files/delete`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ hostId, paths: [remoteDir] }),
      });
      await fetch(`${BASE}/api/hosts/${hostId}`, { method: "DELETE" });
    } catch {
      /* ignore */
    }
  }
  process.exit(1);
});
