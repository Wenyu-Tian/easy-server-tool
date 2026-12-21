#!/usr/bin/env node
"use strict";
/**
 * sysinfo-sidecar — NEBULA Console 插件 Sidecar 示例（零依赖 Node.js）
 *
 * 宿主（internal/plugins）在启用插件时启动本进程：
 *   - 监听 127.0.0.1:$NEBULA_PLUGIN_PORT（宿主分配的空闲端口）
 *   - 所有请求必须携带请求头 X-Nebula-Plugin-Token: $NEBULA_PLUGIN_TOKEN
 *     （宿主反向代理 /api/plugins/sysinfo-sidecar/api/* 时自动注入），
 *     否则返回 401
 *   - GET /health     健康检查（宿主启动探测与 /health 接口使用）
 *   - GET /api/ping   简单存活探测
 *   - GET /api/info   宿主环境 / 时间 / 内存 / 请求计数
 *   - POST /api/crash 立即退出进程（用于演示宿主自动重启）
 *
 * 说明：Sidecar 以当前用户权限运行在宿主机上，并非操作系统级沙箱；
 * 请只安装来源可信的插件。宿主通过 NEBULA_* 环境变量传入上下文。
 */
const http = require("node:http");
const os = require("node:os");

const PORT = Number(process.env.NEBULA_PLUGIN_PORT || 0);
const PLUGIN_ID = process.env.NEBULA_PLUGIN_ID || "sysinfo-sidecar";
const PLUGIN_DIR = process.env.NEBULA_PLUGIN_DIR || __dirname;
const TOKEN = process.env.NEBULA_PLUGIN_TOKEN || "";
const DATA_DIR = process.env.NEBULA_DATA_DIR || "";
const API_BASE = process.env.NEBULA_API_BASE || "http://127.0.0.1:3000";
const STARTED_AT = Date.now();
// 启动时固定下来的信息（/api/info 每次返回实时时间与内存，但 hostname/pid 不变）
const HOSTNAME = os.hostname();
const PLATFORM = process.platform;
const ARCH = os.arch();
const PID = process.pid;
let requestCount = 0;
let apiRequestCount = 0;

if (!PORT) {
  console.error("[sysinfo-sidecar] 缺少 NEBULA_PLUGIN_PORT 环境变量，无法启动。");
  process.exit(1);
}

function log(...args) {
  // stdout / stderr 会被宿主收集到插件日志 Ring Buffer（GET /api/plugins/{id}/logs）
  console.log(new Date().toISOString(), ...args);
}

function writeJSON(res, status, body) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "Content-Length": Buffer.byteLength(payload),
  });
  res.end(payload);
}

function collectInfo() {
  const mem = process.memoryUsage();
  const now = new Date();
  return {
    pluginId: PLUGIN_ID,
    hostname: HOSTNAME,
    platform: PLATFORM,
    arch: ARCH,
    pid: PID,
    nodeVersion: process.version,
    pluginDir: PLUGIN_DIR,
    dataDir: DATA_DIR,
    apiBase: API_BASE,
    now: now.toISOString(),
    localTime: now.toLocaleString("zh-CN", { hour12: false }),
    uptimeSec: Math.floor((Date.now() - STARTED_AT) / 1000),
    startedAt: new Date(STARTED_AT).toISOString(),
    requestCount,
    apiRequestCount,
    memory: {
      rssMb: Math.round((mem.rss / 1024 / 1024) * 10) / 10,
      heapUsedMb: Math.round((mem.heapUsed / 1024 / 1024) * 10) / 10,
      heapTotalMb: Math.round((mem.heapTotal / 1024 / 1024) * 10) / 10,
      systemTotalMb: Math.round(os.totalmem() / 1024 / 1024),
      systemFreeMb: Math.round(os.freemem() / 1024 / 1024),
    },
    system: {
      cpuCount: os.cpus().length,
      loadAvg: os.loadavg().map((n) => Math.round(n * 100) / 100),
      osRelease: os.release(),
      osType: os.type(),
      homedir: os.homedir(),
    },
  };
}

