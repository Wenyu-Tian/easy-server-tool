#!/usr/bin/env node
// NEBULA Deploy — 本地 stdio MCP 服务器（薄封装）
//
// 协议：MCP 2024-11-05，stdin/stdout 换行分隔 JSON-RPC 2.0（每行一条 JSON），
// 诊断日志只写 stderr。零第三方依赖，需要 Node.js >= 18。
//
// 配置（优先级：环境变量 > 配置文件）：
//   ~/.nebula/deploy.json = {"version":1,"serverUrl":"https://...","token":"ndt_...","defaultAppId":"opt","adminToken":"nb_...（可选）"}
//   环境变量：NEBULA_DEPLOY_SERVER、NEBULA_DEPLOY_TOKEN、NEBULA_DEPLOY_ADMIN_TOKEN（可选，Console 管理命令用）、
//             NEBULA_DEPLOY_CONFIG、NEBULA_DEPLOY_MCP_TIMEOUT_MS（默认 180000 毫秒）、
//             NEBULA_DEPLOY_CHUNK_THRESHOLD_MB（默认 8MB，超过后 deploy 走分段上传）
//
// 用法：
//   node nebula-deploy-mcp.mjs            启动 stdio MCP 服务器
//   node nebula-deploy-mcp.mjs --check    检查本地配置并请求 GET <agentBase>/me（成功退出 0，失败退出 1）
//   node nebula-deploy-mcp.mjs --tools    打印工具清单 JSON 并退出
//
// 错误约定：任何工具失败都返回 MCP `{ isError: true, content:[{type:"text", text:"<结构化 JSON>"}] }`，
// 其中 JSON 包含 {ok:false, code, error, message, details, status}，便于 AI 按错误码处理。

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import crypto from "node:crypto";

const PROTOCOL_VERSION = "2024-11-05";
const SERVER_NAME = "nebula-deploy";
const SERVER_VERSION = "1.0.0";
const DEFAULT_TIMEOUT_MS = 180000;
const DEFAULT_CHUNK_THRESHOLD = 8 << 20;

const nodeMajor = Number.parseInt(String(process.versions.node || "0").split(".")[0], 10);
if (!Number.isFinite(nodeMajor) || nodeMajor < 18) {
  process.stderr.write(
    `[nebula-deploy-mcp] 需要 Node.js >= 18（当前：${process.version}）。请升级 Node.js 后重试。\n`,
  );
  process.exit(1);
}

function logStderr(message) {
  try {
    process.stderr.write(`[nebula-deploy-mcp] ${message}\n`);
  } catch {
    /* ignore */
  }
}

/* ---------------- 配置 ---------------- */

function homeDir() {
  const h = String(process.env.HOME || "").trim();
  if (h) return h;
  try {
    return os.homedir();
  } catch {
    return "";
  }
}

function configPath() {
  const envPath = String(process.env.NEBULA_DEPLOY_CONFIG || "").trim();
  if (envPath) return envPath;
  return path.join(homeDir(), ".nebula", "deploy.json");
}

function loadConfig() {
  const cfg = {
    serverUrl: "",
    token: "",
    adminToken: "",
    defaultAppId: "",
    configPath: configPath(),
    source: "none",
    fileLoaded: false,
    error: "",
  };
  let fileCfg = null;
  try {
    const raw = fs.readFileSync(cfg.configPath, "utf8");
    if (raw.trim() !== "") {
      try {
        fileCfg = JSON.parse(raw);
      } catch {
        cfg.error = `配置文件 ${cfg.configPath} 不是合法 JSON`;
      }
    }
  } catch (err) {
    if (!err || err.code !== "ENOENT") {
      cfg.error = `读取配置文件 ${cfg.configPath} 失败：${err && err.message ? err.message : err}`;
    }
  }
  if (fileCfg && typeof fileCfg === "object" && !Array.isArray(fileCfg)) {
    if (typeof fileCfg.serverUrl === "string") cfg.serverUrl = fileCfg.serverUrl.trim();
    if (typeof fileCfg.token === "string") cfg.token = fileCfg.token.trim();
    if (typeof fileCfg.defaultAppId === "string") cfg.defaultAppId = fileCfg.defaultAppId.trim();
    if (typeof fileCfg.adminToken === "string") cfg.adminToken = fileCfg.adminToken.trim();
    if (cfg.serverUrl && cfg.token) {
      cfg.fileLoaded = true;
      cfg.source = "config";
    }
  }
  const envServer = String(process.env.NEBULA_DEPLOY_SERVER || "").trim();
  const envToken = String(process.env.NEBULA_DEPLOY_TOKEN || "").trim();
  const envAdmin = String(process.env.NEBULA_DEPLOY_ADMIN_TOKEN || "").trim();
  if (envServer) {
    cfg.serverUrl = envServer;
    cfg.source = "env";
  }
  if (envToken) {
    cfg.token = envToken;
    cfg.source = "env";
  }
  if (envAdmin) cfg.adminToken = envAdmin;
  cfg.serverUrl = cfg.serverUrl.replace(/\/+$/, "");
  if (!cfg.serverUrl || !cfg.token) {
    cfg.source = "none";
  } else if (cfg.source === "env" && cfg.fileLoaded) {
    cfg.source = "env+config";
  }
  return cfg;
}

function maskToken(token) {
  const t = String(token || "");
  if (t.length <= 12) return t ? "***" : "";
  return `${t.slice(0, 8)}***${t.slice(-4)}`;
}

function agentBase(serverUrl) {
  return `${String(serverUrl || "").replace(/\/+$/, "")}/api/plugins/nebula-deploy/api/agent`;
}

function consoleBase(serverUrl) {
  return `${String(serverUrl || "").replace(/\/+$/, "")}/api/plugins/nebula-deploy/api/console`;
}

function requireConnection() {
  const cfg = loadConfig();
  if (!cfg.serverUrl || !cfg.token) {
    const errPart = cfg.error ? `（${cfg.error}）` : "";
    throw new Error(
      `未配置 NEBULA Deploy：缺少 serverUrl 或 token。请运行 nebula login --server URL --token ndt_...，` +
        `或设置 NEBULA_DEPLOY_SERVER / NEBULA_DEPLOY_TOKEN（配置文件：${cfg.configPath}）${errPart}`,
    );
  }
  return cfg;
}

/* ---------------- 结构化错误 ---------------- */

function jsonText(obj) {
  try {
    return JSON.stringify(obj);
  } catch {
    return JSON.stringify({ ok: false, code: "ND_E_INTERNAL", error: String(obj), message: String(obj) });
  }
}

function structuredError(code, message, details, status) {
  const err = { ok: false, code: code || "ND_E_INTERNAL", error: message || "未知错误", message: message || "未知错误" };
  if (details !== undefined && details !== null) err.details = details;
  if (status) err.status = status;
  return err;
}

function toolError(code, message, details, status) {
  return { content: [{ type: "text", text: jsonText(structuredError(code, message, details, status)) }], isError: true };
}

function toolSuccess(obj) {
  return { content: [{ type: "text", text: jsonText(obj) }], isError: false };
}

/* ---------------- HTTP ---------------- */

function requestTimeoutMs() {
  const n = Number.parseInt(String(process.env.NEBULA_DEPLOY_MCP_TIMEOUT_MS || ""), 10);
  return Number.isFinite(n) && n > 0 ? n : DEFAULT_TIMEOUT_MS;
}

function chunkThresholdBytes() {
  const mb = Number.parseInt(String(process.env.NEBULA_DEPLOY_CHUNK_THRESHOLD_MB || ""), 10);
  if (Number.isFinite(mb) && mb > 0) return mb << 20;
  return DEFAULT_CHUNK_THRESHOLD;
}

function chunkSizeBytes() {
  const kb = Number.parseInt(String(process.env.NEBULA_DEPLOY_CHUNK_SIZE_KB || ""), 10);
  if (Number.isFinite(kb) && kb >= 64) return kb << 10;
  return 4 << 20;
}

async function httpRequest(method, url, opts = {}) {
  const ms = opts.timeoutMs && opts.timeoutMs > 0 ? opts.timeoutMs : requestTimeoutMs();
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, ms);
  try {
    const headers = { Accept: opts.accept || "application/json", ...(opts.headers || {}) };
    if (opts.token) headers.Authorization = `Bearer ${opts.token}`;
    if (opts.admin) headers["X-Requested-With"] = "XMLHttpRequest";
    let body = opts.rawBody;
    if (opts.body !== undefined) {
      headers["Content-Type"] = "application/json";
      body = JSON.stringify(opts.body);
    }
    const resp = await fetch(url, { method, headers, body, signal: controller.signal });
    const text = await resp.text();
    return { ok: resp.ok, status: resp.status, text, headers: resp.headers };
  } catch (err) {
    if (timedOut) {
      throw new Error(`请求超时（${ms}ms）：${url}`);
    }
    const cause = err && err.cause && err.cause.message ? `：${err.cause.message}` : "";
    throw new Error(`无法连接服务器 ${opts.serverUrl || url}：${err && err.message ? err.message : err}${cause}`);
  } finally {
    clearTimeout(timer);
  }
}

