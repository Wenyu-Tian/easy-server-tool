#!/usr/bin/env node
/**
 * Worker W4 验证脚本：体验增强后端 API 端到端测试（Go 后端 + 本地 127.0.0.1 SSH）。
 *
 * 覆盖（docs/GO-ux.md）：
 *   1. 文本在线编辑：write/read 一致、truncated（小 maxBytes）、二进制 binary:true、覆盖写保留原权限（chmod 755 后仍 755）、
 *      404 不存在、超过 2MB 返回 413
 *   2. download inline=1 响应 200（文本 + PNG 图片）
 *   3. chmod：755 → rwxr-xr-x、600 → rw-------、非法 mode 400、目录 chmod
 *   4. 压缩/解压：tar.gz 与 zip 压缩 → 解压 → 内容一致；非法名 400 / 不存在 404 / 路径穿越 zip 拒绝 / 根目录 400
 *   5. SSH config 解析（Host 通配符跳过 + 默认值、多别名、ProxyJump 警告）与批量导入（1 有效 + 1 重复 skip + 1 校验失败）；
 *      导入后 127.0.0.1 主机测试连接成功
 *   6. 导出/导入备份：明文导出不含密钥；includeSecrets+passphrase 加密导出（scrypt + AES-256-GCM）；
 *      全新 DATA_DIR 实例带口令恢复并测试连接成功；错误口令 400 中文；明文导入后 hasKey/hasPassword 为 false；
 *      overwrite 模式更新已有主机；copy 接口
 *   7. 清理 /tmp 文件、临时主机、临时数据目录与进程
 *
 * 用法：node scripts/verify-ux.mjs [--no-build]
 * 环境变量：UX_PORT（3173）、SSH_USER（ubuntu）、SSH_HOST（127.0.0.1）、SSH_PORT（22）、SSH_KEY（~/.ssh/id_ed25519）
 */
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const BIN = "/tmp/nebula-ux-verify";
const PORT = Number(process.env.UX_PORT || 3173);
const PORT2 = Number(process.env.UX_PORT2 || 3175);
const BASE = `http://127.0.0.1:${PORT}`;
const BASE2 = `http://127.0.0.1:${PORT2}`;
const SSH_USER = process.env.SSH_USER || "ubuntu";
const SSH_HOST = process.env.SSH_HOST || "127.0.0.1";
const SSH_PORT = Number(process.env.SSH_PORT || 22);
const SSH_KEY = process.env.SSH_KEY || path.join(os.homedir(), ".ssh", "id_ed25519");
const stamp = Date.now().toString(36);
const TMP_DIR = `/tmp/nebula-ux-${stamp}`;
const LOCAL_TMP = path.join(os.tmpdir(), `nebula-ux-local-${stamp}`);
const noBuild = process.argv.includes("--no-build");

let passed = 0;
let failed = 0;
const failures = [];
const procs = [];
const dataDirs = [];

const log = (...a) => console.log(...a);
function pass(name, detail = "") {
  passed++;
  log(`PASS  ${name}${detail ? ` — ${detail}` : ""}`);
}
function fail(name, detail = "") {
  failed++;
  failures.push({ name, detail });
  log(`FAIL  ${name}${detail ? ` — ${detail}` : ""}`);
}
async function step(name, fn) {
  const t0 = Date.now();
  try {
    const detail = await fn();
    pass(name, `${detail || ""}${detail ? " · " : ""}${Date.now() - t0}ms`);
    return true;
  } catch (err) {
    fail(name, err instanceof Error ? err.message : String(err));
    return false;
  }
}
function assert(cond, msg) {
  if (!cond) throw new Error(msg);
}

async function req(base, method, url, body, headers = {}) {
  const init = { method, headers: { ...headers } };
  if (body !== undefined) {
    if (body instanceof Buffer || body instanceof Uint8Array) {
      init.body = body;
    } else {
      init.headers["Content-Type"] = "application/json";
      init.body = JSON.stringify(body);
    }
  }
  const res = await fetch(`${base}${url}`, init);
  const text = await res.text();
  let data = null;
  try {
    data = JSON.parse(text);
  } catch {
    data = text;
  }
  return { status: res.status, data, headers: res.headers, text };
}
const api = (method, url, body) => req(BASE, method, url, body);
const api2 = (method, url, body) => req(BASE2, method, url, body);

