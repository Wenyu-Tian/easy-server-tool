#!/usr/bin/env node
/**
 * NEBULA Console 自定义服务器：
 * - 承载 Next.js（App Router）页面与 API 路由
 * - 在同一个 HTTP 服务器上处理 /ws/terminal 的 WebSocket 升级（xterm.js 交互终端）
 *
 * 运行：
 *   npm run dev            # 开发模式（热更新）
 *   npm run build && npm start   # 生产模式
 * 环境变量：PORT（默认 3000）、HOST（默认 0.0.0.0）
 */
import http from "node:http";
import next from "next";
import { attachTerminalGateway } from "./server/terminal.mjs";
import { loadEnvLocal } from "./lib/server/paths.mjs";

loadEnvLocal();

const dev = process.env.NODE_ENV !== "production";
const port = parseInt(process.env.PORT || "3000", 10);
const hostname = process.env.HOST || "0.0.0.0";

const app = next({ dev, hostname, port });
const handle = app.getRequestHandler();

await app.prepare();
// getUpgradeHandler 必须在 prepare() 之后获取
const upgradeHandler = app.getUpgradeHandler();

const httpServer = http.createServer((req, res) => {
  // 为所有响应补充基础安全头
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "same-origin");
  res.setHeader("X-Frame-Options", "SAMEORIGIN");
  handle(req, res).catch((err) => {
    console.error("[nebula] request error:", err);
    if (!res.headersSent) {
      res.statusCode = 500;
      res.setHeader("Content-Type", "application/json; charset=utf-8");
      res.end(JSON.stringify({ error: "服务器内部错误" }));
    } else {
      res.end();
    }
  });
});

httpServer.on("upgrade", (req, socket, head) => {
  let pathname = "";
  try {
    pathname = new URL(req.url || "/", "http://localhost").pathname;
  } catch {
    pathname = "";
  }
  if (pathname === "/ws/terminal") return; // 由终端网关处理
  // 其余升级请求（Next.js 开发模式 HMR 等）交给 Next.js
  upgradeHandler(req, socket, head);
});

const wss = attachTerminalGateway(httpServer);

httpServer.on("error", (err) => {
  if (err && err.code === "EADDRINUSE") {
    console.error(`[nebula] 端口 ${port} 已被占用，请设置 PORT 环境变量使用其他端口。`);
  } else {
    console.error("[nebula] server error:", err);
  }
  process.exit(1);
});

httpServer.listen(port, hostname, () => {
  const shown = hostname === "0.0.0.0" || hostname === "::" ? "localhost" : hostname;
  console.log(`\n  ⬢  NEBULA Console 已启动  (${dev ? "development" : "production"})`);
  console.log(`  ➜  本地访问:   http://${shown}:${port}`);
  console.log(`  ➜  WebSocket:  ws://${shown}:${port}/ws/terminal`);
  console.log(`  ➜  进程 PID:   ${process.pid}\n`);
  // 可选扩展模块（Worker D 网盘定时备份 / Worker E 端口转发自动启动）：文件存在才调用，不存在或出错均不影响主服务
  void (async () => {
    if (process.env.NEBULA_DISABLE_EXTENSIONS === "1") return;
    for (const [modPath, fnName, label] of [
      ["./lib/forward/manager.mjs", "ensureAutoStartForwards", "端口转发自动启动"],
      ["./lib/storage/scheduler.mjs", "ensureStorageScheduler", "网盘定时备份调度"],
    ]) {
      try {
        const mod = await import(modPath);
        const fn = mod && mod[fnName];
        if (typeof fn === "function") {
          const r = fn();
          if (r && typeof r.catch === "function") r.catch((err) => console.warn(`[nebula] ${label}失败：`, err?.message || err));
          else console.log(`  ➜  ${label}: 已启用`);
        }
      } catch (err) {
        const code = err && err.code;
        if (code !== "ERR_MODULE_NOT_FOUND") console.warn(`[nebula] ${label}未启用：`, err?.message || err);
      }
    }
  })();
});

let shuttingDown = false;
function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`\n[nebula] 收到 ${signal}，正在关闭服务…`);
  try {
    for (const client of wss.clients) {
      try {
        client.close(1001, "server shutting down");
      } catch {
        /* ignore */
      }
    }
    wss.close();
  } catch {
    /* ignore */
  }
  httpServer.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 1500).unref();
}
process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));