const STATUS_HINTS = {
  400: "请求参数错误",
  401: "未授权（令牌无效或已过期）",
  403: "无权限（令牌权限档或作用域不足）",
  404: "资源不存在",
  409: "冲突（资源正在操作或已被占用）",
  410: "确认请求已过期",
  413: "请求体或产物包过大",
  422: "产物/本地验证校验失败",
  429: "请求过于频繁，请稍后再试",
  500: "服务器内部错误",
  503: "服务暂不可用",
};

function stringifyDetails(details) {
  if (typeof details === "string") return details;
  try {
    return JSON.stringify(details);
  } catch {
    return String(details);
  }
}

// parseHttpError returns a structured error object from a non-2xx response.
function parseHttpError(status, bodyText) {
  const text = String(bodyText || "").trim();
  let parsed = null;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = null;
  }
  if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
    if (parsed.error && typeof parsed.error === "object") {
      const rpcErr = parsed.error;
      return structuredError("ND_E_INTERNAL", `服务器返回错误：${rpcErr.message || stringifyDetails(rpcErr)}`, rpcErr, status);
    }
    const code = parsed.code !== undefined && parsed.code !== null ? String(parsed.code) : "";
    const message = parsed.error || parsed.message || "";
    return structuredError(code || statusCodeToCode(status), message || STATUS_HINTS[status] || `HTTP ${status}`, parsed.details, status);
  }
  const hint = STATUS_HINTS[status] ? ` ${STATUS_HINTS[status]}` : "";
  const snippet = text.slice(0, 500);
  return structuredError(statusCodeToCode(status), `服务器返回错误（HTTP ${status}${hint}）${snippet ? `：${snippet}` : ""}`, undefined, status);
}

function statusCodeToCode(status) {
  switch (status) {
    case 400:
      return "ND_E_BAD_REQUEST";
    case 401:
      return "ND_E_UNAUTHORIZED";
    case 403:
      return "ND_E_FORBIDDEN";
    case 404:
      return "ND_E_NOT_FOUND";
    case 409:
      return "ND_E_DEPLOY_BUSY";
    case 410:
      return "ND_E_CONFIRM_EXPIRED";
    case 413:
      return "ND_E_TOO_LARGE";
    case 422:
      return "ND_E_BUNDLE_INVALID";
    case 429:
      return "ND_E_RATE_LIMIT";
    case 503:
      return "ND_E_RUNTIME_UNAVAILABLE";
  }
  return "ND_E_INTERNAL";
}

function formatHttpError(status, bodyText) {
  const e = parseHttpError(status, bodyText);
  const hint = STATUS_HINTS[status] ? ` ${STATUS_HINTS[status]}` : "";
  let out = `服务器返回错误（HTTP ${status}${hint}） [${e.code}]：${e.error}`;
  if (e.details !== undefined && e.details !== null && e.details !== "") {
    out += `；详情：${stringifyDetails(e.details)}`;
  }
  return out;
}

/* ---------------- 工具定义 ---------------- */

const strProp = (description) => ({ type: "string", description });
const intProp = (description) => ({ type: "integer", description });
const boolProp = (description) => ({ type: "boolean", description });
const arrProp = (description) => ({ type: "array", items: { type: "string" }, description });

function objSchema(properties, required) {
  const schema = { type: "object", properties };
  if (required && required.length > 0) schema.required = required;
  return schema;
}

const APP_ID_PROP = strProp("应用 ID（app_...）；未提供时使用 ~/.nebula/deploy.json 的 defaultAppId");

