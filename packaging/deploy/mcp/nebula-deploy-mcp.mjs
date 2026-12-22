#!/usr/bin/env node
// NEBULA Deploy — 本地 stdio MCP 服务器（薄封装）
//
// 协议：MCP 2024-11-05，stdin/stdout 换行分隔 JSON-RPC 2.0（每行一条 JSON），
// 诊断日志只写 stderr。零第三方依赖，需要 Node.js >= 18。
//
// 配置（优先级：环境变量 > 配置文件）：
//   ~/.nebula/deploy.json = {"version":1,"serverUrl":"https://...","token":"ndt_...","defaultAppId":"opt"}
//   环境变量：NEBULA_DEPLOY_SERVER、NEBULA_DEPLOY_TOKEN、NEBULA_DEPLOY_CONFIG
//   超时：NEBULA_DEPLOY_MCP_TIMEOUT_MS（默认 180000 毫秒）
//
// 用法：
//   node nebula-deploy-mcp.mjs            启动 stdio MCP 服务器
//   node nebula-deploy-mcp.mjs --check    检查本地配置并请求 GET <agentBase>/me（成功退出 0，失败退出 1）

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";

const PROTOCOL_VERSION = "2024-11-05";
const SERVER_NAME = "nebula-deploy";
const SERVER_VERSION = "1.0.0";
const DEFAULT_TIMEOUT_MS = 180000;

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
    if (cfg.serverUrl && cfg.token) {
      cfg.fileLoaded = true;
      cfg.source = "config";
    }
  }
  const envServer = String(process.env.NEBULA_DEPLOY_SERVER || "").trim();
  const envToken = String(process.env.NEBULA_DEPLOY_TOKEN || "").trim();
  if (envServer) {
    cfg.serverUrl = envServer;
    cfg.source = "env";
  }
  if (envToken) {
    cfg.token = envToken;
    cfg.source = "env";
  }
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

/* ---------------- HTTP ---------------- */

function requestTimeoutMs() {
  const n = Number.parseInt(String(process.env.NEBULA_DEPLOY_MCP_TIMEOUT_MS || ""), 10);
  return Number.isFinite(n) && n > 0 ? n : DEFAULT_TIMEOUT_MS;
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
    const headers = { Accept: "application/json" };
    if (opts.token) headers.Authorization = `Bearer ${opts.token}`;
    let body;
    if (opts.body !== undefined) {
      headers["Content-Type"] = "application/json";
      body = JSON.stringify(opts.body);
    }
    const resp = await fetch(url, { method, headers, body, signal: controller.signal });
    const text = await resp.text();
    return { ok: resp.ok, status: resp.status, text };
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

function formatHttpError(status, bodyText) {
  const hint = STATUS_HINTS[status] ? ` ${STATUS_HINTS[status]}` : "";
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
      const codePart = rpcErr.code !== undefined ? ` [code ${rpcErr.code}]` : "";
      return `服务器返回错误（HTTP ${status}${hint}）${codePart}：${rpcErr.message || stringifyDetails(rpcErr)}`;
    }
    const code = parsed.code !== undefined && parsed.code !== null ? String(parsed.code) : "";
    const message = parsed.error || parsed.message || "";
    let out = `服务器返回错误（HTTP ${status}${hint}）`;
    if (code) out += ` [${code}]`;
    if (message) out += `：${message}`;
    if (parsed.details !== undefined && parsed.details !== null && parsed.details !== "") {
      out += `；详情：${stringifyDetails(parsed.details)}`;
    }
    return out;
  }
  const snippet = text.slice(0, 500);
  return `服务器返回错误（HTTP ${status}${hint}）${snippet ? `：${snippet}` : "（无响应内容）"}`;
}

/* ---------------- 工具定义（18 个） ---------------- */

const strProp = (description) => ({ type: "string", description });
const intProp = (description) => ({ type: "integer", description });
const boolProp = (description) => ({ type: "boolean", description });

function objSchema(properties, required) {
  const schema = { type: "object", properties };
  if (required && required.length > 0) schema.required = required;
  return schema;
}

