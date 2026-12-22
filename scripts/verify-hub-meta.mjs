#!/usr/bin/env node
/**
 * NEBULA Console (Go) — 插件面板元数据（description/category）端到端验证脚本
 *
 * 覆盖：
 *   1. 构建并启动临时 DATA_DIR 的 Go 服务（PORT 默认 3209，NEBULA_AUTH_DISABLED=1）
 *   2. GET /api/plugins/contributions 的 panels 每项含非空 description 与合法 category（core|hosts|web|data|monitor|extension）
 *   3. 12 个内置插件面板分类映射、title/icon/color/order 与规格一致
 *   4. 上传含自定义 description/category 的外部 iframe 插件 → contributions 字段透传（含 pluginId/color/icon/order）
 *   5. 旧格式外部插件（面板无 description/category）→ category 缺省归一化为 extension
 *   6. 非法 category 的 manifest 安装被拒（HTTP 400 中文错误）；超长 description（>120）被拒（400 中文）
 *   7. 清理临时数据、进程与临时 zip
 *
 * 用法：
 *   node scripts/verify-hub-meta.mjs [--skip-build] [--keep-data] [--port 3209]
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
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
const PORT = Number(opt("--port", process.env.HUB_META_PORT || 3209));
const BASE = `http://127.0.0.1:${PORT}`;
const BIN = "/tmp/nebula-hub-meta-verify";
const LOG_PATH = "/tmp/nebula-hub-meta-verify-server.log";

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

async function jsonReq(method, p, body) {
  const res = await fetch(BASE + p, {
    method,
    headers: body !== undefined && !(body instanceof FormData) ? { "Content-Type": "application/json" } : {},
    body: body === undefined ? undefined : body instanceof FormData ? body : JSON.stringify(body),
    signal: AbortSignal.timeout(25000),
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

async function uploadZip(filePath, enable = true) {
  const buf = fs.readFileSync(filePath);
  const fd = new FormData();
  fd.append("file", new Blob([buf], { type: "application/zip" }), path.basename(filePath));
  fd.append("enable", enable ? "1" : "0");
  return jsonReq("POST", "/api/plugins/install", fd);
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
const tmpFiles = [];
const tmpDirs = [];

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

async function startServer() {
  if (await isPortOpen(PORT)) throw new Error(`端口 ${PORT} 已被占用，请停止占用进程或设置 HUB_META_PORT / --port`);
  if (!SKIP_BUILD) {
    console.log("[build] 构建 Go 二进制…");
    const goBuild = await runCmd("go", ["build", "-o", BIN, "./cmd/nebula"]);
    if (goBuild.code !== 0) throw new Error(`Go 构建失败：\n${(goBuild.stderr || goBuild.stdout).slice(-1500)}`);
  } else if (!fs.existsSync(BIN)) {
    const goBuild = await runCmd("go", ["build", "-o", BIN, "./cmd/nebula"]);
    if (goBuild.code !== 0) throw new Error(`Go 构建失败：\n${(goBuild.stderr || goBuild.stdout).slice(-1500)}`);
  }
  if (!fs.existsSync(path.join(ROOT, "dist", "web", "index.html"))) {
    console.log("[build] 前端产物缺失，构建前端（npm run build:web）…");
    const web = await runCmd("npm", ["run", "build:web"], { env: { NODE_OPTIONS: "" } });
    if (web.code !== 0) throw new Error(`前端构建失败：\n${(web.stderr || web.stdout).slice(-1200)}`);
  }
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "nebula-hub-meta-data-"));
  const logFd = fs.openSync(LOG_PATH, "w");
  serverProc = spawn(BIN, ["-port", String(PORT), "-data-dir", dataDir], {
    cwd: ROOT,
    env: { ...process.env, NEBULA_AUTH_DISABLED: "1", NEBULA_WEB_DIR: path.join(ROOT, "dist", "web") },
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

/* ------------------------------ 夹具 ------------------------------ */