const TOOLS = [
  /* ---- MVP 18 个工具（名字与服务端 MCP / CONTRACT §8.1 一致） ---- */
  {
    name: "list_apps",
    description:
      "列出当前部署令牌可见的应用（appId、名称、当前版本、状态、访问地址）。换机/丢失本地绑定时用它找回应用。",
    inputSchema: objSchema({}, []),
  },
  {
    name: "resolve_app",
    description:
      "按名称查找或首次创建应用并返回 appId/projectId（不重复创建；多环境 staging 独立）。",
    inputSchema: objSchema(
      {
        name: strProp("应用名称（小写字母/数字/连字符）"),
        environment: strProp("环境：prod（默认）或 staging"),
        stack: strProp("技术栈：static/node/next/dotnet/go/java"),
      },
      ["name"],
    ),
  },
  {
    name: "deploy",
    description:
      "发布一个本地产物包（.ndpack + bundle.json）。本地 MCP 会读取本地 bundle.json 与 .ndpack；" +
      "若未提供 bundle/packageBase64/packagePath，则自动读取 workDir（或当前目录）下的 .nebula/build/bundle.json 与 .nebula/dist/ 中最新的 .ndpack。" +
      "大产物（超过 NEBULA_DEPLOY_CHUNK_THRESHOLD_MB）自动走分段上传并断点续传，小产物走单请求。" +
      "建议先在本机运行 nebula pack 完成构建与本地验证；服务器负责校验、快照、迁移、蓝绿切换、健康检查与失败自动回滚。",
    inputSchema: objSchema(
      {
        appId: strProp("应用 ID（app_...）；未提供时使用 ~/.nebula/deploy.json 的 defaultAppId"),
        bundle: strProp("bundle.json 文本（可选；未提供时读取 bundlePath 或 .nebula/build/bundle.json）"),
        bundlePath: strProp("bundle.json 的本地路径（相对 workDir 或当前目录；仅本地 MCP 使用）"),
        packageBase64: strProp("tar.gz/ndpack 产物包的 base64（与 packagePath 二选一）"),
        packagePath: strProp(
          "本地 .ndpack 产物包路径（相对 workDir 或当前目录；仅本地 MCP 使用，不会直接发送给服务器）；" +
            "未提供且无 packageBase64 时自动选择 .nebula/dist/ 下最新的 .ndpack",
        ),
        workDir: strProp("项目工作目录（相对路径与自动发现的基准，默认当前目录；仅本地 MCP 使用）"),
        force: boolProp("忽略无变更跳过"),
        snapshot: boolProp("强制创建发布前快照"),
      },
      ["appId"],
    ),
  },
  {
    name: "rollback",
    description: "把应用回滚到已有版本（默认上一版本，也可 toVersion 指定任意版本），只切换代码不恢复数据；自动执行。",
    inputSchema: objSchema(
      {
        appId: APP_ID_PROP,
        toVersion: intProp("目标版本号（可选，默认上一版本）"),
        reason: strProp("原因"),
      },
      ["appId"],
    ),
  },
  {
    name: "recover",
    description:
      "一键把应用代码与数据（含数据库）恢复到发布前。需要小白在 NEBULA Console 中二次确认后才会执行，返回待确认信息。",
    inputSchema: objSchema(
      {
        appId: APP_ID_PROP,
        toVersion: intProp("目标版本号（默认快照对应的发布前版本）"),
        snapshotId: strProp("快照 ID（默认最近一次发布前快照）"),
        reason: strProp("原因"),
      },
      ["appId"],
    ),
  },
  {
    name: "app_status",
    description: "查看应用状态、当前版本、健康检查历史、资源用量与配额、数据库与域名摘要、待确认项。",
    inputSchema: objSchema({ appId: APP_ID_PROP }, ["appId"]),
  },
  {
    name: "app_logs",
    description: "查看应用运行日志尾部（已脱敏）。",
    inputSchema: objSchema(
      {
        appId: APP_ID_PROP,
        lines: intProp("行数（默认 200，最大 2000）"),
        version: strProp("版本号如 v2（可选）"),
      },
      ["appId"],
    ),
  },
  {
    name: "confirm_status",
    description: "查询待确认请求的状态与结果（pending/executed/rejected/expired/failed）。",
    inputSchema: objSchema({ id: strProp("确认请求 ID（cfm_...）"), appId: strProp("应用 ID（可选，用于默认应用推断）") }, ["id"]),
  },
  {
    name: "bind_domain",
    description: "为应用绑定域名并自动申请 HTTPS。需要小白确认（返回待确认信息与确认链接）。",
    inputSchema: objSchema(
      {
        appId: APP_ID_PROP,
        domain: strProp("域名，如 app.example.com"),
        www: boolProp("同时绑定 www 前缀"),
      },
      ["appId", "domain"],
    ),
  },
  {
    name: "check_domain",
    description: "检查域名 DNS 与证书状态，DNS 就绪时自动推进签发 HTTPS。",
    inputSchema: objSchema(
      {
        appId: APP_ID_PROP,
        domain: strProp("域名（可选，默认首个域名）"),
      },
      ["appId"],
    ),
  },
  {
    name: "unbind_domain",
    description: "解绑应用域名。需要小白确认。",
    inputSchema: objSchema(
      {
        appId: APP_ID_PROP,
        domain: strProp("域名"),
      },
      ["appId", "domain"],
    ),
  },
  {
    name: "db_overview",
    description:
      "查看数据库概览（名称、引擎、状态、绑定应用、环境变量名清单；不返回任何密码）。",
    inputSchema: objSchema({ appId: strProp("应用 ID（可选）") }, []),
  },
  {
    name: "db_query",
    description:
      "对托管数据库执行只读查询（仅 SELECT/WITH/SHOW/DESCRIBE/EXPLAIN；自动 LIMIT、超时中止、行数上限、敏感列脱敏；写操作与 DDL 永不开放）。",
    inputSchema: objSchema(
      {
        dbId: strProp("数据库 ID（db_...）"),
        sql: strProp("只读 SQL"),
        limit: intProp("返回行数上限（默认 100，最大 500）"),
        timeoutMs: intProp("超时毫秒（默认 3000，最大 10000）"),
        maxRows: intProp("最大返回行数（可选，受服务器上限约束）"),
      },
      ["dbId", "sql"],
    ),
  },
  {
    name: "db_backup",
    description: "备份数据库（导出 sql.gz 到服务器 dumps 目录）。",
    inputSchema: objSchema(
      {
        dbId: strProp("数据库 ID"),
        label: strProp("备注（可选）"),
      },
      ["dbId"],
    ),
  },
  {
    name: "db_list_backups",
    description: "列出数据库的备份。",
    inputSchema: objSchema({ dbId: strProp("数据库 ID") }, ["dbId"]),
  },
  {
    name: "db_restore",
    description: "用某个备份恢复数据库。需要小白在 Console 中二次确认后才会执行。",
    inputSchema: objSchema(
      {
        dbId: strProp("数据库 ID"),
        backupId: strProp("备份 ID（bkp_...）"),
      },
      ["dbId", "backupId"],
    ),
  },
  {
    name: "delete_app",
    description:
      "删除应用（停止运行、移除访问地址；托管数据库默认保留）。需要小白二次确认。",
    inputSchema: objSchema(
      {
        appId: APP_ID_PROP,
        deleteData: boolProp("同时删除应用数据目录（默认 false）"),
      },
      ["appId"],
    ),
  },
  {
    name: "list_deployments",
    description: "列出应用的发布/回滚/恢复历史。",
    inputSchema: objSchema({ appId: APP_ID_PROP }, ["appId"]),
  },

  /* ---- v1 工具（经 Agent API / Console API 转发） ---- */
  {
    name: "status",
    description: "app_status 的别名：查看应用状态、版本、健康、用量、数据库与域名摘要、待确认项。",
    inputSchema: objSchema({ appId: APP_ID_PROP }, ["appId"]),
  },
  {
    name: "logs",
    description: "app_logs 的别名：查看应用运行日志尾部（已脱敏）。",
    inputSchema: objSchema(
      { appId: APP_ID_PROP, lines: intProp("行数（默认 200）"), version: strProp("版本号如 v2（可选）") },
      ["appId"],
    ),
  },
  {
    name: "versions",
    description: "列出版本历史（版本号、bundleId、时间、状态、是否 current/previous、是否可回滚、是否有预热实例）。",
    inputSchema: objSchema({ appId: APP_ID_PROP }, ["appId"]),
  },
  {
    name: "preheat",
    description: "预热（预启动）某个版本的新实例但不切换线上流量，返回预览端口/预览地址；TTL 到期自动停止。",
    inputSchema: objSchema(
      {
        appId: APP_ID_PROP,
        version: intProp("要预热的版本号（默认最新版本）"),
        ttlSec: intProp("预览存活秒数（默认 900）"),
      },
      ["appId"],
    ),
  },
  {
    name: "list_previews",
    description: "列出应用当前的预热/预览实例。",
    inputSchema: objSchema({ appId: APP_ID_PROP, status: strProp("过滤状态（running/stopped/expired）") }, ["appId"]),
  },
  {
    name: "stop_preview",
    description: "停止某个预热/预览实例（不影响线上流量）。",
    inputSchema: objSchema({ appId: APP_ID_PROP, previewId: strProp("预览实例 ID") }, ["appId", "previewId"]),
  },
  {
    name: "snapshots",
    description: "列出应用的发布前/恢复前快照（可用于 recover 指定 snapshotId）。",
    inputSchema: objSchema({ appId: APP_ID_PROP }, ["appId"]),
  },
  {
    name: "migrations",
    description: "查看应用迁移历史与计划（将执行的迁移脚本、是否已应用、dry-run 结果）。",
    inputSchema: objSchema({ appId: APP_ID_PROP, includePlan: boolProp("包含计划") }, ["appId"]),
  },
  {
    name: "migration_dry_run",
    description: "在事务中试跑迁移并回滚（不提交），用于发布前检查迁移脚本是否正确。",
    inputSchema: objSchema({ appId: APP_ID_PROP, version: intProp("目标版本（默认当前版本）") }, ["appId"]),
  },
  {
    name: "usage",
    description: "查看应用资源用量（releases/data/backups/logs/数据库大小、总用量与配额状态）。",
    inputSchema: objSchema({ appId: APP_ID_PROP }, ["appId"]),
  },
  {
    name: "quota_get",
    description: "查看应用配额（磁盘/内存/CPU）。",
    inputSchema: objSchema({ appId: APP_ID_PROP }, ["appId"]),
  },
  {
    name: "quota_set",
    description: "调整应用配额（磁盘 MB/内存 MB/CPU）。降低配额可能触发确认，按服务器返回处理。",
    inputSchema: objSchema(
      {
        appId: APP_ID_PROP,
        diskMb: intProp("磁盘配额 MB"),
        memoryMb: intProp("内存配额 MB"),
        cpu: { type: "number", description: "CPU 核数（如 1、0.5）" },
      },
      ["appId"],
    ),
  },
  {
    name: "token_list",
    description: "列出部署令牌（Console 管理接口；需要主机管理员 API 令牌 NEBULA_DEPLOY_ADMIN_TOKEN）。",
    inputSchema: objSchema({}, []),
  },
  {
    name: "token_create",
    description: "创建部署令牌（明文只返回一次；需要管理员令牌）。",
    inputSchema: objSchema(
      {
        name: strProp("令牌名称（1–64 字符）"),
        tier: strProp("权限档：reader | deployer（默认）| admin"),
        apps: arrProp("应用作用域，如 [\"*\"] 或 [\"app_...\"]"),
        actions: arrProp("操作作用域：read/deploy/db/domain/admin/upload/migrate/usage/images 的子集（可选）"),
        expiresInDays: intProp("有效期天数（默认 90；0 且 noExpiry=true 为永不过期）"),
        noExpiry: boolProp("永不过期（需显式指定）"),
      },
      ["name"],
    ),
  },
  {
    name: "token_rotate",
    description: "轮换指定令牌：生成新令牌（明文仅返回一次）并吊销/按宽限期过期旧令牌（需要管理员令牌）。",
    inputSchema: objSchema(
      {
        id: strProp("要轮换的令牌 ID（tok_...）"),
        name: strProp("新令牌名称（默认沿用）"),
        tier: strProp("新权限档（可选）"),
        apps: arrProp("新应用作用域（可选）"),
        actions: arrProp("新操作作用域：read/deploy/db/domain/admin/upload/migrate/usage/images 的子集（可选）"),
        expiresInDays: intProp("新令牌有效期天数（默认 90）"),
        graceSeconds: intProp("旧令牌宽限秒数（0=立即吊销）"),
      },
      ["id"],
    ),
  },
  {
    name: "token_revoke",
    description: "吊销部署令牌（需要管理员令牌）。",
    inputSchema: objSchema({ id: strProp("令牌 ID（tok_...）") }, ["id"]),
  },
  {
    name: "webhook_list",
    description: "列出 Webhook 订阅（需要管理员令牌）。",
    inputSchema: objSchema({}, []),
  },
  {
    name: "webhook_create",
    description: "创建 Webhook 订阅（签名密钥只返回一次；需要管理员令牌）。",
    inputSchema: objSchema(
      {
        name: strProp("订阅名称"),
        url: strProp("回调 URL（https://...，默认禁止内网地址，除非 allowPrivate）"),
        events: arrProp("事件列表，如 [\"deploy.succeeded\",\"deploy.failed\"] 或 [\"*\"]"),
        secret: strProp("自定义签名密钥（可选，留空自动生成）"),
        enabled: boolProp("是否启用（默认 true）"),
        allowPrivate: boolProp("允许内网地址（仅测试/内网使用）"),
        maxAttempts: intProp("最大重试次数（1–10）"),
        timeoutMs: intProp("投递超时毫秒（100–60000）"),
      },
      ["name", "url"],
    ),
  },
  {
    name: "webhook_update",
    description: "更新 Webhook 订阅（可轮换密钥；需要管理员令牌）。",
    inputSchema: objSchema(
      {
        id: strProp("Webhook ID（wh_...）"),
        name: strProp("名称（可选）"),
        url: strProp("URL（可选）"),
        events: arrProp("事件列表（可选）"),
        enabled: boolProp("启用/停用（可选）"),
        rotateSecret: boolProp("轮换签名密钥（新密钥只返回一次）"),
      },
      ["id"],
    ),
  },
  {
    name: "webhook_delete",
    description: "删除 Webhook 订阅（需要管理员令牌）。",
    inputSchema: objSchema({ id: strProp("Webhook ID") }, ["id"]),
  },
  {
    name: "webhook_test",
    description: "向 Webhook 订阅发送一条测试事件并返回投递结果（需要管理员令牌）。",
    inputSchema: objSchema({ id: strProp("Webhook ID") }, ["id"]),
  },
  {
    name: "webhook_deliveries",
    description: "查看 Webhook 投递记录（需要管理员令牌）。",
    inputSchema: objSchema({ id: strProp("Webhook ID（可选；不传为全部）"), limit: intProp("返回条数") }, []),
  },
  {
    name: "project_list",
    description: "列出项目分组（需要管理员令牌）。",
    inputSchema: objSchema({}, []),
  },
  {
    name: "project_create",
    description: "创建项目分组（需要管理员令牌）。",
    inputSchema: objSchema({ name: strProp("项目名称"), description: strProp("描述（可选）") }, ["name"]),
  },
  {
    name: "project_status",
    description: "查看项目下所有应用的状态（批量状态；需要管理员令牌）。",
    inputSchema: objSchema({ projectId: strProp("项目 ID（prj_...）") }, ["projectId"]),
  },
  {
    name: "batch_deploy",
    description:
      "批量发布项目下的多个应用：传入 items [{appId, packagePath 或 packageBase64, bundle 或 bundlePath, force?, snapshot?}]（Console 接口，需要管理员令牌）。" +
      "本地 MCP 会读取 packagePath/bundlePath 并编码上传；返回逐项结果。",
    inputSchema: objSchema(
      {
        projectId: strProp("项目 ID（prj_...）"),
        items: {
          type: "array",
          description: "应用发布项列表",
          items: {
            type: "object",
            properties: {
              appId: strProp("应用 ID"),
              dir: strProp("项目本地目录（用于自动发现 .nebula/build/bundle.json 与最新 .ndpack）"),
              packagePath: strProp("本地 .ndpack 路径"),
              bundlePath: strProp("本地 bundle.json 路径"),
              packageBase64: strProp("产物包 base64（可选，优先于本地文件）"),
              bundle: strProp("bundle.json 文本（可选）"),
              force: boolProp("忽略无变更跳过"),
              snapshot: boolProp("强制发布前快照"),
            },
            required: ["appId"],
          },
        },
      },
      ["projectId", "items"],
    ),
  },
  {
    name: "batch_rollback",
    description: "批量回滚项目下的应用（默认上一版本；需要管理员令牌）。",
    inputSchema: objSchema(
      {
        projectId: strProp("项目 ID（prj_...）"),
        toVersion: intProp("目标版本（可选，默认上一版本）"),
        appIds: arrProp("只回滚指定 appId（可选）"),
        reason: strProp("原因"),
      },
      ["projectId"],
    ),
  },
  {
    name: "db_external_register",
    description: "注册外部数据库（连接串加密保存，不回显；需要管理员令牌）。",
    inputSchema: objSchema(
      {
        name: strProp("数据库名称（小写字母/数字/连字符）"),
        engine: strProp("引擎：postgres 或 mysql"),
        url: strProp("连接串（postgres://... 或 mysql://...）"),
        appId: strProp("属主应用 ID（可选）"),
        test: boolProp("注册前先测试连通性"),
      },
      ["name", "engine", "url"],
    ),
  },
  {
    name: "maintenance_run",
    description: "立即运行服务器维护任务（每日备份/证书续期/清理/指标采样；需要管理员令牌）。",
    inputSchema: objSchema({}, []),
  },
];