function isPortOpen(port) {
  return new Promise((resolve) => {
    const socket = net.connect({ port, host: "127.0.0.1" });
    const done = (ok) => {
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(700);
    socket.once("connect", () => done(true));
    socket.once("timeout", () => done(false));
    socket.once("error", () => done(false));
  });
}

function buildBinary() {
  if (noBuild && fs.existsSync(BIN)) return;
  log("[build] go build ./cmd/nebula …");
  const r = spawnSync("go", ["build", "-o", BIN, "./cmd/nebula"], { cwd: ROOT, stdio: "pipe" });
  if (r.status !== 0) {
    console.error((r.stderr || r.stdout || "").toString());
    throw new Error("Go 构建失败");
  }
}

async function startInstance(port, name) {
  if (await isPortOpen(port)) throw new Error(`端口 ${port} 已被占用（${name}）`);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `nebula-ux-data-${name}-`));
  dataDirs.push(dir);
  const logPath = `/tmp/nebula-ux-${name}.log`;
  const logFd = fs.openSync(logPath, "w");
  const proc = spawn(BIN, ["-port", String(port), "-data-dir", dir], {
    cwd: "/tmp",
    env: { ...process.env, NEBULA_AUTH_DISABLED: "1" },
    stdio: ["ignore", logFd, logFd],
    detached: true,
  });
  procs.push({ proc, name });
  const deadline = Date.now() + 20000;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/health`, { signal: AbortSignal.timeout(2000) });
      if (res.status === 200) {
        log(`[server] ${name} ready on :${port} (data=${dir})`);
        return { proc, dir, logPath };
      }
    } catch {
      /* retry */
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  let lg = "";
  try {
    lg = fs.readFileSync(logPath, "utf8").slice(-1000);
  } catch {
    /* ignore */
  }
  throw new Error(`服务 ${name} 启动超时：${lg}`);
}

async function stopAll() {
  for (const { proc } of procs) {
    try {
      process.kill(-proc.pid, "SIGTERM");
    } catch {
      try {
        proc.kill("SIGTERM");
      } catch {
        /* ignore */
      }
    }
  }
  await new Promise((r) => setTimeout(r, 400));
  for (const { proc } of procs) {
    try {
      process.kill(-proc.pid, "SIGKILL");
    } catch {
      /* ignore */
    }
  }
}

async function cleanupRemote(hostId) {
  if (!hostId) return;
  await api("POST", "/api/files/delete", { hostId, paths: [TMP_DIR] }).catch(() => {});
}

/* ------------------------------ 主流程 ------------------------------ */

let mainHostId = null;
let secondHostId = null;
let secondInstance = null;

try {
  buildBinary();
  await startInstance(PORT, "main");
  fs.mkdirSync(LOCAL_TMP, { recursive: true });
  const keyContent = fs.readFileSync(SSH_KEY, "utf8");

  /* ---------- 创建测试主机 ---------- */
  await step("创建 127.0.0.1 私钥测试主机并测试连接", async () => {
    const r = await api("POST", "/api/hosts", {
      name: `ux-test-${stamp}`,
      host: SSH_HOST,
      port: SSH_PORT,
      username: SSH_USER,
      authType: "privateKey",
      privateKey: keyContent,
      group: "测试",
    });
    assert(r.status === 201 && r.data?.host?.id, `创建失败：${r.status} ${JSON.stringify(r.data)}`);
    mainHostId = r.data.host.id;
    const t = await api("POST", `/api/hosts/${mainHostId}/test`);
    assert(t.status === 200 && t.data.ok === true, `测试连接失败：${JSON.stringify(t.data)}`);
    const mk = await api("POST", "/api/files/mkdir", { hostId: mainHostId, path: "/tmp", name: path.basename(TMP_DIR) });
    assert(mk.status === 201, `创建临时目录失败：${mk.status} ${JSON.stringify(mk.data)}`);
    return `${mainHostId} · ${t.data.serverInfo || "connected"} · ${TMP_DIR}`;
  });

  /* ---------- 1. 文本在线编辑 ---------- */
  const notePath = `${TMP_DIR}/note.txt`;
  await step("写入文本文件并读取一致（truncated:false, binary:false）", async () => {
    const content = `第一行 hello nebula\n第二行 中文内容\nthird line\n`;
    const w = await api("POST", "/api/files/write", { hostId: mainHostId, path: notePath, content });
    assert(w.status === 200 && w.data.ok === true && w.data.path === notePath, `write 失败：${JSON.stringify(w)}`);
    assert(w.data.size === Buffer.byteLength(content, "utf8"), `size=${w.data.size}`);
    const r = await api("GET", `/api/files/read?hostId=${mainHostId}&path=${encodeURIComponent(notePath)}`);
    assert(r.status === 200, `read status=${r.status}`);
    assert(r.data.content === content, `内容不一致：${JSON.stringify(r.data.content)}`);
    assert(r.data.truncated === false && r.data.binary === false, `truncated=${r.data.truncated} binary=${r.data.binary}`);
    assert(r.data.permissions === "-rw-r--r--", `permissions=${r.data.permissions}`);
    return `size=${w.data.size}`;
  });

  await step("maxBytes 截断读取 → truncated:true 且为完整 UTF-8 前缀", async () => {
    const r = await api("GET", `/api/files/read?hostId=${mainHostId}&path=${encodeURIComponent(notePath)}&maxBytes=8`);
    assert(r.status === 200, `status=${r.status}`);
    assert(r.data.truncated === true, "truncated 应为 true");
    assert(r.data.content.length > 0 && r.data.content.length <= 8, `content len=${r.data.content.length}`);
    assert(Buffer.from(r.data.content, "utf8").toString("utf8") === r.data.content, "截断后不是完整 UTF-8");
    assert("第一行 hello nebula\n第二行 中文内容\nthird line\n".startsWith(r.data.content), `content=${JSON.stringify(r.data.content)}`);
    return JSON.stringify(r.data.content);
  });

  await step("读取不存在的文件 → 404", async () => {
    const r = await api("GET", `/api/files/read?hostId=${mainHostId}&path=${encodeURIComponent(`${TMP_DIR}/missing-${stamp}.txt`)}`);
    assert(r.status === 404, `期望 404，实际 ${r.status}`);
    return r.data.error;
  });

  const binPath = `${TMP_DIR}/binary.dat`;
  await step("上传含 \\x00 的二进制文件 → read 返回 binary:true 且无 content", async () => {
    const form = new FormData();
    const bytes = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02, 0xff, 0xfe]), Buffer.from("binary-data")]);
    form.append("file", new Blob([bytes], { type: "application/octet-stream" }), "binary.dat");
    const up = await fetch(`${BASE}/api/files/upload?hostId=${mainHostId}&path=${encodeURIComponent(TMP_DIR)}`, { method: "POST", body: form });
    assert(up.status === 201 || up.status === 207, `upload status=${up.status}`);
    const r = await api("GET", `/api/files/read?hostId=${mainHostId}&path=${encodeURIComponent(binPath)}`);
    assert(r.status === 200 && r.data.binary === true, `binary=${r.data.binary}`);
    assert(r.data.content === "", `binary 不应返回 content：${JSON.stringify(r.data.content)}`);
    return `size=${r.data.size}`;
  });

  await step("覆盖写保留原权限（chmod 755 后再写权限仍为 755，且无临时文件残留）", async () => {
    const c1 = await api("POST", "/api/files/chmod", { hostId: mainHostId, path: notePath, mode: "755" });
    assert(c1.status === 200 && c1.data.mode === "755", `chmod 失败：${JSON.stringify(c1.data)}`);
    const w = await api("POST", "/api/files/write", { hostId: mainHostId, path: notePath, content: "overwritten\n" });
    assert(w.status === 200 && w.data.ok === true, `write 失败：${JSON.stringify(w.data)}`);
    assert(w.data.mode === "755" && w.data.permissions === "-rwxr-xr-x", `write 返回权限=${w.data.mode}/${w.data.permissions}`);
    const list = await api("GET", `/api/files/list?hostId=${mainHostId}&path=${encodeURIComponent(TMP_DIR)}&showHidden=1`);
    assert(list.status === 200, `list status=${list.status}`);
    const ent = list.data.entries.find((e) => e.name === "note.txt");
    assert(ent && ent.permissions === "-rwxr-xr-x", `list 中权限=${ent?.permissions}`);
    const leftovers = list.data.entries.filter((e) => e.name.startsWith(".nebula-"));
    assert(leftovers.length === 0, `存在临时文件残留：${leftovers.map((e) => e.name).join(",")}`);
    const r = await api("GET", `/api/files/read?hostId=${mainHostId}&path=${encodeURIComponent(notePath)}`);
    assert(r.data.content === "overwritten\n", `read 内容不符：${JSON.stringify(r.data.content)}`);
    return `permissions=${ent.permissions}`;
  });

  await step("写入超过 2MB 内容 → 413 且返回中文错误", async () => {
    const big = "a".repeat(2 * 1024 * 1024 + 16);
    const w = await api("POST", "/api/files/write", { hostId: mainHostId, path: `${TMP_DIR}/too-big.txt`, content: big });
    assert(w.status === 413, `期望 413，实际 ${w.status}`);
    assert(typeof w.data?.error === "string" && /2MB|超过/.test(w.data.error), `error=${w.data?.error}`);
    return w.data.error;
  });

  await step("write 到不存在的上级目录 → 404", async () => {
    const w = await api("POST", "/api/files/write", { hostId: mainHostId, path: `${TMP_DIR}/no-such-dir/file.txt`, content: "x" });
    assert(w.status === 404, `期望 404，实际 ${w.status}`);
    return w.data.error;
  });

  /* ---------- 2. inline download ---------- */
  await step("文本与图片 download inline=1 返回 200 且 Content-Disposition: inline", async () => {
    const t = await fetch(`${BASE}/api/files/download?hostId=${mainHostId}&path=${encodeURIComponent(notePath)}&inline=1`);
    assert(t.status === 200, `text inline status=${t.status}`);
    assert((t.headers.get("content-disposition") || "").startsWith("inline"), `text disposition=${t.headers.get("content-disposition")}`);
    assert((await t.text()) === "overwritten\n", "inline 文本内容不一致");

    // 1x1 PNG
    const png = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
      "base64",
    );
    const pngPath = `${TMP_DIR}/pixel.png`;
    fs.writeFileSync(path.join(LOCAL_TMP, "pixel.png"), png);
    const form = new FormData();
    form.append("file", new Blob([png], { type: "image/png" }), "pixel.png");
    const up = await fetch(`${BASE}/api/files/upload?hostId=${mainHostId}&path=${encodeURIComponent(TMP_DIR)}`, { method: "POST", body: form });
    assert(up.status === 201 || up.status === 207, `png upload status=${up.status}`);
    const p = await fetch(`${BASE}/api/files/download?hostId=${mainHostId}&path=${encodeURIComponent(pngPath)}&inline=1`);
    assert(p.status === 200, `png inline status=${p.status}`);
    assert(p.headers.get("content-type") === "image/png", `png content-type=${p.headers.get("content-type")}`);
    assert((p.headers.get("content-disposition") || "").startsWith("inline"), `png disposition=${p.headers.get("content-disposition")}`);
    const buf = Buffer.from(await p.arrayBuffer());
    assert(buf.equals(png), "PNG 下载字节不一致");
    return "text + image/png inline OK";
  });

  /* ---------- 3. chmod ---------- */
  await step("chmod 755 / 600 / 目录 / 数字与 4 位模式 / 非法 mode 400 / 不存在 404", async () => {
    const c755 = await api("POST", "/api/files/chmod", { hostId: mainHostId, path: notePath, mode: "755" });
    assert(c755.status === 200 && c755.data.mode === "755" && c755.data.permissions === "-rwxr-xr-x", `755: ${JSON.stringify(c755.data)}`);
    let list = await api("GET", `/api/files/list?hostId=${mainHostId}&path=${encodeURIComponent(TMP_DIR)}&showHidden=1`);
    assert(list.data.entries.find((e) => e.name === "note.txt")?.permissions === "-rwxr-xr-x", "list 中 755 未生效");

    const c600 = await api("POST", "/api/files/chmod", { hostId: mainHostId, path: notePath, mode: 600 });
    assert(c600.status === 200 && c600.data.mode === "600" && c600.data.permissions === "-rw-------", `600: ${JSON.stringify(c600.data)}`);
    list = await api("GET", `/api/files/list?hostId=${mainHostId}&path=${encodeURIComponent(TMP_DIR)}&showHidden=1`);
    assert(list.data.entries.find((e) => e.name === "note.txt")?.permissions === "-rw-------", "list 中 600 未生效");

    const c4 = await api("POST", "/api/files/chmod", { hostId: mainHostId, path: `${TMP_DIR}`, mode: "0750" });
    assert(c4.status === 200 && c4.data.mode === "750" && c4.data.permissions === "drwxr-x---", `dir 0750: ${JSON.stringify(c4.data)}`);

    const decimal = await api("POST", "/api/files/chmod", { hostId: mainHostId, path: notePath, mode: 493 }); // 0o755
    assert(decimal.status === 200 && decimal.data.mode === "755", `decimal 493: ${JSON.stringify(decimal.data)}`);

    for (const bad of ["999", "77", "abc", "17777", "-1", "", null]) {
      const r = await api("POST", "/api/files/chmod", { hostId: mainHostId, path: notePath, mode: bad });
      assert(r.status === 400, `mode=${JSON.stringify(bad)} 期望 400，实际 ${r.status}`);
    }
    const missing = await api("POST", "/api/files/chmod", { hostId: mainHostId, path: `${TMP_DIR}/nope-${stamp}`, mode: "755" });
    assert(missing.status === 404, `不存在文件期望 404，实际 ${missing.status}`);
    // 恢复 644
    await api("POST", "/api/files/chmod", { hostId: mainHostId, path: notePath, mode: "644" });
    return "755/600/750/493(→755)/非法 400/不存在 404";
  });

  /* ---------- 4. 压缩 / 解压 ---------- */
  await step("压缩与解压：tar.gz、zip；内容一致；错误场景（非法名/不存在/根目录/路径穿越）", async () => {
    // 准备两个目录与文件
    await api("POST", "/api/files/mkdir", { hostId: mainHostId, path: TMP_DIR, name: "alpha" });
    await api("POST", "/api/files/mkdir", { hostId: mainHostId, path: TMP_DIR, name: "beta" });
    await api("POST", "/api/files/write", { hostId: mainHostId, path: `${TMP_DIR}/alpha/a.txt`, content: "content-a\n" });
    await api("POST", "/api/files/write", { hostId: mainHostId, path: `${TMP_DIR}/beta/b.txt`, content: "content-b\n" });

    const cTgz = await api("POST", "/api/files/compress", {
      hostId: mainHostId,
      paths: [`${TMP_DIR}/alpha`, `${TMP_DIR}/beta`],
      name: "bundle.tar.gz",
    });
    assert(cTgz.status === 200 && cTgz.data.ok === true && cTgz.data.format === "tar.gz", `tar.gz compress: ${JSON.stringify(cTgz.data)}`);
    assert(cTgz.data.path === `${TMP_DIR}/bundle.tar.gz` && cTgz.data.size > 0, `path/size: ${JSON.stringify(cTgz.data)}`);

    const eTgz = await api("POST", "/api/files/extract", { hostId: mainHostId, path: cTgz.data.path });
    assert(eTgz.status === 200 && eTgz.data.ok === true, `tar.gz extract: ${JSON.stringify(eTgz.data)}`);
    assert(eTgz.data.dest === `${TMP_DIR}/bundle`, `default dest=${eTgz.data.dest}`);
    const a = await api("GET", `/api/files/read?hostId=${mainHostId}&path=${encodeURIComponent(`${TMP_DIR}/bundle/alpha/a.txt`)}`);
    const b = await api("GET", `/api/files/read?hostId=${mainHostId}&path=${encodeURIComponent(`${TMP_DIR}/bundle/beta/b.txt`)}`);
    assert(a.data.content === "content-a\n" && b.data.content === "content-b\n", `tar.gz 解压内容不符：${a.data.content}/${b.data.content}`);

    // zip
    const cZip = await api("POST", "/api/files/compress", {
      hostId: mainHostId,
      paths: [`${TMP_DIR}/alpha`, `${TMP_DIR}/beta`],
      name: "bundle.zip",
    });
    assert(cZip.status === 200 && cZip.data.format === "zip", `zip compress: ${JSON.stringify(cZip.data)}`);
    const eZip = await api("POST", "/api/files/extract", { hostId: mainHostId, path: cZip.data.path, dest: `${TMP_DIR}/unzipped` });
    assert(eZip.status === 200 && eZip.data.dest === `${TMP_DIR}/unzipped`, `zip extract: ${JSON.stringify(eZip.data)}`);
    const z = await api("GET", `/api/files/read?hostId=${mainHostId}&path=${encodeURIComponent(`${TMP_DIR}/unzipped/beta/b.txt`)}`);
    assert(z.data.content === "content-b\n", `zip 解压内容不符：${z.data.content}`);

    // 单文件默认名
    const single = await api("POST", "/api/files/compress", { hostId: mainHostId, paths: [`${TMP_DIR}/alpha/a.txt`] });
    assert(single.status === 200 && single.data.path === `${TMP_DIR}/alpha/a.txt.tar.gz`, `single default name: ${JSON.stringify(single.data)}`);

    // 错误场景
    const empty = await api("POST", "/api/files/compress", { hostId: mainHostId, paths: [], name: "x.tar.gz" });
    assert(empty.status === 400, `空路径期望 400，实际 ${empty.status}`);
    const root = await api("POST", "/api/files/compress", { hostId: mainHostId, paths: ["/"], name: "x.tar.gz" });
    assert(root.status === 400, `根目录期望 400，实际 ${root.status}`);
    const badName = await api("POST", "/api/files/compress", { hostId: mainHostId, paths: [`${TMP_DIR}/alpha`], name: "../evil.tar.gz" });
    assert(badName.status === 400, `非法名称期望 400，实际 ${badName.status}`);
    const dup = await api("POST", "/api/files/compress", { hostId: mainHostId, paths: [`${TMP_DIR}/alpha`], name: "bundle.tar.gz" });
    assert(dup.status === 409, `重名期望 409，实际 ${dup.status}`);
    const missing = await api("POST", "/api/files/extract", { hostId: mainHostId, path: `${TMP_DIR}/missing-${stamp}.tar.gz` });
    assert(missing.status === 404, `不存在压缩包期望 404，实际 ${missing.status}`);
    const unsupported = await api("POST", "/api/files/extract", { hostId: mainHostId, path: `${TMP_DIR}/note.txt` });
    assert(unsupported.status === 400, `非压缩包期望 400，实际 ${unsupported.status}`);

    // 路径穿越 zip：本地构造后用 SFTP 上传再解压应由后端拒绝
    const zipPath = path.join(LOCAL_TMP, "evil.zip");
    const mk = spawnSync("python3", ["-c", `import zipfile;z=zipfile.ZipFile(${JSON.stringify(zipPath)},'w');z.writestr('../evil.txt','x');z.close()`], { stdio: "pipe" });
    if (mk.status === 0 && fs.existsSync(zipPath)) {
      const evil = fs.readFileSync(zipPath);
      const form = new FormData();
      form.append("file", new Blob([evil], { type: "application/zip" }), "evil.zip");
      const up = await fetch(`${BASE}/api/files/upload?hostId=${mainHostId}&path=${encodeURIComponent(TMP_DIR)}`, { method: "POST", body: form });
      assert(up.status === 201, `evil.zip upload ${up.status}`);
      const ex = await api("POST", "/api/files/extract", { hostId: mainHostId, path: `${TMP_DIR}/evil.zip` });
      assert(ex.status === 400 && /不安全|穿越/.test(ex.data.error || ""), `路径穿越应 400：${JSON.stringify(ex)}`);
    }
    return "tar.gz + zip 往返一致；错误场景全部符合预期";
  });

  /* ---------- 4b. copy ---------- */
  await step("复制文件/目录到目标目录（/api/files/copy）", async () => {
    const dest = `${TMP_DIR}/copied`;
    const mk = await api("POST", "/api/files/mkdir", { hostId: mainHostId, path: TMP_DIR, name: "copied" });
    assert(mk.status === 201, `mkdir ${mk.status}`);
    const cp = await api("POST", "/api/files/copy", { hostId: mainHostId, paths: [`${TMP_DIR}/alpha`, `${TMP_DIR}/note.txt`], destDir: dest });
    assert(cp.status === 200 && cp.data.ok === true && cp.data.copied === 2, `copy: ${JSON.stringify(cp.data)}`);
    const r = await api("GET", `/api/files/read?hostId=${mainHostId}&path=${encodeURIComponent(`${dest}/alpha/a.txt`)}`);
    assert(r.data.content === "content-a\n", `复制内容不符：${r.data.content}`);
    const r2 = await api("GET", `/api/files/read?hostId=${mainHostId}&path=${encodeURIComponent(`${dest}/note.txt`)}`);
    assert(r2.data.content === "overwritten\n", `复制文件内容不符：${r2.data.content}`);
    const bad = await api("POST", "/api/files/copy", { hostId: mainHostId, paths: [`${TMP_DIR}/alpha`], destDir: `${TMP_DIR}/no-such-dest` });
    assert(bad.status === 404, `目标不存在期望 404，实际 ${bad.status}`);
    return "目录 + 文件复制成功";
  });

  /* ---------- 5. SSH config 解析与批量导入 ---------- */
  const sshConfigText = `# test config