const server = http.createServer((req, res) => {
  requestCount += 1;
  const url = new URL(req.url || "/", "http://127.0.0.1");
  const pathname = url.pathname;

  // 健康检查：同样要求 token（反代总是携带）；直连时无 token 返回 401。
  const token = req.headers["x-nebula-plugin-token"] || "";
  if (!TOKEN || token !== TOKEN) {
    log("拒绝未授权请求", req.method, pathname, "token=" + (token ? "invalid" : "missing"));
    writeJSON(res, 401, { error: "未授权：缺少或错误的 X-Nebula-Plugin-Token 请求头" });
    return;
  }

  if (req.method === "GET" && pathname === "/health") {
    writeJSON(res, 200, {
      ok: true,
      pluginId: PLUGIN_ID,
      pid: PID,
      uptimeSec: Math.floor((Date.now() - STARTED_AT) / 1000),
      requestCount,
    });
    return;
  }

  if (req.method === "GET" && pathname === "/api/ping") {
    apiRequestCount += 1;
    log("GET /api/ping", "requestCount=" + requestCount);
    writeJSON(res, 200, {
      pong: true,
      pluginId: PLUGIN_ID,
      ts: new Date().toISOString(),
      requestCount,
    });
    return;
  }

  if (req.method === "GET" && pathname === "/api/info") {
    apiRequestCount += 1;
    log("GET /api/info", "hostname=" + HOSTNAME, "pid=" + PID, "requestCount=" + requestCount);
    writeJSON(res, 200, collectInfo());
    return;
  }

  if (pathname === "/api/echo") {
    apiRequestCount += 1;
    const msg = url.searchParams.get("msg") || "";
    writeJSON(res, 200, {
      method: req.method,
      path: pathname,
      query: Object.fromEntries(url.searchParams.entries()),
      msg,
      pluginId: PLUGIN_ID,
      headerPluginId: req.headers["x-nebula-plugin-id"] || "",
      userId: req.headers["x-nebula-user-id"] || "",
      ts: new Date().toISOString(),
    });
    return;
  }

  if (req.method === "POST" && pathname === "/api/crash") {
    log("收到 /api/crash 请求，进程将在 150ms 后以退出码 1 退出（用于演示宿主自动重启）");
    writeJSON(res, 200, { ok: true, message: "sidecar 即将退出，宿主会自动重启", pluginId: PLUGIN_ID, pid: PID });
    setTimeout(() => {
      process.exit(1);
    }, 150);
    return;
  }

  if (pathname === "/" || pathname === "/api" || pathname === "/api/") {
    writeJSON(res, 200, {
      plugin: PLUGIN_ID,
      name: "SysInfo Sidecar",
      version: "1.0.0",
      endpoints: ["GET /health", "GET /api/ping", "GET /api/info", "GET /api/echo?msg=...", "POST /api/crash"],
    });
    return;
  }

  writeJSON(res, 404, { error: "接口不存在：" + req.method + " " + pathname });
});

server.on("error", (err) => {
  console.error("[sysinfo-sidecar] HTTP 服务启动失败：", err && err.message ? err.message : err);
  process.exit(1);
});

server.listen(PORT, "127.0.0.1", () => {
  log(`[sysinfo-sidecar] 已启动：http://127.0.0.1:${PORT} · pluginId=${PLUGIN_ID} · pid=${PID}`);
  log(`[sysinfo-sidecar] hostname=${HOSTNAME} platform=${PLATFORM}/${ARCH} node=${process.version}`);
});

process.on("SIGTERM", () => {
  log("[sysinfo-sidecar] 收到 SIGTERM，正在退出…");
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 300).unref();
});
process.on("SIGINT", () => {
  log("[sysinfo-sidecar] 收到 SIGINT，正在退出…");
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 300).unref();
});