const APP_ID_TOOLS = new Set([
  "deploy",
  "rollback",
  "recover",
  "app_status",
  "status",
  "app_logs",
  "logs",
  "bind_domain",
  "check_domain",
  "unbind_domain",
  "delete_app",
  "list_deployments",
  "versions",
  "preheat",
  "list_previews",
  "stop_preview",
  "snapshots",
  "migrations",
  "migration_dry_run",
  "usage",
  "quota_get",
  "quota_set",
  "confirm_status",
  "db_overview",
]);

// Tools implemented by the server-side MCP endpoint (/agent/mcp); everything
// else is forwarded to the matching REST endpoint by the local wrapper.
const SERVER_MCP_TOOLS = new Set([
  "resolve_app",
  "rollback",
  "recover",
  "confirm_status",
  "bind_domain",
  "check_domain",
  "unbind_domain",
  "db_overview",
  "db_query",
  "db_backup",
  "db_list_backups",
  "db_restore",
  "delete_app",
  "list_deployments",
]);

/* ---------------- deploy 本地文件处理 ---------------- */

function discoverProjectAppId(workDirRaw) {
  const roots = [];
  if (typeof workDirRaw === "string" && workDirRaw.trim() !== "") roots.push(path.resolve(expandHome(workDirRaw.trim())));
  roots.push(process.cwd());
  for (const r of roots) {
    try {
      const raw = fs.readFileSync(path.join(r, ".nebula", "project.json"), "utf8");
      const doc = JSON.parse(raw);
      if (doc && typeof doc.appId === "string" && doc.appId.trim() !== "") return doc.appId.trim();
    } catch {
      /* ignore */
    }
  }
  return "";
}

function expandHome(p) {
  const s = String(p || "");
  if (s === "~") return homeDir();
  if (s.startsWith("~/")) return path.join(homeDir(), s.slice(2));
  return s;
}

function pathCandidates(p, workDir) {
  const s = expandHome(String(p || "").trim());
  if (!s) return [];
  if (path.isAbsolute(s)) return [s];
  const roots = [];
  if (workDir) roots.push(workDir);
  const cwd = process.cwd();
  roots.push(cwd);
  const out = [];
  for (const r of roots) {
    const full = path.resolve(r, s);
    if (!out.includes(full)) out.push(full);
  }
  return out;
}

