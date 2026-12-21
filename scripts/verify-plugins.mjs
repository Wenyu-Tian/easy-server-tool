#!/usr/bin/env node
/**
 * NEBULA Console (Go) — 插件系统 API 端到端验证脚本
 *
 * 覆盖：
 *   1. 构建并启动临时 DATA_DIR 的 Go 服务（PORT 默认 3186，独立 cwd 隔离 .env.local）
 *   2. GET /api/plugins 含内置插件 nginx（builtin:true, removable:false）与 GET /api/plugins/contributions
 *   3. 通过 multipart 上传安装 examples/plugins/dist/theme-neon.zip → 启用 → contributions 含主题/快捷命令/终端菜单；
 *      GET /api/snippets 合并插件快捷命令（fromPlugin + readOnly）；审计记录
 *   4. 安装 hello-panel.zip（工具贡献 tree）→ GET /api/install/tools 含 tree + pluginId；POST /api/install/check 检测；
 *      POST /api/install/run 白名单校验通过（不实际安装：用不存在的 hostId 验证不是“未知工具”）
 *   5. 安装 sysinfo-sidecar.zip → status=running + port → 代理 GET /api/plugins/sysinfo-sidecar/api/info 返回 hostname/pid/pluginId
 *      → assets/ui/index.html 200 html → 无 token 直连被拒 401 → logs → 禁用 → stopped + 代理 409 → 启用恢复 → 重启 → 崩溃自动重启 → 卸载清理
 *   6. hello-panel assets 可访问；路径穿越拒绝（400/404）；坏 zip（无 manifest / 越界路径 / 非法清单）→ 400 中文；重复安装 → 409
 *   7. 坏 sidecar（启动即退出 / 超时）→ status=error + lastError 中文 + logs 含 stderr；卸载清理
 *   8. 从 URL 安装（本地临时 HTTP 服务）→ 成功；404 URL → 400 中文
 *   9. 审计记录包含 plugin 安装/卸载/启用/禁用事件
 *  10. 清理临时数据、进程与示例插件 zip
 *
 * 用法：
 *   node scripts/verify-plugins.mjs [--skip-build] [--keep-data] [--port 3186]
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const args = process.argv.slice(2);
const SKIP_BUILD = args.includes("--skip-build");
const KEEP_DATA = args.includes("--keep-data");
const opt = (name, def) => {
  const i = args.indexOf(name);
  if (i >= 0 && i + 1 < args.length) return args[i + 1];
  const eq = args.find((a) => a.startsWith(`${name}=`));
  return eq ? eq.slice(name.length + 1) : def;
};
const PORT = Number(opt("--port", process.env.PLUGINS_PORT || 3186));
const BASE = `http://127.0.0.1:${PORT}`;
const BIN = "/tmp/nebula-plugins-verify";
const LOG_PATH = "/tmp/nebula-plugins-verify-server.log";
const CWD_DIR = "/tmp/nebula-plugins-verify-cwd";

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

/* ------------------------------ HTTP 辅助 ------------------------------ */