Host *
  User fallbackuser
  ServerAliveInterval 60

Host web1 web2
  HostName 10.0.0.1
  User deploy
  Port 2222
  IdentityFile ~/.ssh/id_ed25519
  ProxyJump bastion

Host local-import
  HostName ${SSH_HOST}
  User ${SSH_USER}
  Port ${SSH_PORT}

Host *.example.com
  HostName 10.9.9.9
`;

  await step("SSH config 解析器：通配符跳过、多别名、ProxyJump 警告、默认值继承", async () => {
    const r = await api("POST", "/api/hosts/parse-ssh-config", { text: sshConfigText });
    assert(r.status === 200, `status=${r.status}`);
    const hosts = r.data.hosts || [];
    const names = hosts.map((h) => h.name);
    assert(JSON.stringify(names) === JSON.stringify(["web1", "web2", "local-import"]), `names=${JSON.stringify(names)}`);
    const w1 = hosts[0];
    assert(w1.host === "10.0.0.1" && w1.port === 2222 && w1.username === "deploy", `web1=${JSON.stringify(w1)}`);
    assert(Array.isArray(w1.warnings) && w1.warnings.some((w) => w.includes("ProxyJump")), `web1 缺少 ProxyJump 警告：${JSON.stringify(w1.warnings)}`);
    const w2 = hosts[1];
    assert(w2.host === "10.0.0.1" && w2.username === "deploy" && w2.port === 2222, `web2=${JSON.stringify(w2)}`);
    const li = hosts[2];
    assert(li.host === SSH_HOST && li.username === SSH_USER && li.port === SSH_PORT, `local-import=${JSON.stringify(li)}`);
    const warns = r.data.warnings || [];
    assert(warns.some((w) => w.includes("Host *")), `缺少 Host * 警告：${JSON.stringify(warns)}`);
    assert(warns.some((w) => w.includes("*.example.com")), `缺少 *.example.com 警告：${JSON.stringify(warns)}`);
    // 通配符默认值继承验证（单独的配置）
    const r2 = await api("POST", "/api/hosts/parse-ssh-config", { text: "Host *\n  User shared\n  Port 2200\nHost only\n  HostName 1.2.3.4\n" });
    assert(r2.data.hosts.length === 1 && r2.data.hosts[0].username === "shared" && r2.data.hosts[0].port === 2200, `默认值继承失败：${JSON.stringify(r2.data.hosts)}`);
    return `hosts=${names.join(",")} · warnings=${warns.length}`;
  });

  await step("批量导入：有效主机 + 重复主机 skip + 校验失败项收集；导入后 127.0.0.1 测试连接成功", async () => {
    const before = await api("GET", "/api/hosts");
    const beforeCount = before.data.hosts.length;
    const imp = await api("POST", "/api/hosts/import", {
      hosts: [
        { name: `imported-${stamp}`, host: SSH_HOST, port: SSH_PORT, username: SSH_USER, authType: "privateKey", privateKey: keyContent, group: "导入测试", notes: "batch import" },
        { name: `imported-${stamp}`, host: SSH_HOST, port: SSH_PORT, username: "other", authType: "password", password: "x" },
        { name: "bad-host", host: "bad host", port: 70000, username: "", authType: "weird" },
        { name: `imported-nokey-${stamp}`, host: "10.250.0.9", port: 22, username: "root", authType: "privateKey" },
      ],
      skipExisting: true,
    });
    assert(imp.status === 200, `status=${imp.status}`);
    assert(imp.data.ok === true && imp.data.imported === 2, `imported=${imp.data.imported} ${JSON.stringify(imp.data.failed)}`);
    assert(imp.data.skipped === 1, `skipped=${imp.data.skipped}`);
    assert(imp.data.failed.length === 1 && imp.data.failed[0].name === "bad-host", `failed=${JSON.stringify(imp.data.failed)}`);
    const nokey = imp.data.hosts.find((h) => h.name === `imported-nokey-${stamp}`);
    assert(nokey && nokey.hasKey === false && nokey.hasPassword === false, `nokey 凭据标记应均为 false：${JSON.stringify(nokey)}`);
    const local = imp.data.hosts.find((h) => h.name === `imported-${stamp}`);
    assert(local && local.hasKey === true && local.group === "导入测试", `local import=${JSON.stringify(local)}`);

    const after = await api("GET", "/api/hosts");
    assert(after.data.hosts.length === beforeCount + 2, `列表数量未增加：${beforeCount} → ${after.data.hosts.length}`);

    // 再次导入同一列表 → 全部 skip
    const again = await api("POST", "/api/hosts/import", {
      hosts: [{ name: `imported-${stamp}`, host: SSH_HOST, port: SSH_PORT, username: SSH_USER, authType: "privateKey", privateKey: keyContent }],
      skipExisting: true,
    });
    assert(again.status === 200 && again.data.imported === 0 && again.data.skipped === 1, `重复导入应 skip：${JSON.stringify(again.data)}`);

    // 测试连接
    const test = await api("POST", `/api/hosts/${local.id}/test`);
    assert(test.status === 200 && test.data.ok === true, `导入主机测试连接失败：${JSON.stringify(test.data)}`);
    // 记录以便清理
    secondHostId = local.id;
    return `imported=${imp.data.imported} skipped=${imp.data.skipped} failed=${imp.data.failed.length} · connect ok (${test.data.serverInfo || "ok"})`;
  });

  await step("GET /api/hosts/ssh-config-local 返回本机 ~/.ssh/config 状态（不会泄露错误）", async () => {
    const r = await api("GET", "/api/hosts/ssh-config-local");
    assert(r.status === 200 && typeof r.data.exists === "boolean" && typeof r.data.path === "string", `resp=${JSON.stringify(r.data).slice(0, 200)}`);
    assert(Array.isArray(r.data.keys), "keys 应为数组");
    return `exists=${r.data.exists} path=${r.data.path}`;
  });

  /* ---------- 6. 导出 / 导入备份 ---------- */
  let exportedPlain = null;
  let exportedEnc = null;
  const PASSPHRASE = `ux-pass-${stamp}`;

  await step("明文导出 export?format=json：不含 password/privateKey/passphrase 字段与密钥明文", async () => {
    const r = await api("GET", "/api/hosts/export?format=json");
    assert(r.status === 200, `status=${r.status}`);
    assert(r.data.version === 1 && typeof r.data.exportedAt === "string", `version/exportedAt: ${JSON.stringify(Object.keys(r.data))}`);
    assert(r.data.encrypted === false, "encrypted 应为 false");
    assert(Array.isArray(r.data.hosts) && r.data.hosts.length >= 2, `hosts=${r.data.hosts?.length}`);
    const raw = JSON.stringify(r.data);
    assert(!raw.includes(keyContent.slice(40, 80)), "明文导出泄露了私钥内容");
    for (const h of r.data.hosts) {
      for (const bad of ["password", "privateKey", "passphrase"]) {
        assert(!(bad in h) || h[bad] === undefined, `主机对象含 ${bad} 字段：${h.name}`);
      }
      assert(typeof h.hasKey === "boolean" && typeof h.hasPassword === "boolean", `缺少 hasKey/hasPassword：${h.name}`);
      assert(!("private_key" in h) && !("auth_type" in h), `不应含内部明文列：${h.name}`);
    }
    exportedPlain = r.data;
    const viaGetSecrets = await api("GET", "/api/hosts/export?includeSecrets=1");
    assert(viaGetSecrets.status === 400, `GET includeSecrets 应 400，实际 ${viaGetSecrets.status}`);
    return `hosts=${r.data.hosts.length} · 无密钥字段`;
  });

  await step("POST /api/hosts/export includeSecrets+passphrase：无口令 400；有口令返回 scrypt+AES-256-GCM 密文信封", async () => {
    const noPass = await api("POST", "/api/hosts/export", { includeSecrets: true });
    assert(noPass.status === 400, `无口令期望 400，实际 ${noPass.status}`);
    const r = await api("POST", "/api/hosts/export", { includeSecrets: true, passphrase: PASSPHRASE });
    assert(r.status === 200, `status=${r.status}`);
    assert(r.data.version === 1 && r.data.encrypted === true && r.data.kdf === "scrypt", `envelope: ${JSON.stringify(Object.keys(r.data))}`);
    assert(typeof r.data.salt === "string" && r.data.salt.length > 10, "缺少 salt");
    assert(typeof r.data.nonce === "string" && r.data.nonce.length > 10, "缺少 nonce");
    assert(typeof r.data.ciphertext === "string" && r.data.ciphertext.length > 50, "缺少 ciphertext");
    assert(!Array.isArray(r.data.hosts), "加密导出不应包含明文 hosts");
    assert(!JSON.stringify(r.data).includes("imported-"), "密文信封中不应出现主机名明文");
    assert(r.data.count >= 2, `count=${r.data.count}`);
    exportedEnc = r.data;
    return `kdf=${r.data.kdf} count=${r.data.count} ciphertext=${r.data.ciphertext.length}B`;
  });

  await step("同一实例导入明文备份（skip）：已存在全部跳过", async () => {
    const r = await api("POST", "/api/hosts/import-backup", { data: exportedPlain, mode: "skip" });
    assert(r.status === 200 && r.data.imported === 0 && r.data.skipped === exportedPlain.hosts.length, `resp=${JSON.stringify({ ...r.data, hosts: undefined })}`);
    return `skipped=${r.data.skipped}`;
  });

  await step("错误口令导入加密备份 → 400 中文错误；无口令 → 400 中文错误", async () => {
    const wrong = await api("POST", "/api/hosts/import-backup", { data: exportedEnc, passphrase: "wrong-pass" });
    assert(wrong.status === 400, `错误口令期望 400，实际 ${wrong.status}`);
    assert(typeof wrong.data.error === "string" && /口令|解密/.test(wrong.data.error), `中文错误缺失：${wrong.data.error}`);
    const none = await api("POST", "/api/hosts/import-backup", { data: exportedEnc });
    assert(none.status === 400 && /口令/.test(none.data.error || ""), `无口令错误：${JSON.stringify(none.data)}`);
    return wrong.data.error;
  });

  await step("全新 DATA_DIR 实例（:3175）导入加密备份 → 主机恢复且私钥可测试连接成功", async () => {
    secondInstance = await startInstance(PORT2, "restore");
    const r = await api2("POST", "/api/hosts/import-backup", { data: exportedEnc, passphrase: PASSPHRASE, mode: "skip" });
    assert(r.status === 200 && r.data.ok === true, `restore status=${r.status} ${JSON.stringify(r.data).slice(0, 300)}`);
    assert(r.data.imported === exportedEnc.count, `imported=${r.data.imported} count=${exportedEnc.count}`);
    const hosts = r.data.hosts || [];
    const restoredLocal = hosts.find((h) => h.name === `imported-${stamp}`);
    assert(restoredLocal && restoredLocal.hasKey === true, `恢复后缺少私钥标记：${JSON.stringify(restoredLocal)}`);
    assert(restoredLocal.group === "导入测试" && restoredLocal.notes === "batch import", `group/notes 未保留：${JSON.stringify(restoredLocal)}`);
    const t = await api2("POST", `/api/hosts/${restoredLocal.id}/test`);
    assert(t.status === 200 && t.data.ok === true, `恢复后测试连接失败：${JSON.stringify(t.data)}`);
    // 错误口令在新实例上也应 400
    const bad = await api2("POST", "/api/hosts/import-backup", { data: exportedEnc, passphrase: "nope-nope" });
    assert(bad.status === 400 && /口令|解密/.test(bad.data.error || ""), `wrong pass on restore: ${JSON.stringify(bad.data)}`);
    return `restored=${r.data.imported} · test ok (${t.data.serverInfo || "ok"})`;
  });

  await step("全新 DATA_DIR 实例导入明文备份 → 创建主机 hasKey/hasPassword 为 false；overwrite 模式可更新", async () => {
    // 用第三个实例避免与恢复实例冲突（同一实例中已存在同名主机）
    const PORT3 = Number(process.env.UX_PORT3 || 3176);
    const BASE3 = `http://127.0.0.1:${PORT3}`;
    const inst3 = await startInstance(PORT3, "plain");
    const r = await req(BASE3, "POST", "/api/hosts/import-backup", { data: exportedPlain, mode: "skip" });
    assert(r.status === 200 && r.data.ok === true && r.data.imported === exportedPlain.hosts.length, `plain restore: ${JSON.stringify({ ...r.data, hosts: undefined })}`);
    for (const h of r.data.hosts || []) {
      assert(h.hasKey === false && h.hasPassword === false && h.hasPassphrase === false, `明文导入主机不应有凭据：${h.name} ${JSON.stringify(h)}`);
      assert(h.group && h.color, `group/color 未保留：${JSON.stringify(h)}`);
    }
    // overwrite：修改名称/备注后再次导入同 host 应更新而非新增
    const target = (r.data.hosts || []).find((h) => h.name === `imported-${stamp}`);
    assert(target, "明文导入缺少 imported 主机");
    const modified = JSON.parse(JSON.stringify(exportedPlain));
    const mh = modified.hosts.find((h) => h.name === `imported-${stamp}`);
    mh.notes = "overwritten by backup";
    mh.port = SSH_PORT;
    const ov = await req(BASE3, "POST", "/api/hosts/import-backup", { data: modified, mode: "overwrite" });
    assert(ov.status === 200 && ov.data.updated === exportedPlain.hosts.length && ov.data.imported === 0, `overwrite: ${JSON.stringify({ ...ov.data, hosts: undefined })}`);
    const after = await req(BASE3, "GET", "/api/hosts");
    const found = after.data.hosts.find((h) => h.name === `imported-${stamp}`);
    assert(found && found.notes === "overwritten by backup", `overwrite 未生效：${JSON.stringify(found)}`);
    const count = after.data.hosts.length;
    assert(count === exportedPlain.hosts.length, `数量变化：${count} vs ${exportedPlain.hosts.length}`);
    void inst3;
    return `plain imported=${r.data.imported}（均无凭据）· overwrite updated=${ov.data.updated}`;
  });

  await step("审计记录包含本次体验操作（file-chmod / file-compress / file-extract / host 批量导入 / 导出）", async () => {
    const r = await api("GET", "/api/audit?limit=200");
    assert(r.status === 200, `status=${r.status}`);
    const types = new Set((r.data.events || []).map((e) => e.type));
    for (const t of ["file-chmod", "file-compress", "file-extract", "file-upload", "host"]) {
      assert(types.has(t), `审计缺少类型 ${t}；已有：${[...types].join(",")}`);
    }
    const msgs = (r.data.events || []).map((e) => e.message);
    assert(msgs.some((m) => m.includes("保存文件")), "缺少「保存文件」审计消息");
    assert(msgs.some((m) => m.includes("批量导入")), "缺少「批量导入」审计消息");
    assert(msgs.some((m) => m.includes("导出主机配置")), "缺少「导出主机配置」审计消息");
    return [...types].filter((t) => t.startsWith("file-") || t === "host").join(",");
  });
} catch (err) {
  fail("验证脚本异常中止", err instanceof Error ? err.stack || err.message : String(err));
} finally {
  /* ---------- 7. 清理 ---------- */
  try {
    if (mainHostId) await cleanupRemote(mainHostId);
  } catch {
    /* ignore */
  }
  try {
    if (secondHostId && mainHostId) {
      const list = await api("GET", "/api/hosts");
      for (const h of list.data?.hosts || []) {
        if (h.id !== mainHostId) await api("DELETE", `/api/hosts/${h.id}`).catch(() => {});
      }
      await api("DELETE", `/api/hosts/${mainHostId}`).catch(() => {});
    }
  } catch {
    /* ignore */
  }
  await stopAll();
  for (const d of dataDirs) {
    try {
      fs.rmSync(d, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
  try {
    fs.rmSync(LOCAL_TMP, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
  try {
    fs.rmSync(`/tmp/nebula-ux-${stamp}`, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
  for (const f of ["/tmp/nebula-ux-main.log", "/tmp/nebula-ux-restore.log", "/tmp/nebula-ux-plain.log", "/tmp/nebula-ux-verify"]) {
    try {
      if (f.endsWith("verify")) continue; // keep binary for --no-build reuse
      fs.rmSync(f, { force: true });
    } catch {
      /* ignore */
    }
  }
}

log(`\n==== UX backend verify: ${passed} passed, ${failed} failed ====`);
if (failed > 0) {
  for (const f of failures) log(`  ✗ ${f.name} — ${f.detail}`);
  process.exit(1);
}
process.exit(0);