function isRegularFile(p) {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

function findFirstFile(candidates) {
  for (const c of candidates) {
    if (isRegularFile(c)) return c;
  }
  return "";
}

function newestNdpackInRoot(root) {
  const distDir = path.join(root, ".nebula", "dist");
  let entries;
  try {
    entries = fs.readdirSync(distDir, { withFileTypes: true });
  } catch {
    return "";
  }
  let best = "";
  let bestTime = -1;
  let bestName = "";
  for (const ent of entries) {
    if (!ent.isFile() || !ent.name.endsWith(".ndpack")) continue;
    const full = path.join(distDir, ent.name);
    let st;
    try {
      st = fs.statSync(full);
    } catch {
      continue;
    }
    const t = st.mtimeMs;
    if (t > bestTime || (t === bestTime && ent.name > bestName)) {
      best = full;
      bestTime = t;
      bestName = ent.name;
    }
  }
  return best;
}

// prepareDeployArgs resolves local bundle/package files. Returns serverArgs
// (for /agent/mcp JSON base64 path) plus localPackagePath for chunked upload.
function prepareDeployArgs(inputArgs) {
  const original = inputArgs && typeof inputArgs === "object" ? inputArgs : {};
  const args = { ...original };
  const workDirRaw = typeof original.workDir === "string" ? original.workDir.trim() : "";
  const workDir = workDirRaw ? path.resolve(expandHome(workDirRaw)) : process.cwd();
  const roots = [workDir];
  const cwd = process.cwd();
  if (!roots.includes(cwd)) roots.push(cwd);

  // 这些参数只在本地使用，不发送给服务器。
  delete args.packagePath;
  delete args.bundlePath;
  delete args.workDir;
  delete args.packageBase64;
  delete args.bundle;

  // bundle：显式文本 > bundlePath > .nebula/build/bundle.json
  let bundle = "";
  if (typeof original.bundle === "string") {
    bundle = original.bundle;
  } else if (original.bundle && typeof original.bundle === "object") {
    bundle = JSON.stringify(original.bundle);
  }
  if (!bundle.trim()) {
    let bundlePath = "";
    if (typeof original.bundlePath === "string" && original.bundlePath.trim() !== "") {
      const found = findFirstFile(pathCandidates(original.bundlePath, workDir));
      if (!found) {
        throw new Error(`找不到 bundlePath 指定的 bundle.json：${original.bundlePath}`);
      }
      bundlePath = found;
    } else {
      for (const root of roots) {
        const candidate = path.join(root, ".nebula", "build", "bundle.json");
        if (isRegularFile(candidate)) {
          bundlePath = candidate;
          break;
        }
      }
    }
    if (!bundlePath) {
      throw new Error(
        "deploy 缺少 bundle：请传入 bundle（bundle.json 文本）或 bundlePath，或先运行 nebula pack 生成 .nebula/build/bundle.json",
      );
    }
    bundle = fs.readFileSync(bundlePath, "utf8");
  }
  args.bundle = bundle;

  // package：packageBase64 > packagePath > .nebula/dist/*.ndpack（最新）
  let packageBase64 = typeof original.packageBase64 === "string" ? original.packageBase64.trim() : "";
  let pkgPath = "";
  if (!packageBase64) {
    if (typeof original.packagePath === "string" && original.packagePath.trim() !== "") {
      const found = findFirstFile(pathCandidates(original.packagePath, workDir));
      if (!found) {
        throw new Error(`找不到 packagePath 指定的产物包：${original.packagePath}`);
      }
      pkgPath = found;
    } else {
      for (const root of roots) {
        const found = newestNdpackInRoot(root);
        if (found) {
          pkgPath = found;
          break;
        }
      }
    }
    if (!pkgPath) {
      throw new Error(
        "deploy 缺少产物包：请传入 packagePath 或 packageBase64，或先运行 nebula pack 生成 .nebula/dist/*.ndpack",
      );
    }
    const st = fs.statSync(pkgPath);
    if (!st.size) {
      throw new Error(`产物包为空：${pkgPath}`);
    }
  }
  return { args, pkgPath, packageBase64 };
}

function sha256File(p) {
  const h = crypto.createHash("sha256");
  const fd = fs.openSync(p, "r");
  try {
    const buf = Buffer.alloc(1 << 20);
    let n;
    while ((n = fs.readSync(fd, buf, 0, buf.length, null)) > 0) {
      h.update(buf.subarray(0, n));
    }
  } finally {
    fs.closeSync(fd);
  }
  return h.digest("hex");
}

/* ---------------- 转发：服务端 /agent/mcp 与 REST ---------------- */

async function callServerMCP(cfg, name, args) {
  const rpcBody = {
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name, arguments: args },
  };
  let resp;
  try {
    resp = await httpRequest("POST", `${agentBase(cfg.serverUrl)}/mcp`, {
      token: cfg.token,
      body: rpcBody,
      serverUrl: cfg.serverUrl,
    });
  } catch (err) {
    return toolError("ND_E_INTERNAL", err && err.message ? err.message : String(err));
  }
  if (!resp.ok) {
    const e = parseHttpError(resp.status, resp.text);
    let extra = "";
    if (resp.status === 401) extra = "。请检查部署令牌是否有效或已过期，必要时重新运行 nebula login --server URL --token ndt_...";
    else if (resp.status === 403) extra = "。请检查令牌权限档（需要 deployer）与作用域（apps）配置";
    return toolError(e.code, e.error + extra, e.details, resp.status);
  }
  let parsed;
  try {
    parsed = JSON.parse(resp.text);
  } catch {
    return toolError("ND_E_INTERNAL", `服务器返回的响应不是合法 JSON（HTTP ${resp.status}）`, undefined, resp.status);
  }
  if (parsed && parsed.error) {
    return toolError("ND_E_INTERNAL", `服务器返回 MCP 错误：${parsed.error.message || stringifyDetails(parsed.error)}`, parsed.error);
  }
  const result = parsed && parsed.result;
  if (!result || typeof result !== "object" || Array.isArray(result)) {
    return toolError("ND_E_INTERNAL", "服务器响应缺少 result 字段");
  }
  if (!Array.isArray(result.content)) result.content = [];
  return { ...result, isError: result.isError === true };
}

async function callAgentRest(cfg, method, p, body) {
  let resp;
  try {
    resp = await httpRequest(method, `${agentBase(cfg.serverUrl)}${p}`, {
      token: cfg.token,
      body: method === "GET" || method === "HEAD" ? undefined : body === undefined ? {} : body,
      serverUrl: cfg.serverUrl,
    });
  } catch (err) {
    return toolError("ND_E_INTERNAL", err && err.message ? err.message : String(err));
  }
  if (!resp.ok) {
    const e = parseHttpError(resp.status, resp.text);
    let extra = "";
    if (resp.status === 401) extra = "。请检查部署令牌是否有效或已过期，必要时重新运行 nebula login --server URL --token ndt_...";
    else if (resp.status === 403) extra = "。请检查令牌权限档与作用域（apps/actions）配置";
    return toolError(e.code, e.error + extra, e.details, resp.status);
  }
  let data;
  try {
    data = resp.text ? JSON.parse(resp.text) : {};
  } catch {
    return toolError("ND_E_INTERNAL", "服务器返回的响应不是合法 JSON", undefined, resp.status);
  }
  return toolSuccess(data);
}

async function callConsoleRest(cfg, method, p, body, opts = {}) {
  if (!cfg.adminToken) {
    return toolError(
      "ND_E_UNAUTHORIZED",
      "该工具调用 Console 管理接口，需要主机管理员 API 令牌：请设置 NEBULA_DEPLOY_ADMIN_TOKEN（在 NEBULA Console → API 令牌 创建）后重启 MCP 服务器",
      { hint: "或在 Console 面板中完成该操作；部署/查询类工具不需要管理员令牌" },
    );
  }
  let resp;
  try {
    resp = await httpRequest(method, `${consoleBase(cfg.serverUrl)}${p}`, {
      token: cfg.adminToken,
      admin: true,
      body: method === "GET" || method === "HEAD" ? undefined : body === undefined ? {} : body,
      serverUrl: cfg.serverUrl,
      timeoutMs: opts.timeoutMs,
    });
  } catch (err) {
    return toolError("ND_E_INTERNAL", err && err.message ? err.message : String(err));
  }
  if (!resp.ok) {
    const e = parseHttpError(resp.status, resp.text);
    if ((resp.status === 401 || resp.status === 403) && !e.details) {
      e.details = { hint: "需要主机管理员 API 令牌 NEBULA_DEPLOY_ADMIN_TOKEN（Console → API 令牌 创建）" };
    }
    return toolError(e.code, e.error, e.details, resp.status);
  }
  let data;
  try {
    data = resp.text ? JSON.parse(resp.text) : {};
  } catch {
    return toolError("ND_E_INTERNAL", "服务器返回的响应不是合法 JSON", undefined, resp.status);
  }
  return toolSuccess(data);
}

/* ---------------- deploy（小包 / 大包分段上传） ---------------- */

async function putChunkWithRetry(cfg, uploadId, index, buf, chunkSha) {
  let lastErr = null;
  for (let attempt = 1; attempt <= 4; attempt++) {
    let resp;
    try {
      resp = await httpRequest("PUT", `${agentBase(cfg.serverUrl)}/uploads/${encodeURIComponent(uploadId)}/chunks/${index}`, {
        token: cfg.token,
        rawBody: buf,
        headers: { "Content-Type": "application/octet-stream", "X-Chunk-Sha256": chunkSha },
        serverUrl: cfg.serverUrl,
      });
    } catch (err) {
      lastErr = toolError("ND_E_INTERNAL", `上传分块 ${index} 失败：${err && err.message ? err.message : err}`);
      if (attempt < 4) {
        await new Promise((r) => setTimeout(r, attempt * 500));
        continue;
      }
      return lastErr;
    }
    if (resp.ok) return null;
    const e = parseHttpError(resp.status, resp.text);
    lastErr = toolError(e.code, e.error, e.details, resp.status);
    if ((resp.status >= 500 || resp.status === 429) && attempt < 4) {
      await new Promise((r) => setTimeout(r, attempt * 500));
      continue;
    }
    return lastErr;
  }
  return lastErr;
}