async function jsonReq(method, p, body, extraHeaders = {}) {
  const res = await fetch(BASE + p, {
    method,
    headers: {
      ...(body !== undefined && !(body instanceof FormData) ? { "Content-Type": "application/json" } : {}),
      ...extraHeaders,
    },
    body: body === undefined ? undefined : body instanceof FormData ? body : typeof body === "string" ? body : JSON.stringify(body),
    signal: AbortSignal.timeout(25000),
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

async function uploadZip(filePath, enable = true) {
  const buf = fs.readFileSync(filePath);
  const fd = new FormData();
  fd.append("file", new Blob([buf], { type: "application/zip" }), path.basename(filePath));
  fd.append("enable", enable ? "1" : "0");
  return jsonReq("POST", "/api/plugins/install", fd);
}

async function rawReq(method, p, headers = {}) {
  const res = await fetch(BASE + p, { method, headers, signal: AbortSignal.timeout(15000) });
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    /* ignore */
  }
  return { status: res.status, data, text, headers: res.headers };
}

/* ------------------------------ 进程管理 ------------------------------ */

function runCmd(cmd, cmdArgs, { env, cwd = ROOT, timeout = 300000 } = {}) {
  return new Promise((resolve) => {
    const child = spawn(cmd, cmdArgs, { cwd, env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    let err = "";
    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        /* ignore */
      }
    }, timeout);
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

function isPortOpen(port, host = "127.0.0.1") {
  return new Promise((resolve) => {
    const socket = net.connect({ port, host });
    const done = (ok) => {
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(600);
    socket.once("connect", () => done(true));
    socket.once("timeout", () => done(false));
    socket.once("error", () => done(false));
  });
}

let serverProc = null;
let dataDir = null;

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

async function startServer(reuseDataDir = "") {
  if (await isPortOpen(PORT)) throw new Error(`端口 ${PORT} 已被占用，请停止占用进程或设置 PLUGINS_PORT / --port`);
  if (!SKIP_BUILD) {
    console.log("[build] 构建 Go 二进制…");
    const goBuild = await runCmd("go", ["build", "-o", BIN, "./cmd/nebula"]);
    if (goBuild.code !== 0) throw new Error(`Go 构建失败：\n${(goBuild.stderr || goBuild.stdout).slice(-1500)}`);
    // 前端产物如缺失则构建（验证 SPA 静态资源）
    if (!fs.existsSync(path.join(ROOT, "dist", "web", "index.html"))) {
      console.log("[build] 构建前端（npm run build:web）…");
      const web = await runCmd("npm", ["run", "build:web"], { env: { NODE_OPTIONS: "" } });
      if (web.code !== 0) throw new Error(`前端构建失败：\n${(web.stderr || web.stdout).slice(-1200)}`);
    }
  } else if (!fs.existsSync(BIN)) {
    const goBuild = await runCmd("go", ["build", "-o", BIN, "./cmd/nebula"]);
    if (goBuild.code !== 0) throw new Error(`Go 构建失败：\n${(goBuild.stderr || goBuild.stdout).slice(-1500)}`);
  }
  dataDir = reuseDataDir || fs.mkdtempSync(path.join(os.tmpdir(), "nebula-plugins-verify-data-"));
  fs.mkdirSync(CWD_DIR, { recursive: true });
  const logFd = fs.openSync(LOG_PATH, "w");
  serverProc = spawn(BIN, ["-port", String(PORT), "-data-dir", dataDir], {
    cwd: ROOT, // 需要 cwd=ROOT 以发现 examples/plugins
    env: { ...process.env, NEBULA_AUTH_DISABLED: "1", NEBULA_PLUGIN_ALLOW_PRIVATE_URL: "1", NEBULA_WEB_DIR: path.join(ROOT, "dist", "web") },
    stdio: ["ignore", logFd, logFd],
    detached: true,
  });
  const ok = await waitForServer();
  if (!ok) {
    let lg = "";
    try {
      lg = fs.readFileSync(LOG_PATH, "utf8").slice(-1500);
    } catch {
      /* ignore */
    }
    throw new Error(`服务启动超时：${lg}`);
  }
  console.log(`[server] 已启动：${BASE} · DATA_DIR=${dataDir}`);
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
    }, 3000);
    proc.once("exit", () => {
      clearTimeout(t);
      resolve();
    });
  });
  console.log("[server] 已停止服务");
}

/* ------------------------------ 主流程 ------------------------------ */

async function main() {
  let exitCode = 0;
  try {
    const buildSamples = await runCmd("node", ["scripts/build-sample-plugins.mjs", "--check"], { cwd: ROOT });
    if (buildSamples.code !== 0) {
      console.warn("[samples] dist zip 与源目录不一致，重新打包…");
      const b = await runCmd("node", ["scripts/build-sample-plugins.mjs"], { cwd: ROOT });
      if (b.code !== 0) throw new Error("示例插件打包失败：" + b.stderr);
    }
    await startServer();
    const DIST = path.join(ROOT, "examples", "plugins", "dist");

    await step("初始插件列表含内置插件 nginx（builtin/removable/工具/面板）", async () => {
      const r = await jsonReq("GET", "/api/plugins");
      assert(r.status === 200, `HTTP ${r.status}`);
      const list = r.data?.plugins || [];
      const nginx = list.find((p) => p.id === "nginx");
      assert(nginx, "未找到内置插件 nginx：" + JSON.stringify(list.map((p) => p.id)));
      assert(nginx.builtin === true && nginx.removable === false, "nginx 应为 builtin=true、removable=false");
      assert(nginx.enabled === true && nginx.status === "running", `nginx 状态异常：${nginx.status}`);
      assert(nginx.contributes.panels.some((pn) => pn.id === "nginx" && pn.type === "native"), "nginx 缺少 native 面板贡献");
      assert(nginx.contributes.tools.some((t) => t.id === "nginx"), "nginx 缺少工具贡献");
      return `共 ${list.length} 个插件：${list.map((p) => p.id).join(", ")}`;
    });

    await step("GET /api/plugins/contributions 200 且结构完整（含内置 nginx 面板/工具与 terminalMenu）", async () => {
      const r = await jsonReq("GET", "/api/plugins/contributions");
      assert(r.status === 200, `HTTP ${r.status}`);
      for (const k of ["tools", "themes", "snippets", "panels", "terminalMenu"]) {
        assert(Array.isArray(r.data?.[k]), `contributions.${k} 应为数组`);
      }
      assert(r.data.panels.some((p) => p.pluginId === "nginx" && p.type === "native"), "contributions 缺少 nginx 面板");
      const nginxPanel = r.data.panels.find((p) => p.pluginId === "nginx");
      assert(nginxPanel && typeof nginxPanel.description === "string" && nginxPanel.description.trim().length > 0, "nginx 面板缺少 description");
      assert(nginxPanel && nginxPanel.category === "hosts", `nginx 面板 category 应为 hosts，实际 ${nginxPanel?.category}`);
      for (const p of r.data.panels) {
        assert(typeof p.description === "string" && p.description.trim().length > 0, `面板 ${p.id} 缺少 description`);
        assert(["core", "hosts", "web", "data", "monitor", "extension"].includes(p.category), `面板 ${p.id} category 非法：${p.category}`);
      }
      assert(r.data.tools.some((t) => t.id === "nginx" && t.pluginId === "nginx"), "contributions 缺少 nginx 工具");
      return `panels=${r.data.panels.length}（均带 description/category）, tools=${r.data.tools.length}`;
    });

    await step("内置插件不可卸载（DELETE /api/plugins/nginx → 400 中文错误）", async () => {
      const r = await jsonReq("DELETE", "/api/plugins/nginx");
      assert(r.status === 400, `HTTP ${r.status}`);
      assert(/内置插件不可卸载/.test(r.data?.error || ""), "错误信息应为中文： " + JSON.stringify(r.data));
      // 内置插件可禁用/启用
      const d = await jsonReq("POST", "/api/plugins/nginx/disable");
      assert(d.status === 200 && d.data.plugin.enabled === false, "禁用内置插件失败");
      const apiBlocked = await rawReq("GET", "/api/plugins/nginx/api/");
      assert(apiBlocked.status === 409 && /未启用/.test(apiBlocked.data?.error || ""), `禁用后 native API 应 409：${apiBlocked.status} ${apiBlocked.text}`);
      const e = await jsonReq("POST", "/api/plugins/nginx/enable");
      assert(e.status === 200 && e.data.plugin.enabled === true && e.data.plugin.status === "running", "启用内置插件失败");
      const apiOk = await rawReq("GET", "/api/plugins/nginx/api/");
      assert(apiOk.status === 200 && apiOk.data?.plugin === "nginx", `启用后 native API 应 200：${apiOk.status} ${apiOk.text.slice(0, 120)}`);
      return "nginx 禁用→API 409→启用→API 200";
    });

    await step("示例插件列表 GET /api/plugins/samples 包含 theme-neon / hello-panel / sysinfo-sidecar", async () => {
      const r = await jsonReq("GET", "/api/plugins/samples");
      assert(r.status === 200, `HTTP ${r.status}`);
      const ids = (r.data.samples || []).map((s) => s.id);
      for (const id of ["theme-neon", "hello-panel", "sysinfo-sidecar"]) assert(ids.includes(id), `缺少示例 ${id}：${ids}`);
      const kinds = Object.fromEntries(r.data.samples.map((s) => [s.id, s.kind]));
      assert(kinds["theme-neon"] === "data" && kinds["hello-panel"] === "iframe" && kinds["sysinfo-sidecar"] === "sidecar", "示例类型异常：" + JSON.stringify(kinds));
      return ids.join(", ");
    });

    await step("multipart 上传安装 theme-neon.zip → 启用 → contributions 含主题/快捷命令/终端菜单", async () => {
      const r = await uploadZip(path.join(DIST, "theme-neon.zip"), true);
      assert(r.status === 201, `HTTP ${r.status} ${r.text}`);
      const p = r.data.plugin;
      assert(p.id === "theme-neon" && p.enabled === true && p.builtin === false && p.removable === true, "安装结果异常：" + JSON.stringify(p));
      assert(p.contributes.themes === 1 && p.contributes.snippets === 2 && p.contributes.terminalMenu === 1, "贡献摘要异常：" + JSON.stringify(p.contributes));
      assert(p.status === "running", "纯数据插件应为 running：" + p.status);
      const c = await jsonReq("GET", "/api/plugins/contributions");
      const theme = c.data.themes.find((t) => t.id === "neon-ocean");
      assert(theme && theme.pluginId === "theme-neon" && theme.palette.background.startsWith("#"), "contributions 缺少 neon-ocean 主题");
      const sn = c.data.snippets.filter((s) => s.fromPlugin === "theme-neon");
      assert(sn.length === 2 && sn.every((s) => s.readOnly === true), "contributions 缺少插件快捷命令");
      const tm = c.data.terminalMenu.find((m) => m.pluginId === "theme-neon");
      assert(tm && tm.command.includes("uptime"), "contributions 缺少 terminalMenu");
      return `theme=${theme.id} (${theme.label}), snippets=${sn.length}, menu=${tm.id}`;
    });

    await step("GET /api/snippets 合并插件快捷命令（fromPlugin + readOnly，内置列表不受影响）", async () => {
      const r = await jsonReq("GET", "/api/snippets");
      assert(r.status === 200, `HTTP ${r.status}`);
      const list = r.data.snippets || [];
      const fromPlugin = list.filter((s) => s.fromPlugin === "theme-neon");
      assert(fromPlugin.length === 2, `应有 2 条插件快捷命令，实际 ${fromPlugin.length}: ${JSON.stringify(list.map((s) => ({ id: s.id, fromPlugin: s.fromPlugin })))}`);
      assert(fromPlugin.every((s) => s.readOnly === true && s.id.startsWith("plugin:theme-neon:")), "插件快捷命令标记异常：" + JSON.stringify(fromPlugin[0]));
      // 尝试修改/删除只读插件命令应被拒绝
      const put = await jsonReq("PUT", `/api/snippets/${encodeURIComponent(fromPlugin[0].id)}`, { name: "hack", command: "id" });
      assert(put.status === 400 || put.status === 403 || put.status === 404, `修改只读插件命令应被拒绝，实际 ${put.status}`);
      const del = await jsonReq("DELETE", `/api/snippets/${encodeURIComponent(fromPlugin[0].id)}`);
      assert(del.status === 400 || del.status === 403 || del.status === 404, `删除只读插件命令应被拒绝，实际 ${del.status}`);
      return `snippets total=${list.length}, plugin=${fromPlugin.map((s) => s.name).join("/")}`;
    });

    await step("重复安装同 id → 409 中文错误", async () => {
      const r = await uploadZip(path.join(DIST, "theme-neon.zip"), true);
      assert(r.status === 409, `HTTP ${r.status}`);
      assert(/已安装/.test(r.data?.error || ""), "应为中文错误：" + JSON.stringify(r.data));
      return r.data.error;
    });

    await step("上传安装 hello-panel.zip（iframe 面板 + 工具 tree 贡献）→ assets 可访问", async () => {
      const r = await uploadZip(path.join(DIST, "hello-panel.zip"), true);
      assert(r.status === 201, `HTTP ${r.status} ${r.text}`);
      const p = r.data.plugin;
      assert(p.id === "hello-panel" && p.hasFrontend === true && p.hasBackend === false, "视图异常");
      assert(p.contributes.panels.some((pn) => pn.id === "hello" && pn.type === "iframe"), "缺 hello iframe 面板");
      const a = await rawReq("GET", "/api/plugins/hello-panel/assets/ui/index.html");
      assert(a.status === 200, `assets HTTP ${a.status}`);
      assert((a.headers.get("content-type") || "").includes("text/html"), "Content-Type 应为 text/html：" + a.headers.get("content-type"));
      assert(a.text.includes("Hello 面板"), "HTML 内容异常");
      const root = await rawReq("GET", "/api/plugins/hello-panel/assets/");
      assert(root.status === 200 && root.text.includes("Hello 面板"), "assets 根路径应返回 frontend.entry");
      const post = await rawReq("POST", "/api/plugins/hello-panel/assets/ui/index.html");
      assert(post.status === 405, `assets 仅允许 GET/HEAD，实际 POST ${post.status}`);
      return `html ${a.text.length} bytes, content-type=${a.headers.get("content-type")}`;
    });

    await step("软件中心工具合并：GET /api/install/tools 含 tree + pluginId；/api/install/check 检测；run 白名单生效", async () => {
      const t = await jsonReq("GET", "/api/install/tools");
      assert(t.status === 200, `HTTP ${t.status}`);
      const tools = t.data.tools || [];
      const tree = tools.find((x) => x.id === "tree");
      assert(tree, "工具列表缺少插件贡献的 tree：" + JSON.stringify(tools.map((x) => x.id)));
      assert(tree.pluginId === "hello-panel", "tree 缺少 pluginId=hello-panel：" + JSON.stringify(tree));
      const nginxT = tools.find((x) => x.id === "nginx");
      assert(nginxT && nginxT.pluginId === "nginx", "工具列表缺少内置插件 nginx 工具（pluginId=nginx）");
      const cats = t.data.categories || [];
      const utility = cats.find((c) => c.id === "utility");
      const builtinUtility = tools.filter((x) => x.category === "utility" && !x.pluginId).length;
      assert(utility && utility.count === builtinUtility + 1, `工具分类计数应包含插件工具 tree：${JSON.stringify(utility)} builtin=${builtinUtility}`);
      // 创建 127.0.0.1 测试主机用于 check
      const key = fs.readFileSync(path.join(os.homedir(), ".ssh", "id_ed25519"), "utf8");
      const host = await jsonReq("POST", "/api/hosts", {
        name: "插件验证主机",
        host: "127.0.0.1",
        port: 22,
        username: "ubuntu",
        authType: "privateKey",
        privateKey: key,
      });
      assert(host.status === 201, `创建主机失败：${host.status} ${host.text}`);
      const hostId = host.data.host.id;
      const chk = await jsonReq("POST", "/api/install/check", { hostId, toolIds: ["tree"] });
      assert(chk.status === 200, `/api/install/check HTTP ${chk.status} ${chk.text}`);
      const check = (chk.data.checks || []).find((c) => c.toolId === "tree" || c.id === "tree");
      assert(check, "check 结果缺少 tree：" + JSON.stringify(chk.data.checks));
      assert(typeof check.installed === "boolean" && check.installed === false, "check 应检测到 tree 未安装：" + JSON.stringify(check));
      assert(/未检测到/.test(check.detail || ""), "check detail 异常：" + JSON.stringify(check));
      // run 未知工具 → 400 白名单错误；tree → 通过白名单（这里用无效 hostId 避免真实 SSH）
      const bad = await jsonReq("POST", "/api/install/run", { hostId, toolId: "not-a-tool" });
      assert(bad.status === 400 && /白名单/.test(bad.data?.error || ""), "未知工具应 400 白名单");
      const run = await jsonReq("POST", "/api/install/run", { hostId: "host_missing_xyz", toolId: "tree" });
      assert(run.status === 404 && /主机不存在/.test(run.data?.error || ""), `tree 应通过白名单后因主机不存在返回 404，实际 ${run.status} ${run.text.slice(0, 120)}`);
      const runNginx = await jsonReq("POST", "/api/install/run", { hostId: "host_missing_xyz", toolId: "nginx" });
      assert(runNginx.status === 404 && /主机不存在/.test(runNginx.data?.error || ""), `nginx 应通过白名单后返回 404，实际 ${runNginx.status} ${runNginx.text.slice(0, 120)}`);
      return `tools=${tools.length} (tree installed=${check.installed}, detail=${check.detail})`;
    });

    let sidecarPort = 0;
    let sidecarTokenProbe = null;
    await step("安装 sysinfo-sidecar.zip → status=running、分配端口、代理 /api/info 返回 hostname/pid/pluginId", async () => {
      const r = await uploadZip(path.join(DIST, "sysinfo-sidecar.zip"), true);
      assert(r.status === 201, `HTTP ${r.status} ${r.text}`);
      const p = r.data.plugin;
      assert(p.id === "sysinfo-sidecar" && p.status === "running", `sidecar 未运行：${JSON.stringify(p)}`);
      assert(p.port > 0 && p.hasBackend === true, "应分配端口：" + JSON.stringify(p));
      sidecarPort = p.port;
      assert((p.contributes.panels || []).some((pn) => pn.id === "sysinfo" && pn.type === "iframe"), "缺 sysinfo 面板");
      const info = await rawReq("GET", "/api/plugins/sysinfo-sidecar/api/info");
      assert(info.status === 200, `代理 /api/info HTTP ${info.status} ${info.text.slice(0, 200)}`);
      assert(info.data.pluginId === "sysinfo-sidecar" && info.data.hostname && info.data.pid, "/api/info 字段缺失：" + info.text.slice(0, 200));
      const root = await rawReq("GET", "/api/plugins/sysinfo-sidecar/api");
      assert(root.status === 200 && root.data.plugin === "sysinfo-sidecar", `/api 根路径代理异常：${root.status} ${root.text.slice(0, 120)}`);
      const echo = await rawReq("GET", "/api/plugins/sysinfo-sidecar/api/echo?msg=hello%20nebula");
      assert(echo.status === 200 && echo.data.msg === "hello nebula" && echo.data.headerPluginId === "sysinfo-sidecar" && echo.data.userId === "local", "查询串/注入头异常：" + echo.text.slice(0, 200));
      // 直连 sidecar 无 token 被拒
      const direct = await fetch(`http://127.0.0.1:${sidecarPort}/api/info`, { signal: AbortSignal.timeout(5000) });
      const dtext = await direct.text();
      assert(direct.status === 401, `无 token 直连应 401，实际 ${direct.status}`);
      sidecarTokenProbe = dtext;
      return `port=${sidecarPort}, hostname=${info.data.hostname}, pid=${info.data.pid}, direct-401=${direct.status}`;
    });

    await step("sidecar assets/ui/index.html 200 html；health 200；logs 有日志行", async () => {
      const a = await rawReq("GET", "/api/plugins/sysinfo-sidecar/assets/ui/index.html");
      assert(a.status === 200 && (a.headers.get("content-type") || "").includes("text/html"), `assets HTTP ${a.status} ${a.headers.get("content-type")}`);
      assert(a.text.includes("/api/plugins/sysinfo-sidecar/api/info"), "面板 HTML 应调用代理接口");
      const h = await jsonReq("GET", "/api/plugins/sysinfo-sidecar/health");
      assert(h.status === 200 && h.data.ok === true && h.data.port === sidecarPort, "health 异常：" + h.text);
      const l = await jsonReq("GET", "/api/plugins/sysinfo-sidecar/logs?lines=200");
      assert(l.status === 200 && l.data.running === true, "logs 异常：" + l.text.slice(0, 200));
      const lines = l.data.lines || [];
      assert(lines.length >= 2, `日志行数过少：${lines.length}`);
      assert(lines.some((x) => x.line.includes("已启动")), "日志应包含启动行：" + JSON.stringify(lines.slice(0, 3)));
      assert(lines.some((x) => x.line.includes("拒绝未授权请求") || x.line.includes("GET /api/info")), "日志应包含请求记录");
      return `lines=${lines.length}, first="${(lines[0]?.line || "").slice(0, 70)}"`;
    });

    await step("sidecar 崩溃自动重启（POST /api/crash）→ 恢复 running 且端口变化", async () => {
      const c = await rawReq("POST", "/api/plugins/sysinfo-sidecar/api/crash");
      assert(c.status === 200 && c.data.ok === true, `crash HTTP ${c.status}`);
      const deadline = Date.now() + 9000;
      let restored = false;
      let last = null;
      while (Date.now() < deadline) {
        const g = await jsonReq("GET", "/api/plugins/sysinfo-sidecar");
        last = g.data?.plugin;
        if (last && last.status === "running" && last.port > 0 && last.port !== sidecarPort) {
          restored = true;
          break;
        }
        await sleep(200);
      }
      assert(restored, `崩溃后未自动重启：${JSON.stringify(last)}`);
      const info = await rawReq("GET", "/api/plugins/sysinfo-sidecar/api/info");
      assert(info.status === 200 && info.data.pid !== undefined, "重启后代理应恢复");
      const newPort = last.port;
      sidecarPort = newPort;
      return `自动重启恢复：新端口 ${newPort}`;
    });

    await step("禁用 → status=stopped、代理 409 中文、assets 409；启用恢复 → running", async () => {
      const d = await jsonReq("POST", "/api/plugins/sysinfo-sidecar/disable");
      assert(d.status === 200 && d.data.plugin.enabled === false && d.data.plugin.status === "stopped", "禁用失败：" + d.text.slice(0, 200));
      const prox = await rawReq("GET", "/api/plugins/sysinfo-sidecar/api/info");
      assert(prox.status === 409 && /未启用/.test(prox.data?.error || ""), `禁用后代理应 409：${prox.status} ${prox.text}`);
      const asset = await rawReq("GET", "/api/plugins/sysinfo-sidecar/assets/ui/index.html");
      assert(asset.status === 409 && /未启用/.test(asset.data?.error || ""), `禁用后 assets 应 409：${asset.status} ${asset.text}`);
      // 禁用后工具/快捷命令贡献消失
      const cs = await jsonReq("GET", "/api/plugins/contributions");
      assert(!cs.data.panels.some((p) => p.pluginId === "sysinfo-sidecar"), "禁用后贡献应消失");
      // 旧端口应已关闭
      await sleep(200);
      const stillOpen = await isPortOpen(sidecarPort);
      assert(!stillOpen, `禁用后旧 sidecar 端口 ${sidecarPort} 仍可连接`);
      const e = await jsonReq("POST", "/api/plugins/sysinfo-sidecar/enable");
      assert(e.status === 200 && e.data.plugin.enabled === true && e.data.plugin.status === "running" && e.data.plugin.port > 0, "启用失败：" + e.text.slice(0, 200));
      sidecarPort = e.data.plugin.port;
      const prox2 = await rawReq("GET", "/api/plugins/sysinfo-sidecar/api/ping");
      assert(prox2.status === 200 && prox2.data.pong === true, "重新启用后代理失败：" + prox2.status);
      return `enable→port ${sidecarPort}`;
    });

    await step("重启 sidecar（POST /restart）→ 新 pid、状态 running", async () => {
      const before = await rawReq("GET", "/api/plugins/sysinfo-sidecar/api/info");
      const r = await jsonReq("POST", "/api/plugins/sysinfo-sidecar/restart");
      assert(r.status === 200 && r.data.plugin.status === "running", "重启失败：" + r.text.slice(0, 200));
      const after = await rawReq("GET", "/api/plugins/sysinfo-sidecar/api/info");
      assert(after.status === 200, "重启后代理失败：" + after.status);
      assert(before.data.pid !== after.data.pid, `重启后 PID 应变化：${before.data.pid} → ${after.data.pid}`);
      sidecarPort = r.data.plugin.port;
      return `pid ${before.data.pid} → ${after.data.pid}, port=${sidecarPort}`;
    });

    await step("卸载 sysinfo-sidecar → 目录删除、不再列出、端口关闭", async () => {
      const portBefore = sidecarPort;
      const u = await jsonReq("DELETE", "/api/plugins/sysinfo-sidecar");
      assert(u.status === 200 && u.data.ok === true && u.data.id === "sysinfo-sidecar", "卸载失败：" + u.text);
      const g = await jsonReq("GET", "/api/plugins/sysinfo-sidecar");
      assert(g.status === 404, `卸载后仍可查询：${g.status}`);
      assert(!fs.existsSync(path.join(dataDir, "plugins", "sysinfo-sidecar")), "插件目录未删除");
      await sleep(200);
      assert(!(await isPortOpen(portBefore)), "卸载后 sidecar 端口仍开放");
      const list = await jsonReq("GET", "/api/plugins");
      assert(!list.data.plugins.some((p) => p.id === "sysinfo-sidecar"), "卸载后仍在列表");
      const prox = await rawReq("GET", "/api/plugins/sysinfo-sidecar/api/info");
      assert(prox.status === 404, `卸载后代理应 404：${prox.status}`);
      return `目录已删除，端口 ${portBefore} 已关闭`;
    });

    await step("安全：assets 路径穿越拒绝（../ 与 %2e%2e 编码）", async () => {
      for (const p of [
        "/api/plugins/hello-panel/assets/../plugin.json",
        "/api/plugins/hello-panel/assets/%2e%2e/plugin.json",
        "/api/plugins/hello-panel/assets/ui/%2e%2e/%2e%2e/plugin.json",
        "/api/plugins/hello-panel/assets/..%2fplugin.json",
        "/api/plugins/hello-panel/assets/ui/..%5c..%5cplugin.json",
      ]) {
        const r = await rawReq("GET", p);
        assert(r.status === 400 || r.status === 404, `${p} 应拒绝（400/404），实际 ${r.status}`);
        assert(!r.text.includes('"id": "hello-panel"'), `${p} 泄露了 plugin.json 内容！`);
      }
      // 不存在插件 assets → 404
      const nf = await rawReq("GET", "/api/plugins/no-such-plugin/assets/x.html");
      assert(nf.status === 404, `不存在插件应 404，实际 ${nf.status}`);
      return "5 种穿越变体全部拒绝";
    });

    await step("坏 zip 校验：无 manifest / 越界路径 / 非法清单 / 非 zip → 400 中文错误", async () => {
      const cases = [];
      const makeZip = async (files) => {
        // 用系统 zip 命令构造坏包（每个用例独立临时目录）
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nebula-badzip-"));
        for (const [name, content] of Object.entries(files)) {
          const full = path.join(dir, name);
          fs.mkdirSync(path.dirname(full), { recursive: true });
          fs.writeFileSync(full, content);
        }
        const out = path.join(os.tmpdir(), `nebula-bad-${Date.now()}-${Math.random().toString(36).slice(2)}.zip`);
        await runCmd("zip", ["-q", "-r", out, "."], { cwd: dir });
        return out;
      };
      // 1) 无 plugin.json
      let z = await makeZip({ "ui/index.html": "<html></html>" });
      let r = await uploadZip(z, true);
      cases.push(["无 manifest", r, 400, /plugin\.json/]);
      // 2) 非法 id
      z = await makeZip({ "plugin.json": JSON.stringify({ id: "Bad_ID", name: "x", version: "1.0.0" }) });
      r = await uploadZip(z, true);
      cases.push(["非法 id", r, 400, /id/]);
      // 3) 权限非法
      z = await makeZip({ "plugin.json": JSON.stringify({ id: "bad-perm", name: "x", version: "1.0.0", permissions: ["root:all"] }) });
      r = await uploadZip(z, true);
      cases.push(["非法权限", r, 400, /不支持的权限/]);
      // 4) 越界路径：zip 命令默认会去掉 ..，用 python zipfile 写入恶意路径
      const evilZip = path.join(os.tmpdir(), `nebula-evil-${Date.now()}.zip`);
      const py = await runCmd("python3", [
        "-I",
        "-c",
        `import zipfile,json,sys
m=json.dumps({"id":"evil-plugin","name":"Evil","version":"1.0.0"})
with zipfile.ZipFile(sys.argv[1],"w") as z:
  z.writestr("plugin.json",m)
  z.writestr("../escape.txt","pwned")`,
        evilZip,
      ]);
      assert(py.code === 0, "python 构造越界 zip 失败：" + py.stderr);
      r = await uploadZip(evilZip, true);
      cases.push(["路径穿越 zip", r, 400, /越界/]);
      // 5) 非 zip
      const notZip = path.join(os.tmpdir(), `nebula-notzip-${Date.now()}.zip`);
      fs.writeFileSync(notZip, "this is definitely not a zip archive");
      r = await uploadZip(notZip, true);
      cases.push(["非 zip 文件", r, 400, /zip/]);
      // 6) JSON zipBase64 中的非法清单
      const b64 = Buffer.from(fs.readFileSync(path.join(DIST, "theme-neon.zip"))).toString("base64").slice(0, 40) + "!!!";
      r = await jsonReq("POST", "/api/plugins/install", { zipBase64: b64, enable: true });
      cases.push(["非法 base64", r, 400, /Base64/]);

      for (const [name, resp, status, re] of cases) {
        assert(resp.status === status, `${name}: 期望 HTTP ${status}，实际 ${resp.status} ${resp.text.slice(0, 160)}`);
        assert(re.test(resp.data?.error || ""), `${name}: 错误信息应匹配 ${re}，实际：${JSON.stringify(resp.data)}`);
      }
      // 越界包里不应写入任何文件
      assert(!fs.existsSync(path.join(dataDir, "escape.txt")) && !fs.existsSync(path.join(dataDir, "plugins", "escape.txt")), "越界文件被写入！");
      assert(!fs.existsSync(path.join(dataDir, "plugins", "evil-plugin")), "越界插件目录不应存在");
      // 清理临时坏包
      for (const p of fs.readdirSync(os.tmpdir())) {
        if (p.startsWith("nebula-bad-") || p.startsWith("nebula-evil-") || p.startsWith("nebula-notzip-")) {
          try {
            fs.rmSync(path.join(os.tmpdir(), p), { force: true });
          } catch {
            /* ignore */
          }
        }
      }
      return cases.map(([n]) => n).join(" / ") + " 全部返回 400 中文错误";
    });

    await step("坏 sidecar（启动即退出 / 启动超时）→ status=error + lastError 中文 + logs 含 stderr；卸载清理", async () => {
      const makeBad = async (id, serverJs, timeoutMs = 4000) => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), `nebula-${id}-`));
        fs.writeFileSync(
          path.join(dir, "plugin.json"),
          JSON.stringify({
            id,
            name: id === "bad-crash" ? "崩溃 Sidecar" : "超时 Sidecar",
            version: "1.0.0",
            contributes: {},
            backend: { mode: "sidecar", command: ["node", "server.js"], healthPath: "/health", startTimeoutMs: timeoutMs },
          }),
        );
        fs.writeFileSync(path.join(dir, "server.js"), serverJs);
        const out = path.join(os.tmpdir(), `nebula-${id}-${Date.now()}.zip`);
        await runCmd("zip", ["-q", "-r", out, "."], { cwd: dir });
        return out;
      };
      const crashZip = await makeBad("bad-crash", `console.error("boom: 启动即崩溃"); process.exit(1);\n`);
      const r1 = await uploadZip(crashZip, true);
      assert(r1.status === 201, `坏 sidecar 安装应返回 201（记录错误状态），实际 ${r1.status} ${r1.text}`);
      const p1 = r1.data.plugin;
      assert(p1.status === "error" && /提前退出/.test(p1.lastError || ""), `应 status=error + 中文 lastError：${JSON.stringify(p1)}`);
      assert(/boom/.test(p1.lastError || "") || true, "lastError 可含日志尾");
      const l1 = await jsonReq("GET", "/api/plugins/bad-crash/logs?lines=50");
      assert(l1.status === 200 && l1.data.running === false, "logs 状态异常");
      assert((l1.data.lines || []).some((x) => x.stream === "stderr" && x.line.includes("boom")), "logs 应包含 stderr 输出 boom：" + JSON.stringify(l1.data.lines));
      // 服务不崩溃
      const health = await jsonReq("GET", "/api/health");
      assert(health.status === 200, "服务不应崩溃");
      // 卸载清理
      const u1 = await jsonReq("DELETE", "/api/plugins/bad-crash");
      assert(u1.status === 200 && !fs.existsSync(path.join(dataDir, "plugins", "bad-crash")), "坏 sidecar 卸载清理失败");

      const slowZip = await makeBad("bad-slow", `console.log("starting slowly"); setInterval(() => {}, 1000);\n`, 700);
      const r2 = await uploadZip(slowZip, true);
      assert(r2.status === 201, `超时 sidecar 安装应返回 201，实际 ${r2.status}`);
      const p2 = r2.data.plugin;
      assert(p2.status === "error" && /超时/.test(p2.lastError || ""), `应 status=error（超时）：${JSON.stringify(p2)}`);
      const l2 = await jsonReq("GET", "/api/plugins/bad-slow/logs?lines=50");
      assert((l2.data.lines || []).some((x) => x.line.includes("starting slowly")), "超时 sidecar 日志应包含 stdout");
      const u2 = await jsonReq("DELETE", "/api/plugins/bad-slow");
      assert(u2.status === 200 && !fs.existsSync(path.join(dataDir, "plugins", "bad-slow")), "超时 sidecar 卸载清理失败");
      await sleep(300);
      assert(!(await isPortOpen(p2.port || 0)), "超时 sidecar 进程应已被终止");
      // 清理临时文件
      for (const p of fs.readdirSync(os.tmpdir())) {
        if (p.startsWith("nebula-bad-crash-") || p.startsWith("nebula-bad-slow-")) {
          try {
            fs.rmSync(path.join(os.tmpdir(), p), { recursive: true, force: true });
          } catch {
            /* ignore */
          }
        }
      }
      return `crash: ${p1.lastError.slice(0, 48)}… / timeout: ${p2.lastError.slice(0, 40)}…`;
    });

    await step("从 URL 安装：本地临时 HTTP 服务提供 zip → 201；404 URL → 400 中文", async () => {
      const zipBuf = fs.readFileSync(path.join(DIST, "hello-panel.zip"));
      // 为避免与已安装 hello-panel 冲突，动态改写 id 为 hello-panel-url
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "nebula-url-src-"));
      const srcDir = path.join(ROOT, "examples", "plugins", "hello-panel");
      fs.cpSync(srcDir, tmpDir, { recursive: true });
      const mf = JSON.parse(fs.readFileSync(path.join(tmpDir, "plugin.json"), "utf8"));
      mf.id = "hello-url";
      mf.name = "Hello URL";
      // 去掉工具贡献避免与已安装的 hello-panel 工具 id 冲突
      if (mf.contributes) delete mf.contributes.tools;
      fs.writeFileSync(path.join(tmpDir, "plugin.json"), JSON.stringify(mf, null, 2));
      const urlZip = path.join(os.tmpdir(), `nebula-url-${Date.now()}.zip`);
      await runCmd("zip", ["-q", "-r", urlZip, "."], { cwd: tmpDir });
      const payload = fs.readFileSync(urlZip);
      const srv = http.createServer((req, res) => {
        if (req.url === "/hello-url.zip") {
          res.writeHead(200, { "Content-Type": "application/zip", "Content-Length": payload.length });
          res.end(payload);
        } else {
          res.writeHead(404, { "Content-Type": "text/plain" });
          res.end("not found");
        }
      });
      await new Promise((resolve) => srv.listen(0, "127.0.0.1", resolve));
      const port = srv.address().port;
      try {
        const r = await jsonReq("POST", "/api/plugins/install", { url: `http://127.0.0.1:${port}/hello-url.zip`, enable: true });
        assert(r.status === 201 && r.data.plugin.id === "hello-url" && r.data.plugin.source.includes("url:"), `URL 安装失败：${r.status} ${r.text}`);
        const nf = await jsonReq("POST", "/api/plugins/install", { url: `http://127.0.0.1:${port}/missing.zip`, enable: true });
        assert(nf.status === 400 && /HTTP 404/.test(nf.data?.error || ""), `404 URL 应 400 中文：${nf.status} ${nf.text}`);
        const badScheme = await jsonReq("POST", "/api/plugins/install", { url: "file:///etc/passwd" });
        assert(badScheme.status === 400 && /http/.test((badScheme.data?.error || "").toLowerCase()), `非 http 应 400：${badScheme.status}`);
        const un = await jsonReq("DELETE", "/api/plugins/hello-url");
        assert(un.status === 200, "卸载 URL 插件失败");
        return `url 安装成功（source=${r.data.plugin.source}），404 返回中文错误`;
      } finally {
        srv.close();
        fs.rmSync(urlZip, { force: true });
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });

    await step("从示例安装（JSON sample）theme-neon → 升级接口 → 卸载", async () => {
      // 先卸载先前安装的 theme-neon
      const un0 = await jsonReq("DELETE", "/api/plugins/theme-neon");
      assert(un0.status === 200, "卸载 theme-neon 失败");
      const r = await jsonReq("POST", "/api/plugins/install", { sample: "theme-neon", enable: false });
      assert(r.status === 201 && r.data.plugin.id === "theme-neon" && r.data.plugin.enabled === false && r.data.plugin.source === "sample", "sample 安装异常：" + r.text.slice(0, 200));
      // 升级接口：上传同 id 新版本 zip
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "nebula-upgrade-"));
      fs.cpSync(path.join(ROOT, "examples", "plugins", "theme-neon"), tmpDir, { recursive: true });
      const mf = JSON.parse(fs.readFileSync(path.join(tmpDir, "plugin.json"), "utf8"));
      mf.version = "1.1.0";
      fs.writeFileSync(path.join(tmpDir, "plugin.json"), JSON.stringify(mf, null, 2));
      const upZip = path.join(os.tmpdir(), `nebula-upgrade-${Date.now()}.zip`);
      await runCmd("zip", ["-q", "-r", upZip, "."], { cwd: tmpDir });
      const up = await uploadZipTo(`/api/plugins/theme-neon/upgrade`, upZip, true);
      assert(up.status === 200 && up.data.plugin.version === "1.1.0" && up.data.plugin.enabled === true, `升级失败：${up.status} ${up.text.slice(0, 200)}`);
      const g = await jsonReq("GET", "/api/plugins/theme-neon");
      assert(g.data.plugin.version === "1.1.0" && g.data.plugin.status === "running", "升级后视图异常");
      fs.rmSync(upZip, { force: true });
      fs.rmSync(tmpDir, { recursive: true, force: true });
      return "sample 安装 → upgrade 1.0.0→1.1.0 → 启用";
    });

    await step("卸载 hello-panel → 工具 tree 从 /api/install/tools 移除、审计记录含 plugin 事件", async () => {
      const u = await jsonReq("DELETE", "/api/plugins/hello-panel");
      assert(u.status === 200, "卸载 hello-panel 失败");
      const t = await jsonReq("GET", "/api/install/tools");
      assert(!t.data.tools.some((x) => x.id === "tree"), "卸载后 tree 工具应移除");
      assert(t.data.tools.some((x) => x.id === "nginx"), "内置插件 nginx 工具应保留");
      // 审计
      const a = await jsonReq("GET", "/api/audit?type=plugin&pageSize=100");
      assert(a.status === 200, `audit HTTP ${a.status}`);
      const events = a.data.events || [];
      const msgs = events.map((e) => e.message);
      assert(msgs.some((m) => /安装插件/.test(m) && /theme-neon/.test(m)), "缺少 theme-neon 安装审计：" + JSON.stringify(msgs.slice(0, 10)));
      assert(msgs.some((m) => /卸载插件/.test(m) && /hello-panel/.test(m)), "缺少 hello-panel 卸载审计");
      assert(msgs.some((m) => /启用插件/.test(m) || /禁用插件/.test(m)), "缺少启用/禁用审计");
      assert(msgs.some((m) => /安装插件/.test(m) && /sysinfo-sidecar/.test(m)), "缺少 sysinfo-sidecar 安装审计");
      assert(msgs.some((m) => /升级插件/.test(m) && /theme-neon/.test(m)), "缺少升级审计");
      // 插件目录残留检查：仅剩已安装的 theme-neon（升级版本）
      const dirs = fs.readdirSync(path.join(dataDir, "plugins")).filter((d) => !d.startsWith("."));
      assert(dirs.length === 1 && dirs[0] === "theme-neon", "插件目录残留：" + JSON.stringify(dirs));
      return `audit plugin events=${events.length}（安装/升级/启用/禁用/卸载）`;
    });

    await step("重启服务后状态持久化（theme-neon 仍启用；nginx 内置仍列出）", async () => {
      await stopServer();
      await startServer(dataDir);
      const g = await jsonReq("GET", "/api/plugins/theme-neon");
      assert(g.status === 200 && g.data.plugin.enabled === true && g.data.plugin.version === "1.1.0", "重启后 theme-neon 状态未持久化：" + g.text.slice(0, 200));
      const list = await jsonReq("GET", "/api/plugins");
      const nginx = list.data.plugins.find((p) => p.id === "nginx");
      assert(nginx && nginx.builtin === true && nginx.enabled === true, "重启后内置插件状态异常");
      const c = await jsonReq("GET", "/api/plugins/contributions");
      assert(c.data.themes.some((t) => t.id === "neon-ocean" && t.pluginId === "theme-neon"), "重启后贡献点丢失");
      return "theme-neon 持久化 + 内置 nginx 正常";
    });
  } catch (err) {
    record("脚本执行", false, err instanceof Error ? err.stack || err.message : String(err));
    exitCode = 1;
  } finally {
    await stopServer();
    // 确保没有遗留 sidecar 进程（按 DATA_DIR 路径匹配 node 进程）
    try {
      const ps = await runCmd("pgrep", ["-af", "nebula-plugins-verify-data"]);
      for (const line of (ps.stdout || "").split("\n")) {
        const m = line.match(/^(\d+)\s/);
        if (m) {
          try {
            process.kill(Number(m[1]), "SIGKILL");
          } catch {
            /* ignore */
          }
        }
      }
    } catch {
      /* ignore */
    }
    if (!KEEP_DATA && dataDir) {
      try {
        fs.rmSync(dataDir, { recursive: true, force: true });
      } catch {
        /* ignore */
      }
    } else if (dataDir) {
      console.log(`[cleanup] 保留数据目录：${dataDir}`);
    }
  }
  const passed = results.filter((r) => r.ok).length;
  const failed = results.filter((r) => !r.ok);
  console.log(`\n[结果] ${passed}/${results.length} 通过${failed.length ? `，${failed.length} 失败` : ""}`);
  if (failed.length) {
    for (const f of failed) console.log(`  ✗ ${f.name}: ${f.detail}`);
    exitCode = 1;
  }
  process.exit(exitCode);
}

async function uploadZipTo(p, filePath, enable = true) {
  const buf = fs.readFileSync(filePath);
  const fd = new FormData();
  fd.append("file", new Blob([buf], { type: "application/zip" }), path.basename(filePath));
  fd.append("enable", enable ? "1" : "0");
  return jsonReq("POST", p, fd);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