const TOOLS = [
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
      "发布一个本地产物包（.ndpack + bundle.json）。本地 MCP 会读取本地 bundle.json 与 .ndpack 并以 packageBase64 上传；" +
      "若未提供 bundle/packageBase64/packagePath，则自动读取 workDir（或当前目录）下的 .nebula/build/bundle.json 与 .nebula/dist/ 中最新的 .ndpack。" +
      "建议先在本机运行 nebula pack 完成构建与本地验证；服务器负责校验、快照、迁移、蓝绿切换、健康检查与失败自动回滚。",
    inputSchema: objSchema(
      {
        appId: strProp("应用 ID（app_...）；未提供时使用 ~/.nebula/deploy.json 的 defaultAppId"),
        bundle: strProp("bundle.json 文本（可选；未提供时读取 bundlePath 或 .nebula/build/bundle.json）"),
        bundlePath: strProp("bundle.json 的本地路径（相对 workDir 或当前目录；仅本地 MCP 使用）"),
        packageBase64: strProp("tar.gz/ndpack 产物包的 base64（与 packagePath 二选一）"),
        packagePath: strProp(
          "本地 .ndpack 产物包路径（相对 workDir 或当前目录；仅本地 MCP 使用，不会发送给服务器）；" +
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
    description: "把应用回滚到已有版本（默认上一版本），只切换代码不恢复数据；自动执行。",
    inputSchema: objSchema(
      {
        appId: strProp("应用 ID"),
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
        appId: strProp("应用 ID"),
        toVersion: intProp("目标版本号（默认快照对应的发布前版本）"),
        snapshotId: strProp("快照 ID（默认最近一次发布前快照）"),
        reason: strProp("原因"),
      },
      ["appId"],
    ),
  },
  {
    name: "app_status",
    description: "查看应用状态、当前版本、健康检查历史、数据库与域名摘要、待确认项。",
    inputSchema: objSchema({ appId: strProp("应用 ID") }, ["appId"]),
  },
  {
    name: "app_logs",
    description: "查看应用运行日志尾部（已脱敏）。",
    inputSchema: objSchema(
      {
        appId: strProp("应用 ID"),
        lines: intProp("行数（默认 200，最大 2000）"),
        version: strProp("版本号如 v2（可选）"),
      },
      ["appId"],
    ),
  },
  {
    name: "confirm_status",
    description: "查询待确认请求的状态与结果（pending/executed/rejected/expired/failed）。",
    inputSchema: objSchema({ id: strProp("确认请求 ID（cfm_...）") }, ["id"]),
  },
  {
    name: "bind_domain",
    description: "为应用绑定域名并自动申请 HTTPS。需要小白确认（返回待确认信息与确认链接）。",
    inputSchema: objSchema(
      {
        appId: strProp("应用 ID"),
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
        appId: strProp("应用 ID"),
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
        appId: strProp("应用 ID"),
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
        appId: strProp("应用 ID"),
        deleteData: boolProp("同时删除应用数据目录（默认 false）"),
      },
      ["appId"],
    ),
  },
  {
    name: "list_deployments",
    description: "列出应用的发布/回滚/恢复历史。",
    inputSchema: objSchema({ appId: strProp("应用 ID") }, ["appId"]),
  },
];

const APP_ID_TOOLS = new Set([
  "deploy",
  "rollback",
  "recover",
  "app_status",
  "app_logs",
  "bind_domain",
  "check_domain",
  "unbind_domain",
  "delete_app",
  "list_deployments",
]);

/* ---------------- deploy 本地文件处理 ---------------- */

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

  // bundle：显式文本 > bundlePath > .nebula/build/bundle.json
  let bundle = "";
  if (typeof args.bundle === "string") {
    bundle = args.bundle;
  } else if (args.bundle && typeof args.bundle === "object") {
    bundle = JSON.stringify(args.bundle);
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
  let packageBase64 = typeof args.packageBase64 === "string" ? args.packageBase64.trim() : "";
  if (!packageBase64) {
    let pkgPath = "";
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
    const buf = fs.readFileSync(pkgPath);
    if (!buf || buf.length === 0) {
      throw new Error(`产物包为空：${pkgPath}`);
    }
    packageBase64 = buf.toString("base64");
  }
  args.packageBase64 = packageBase64;
  return args;
}

/* ---------------- MCP 调用 ---------------- */

function toolError(text) {
  return { content: [{ type: "text", text: String(text) }], isError: true };
}

async function callTool(name, rawArgs) {
  const tool = TOOLS.find((t) => t.name === name);
  if (!tool) {
    return toolError(`未知工具：${name}（请通过 tools/list 查看可用工具）`);
  }
  let cfg;
  try {
    cfg = requireConnection();
  } catch (err) {
    return toolError(err && err.message ? err.message : String(err));
  }
  let args =
    rawArgs && typeof rawArgs === "object" && !Array.isArray(rawArgs) ? { ...rawArgs } : {};
  if (cfg.defaultAppId && APP_ID_TOOLS.has(name)) {
    if (typeof args.appId !== "string" || args.appId.trim() === "") {
      args.appId = cfg.defaultAppId;
    }
  }
  if (name === "deploy") {
    try {
      args = prepareDeployArgs(args);
    } catch (err) {
      return toolError(err && err.message ? err.message : String(err));
    }
  }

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
    return toolError(err && err.message ? err.message : String(err));
  }

  if (!resp.ok) {
    let msg = formatHttpError(resp.status, resp.text);
    if (resp.status === 401) {
      msg += "。请检查部署令牌是否有效或已过期，必要时重新运行 nebula login --server URL --token ndt_...";
    } else if (resp.status === 403) {
      msg += "。请检查令牌权限档（需要 deployer）与作用域（apps）配置";
    }
    return toolError(msg);
  }

  let parsed;
  try {
    parsed = JSON.parse(resp.text);
  } catch {
    return toolError(`服务器返回的响应不是合法 JSON（HTTP ${resp.status}）`);
  }
  if (parsed && parsed.error) {
    const codePart = parsed.error.code !== undefined ? `（code ${parsed.error.code}）` : "";
    return toolError(
      `服务器返回 MCP 错误${codePart}：${parsed.error.message || stringifyDetails(parsed.error)}`,
    );
  }
  const result = parsed && parsed.result;
  if (!result || typeof result !== "object" || Array.isArray(result)) {
    return toolError("服务器响应缺少 result 字段");
  }
  // 原样透传 content（text 为服务器返回的 JSON 字符串）；缺少 content 时补空数组。
  if (!Array.isArray(result.content)) result.content = [];
  return { ...result, isError: result.isError === true };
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
    msg += "  环境变量：NEBULA_DEPLOY_SERVER、NEBULA_DEPLOY_TOKEN（可选 NEBULA_DEPLOY_CONFIG）\n";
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
    `配置已加载（${sourceLabel}）：serverUrl=${cfg.serverUrl}，token=${maskToken(cfg.token)}\n`,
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
} else {
  startServer();
}