async function deployChunked(cfg, appId, bundle, pkgPath, force, snapshot) {
  const sha = sha256File(pkgPath);
  const size = fs.statSync(pkgPath).size;
  const initBody = {
    appId,
    fileName: path.basename(pkgPath),
    size,
    sha256: sha,
    chunkSize: chunkSizeBytes(),
    bundleId: (() => {
      try {
        return JSON.parse(bundle).bundleId || "";
      } catch {
        return "";
      }
    })(),
    forceUpload: false,
  };
  let initResp;
  try {
    initResp = await httpRequest("POST", `${agentBase(cfg.serverUrl)}/uploads/init`, {
      token: cfg.token,
      body: initBody,
      serverUrl: cfg.serverUrl,
    });
  } catch (err) {
    return { error: toolError("ND_E_INTERNAL", `分段上传初始化失败：${err && err.message ? err.message : err}`) };
  }
  if (!initResp.ok) {
    const e = parseHttpError(initResp.status, initResp.text);
    // Old server without upload API: caller falls back to base64 /mcp.
    if (initResp.status === 404 || initResp.status === 405 || e.code === "ND_E_NOT_FOUND") {
      return { unsupported: true };
    }
    return { error: toolError(e.code, e.error, e.details, initResp.status) };
  }
  let init;
  try {
    init = JSON.parse(initResp.text);
  } catch {
    return { unsupported: true };
  }
  if (init.alreadyExists) {
    return deployByArtifact(cfg, appId, init.artifactId || sha, force, snapshot);
  }
  const uploadId = init.uploadId;
  const chunkSize = Number(init.chunkSize) > 0 ? Number(init.chunkSize) : chunkSizeBytes();
  const total = Number(init.totalChunks) || 0;
  if (!uploadId || total <= 0) return { unsupported: true };
  const received = new Set();
  if (Number(init.receivedChunks) > 0) {
    try {
      const st = await httpRequest("GET", `${agentBase(cfg.serverUrl)}/uploads/${encodeURIComponent(uploadId)}`, {
        token: cfg.token,
        serverUrl: cfg.serverUrl,
      });
      if (st.ok) {
        const stDoc = JSON.parse(st.text);
        for (const c of stDoc.received || []) received.add(Number(c.index));
      }
    } catch {
      /* fall through: upload all chunks (idempotent) */
    }
  }
  const fd = fs.openSync(pkgPath, "r");
  try {
    const buf = Buffer.alloc(chunkSize);
    for (let idx = 0; idx < total; idx++) {
      if (received.has(idx)) continue;
      const n = fs.readSync(fd, buf, 0, chunkSize, idx * chunkSize);
      const chunk = buf.subarray(0, n);
      const chunkSha = crypto.createHash("sha256").update(chunk).digest("hex");
      const errRes = await putChunkWithRetry(cfg, uploadId, idx, chunk, chunkSha);
      if (errRes) return { error: errRes };
    }
  } finally {
    fs.closeSync(fd);
  }
  const compResp = await httpRequest("POST", `${agentBase(cfg.serverUrl)}/uploads/${encodeURIComponent(uploadId)}/complete`, {
    token: cfg.token,
    body: {},
    serverUrl: cfg.serverUrl,
  });
  if (!compResp.ok) {
    const e = parseHttpError(compResp.status, compResp.text);
    return { error: toolError(e.code, e.error, e.details, compResp.status) };
  }
  let comp = {};
  try {
    comp = JSON.parse(compResp.text);
  } catch {
    comp = {};
  }
  return deployByArtifact(cfg, appId, comp.artifactId || sha, force, snapshot);
}

async function deployByArtifact(cfg, appId, artifactId, force, snapshot) {
  const resp = await httpRequest("POST", `${agentBase(cfg.serverUrl)}/apps/${encodeURIComponent(appId)}/deploy`, {
    token: cfg.token,
    body: { artifactId, force: !!force, snapshot: !!snapshot },
    serverUrl: cfg.serverUrl,
    timeoutMs: requestTimeoutMs(),
  });
  if (!resp.ok) {
    const e = parseHttpError(resp.status, resp.text);
    return { error: toolError(e.code, e.error, e.details, resp.status) };
  }
  let data;
  try {
    data = JSON.parse(resp.text);
  } catch {
    return { error: toolError("ND_E_INTERNAL", "服务器返回的响应不是合法 JSON") };
  }
  return { result: toolSuccess(data) };
}

async function callDeploy(cfg, inputArgs) {
  let prepared;
  try {
    prepared = prepareDeployArgs(inputArgs);
  } catch (err) {
    return toolError("ND_E_VALIDATION", err && err.message ? err.message : String(err));
  }
  const args = prepared.args;
  const appId = args.appId;
  if (!appId) {
    return toolError("ND_E_VALIDATION", "deploy 缺少 appId（可设置 ~/.nebula/deploy.json 的 defaultAppId）");
  }
  const force = !!args.force;
  const snapshot = !!args.snapshot;
  // Large local package -> chunked upload (resume/retry) then deploy by artifactId.
  if (prepared.pkgPath && !prepared.packageBase64) {
    const size = fs.statSync(prepared.pkgPath).size;
    if (size > chunkThresholdBytes()) {
      const out = await deployChunked(cfg, appId, args.bundle, prepared.pkgPath, force, snapshot);
      if (out.error) return out.error;
      if (out.result) return out.result;
      // unsupported -> fall back to base64 /mcp
    }
  }
  if (!prepared.packageBase64) {
    const buf = fs.readFileSync(prepared.pkgPath);
    if (!buf || buf.length === 0) {
      return toolError("ND_E_VALIDATION", `产物包为空：${prepared.pkgPath}`);
    }
    args.packageBase64 = buf.toString("base64");
  } else {
    args.packageBase64 = prepared.packageBase64;
  }
  return callServerMCP(cfg, "deploy", args);
}

/* ---------------- 工具路由 ---------------- */