async function makePluginZip(id, panel, extra = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `nebula-hub-meta-${id}-`));
  tmpDirs.push(dir);
  fs.writeFileSync(
    path.join(dir, "plugin.json"),
    JSON.stringify({
      id,
      name: `元数据验证 ${id}`,
      version: "1.0.0",
      description: "verify-hub-meta 临时示例插件",
      icon: "Puzzle",
      color: "#8b5cf6",
      category: "utility",
      frontend: { entry: "ui/index.html" },
      contributes: { panels: [panel] },
      backend: { mode: "none" },
      ...extra,
    }),
  );
  fs.mkdirSync(path.join(dir, "ui"), { recursive: true });
  fs.writeFileSync(path.join(dir, "ui", "index.html"), "<!doctype html><html><body>meta verify</body></html>");
  const out = path.join(os.tmpdir(), `nebula-hub-meta-${id}-${Date.now()}.zip`);
  tmpFiles.push(out);
  const z = await runCmd("zip", ["-q", "-r", out, "."], { cwd: dir });
  if (z.code !== 0) throw new Error(`打包临时插件失败：${z.stderr}`);
  return out;
}

const VALID_CATEGORIES = ["core", "hosts", "web", "data", "monitor", "extension"];

const BUILTIN_PANELS = [
  { pluginId: "nginx", id: "nginx", title: "Nginx", icon: "Globe", color: "#34d399", order: 60, category: "hosts", description: "站点 / 主配置 / 日志 / 上游负载均衡" },
  { pluginId: "nginx-wizard", id: "nginx-wizard", title: "建站向导", icon: "Wand2", color: "#a78bfa", order: 62, category: "web", description: "静态 / PHP / Node / Java / Go 一键建站" },
  { pluginId: "nginx-ssl", id: "nginx-ssl", title: "SSL 证书", icon: "ShieldCheck", color: "#22d3ee", order: 63, category: "web", description: "Let's Encrypt / 自签 / 上传 · 到期提醒" },
  { pluginId: "nginx-stats", id: "nginx-stats", title: "访问统计", icon: "BarChart3", color: "#22d3ee", order: 64, category: "web", description: "PV/UV · 状态码 · Top 路径 · 趋势图" },
  { pluginId: "apps-manager", id: "apps-manager", title: "应用管理", icon: "Boxes", color: "#38bdf8", order: 65, category: "web", description: "Node / Java / Go / Python 应用托管" },
  { pluginId: "cron-manager", id: "cron-manager", title: "计划任务", icon: "CalendarClock", color: "#f59e0b", order: 66, category: "web", description: "systemd timer · Cron 表达式 · 立即执行" },
  { pluginId: "docker-manager", id: "docker-manager", title: "Docker", icon: "Container", color: "#2496ed", order: 67, category: "web", description: "容器 / 镜像 / 网络 / 卷 可视化管理" },
  { pluginId: "monitor-center", id: "monitor-center", title: "监控告警", icon: "Activity", color: "#f43f5e", order: 68, category: "monitor", description: "指标趋势 · 阈值规则 · Webhook 通知" },
  { pluginId: "database-manager", id: "database-manager", title: "数据库", icon: "Database", color: "#22d3ee", order: 70, category: "data", description: "PostgreSQL / MySQL · SQL 控制台 · 备份" },
  { pluginId: "wenyu-bots", id: "wenyu-bots", title: "Bots", icon: "Bot", color: "#22d3ee", order: 72, category: "extension", description: "多 bot 会话 · 项目工作区 · 任务编排 · Needs you" },
  { pluginId: "server-shield", id: "server-shield", title: "安全卫士", icon: "ShieldAlert", color: "#f43f5e", order: 74, category: "monitor", description: "防火墙 · SSH · 安全评分 · 网站/PHP 安全 · 入侵防御 · 系统加固 · 扫描感知" },
  { pluginId: "nebula-deploy", id: "nebula-deploy", title: "NEBULA Deploy", icon: "Rocket", color: "#f97316", order: 76, category: "extension", description: "应用发布 · 蓝绿切换 · 自动回滚 · 托管数据库 · HTTPS 域名" },
];

/* ------------------------------ 主流程 ------------------------------ */