async function callTool(name, rawArgs) {
  const known = TOOLS.some((t) => t.name === name);
  if (!known) {
    return toolError("ND_E_NOT_FOUND", `未知工具：${name}（请通过 tools/list 查看可用工具）`);
  }
  let cfg;
  try {
    cfg = requireConnection();
  } catch (err) {
    return toolError("ND_E_LOCAL_NOT_CONFIGURED", err && err.message ? err.message : String(err), {
      configPath: configPath(),
    });
  }
  let args = rawArgs && typeof rawArgs === "object" && !Array.isArray(rawArgs) ? { ...rawArgs } : {};
  if (cfg.defaultAppId && APP_ID_TOOLS.has(name)) {
    if (typeof args.appId !== "string" || args.appId.trim() === "") {
      args.appId = cfg.defaultAppId;
    }
  }
  // Fallback: read .nebula/project.json in workDir / cwd for appId when not passed.
  if (APP_ID_TOOLS.has(name) && (typeof args.appId !== "string" || args.appId.trim() === "")) {
    const discovered = discoverProjectAppId(args.workDir);
    if (discovered) args.appId = discovered;
  }
  const appId = () => encodeURIComponent(String(args.appId || ""));
  const needApp = () => {
    if (!args.appId) {
      return toolError("ND_E_VALIDATION", `${name} 需要 appId（可设置 defaultAppId 或先 nebula deploy）`);
    }
    return null;
  };

  try {
    if (name === "deploy") return await callDeploy(cfg, args);
    if (name === "list_apps") {
      return await callAgentRest(cfg, "GET", "/apps");
    }
    if (name === "app_status" || name === "status") {
      const e = needApp();
      if (e) return e;
      return await callAgentRest(cfg, "GET", `/apps/${appId()}/status`);
    }
    if (name === "app_logs" || name === "logs") {
      const e = needApp();
      if (e) return e;
      const q = [];
      if (args.lines) q.push(`lines=${encodeURIComponent(args.lines)}`);
      if (args.version) q.push(`version=${encodeURIComponent(args.version)}`);
      const qs = q.length ? `?${q.join("&")}` : "";
      return await callAgentRest(cfg, "GET", `/apps/${appId()}/logs${qs}`);
    }
    if (SERVER_MCP_TOOLS.has(name)) {
      const sendArgs = { ...args };
      if (APP_ID_TOOLS.has(name) && !sendArgs.appId) {
        const e = needApp();
        if (e) return e;
      }
      return await callServerMCP(cfg, name, sendArgs);
    }

    switch (name) {
      case "versions": {
        const e = needApp();
        if (e) return e;
        const res = await callAgentRest(cfg, "GET", `/apps/${appId()}/versions`);
        // Fallback for older servers without the versions endpoint: derive from status.
        if (res && res.isError) {
          try {
            const errDoc = JSON.parse(res.content?.[0]?.text || "{}");
            if (errDoc.code === "ND_E_NOT_FOUND") {
              const st = await callAgentRest(cfg, "GET", `/apps/${appId()}/status`);
              if (st && !st.isError) {
                const doc = JSON.parse(st.content[0].text);
                const app = doc.app || {};
                const items = [{ version: app.currentVersion, current: true, previous: false, rollbackable: Number(app.previousVersion) > 0, status: app.status }];
                if (Number(app.previousVersion) > 0) {
                  items.push({ version: app.previousVersion, current: false, previous: true, rollbackable: true, status: "active" });
                }
                return toolSuccess({ ok: true, appId: args.appId, items, total: items.length, currentVersion: app.currentVersion, previousVersion: app.previousVersion, compatFallback: true });
              }
            }
          } catch {
            /* return original error below */
          }
        }
        return res;
      }
      case "preheat": {
        const e = needApp();
        if (e) return e;
        const body = {};
        if (args.version) body.version = Number(args.version);
        if (args.ttlSec) body.ttlSec = Number(args.ttlSec);
        return await callAgentRest(cfg, "POST", `/apps/${appId()}/preheat`, body);
      }
      case "list_previews": {
        const e = needApp();
        if (e) return e;
        const q = args.status ? `?status=${encodeURIComponent(args.status)}` : "";
        return await callAgentRest(cfg, "GET", `/apps/${appId()}/previews${q}`);
      }
      case "stop_preview": {
        const e = needApp();
        if (e) return e;
        if (!args.previewId) return toolError("ND_E_VALIDATION", "stop_preview 需要 previewId");
        return await callAgentRest(cfg, "POST", `/apps/${appId()}/previews/${encodeURIComponent(args.previewId)}/stop`, {});
      }
      case "snapshots": {
        const e = needApp();
        if (e) return e;
        return await callAgentRest(cfg, "GET", `/apps/${appId()}/snapshots`);
      }
      case "migrations": {
        const e = needApp();
        if (e) return e;
        const q = args.includePlan ? "?includePlan=1" : "";
        return await callAgentRest(cfg, "GET", `/apps/${appId()}/migrations${q}`);
      }
      case "migration_dry_run": {
        const e = needApp();
        if (e) return e;
        const body = {};
        if (args.version) body.version = Number(args.version);
        return await callAgentRest(cfg, "POST", `/apps/${appId()}/migrations/dry-run`, body);
      }
      case "usage": {
        const e = needApp();
        if (e) return e;
        return await callAgentRest(cfg, "GET", `/apps/${appId()}/usage`);
      }
      case "quota_get": {
        const e = needApp();
        if (e) return e;
        return await callAgentRest(cfg, "GET", `/apps/${appId()}/quota`);
      }
      case "quota_set": {
        const e = needApp();
        if (e) return e;
        const body = {};
        if (args.diskMb !== undefined) body.diskMb = Number(args.diskMb);
        if (args.memoryMb !== undefined) body.memoryMb = Number(args.memoryMb);
        if (args.cpu !== undefined) body.cpu = Number(args.cpu);
        return await callConsoleRest(cfg, "PUT", `/apps/${appId()}/quota`, body);
      }
      case "token_list":
        return await callConsoleRest(cfg, "GET", "/tokens");
      case "token_create": {
        const body = { name: args.name, tier: args.tier || "deployer", apps: args.apps || ["*"] };
        if (args.actions && args.actions.length) body.actions = args.actions;
        if (args.expiresInDays !== undefined) body.expiresInDays = Number(args.expiresInDays);
        if (args.noExpiry) body.noExpiry = true;
        return await callConsoleRest(cfg, "POST", "/tokens", body);
      }
      case "token_rotate": {
        if (!args.id) return toolError("ND_E_VALIDATION", "token_rotate 需要 id");
        const body = {};
        for (const k of ["name", "tier", "apps", "actions", "expiresInDays", "graceSeconds", "revokeOld"]) {
          if (args[k] !== undefined) body[k] = args[k];
        }
        return await callConsoleRest(cfg, "POST", `/tokens/${encodeURIComponent(args.id)}/rotate`, body);
      }
      case "token_revoke": {
        if (!args.id) return toolError("ND_E_VALIDATION", "token_revoke 需要 id");
        return await callConsoleRest(cfg, "DELETE", `/tokens/${encodeURIComponent(args.id)}`);
      }
      case "webhook_list":
        return await callConsoleRest(cfg, "GET", "/webhooks");
      case "webhook_create": {
        const body = {
          name: args.name,
          url: args.url,
          events: args.events && args.events.length ? args.events : ["*"],
        };
        for (const k of ["secret", "enabled", "allowPrivate", "maxAttempts", "timeoutMs", "retryBaseMs"]) {
          if (args[k] !== undefined) body[k] = args[k];
        }
        return await callConsoleRest(cfg, "POST", "/webhooks", body);
      }
      case "webhook_update": {
        if (!args.id) return toolError("ND_E_VALIDATION", "webhook_update 需要 id");
        const body = {};
        for (const k of ["name", "url", "events", "secret", "rotateSecret", "enabled", "allowPrivate", "maxAttempts", "timeoutMs", "retryBaseMs"]) {
          if (args[k] !== undefined) body[k] = args[k];
        }
        return await callConsoleRest(cfg, "PATCH", `/webhooks/${encodeURIComponent(args.id)}`, body);
      }
      case "webhook_delete": {
        if (!args.id) return toolError("ND_E_VALIDATION", "webhook_delete 需要 id");
        return await callConsoleRest(cfg, "DELETE", `/webhooks/${encodeURIComponent(args.id)}`);
      }
      case "webhook_test": {
        if (!args.id) return toolError("ND_E_VALIDATION", "webhook_test 需要 id");
        return await callConsoleRest(cfg, "POST", `/webhooks/${encodeURIComponent(args.id)}/test`, {});
      }
      case "webhook_deliveries": {
        const q = [];
        if (args.limit) q.push(`limit=${encodeURIComponent(args.limit)}`);
        const qs = q.length ? `?${q.join("&")}` : "";
        const p = args.id ? `/webhooks/${encodeURIComponent(args.id)}/deliveries${qs}` : `/webhooks/deliveries${qs}`;
        return await callConsoleRest(cfg, "GET", p);
      }
      case "project_list":
        return await callConsoleRest(cfg, "GET", "/projects");
      case "project_create": {
        if (!args.name) return toolError("ND_E_VALIDATION", "project_create 需要 name");
        return await callConsoleRest(cfg, "POST", "/projects", { name: args.name, description: args.description || "" });
      }
      case "project_status": {
        if (!args.projectId) return toolError("ND_E_VALIDATION", "project_status 需要 projectId");
        return await callConsoleRest(cfg, "GET", `/projects/${encodeURIComponent(args.projectId)}/status`);
      }
      case "batch_deploy": {
        if (!args.projectId) return toolError("ND_E_VALIDATION", "batch_deploy 需要 projectId");
        if (!Array.isArray(args.items) || args.items.length === 0) {
          return toolError("ND_E_VALIDATION", "batch_deploy 需要非空 items 数组（每项至少 appId）");
        }
        const items = [];
        for (const raw of args.items) {
          const it = { appId: raw.appId, force: !!raw.force, snapshot: !!raw.snapshot };
          let bundle = typeof raw.bundle === "string" ? raw.bundle : "";
          if (!bundle) {
            let bp = typeof raw.bundlePath === "string" && raw.bundlePath ? raw.bundlePath : "";
            if (!bp && raw.dir) bp = path.join(raw.dir, ".nebula", "build", "bundle.json");
            if (bp && isRegularFile(bp)) bundle = fs.readFileSync(bp, "utf8");
          }
          if (!bundle) {
            return toolError("ND_E_VALIDATION", `batch_deploy 项 ${raw.appId} 缺少 bundle（bundle 文本或 bundlePath/dir）`);
          }
          let pkgB64 = typeof raw.packageBase64 === "string" ? raw.packageBase64.trim() : "";
          if (!pkgB64) {
            let pp = typeof raw.packagePath === "string" && raw.packagePath ? raw.packagePath : "";
            if (!pp && raw.dir) pp = newestNdpackInRoot(raw.dir);
            if (!pp || !isRegularFile(pp)) {
              return toolError("ND_E_VALIDATION", `batch_deploy 项 ${raw.appId} 缺少产物包（packagePath 或 dir 下的 .nebula/dist/*.ndpack）`);
            }
            pkgB64 = fs.readFileSync(pp).toString("base64");
          }
          it.bundle = bundle;
          it.packageBase64 = pkgB64;
          items.push(it);
        }
        return await callConsoleRest(cfg, "POST", `/projects/${encodeURIComponent(args.projectId)}/deploy`, { items }, { timeoutMs: Math.max(requestTimeoutMs(), 300000) });
      }
      case "batch_rollback": {
        if (!args.projectId) return toolError("ND_E_VALIDATION", "batch_rollback 需要 projectId");
        const body = {};
        if (args.toVersion !== undefined) body.toVersion = Number(args.toVersion);
        if (Array.isArray(args.appIds)) body.appIds = args.appIds;
        if (args.reason) body.reason = args.reason;
        return await callConsoleRest(cfg, "POST", `/projects/${encodeURIComponent(args.projectId)}/rollback`, body);
      }
      case "db_external_register": {
        const body = { name: args.name, engine: args.engine, url: args.url, test: !!args.test };
        if (args.appId) body.appId = args.appId;
        return await callConsoleRest(cfg, "POST", "/databases/external", body);
      }
      case "maintenance_run":
        return await callConsoleRest(cfg, "POST", "/maintenance/run", { force: true });
      default:
        return toolError("ND_E_NOT_FOUND", `未知工具：${name}`);
    }
  } catch (err) {
    logStderr(`工具 ${name} 异常：${err && err.stack ? err.stack : err}`);
    return toolError("ND_E_INTERNAL", `工具执行异常：${err && err.message ? err.message : err}`);
  }
}