async function main() {
  let exitCode = 0;
  try {
    await startServer();

    await step("GET /api/plugins/contributions 的 panels 每项含非空 description 与合法 category", async () => {
      const r = await jsonReq("GET", "/api/plugins/contributions");
      assert(r.status === 200, `HTTP ${r.status}`);
      const panels = r.data?.panels;
      assert(Array.isArray(panels) && panels.length >= 10, `panels 应至少 10 项，实际 ${Array.isArray(panels) ? panels.length : typeof panels}`);
      for (const p of panels) {
        assert(typeof p.description === "string" && p.description.trim().length > 0, `面板 ${p.id} 缺非空 description：${JSON.stringify(p)}`);
        assert([...p.description].length <= 120, `面板 ${p.id} description 超过 120 字符`);
        assert(VALID_CATEGORIES.includes(p.category), `面板 ${p.id} category 非法：${JSON.stringify(p.category)}`);
        assert(typeof p.icon === "string" && p.icon.length > 0, `面板 ${p.id} 缺 icon`);
        assert(typeof p.color === "string" && /^#/.test(p.color), `面板 ${p.id} 缺 color`);
        assert(typeof p.title === "string" && p.title.length > 0, `面板 ${p.id} 缺 title`);
        assert(typeof p.builtin === "boolean", `面板 ${p.id} 缺 builtin`);
      }
      return `panels=${panels.length}，全部字段齐全`;
    });

    await step("12 个内置插件面板的分类/描述/顺序/颜色/图标与规格映射一致", async () => {
      const r = await jsonReq("GET", "/api/plugins/contributions");
      const panels = r.data?.panels || [];
      for (const want of BUILTIN_PANELS) {
        const p = panels.find((x) => x.id === want.id && x.pluginId === want.pluginId);
        assert(p, `缺少内置面板 ${want.pluginId}:${want.id}（实际：${panels.map((x) => x.id).join(",")}）`);
        assert(p.category === want.category, `${want.id} category=${p.category}，期望 ${want.category}`);
        assert(p.description === want.description, `${want.id} description=${JSON.stringify(p.description)}，期望 ${JSON.stringify(want.description)}`);
        assert(p.order === want.order, `${want.id} order=${p.order}，期望 ${want.order}`);
        assert(p.icon === want.icon, `${want.id} icon=${p.icon}，期望 ${want.icon}`);
        assert(p.color === want.color, `${want.id} color=${p.color}，期望 ${want.color}`);
        assert(p.title === want.title, `${want.id} title=${p.title}，期望 ${want.title}`);
        assert(p.builtin === true, `${want.id} 应 builtin=true`);
        assert(p.type === "native", `${want.id} 应 type=native`);
      }
      // 分类统计
      const catCount = {};
      for (const want of BUILTIN_PANELS) catCount[want.category] = (catCount[want.category] || 0) + 1;
      return `12 个内置面板映射一致：${Object.entries(catCount).map(([k, v]) => `${k}×${v}`).join(" ")}`;
    });

    await step("外部示例插件（自定义 description/category）安装 → contributions 字段透传", async () => {
      const zip = await makePluginZip("meta-ext", {
        id: "meta-ext-panel",
        title: "元数据外部面板",
        description: "外部插件自定义说明",
        category: "monitor",
        icon: "Radar",
        type: "iframe",
        entry: "ui/index.html",
        order: 35,
      });
      const up = await uploadZip(zip, true);
      assert(up.status === 201, `安装应 201，实际 ${up.status} ${up.text.slice(0, 200)}`);
      const pv = up.data?.plugin;
      assert(pv?.id === "meta-ext" && pv.contributes?.panels?.[0]?.category === "monitor", `安装视图未带出 category：${JSON.stringify(pv?.contributes)}`);
      const c = await jsonReq("GET", "/api/plugins/contributions");
      const p = (c.data?.panels || []).find((x) => x.pluginId === "meta-ext");
      assert(p, "contributions 缺少外部插件面板");
      assert(p.id === "meta-ext-panel", `panel id=${p.id}`);
      assert(p.description === "外部插件自定义说明", `description 未透传：${p.description}`);
      assert(p.category === "monitor", `category 未透传：${p.category}`);
      assert(p.icon === "Radar", `icon 未透传：${p.icon}`);
      assert(p.order === 35, `order 未透传：${p.order}`);
      assert(p.color === "#8b5cf6", `color 未透传：${p.color}`);
      assert(p.builtin === false, "builtin 应为 false");
      const del = await jsonReq("DELETE", "/api/plugins/meta-ext");
      assert(del.status === 200, `卸载失败：${del.status}`);
      return `meta-ext → category=monitor, description=外部插件自定义说明, color=${p.color}, order=${p.order}`;
    });

    await step("旧格式 manifest（无 description/category）仍兼容，category 缺省归一化为 extension", async () => {
      const zip = await makePluginZip("meta-legacy", { id: "meta-legacy-panel", title: "旧面板", type: "iframe", entry: "ui/index.html", order: 30 });
      const up = await uploadZip(zip, true);
      assert(up.status === 201, `旧格式应 201，实际 ${up.status} ${up.text.slice(0, 200)}`);
      const c = await jsonReq("GET", "/api/plugins/contributions");
      const p = (c.data?.panels || []).find((x) => x.pluginId === "meta-legacy");
      assert(p, "contributions 缺少旧格式插件面板");
      assert(p.category === "extension", `缺省 category 应为 extension，实际 ${JSON.stringify(p.category)}`);
      assert(p.icon === "Puzzle", `缺省 icon 应为 Puzzle，实际 ${p.icon}`);
      assert(p.order === 30, `order=${p.order}`);
      const del = await jsonReq("DELETE", "/api/plugins/meta-legacy");
      assert(del.status === 200, `卸载失败：${del.status}`);
      return "旧 manifest 兼容，category=extension";
    });

    await step("非法 category 的 manifest 安装被拒（400 中文错误）", async () => {
      const zip = await makePluginZip("meta-bad-cat", { id: "bad-panel", title: "坏分类", category: "bogus", type: "iframe", entry: "ui/index.html" });
      const r = await uploadZip(zip, true);
      assert(r.status === 400, `期望 400，实际 ${r.status} ${r.text.slice(0, 200)}`);
      const msg = r.data?.error || "";
      assert(/category/.test(msg) && /不受支持/.test(msg), `错误信息应为中文并含 category：${JSON.stringify(msg)}`);
      assert(/[\u4e00-\u9fa5]/.test(msg), `错误信息应含中文：${JSON.stringify(msg)}`);
      // 不能残留插件
      const list = await jsonReq("GET", "/api/plugins");
      assert(!(list.data?.plugins || []).some((p) => p.id === "meta-bad-cat"), "非法插件不应被安装");
      return `400：${msg}`;
    });

    await step("超长 description（>120 字符）的 manifest 安装被拒（400 中文错误）", async () => {
      const longDesc = "长".repeat(121);
      const zip = await makePluginZip("meta-long-desc", { id: "long-panel", title: "超长说明", description: longDesc, category: "web", type: "iframe", entry: "ui/index.html" });
      const r = await uploadZip(zip, true);
      assert(r.status === 400, `期望 400，实际 ${r.status} ${r.text.slice(0, 200)}`);
      const msg = r.data?.error || "";
      assert(/description/.test(msg) && /120/.test(msg), `错误信息应提示 description 120 上限：${JSON.stringify(msg)}`);
      assert(/[\u4e00-\u9fa5]/.test(msg), `错误信息应含中文：${JSON.stringify(msg)}`);
      // 恰好 120 字符应允许
      const zipOk = await makePluginZip("meta-max-desc", { id: "max-panel", title: "极限说明", description: "长".repeat(120), category: "web", type: "iframe", entry: "ui/index.html" });
      const rOk = await uploadZip(zipOk, true);
      assert(rOk.status === 201, `120 字符 description 应通过，实际 ${rOk.status} ${rOk.text.slice(0, 200)}`);
      await jsonReq("DELETE", "/api/plugins/meta-max-desc");
      return `121 字符拒绝（${msg}），120 字符通过`;
    });
  } catch (err) {
    record("脚本执行", false, err instanceof Error ? err.stack || err.message : String(err));
    exitCode = 1;
  } finally {
    await stopServer();
    for (const f of tmpFiles) {
      try {
        fs.rmSync(f, { force: true });
      } catch {
        /* ignore */
      }
    }
    for (const d of tmpDirs) {
      try {
        fs.rmSync(d, { recursive: true, force: true });
      } catch {
        /* ignore */
      }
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

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