function removeAppIdArg(args) {
  // helper retained for clarity; args unused by REST path builders
  void args;
}

/* ---------------- JSON-RPC 2.0 ---------------- */

function rpcError(id, code, message) {
  return { jsonrpc: "2.0", id: id === undefined ? null : id, error: { code, message } };
}

function writeResponse(obj) {
  if (obj === null || obj === undefined) return;
  process.stdout.write(`${JSON.stringify(obj)}\n`);
}

async function handleParsedMessage(msg) {
  if (!msg || typeof msg !== "object" || Array.isArray(msg)) {
    return rpcError(null, -32600, "Invalid Request");
  }
  const hasId = Object.prototype.hasOwnProperty.call(msg, "id") && msg.id !== undefined;
  const id = hasId ? msg.id : null;
  const method = msg.method;
  if (msg.jsonrpc !== "2.0" || typeof method !== "string" || method === "") {
    return rpcError(id, -32600, "Invalid Request");
  }
  // 通知：无响应（notifications/initialized 明确忽略）。
  if (method === "notifications/initialized" || method.startsWith("notifications/")) {
    return null;
  }
  switch (method) {
    case "initialize":
      return {
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: PROTOCOL_VERSION,
          capabilities: { tools: {} },
          serverInfo: { name: SERVER_NAME, version: SERVER_VERSION },
        },
      };
    case "ping":
      return { jsonrpc: "2.0", id, result: {} };
    case "tools/list":
      return { jsonrpc: "2.0", id, result: { tools: TOOLS } };
    case "tools/call": {
      const params = msg.params;
      if (!params || typeof params !== "object" || Array.isArray(params) || typeof params.name !== "string" || params.name.trim() === "") {
        return rpcError(id, -32602, "Invalid params: 缺少 tool name");
      }
      const result = await callTool(params.name, params.arguments);
      return { jsonrpc: "2.0", id, result };
    }
    default:
      return rpcError(id, -32601, `Method not found: ${method}`);
  }
}

/* ---------------- --check ---------------- */

async function runCheck() {
  const cfg = loadConfig();
  if (!cfg.serverUrl || !cfg.token) {
    let msg = "配置未加载：未找到可用的 serverUrl / token\n";
    msg += `  配置路径：${cfg.configPath}\n`;
    msg += "  环境变量：NEBULA_DEPLOY_SERVER、NEBULA_DEPLOY_TOKEN（可选 NEBULA_DEPLOY_CONFIG、NEBULA_DEPLOY_ADMIN_TOKEN）\n";
    msg += "  请运行：nebula login --server URL --token ndt_...\n";
    if (cfg.error) msg += `  原因：${cfg.error}\n`;
    process.stdout.write(msg);
    return 1;
  }
  const sourceLabel =
    cfg.source === "env"
      ? "环境变量"
      : cfg.source === "env+config"
        ? `配置文件 ${cfg.configPath} + 环境变量`
        : `配置文件 ${cfg.configPath}`;
  process.stdout.write(
    `配置已加载（${sourceLabel}）：serverUrl=${cfg.serverUrl}，token=${maskToken(cfg.token)}，adminToken=${cfg.adminToken ? "已配置" : "未配置（Console 管理工具不可用）"}\n`,
  );
  let resp;
  try {
    resp = await httpRequest("GET", `${agentBase(cfg.serverUrl)}/me`, {
      token: cfg.token,
      serverUrl: cfg.serverUrl,
    });
  } catch (err) {
    process.stdout.write(`连接失败：${err && err.message ? err.message : err}\n`);
    return 1;
  }
  if (!resp.ok) {
    process.stdout.write(`连接失败：${formatHttpError(resp.status, resp.text)}\n`);
    return 1;
  }
  let data = null;
  try {
    data = JSON.parse(resp.text);
  } catch {
    process.stdout.write("连接失败：服务器返回的响应不是合法 JSON\n");
    return 1;
  }
  const user = data && data.user ? data.user : "unknown";
  const tokenInfo = data && data.token && typeof data.token === "object" ? data.token : {};
  const serverInfo = data && data.server && typeof data.server === "object" ? data.server : {};
  let line = `连接成功：服务器 ${cfg.serverUrl}`;
  if (serverInfo.serverId) line += `（serverId=${serverInfo.serverId}`;
  if (serverInfo.runtimeMode) line += `，runtimeMode=${serverInfo.runtimeMode}`;
  if (serverInfo.serverId || serverInfo.runtimeMode) line += "）";
  line += `，用户=${user}`;
  if (tokenInfo.name) line += `，令牌=${tokenInfo.name}`;
  if (tokenInfo.tier) line += `（tier=${tokenInfo.tier}）`;
  if (tokenInfo.expiresAt) line += `，过期时间=${tokenInfo.expiresAt}`;
  process.stdout.write(`${line}\n`);
  return 0;
}

/* ---------------- stdio 主循环 ---------------- */

function startServer() {
  let buffer = "";
  let chain = Promise.resolve();

  const processLine = async (line) => {
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      writeResponse(rpcError(null, -32700, "Parse error"));
      return;
    }
    try {
      const resp = await handleParsedMessage(msg);
      writeResponse(resp);
    } catch (err) {
      logStderr(`处理请求失败：${err && err.stack ? err.stack : err}`);
      const id =
        msg && typeof msg === "object" && Object.prototype.hasOwnProperty.call(msg, "id")
          ? msg.id
          : null;
      writeResponse(rpcError(id, -32603, `Internal error: ${err && err.message ? err.message : err}`));
    }
  };

  const enqueue = (line) => {
    chain = chain
      .then(() => processLine(line))
      .catch((err) => logStderr(`未捕获错误：${err && err.stack ? err.stack : err}`));
  };

  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk) => {
    buffer += chunk;
    let idx = buffer.indexOf("\n");
    while (idx >= 0) {
      const line = buffer.slice(0, idx).replace(/\r$/, "");
      buffer = buffer.slice(idx + 1);
      if (line.trim() !== "") enqueue(line);
      idx = buffer.indexOf("\n");
    }
  });
  process.stdin.on("end", () => {
    const tail = buffer.replace(/\r$/, "");
    buffer = "";
    if (tail.trim() !== "") enqueue(tail);
    chain.finally(() => {
      process.exitCode = 0;
    });
  });
  process.stdin.on("error", (err) => {
    logStderr(`读取 stdin 失败：${err && err.message ? err.message : err}`);
  });
  process.stdout.on("error", (err) => {
    if (err && err.code === "EPIPE") process.exit(0);
    logStderr(`写入 stdout 失败：${err && err.message ? err.message : err}`);
  });
}

/* ---------------- 入口 ---------------- */

const cliArgs = process.argv.slice(2);
if (cliArgs.includes("--check")) {
  runCheck()
    .then((code) => process.exit(code))
    .catch((err) => {
      logStderr(err && err.stack ? err.stack : String(err));
      process.exit(1);
    });
} else if (cliArgs.includes("--tools")) {
  process.stdout.write(JSON.stringify({ ok: true, total: TOOLS.length, tools: TOOLS.map((t) => ({ name: t.name, description: t.description })) }, null, 2) + "\n");
  process.exit(0);
} else if (cliArgs.includes("--version")) {
  process.stdout.write(`${SERVER_NAME} ${SERVER_VERSION} (MCP ${PROTOCOL_VERSION})\n`);
  process.exit(0);
} else {
  startServer();
}
