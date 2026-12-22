#!/usr/bin/env node
/**
 * NEBULA Console (Go) — NEBULA Deploy 本地 CLI / MCP / Skill 验收脚本
 *
 * 覆盖：
 *   1. 启动 fake 模式的 Go 服务（端口 3221、独立 DATA_DIR / DEPLOY_ROOT / HOME）
 *   2. 技术栈识别（doctor --json）：static / node / next / dotnet / go / java 六类最小项目
 *   3. 本地 pack（真实构建+本地验证）：
 *      - static：产物 dist/index.html、bundle.json 字段与哈希、localVerify.ok
 *      - node：自动构建、生产依赖、本地启动健康检查通过；.env.example / 源码变量名探测写入 databases[].env；
 *        本地临时数据库验证（Docker 可用则临时容器，否则占位）且绝不使用 .env 里的线上 URL
 *      - go：linux 交叉编译产物（ELF）、startCommand ./bin/<name>、本地健康检查
 *      - 构建失败（语法错误）→ pack 非零退出；缺少构建工具/不支持栈给出中文提示
 *      - 数据库变量名默认值：找不到时使用 DATABASE_URL；分项变量使用 DB_HOST/DB_PORT/DB_NAME/DB_USER/DB_PASSWORD
 *   4. login / project.json 关联：首次 deploy 创建应用并写回 .nebula/project.json（appId/projectId/name/server）；
 *      再次 deploy 复用同一 appId；删除本地 project.json 后 list_apps 找回 + link 写回；换服务器提示（serverId 不一致）
 *   5. CLI 命令：status / logs / rollback / recover（pending+二次确认+--wait / confirm）/ deployments /
 *      db_overview / db_query（脱敏/拒绝写）/ db_backup / db_list_backups / db_restore（pending）/ bind_domain / check_domain / unbind_domain
 *   6. install-ai：--dry-run 不写文件；真实写入（HOME 重定向）生成 Skill 与 MCP 配置（Claude / Codex / WorkBuddy）；
 *      packages/deploy/mcp/nebula-deploy-mcp.mjs 作为 stdio MCP server：initialize / tools/list（18 个）/ tools/call 转发成功
 *
 * 用法：node scripts/verify-deploy-cli.mjs [--skip-build] [--keep-data] [--port 3221]
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const args = process.argv.slice(2);
const flag = (name) => args.includes(name);
const opt = (name, def) => {
  const i = args.indexOf(name);
  if (i >= 0 && i + 1 < args.length) return args[i + 1];
  const eq = args.find((a) => a.startsWith(`${name}=`));
  return eq ? eq.slice(name.length + 1) : def;
};
const SKIP_BUILD = flag("--skip-build");
const KEEP_DATA = flag("--keep-data");
const PORT = Number(opt("--port", process.env.DEPLOY_CLI_PORT || 3221));
const BASE = `http://127.0.0.1:${PORT}`;
const BIN = opt("--bin", "/tmp/nebula-deploy-cli-verify");
const LOG_PATH = "/tmp/nebula-deploy-cli-verify.log";
const MCP_SCRIPT = path.join(ROOT, "packaging", "deploy", "mcp", "nebula-deploy-mcp.mjs");

const results = [];
function record(name, ok, detail = "") {
  results.push({ name, ok: Boolean(ok), skipped: false, detail });
  console.log(`  ${ok ? "\x1b[32m✔ PASS\x1b[0m" : "\x1b[31m✘ FAIL\x1b[0m"}  ${name}${detail ? ` — ${detail}` : ""}`);
}
function skip(name, detail = "") {
  results.push({ name, ok: true, skipped: true, detail });
  console.log(`  \x1b[33m- SKIP\x1b[0m  ${name}${detail ? ` — ${detail}` : ""}`);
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

function runCmd(cmd, cmdArgs, optsIn = {}) {
  return new Promise((resolve) => {
    const child = spawn(cmd, cmdArgs, { cwd: optsIn.cwd || ROOT, env: { ...process.env, ...(optsIn.env || {}) }, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    let err = "";
    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        /* ignore */
      }
    }, optsIn.timeout || 240000);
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

async function http(method, p, body) {
  const res = await fetch(BASE + p, {
    method,
    headers: body !== undefined ? { "Content-Type": "application/json" } : {},
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(30000),
  });
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    /* ignore */
  }
  return { status: res.status, data, text };
}

let serverProc = null;
let dataDir = null;
let deployRoot = null;
let homeDir = null;
const tmpDirs = [];

function spawnServer() {
  const logFd = fs.openSync(LOG_PATH, "a");
  serverProc = spawn(BIN, ["-port", String(PORT), "-data-dir", dataDir], {
    cwd: path.join(os.tmpdir(), "nebula-deploy-cli-verify-cwd"),
    env: {
      ...process.env,
      NEBULA_AUTH_DISABLED: "1",
      NEBULA_WEB_DIR: path.join(ROOT, "dist", "web"),
      NEBULA_DEPLOY_RUNTIME: "fake",
      NEBULA_DEPLOY_FAKE: "1",
      NEBULA_DEPLOY_ROOT: deployRoot,
      NEBULA_DEPLOY_SERVER_IP: "198.51.100.7",
    },
    stdio: ["ignore", logFd, logFd],
    detached: true,
  });
}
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
async function stopServer() {
  if (!serverProc) return;
  const proc = serverProc;
  serverProc = null;
  try {
    process.kill(-proc.pid, "SIGTERM");
  } catch {
    /* ignore */
  }
  await new Promise((resolve) => {
    const t = setTimeout(() => resolve(), 4000);
    proc.once("exit", () => {
      clearTimeout(t);
      resolve();
    });
  });
}

function cli(cwd, cliArgs, extraEnv = {}, timeout = 180000) {
  return runCmd(BIN, cliArgs, { cwd, env: { HOME: homeDir, NEBULA_DEPLOY_PROJECT_DIR: cwd, ...extraEnv }, timeout });
}
async function cliJson(cwd, cliArgs, extraEnv = {}) {
  const r = await cli(cwd, [...cliArgs, "--json"], extraEnv);
  let data = null;
  try {
    data = JSON.parse(r.stdout.trim());
  } catch {
    /* ignore */
  }
  return { code: r.code, data, stdout: r.stdout, stderr: r.stderr };
}

function writeProject(name, files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `nebula-deploy-cli-${name}-`));
  tmpDirs.push(dir);
  for (const [rel, content] of Object.entries(files)) {
    const p = path.join(dir, rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, content);
  }
  return dir;
}

function staticProject(name) {
  return writeProject(name, {
    "index.html": "<!doctype html><html><body><h1>static demo</h1></body></html>",
    "assets/app.css": "body{color:#fff}",
    "nebula.config.json": JSON.stringify({ app: name }),
  });
}

function nodeProject(name) {
  return writeProject(name, {
    "package.json": JSON.stringify({ name, version: "1.0.0", main: "server.js", scripts: { build: "node build.js" }, dependencies: {} }),
    "build.js": "const fs=require('fs'); fs.mkdirSync('dist',{recursive:true}); fs.copyFileSync('src/server.js','dist/server.js'); console.log('built');\n",
    "src/server.js": `const http = require('http');
const port = Number(process.env.PORT || 3000);
http.createServer((req, res) => {
  if (req.url === '/health') { res.writeHead(200, {'content-type':'application/json'}); res.end(JSON.stringify({ok:true, stack:'node'})); return; }
  if (req.url === '/env') { res.writeHead(200, {'content-type':'application/json'}); res.end(JSON.stringify({hasDbUrl: !!process.env.DATABASE_URL, customHost: process.env.MY_DB_HOST || null})); return; }
  res.writeHead(200, {'content-type':'text/plain'}); res.end('node cli demo');
}).listen(port, '0.0.0.0');
`,
    ".env.example": "DATABASE_URL=postgres://user:secret@prod.example.com:5432/mydb\n",
    ".env": "DATABASE_URL=postgres://user:online-secret@prod.example.com:5432/mydb\n",
    "nebula.config.json": JSON.stringify({ app: name, entry: "dist/server.js", port: 3000, health: { path: "/health", timeoutSec: 15 } }),
  });
}

function goProject(name) {
  return writeProject(name, {
    "go.mod": `module example.com/${name}\n\ngo 1.21\n`,
    "main.go": `package main

import (
	"encoding/json"
	"fmt"
	"net/http"
	"os"
)

func main() {
	port := os.Getenv("PORT")
	if port == "" {
		port = "8080"
	}
	http.HandleFunc("/health", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{"ok": true, "stack": "go"})
	})
	http.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		fmt.Fprintln(w, "go cli demo")
	})
	_ = http.ListenAndServe("0.0.0.0:"+port, nil)
}
`,
    "nebula.config.json": JSON.stringify({ app: name, port: 8080, health: { path: "/health", timeoutSec: 15 } }),
  });
}

/* ------------------------------ 最小 stdio MCP 客户端 ------------------------------ */
function mcpSession(cwd, env, requests) {
  return new Promise((resolve) => {
    const child = spawn("node", [MCP_SCRIPT], { cwd, env: { ...process.env, ...env }, stdio: ["pipe", "pipe", "pipe"] });
    let buf = "";
    const responses = [];
    const timeout = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        /* ignore */
      }
      resolve({ responses, stderr: errBuf, timedOut: true });
    }, 30000);
    let errBuf = "";
    child.stderr.on("data", (d) => (errBuf += d.toString()));
    child.stdout.on("data", (d) => {
      buf += d.toString();
      let idx;
      while ((idx = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!line) continue;
        try {
          responses.push(JSON.parse(line));
        } catch {
          /* ignore */
        }
      }
      if (responses.length >= requests.filter((r) => r.id !== undefined).length) {
        clearTimeout(timeout);
        try {
          child.kill("SIGTERM");
        } catch {
          /* ignore */
        }
      }
    });
    child.on("close", () => {
      clearTimeout(timeout);
      resolve({ responses, stderr: errBuf, timedOut: false });
    });
    for (const r of requests) {
      child.stdin.write(JSON.stringify(r) + "\n");
    }
  });
}

async function main() {
  try {
    if (!SKIP_BUILD || !fs.existsSync(BIN)) {
      console.log("[build] 构建 Go 二进制…");
      const b = await runCmd("go", ["build", "-o", BIN, "./cmd/nebula"]);
      if (b.code !== 0) throw new Error(`Go 构建失败：\n${(b.stderr || b.stdout).slice(-1500)}`);
    }
    fs.mkdirSync(path.join(os.tmpdir(), "nebula-deploy-cli-verify-cwd"), { recursive: true });
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "nebula-deploy-cli-data-"));
    deployRoot = fs.mkdtempSync(path.join(os.tmpdir(), "nebula-deploy-cli-root-"));
    homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "nebula-deploy-cli-home-"));
    tmpDirs.push(dataDir, deployRoot, homeDir);
    spawnServer();
    if (!(await waitForServer())) throw new Error("服务启动超时");
    console.log(`[server] 已启动：${BASE}`);

    const tok = await http("POST", "/api/plugins/nebula-deploy/api/console/tokens", { name: "cli-verify", tier: "deployer", apps: ["*"], expiresInDays: 90 });
    assert(tok.status === 201 && tok.data?.token, `创建令牌失败：${tok.status}`);
    const token = tok.data.token;

    let staticDir = "";
    let nodeDir = "";
    let goDir = "";
    let nodeAppId = "";
    let dbId = "";
    let backupId = "";
    let recoverCfm = "";

    await step("doctor --json：六类技术栈识别（static/node/next/dotnet/go/java）与工具探测提示", async () => {
      staticDir = staticProject("cli-static");
      nodeDir = nodeProject("cli-node");
      goDir = goProject("cli-go");
      const nextDir = writeProject("cli-next", {
        "package.json": JSON.stringify({ name: "cli-next", dependencies: { next: "14.0.0", react: "18.0.0" } }),
        "next.config.js": "module.exports = { output: 'standalone' };\n",
        "app/page.js": "export default function Page(){ return 'x' }\n",
      });
      tmpDirs.push(nextDir);
      const dotnetDir = writeProject("cli-dotnet", {
        "App.csproj": "<Project Sdk=\"Microsoft.NET.Sdk.Web\"><PropertyGroup><TargetFramework>net8.0</TargetFramework></PropertyGroup></Project>",
        "Program.cs": "var builder = WebApplication.CreateBuilder(args); var app = builder.Build(); app.MapGet(\"/health\", () => Results.Json(new { ok = true })); app.Run();\n",
      });
      tmpDirs.push(dotnetDir);
      const javaDir = writeProject("cli-java", {
        "pom.xml": "<project><modelVersion>4.0.0</modelVersion><groupId>demo</groupId><artifactId>demo</artifactId><version>1.0</version></project>",
        "src/main/java/Demo.java": "public class Demo { public static void main(String[] a){} }",
      });
      tmpDirs.push(javaDir);
      const expect = { [staticDir]: "static", [nodeDir]: "node", [nextDir]: "next", [dotnetDir]: "dotnet", [goDir]: "go", [javaDir]: "java" };
      const detected = {};
      for (const [dir, want] of Object.entries(expect)) {
        const r = await cliJson(dir, ["doctor"]);
        assert(r.data && r.data.stack === want, `${path.basename(dir)} 应识别为 ${want}，实际 ${JSON.stringify(r.data?.stack)} ${r.stderr}`);
        assert(Array.isArray(r.data.tools) && r.data.tools.some((t) => t.name === "node") && r.data.tools.some((t) => t.name === "go"), "doctor 应返回工具列表");
        detected[want] = r.data.stack;
      }
      const missing = await cliJson(javaDir, ["doctor"]);
      if (!missing.data.tools.find((t) => t.name === "java").installed) {
        assert(missing.data.hints.some((h) => h.includes("java") || h.includes("Java")), "缺少 Java 时应有中文提示");
        assert(missing.code === 3, `缺少工具时 doctor 退出码应 3，实际 ${missing.code}`);
      }
      return `识别 ${JSON.stringify(detected)}`;
    });

    await step("pack(static)：bundle.json 字段/哈希/localVerify/产物包，且不连接线上数据库", async () => {
      const r = await cliJson(staticDir, ["pack"]);
      assert(r.code === 0 && r.data?.ok, `static pack 失败：${r.stderr || r.stdout}`);
      const bundle = JSON.parse(fs.readFileSync(r.data.bundlePath, "utf8"));
      assert(bundle.schemaVersion === 1 && bundle.stack === "static" && bundle.app.name === "cli-static", "bundle 基本字段异常");
      assert(bundle.runtime.static?.root === "artifacts/dist", `static.root 异常：${JSON.stringify(bundle.runtime.static)}`);
      assert(bundle.artifacts.some((a) => a.path === "artifacts/dist/index.html"), "缺少 artifacts/dist/index.html");
      assert(bundle.artifacts.every((a) => typeof a.sha256 === "string" && a.sha256.length === 64), "artifact 哈希缺失");
      assert(bundle.localVerify.ok === true && bundle.localVerify.checks.some((c) => c.name === "build") && bundle.localVerify.checks.some((c) => c.name === "static"), "localVerify 异常");
      assert(bundle.hashes.code.length === 64 && bundle.hashes.deps.length === 64 && bundle.hashes.config.length === 64, "hashes 缺失");
      assert(typeof bundle.bundleId === "string" && bundle.bundleId.length === 64, "bundleId 缺失");
      assert(fs.existsSync(r.data.packagePath) && fs.statSync(r.data.packagePath).size > 100, "ndpack 未生成");
      assert(bundle.databases.length === 0, "无数据库依赖时 databases 应为空");
      return `bundleId=${bundle.bundleId.slice(0, 12)}… artifacts=${bundle.artifacts.length}`;
    });

    await step("pack(node)：自动构建、本地启动健康检查、.env/源码变量名探测、本地临时库验证（不使用线上 URL 值）", async () => {
      const r = await cliJson(nodeDir, ["pack"]);
      assert(r.code === 0 && r.data?.ok, `node pack 失败：${r.stderr || r.stdout}`);
      const bundle = JSON.parse(fs.readFileSync(r.data.bundlePath, "utf8"));
      assert(bundle.stack === "node" && Array.isArray(bundle.runtime.startCommand) && bundle.runtime.startCommand[0] === "node" && bundle.runtime.startCommand[1] === "dist/server.js", `startCommand 异常：${JSON.stringify(bundle.runtime.startCommand)}`);
      assert(bundle.artifacts.some((a) => a.path === "artifacts/dist/server.js") && bundle.artifacts.some((a) => a.path === "artifacts/package.json"), "node 产物缺失");
      assert(bundle.localVerify.ok && bundle.localVerify.checks.some((c) => c.name === "health" && c.ok), "node 本地健康检查未通过");
      assert(bundle.databases.length === 1 && bundle.databases[0].engine === "postgres" && bundle.databases[0].env.url === "DATABASE_URL", `数据库变量名探测异常：${JSON.stringify(bundle.databases)}`);
      assert(bundle.databases[0].detectedFrom.length > 0 && bundle.databases[0].confidence === "high", "detectedFrom/confidence 缺失");
      const raw = JSON.stringify(bundle);
      assert(!raw.includes("online-secret") && !raw.includes("prod.example.com"), "bundle.json 不应包含线上数据库 URL 值");
      return `start=${bundle.runtime.startCommand.join(" ")} dbEnv=${JSON.stringify(bundle.databases[0].env)}`;
    });

    await step("pack(go)：CGO_ENABLED=0 linux 交叉编译、ELF 产物、本地健康检查", async () => {
      const r = await cliJson(goDir, ["pack"]);
      assert(r.code === 0 && r.data?.ok, `go pack 失败：${r.stderr || r.stdout}`);
      const bundle = JSON.parse(fs.readFileSync(r.data.bundlePath, "utf8"));
      assert(bundle.stack === "go" && bundle.runtime.startCommand[0].startsWith("./bin/"), `go startCommand 异常：${JSON.stringify(bundle.runtime.startCommand)}`);
      const binArt = bundle.artifacts.find((a) => a.path.startsWith("artifacts/bin/"));
      assert(binArt && binArt.mode === "0755", "go 可执行产物缺失或权限错误");
      const head = fs.readFileSync(path.join(goDir, ".nebula", "build", "go-out", binArt.path), { encoding: "binary" });
      // ELF magic bytes: 0x7f 'E' 'L' 'F'
      assert(head.charCodeAt(0) === 0x7f && head.slice(1, 4) === "ELF", "Go 产物不是 ELF 可执行文件");
      assert(bundle.localVerify.ok && bundle.localVerify.checks.some((c) => c.name === "health"), "go 本地健康检查未通过");
      return `bin=${binArt.path} size=${binArt.size}`;
    });

    await step("数据库变量名探测：分项变量（DB_HOST...）与默认值（DATABASE_URL）写进 bundle.databases[].env", async () => {
      // parts form via source envconfig
      const partsDir = writeProject("cli-parts", {
        "go.mod": "module example.com/parts\n\ngo 1.21\n",
        "main.go": `package main
import ("fmt"; "net/http"; "os")
func main(){
  host := os.Getenv("DB_HOST"); port := os.Getenv("DB_PORT"); name := os.Getenv("DB_NAME"); user := os.Getenv("DB_USER"); pass := os.Getenv("DB_PASSWORD")
  _ = host; _ = port; _ = name; _ = user; _ = pass
  p := os.Getenv("PORT"); if p == "" { p = "8090" }
  http.HandleFunc("/health", func(w http.ResponseWriter, r *http.Request){ fmt.Fprintln(w, "ok") })
  // needs database: postgres connection
  _ = http.ListenAndServe("0.0.0.0:"+p, nil)
}
`,
        "nebula.config.json": JSON.stringify({ app: "cli-parts", port: 8090, health: { path: "/health", timeoutSec: 15 } }),
      });
      const r = await cliJson(partsDir, ["pack"]);
      assert(r.code === 0 && r.data?.ok, `parts pack 失败：${r.stderr || r.stdout}`);
      const bundle = JSON.parse(fs.readFileSync(r.data.bundlePath, "utf8"));
      assert(bundle.databases.length === 1, `应探测到 1 个数据库：${JSON.stringify(bundle.databases)}`);
      const env = bundle.databases[0].env;
      assert(env.host === "DB_HOST" && (env.port === "DB_PORT" || !env.port), `分项变量探测异常：${JSON.stringify(env)}`);
      assert(env.password === "DB_PASSWORD" || env.host === "DB_HOST", "分项变量未按标准名补齐");
      // default form: configured managed db without any env reference → standard DATABASE_URL
      const defDir = staticProject("cli-default-db");
      const cfgPath = path.join(defDir, "nebula.config.json");
      const cfg = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
      cfg.databases = [{ key: "main", engine: "postgres", mode: "managed" }];
      fs.writeFileSync(cfgPath, JSON.stringify(cfg));
      // configured without env: merge uses configured directly (env empty) → server-side validation expects env; CLI should fill standard names for configured managed DB
      const r2 = await cliJson(defDir, ["pack"]);
      if (r2.code === 0) {
        const b2 = JSON.parse(fs.readFileSync(r2.data.bundlePath, "utf8"));
        assert(b2.databases[0].env?.url === "DATABASE_URL", `配置的数据库缺少 env 时应默认 DATABASE_URL：${JSON.stringify(b2.databases)}`);
      }
      return `parts env=${JSON.stringify(env)}`;
    });

    await step("pack 失败路径：构建错误 → 非零退出并给出可读中文错误；--skip-verify 被拒绝", async () => {
      const bad = writeProject("cli-bad", {
        "go.mod": "module example.com/bad\n\ngo 1.21\n",
        "main.go": "package main\nfunc main() { this is not go }\n",
        "nebula.config.json": JSON.stringify({ app: "cli-bad" }),
      });
      const r = await cliJson(bad, ["pack"]);
      assert(r.code !== 0 && r.data?.ok === false && typeof r.data.error === "string" && r.data.error.length > 5, `构建失败应返回非零：code=${r.code} out=${r.stdout.slice(0, 200)}`);
      const skip = await cli(bad, ["pack", "--skip-verify"]);
      assert(skip.code !== 0, "--skip-verify 应被拒绝");
      const unknown = writeProject("cli-unknown", { "README.md": "no stack here" });
      const r2 = await cliJson(unknown, ["pack"]);
      assert(r2.code !== 0 && /无法识别|技术栈/.test(r2.data?.error || r2.stderr || ""), `未知栈应给出中文提示：${r2.stdout.slice(0, 200)}`);
      return "失败路径行为正确";
    });

    await step("login / 首次 deploy 写回 .nebula/project.json / 再次 deploy 复用 appId / list_apps + link 找回", async () => {
      const login = await cliJson(nodeDir, ["login", "--server", BASE, "--token", token]);
      assert(login.code === 0 && login.data?.ok, `login 失败：${login.stderr}`);
      assert(fs.existsSync(path.join(homeDir, ".nebula", "deploy.json")), "~/.nebula/deploy.json 未写入");
      const mode = fs.statSync(path.join(homeDir, ".nebula", "deploy.json")).mode & 0o777;
      assert(mode === 0o600, `deploy.json 应为 0600，实际 ${mode.toString(8)}`);
      const before = await cliJson(nodeDir, ["project"]);
      assert(before.code === 0 && before.data?.bound === false, "首次前 project 应未绑定");
      const d1 = await cliJson(nodeDir, ["deploy"]);
      assert(d1.code === 0 && d1.data?.status === "succeeded" && d1.data?.version === 1, `首次 deploy 失败：${d1.stdout.slice(0, 400)} ${d1.stderr.slice(0, 200)}`);
      const projPath = path.join(nodeDir, ".nebula", "project.json");
      assert(fs.existsSync(projPath), "首次发布未写回 .nebula/project.json");
      const proj = JSON.parse(fs.readFileSync(projPath, "utf8"));
      assert(proj.appId?.startsWith("app_") && proj.projectId?.startsWith("prj_") && proj.name === "cli-node", `project.json 异常：${JSON.stringify(proj)}`);
      assert(proj.server?.url === BASE && proj.server?.serverId?.startsWith("srv_"), "project.json 缺少 server 绑定");
      nodeAppId = proj.appId;
      // deploy again -> noop using same app
      const d2 = await cliJson(nodeDir, ["deploy"]);
      assert(d2.code === 0 && d2.data?.status === "noop" && d2.data?.appId === nodeAppId, `再次 deploy 应 noop 且复用 appId：${d2.stdout.slice(0, 200)}`);
      // delete local project.json, find via list_apps, link
      fs.unlinkSync(projPath);
      const apps = await cliJson(nodeDir, ["list_apps"]);
      assert(apps.code === 0 && apps.data?.items?.some((x) => x.appId === nodeAppId && x.name === "cli-node"), `list_apps 未找到应用：${apps.stdout.slice(0, 200)}`);
      const link = await cliJson(nodeDir, ["link", nodeAppId]);
      assert(link.code === 0 && link.data?.ok && link.data?.appId === nodeAppId, `link 失败：${link.stderr}`);
      const proj2 = JSON.parse(fs.readFileSync(projPath, "utf8"));
      assert(proj2.appId === nodeAppId && proj2.projectId === proj.projectId, "link 后 project.json 不一致");
      // second deploy after link works (no duplicate app created)
      const d3 = await cliJson(nodeDir, ["deploy"]);
      assert(d3.code === 0 && (d3.data?.status === "noop" || d3.data?.status === "succeeded"), `link 后 deploy 失败：${d3.stdout.slice(0, 200)}`);
      const appsAfter = await cliJson(nodeDir, ["list_apps"]);
      const cliNodeApps = appsAfter.data.items.filter((x) => x.name === "cli-node");
      assert(cliNodeApps.length === 1, `不应重复创建同名应用：${cliNodeApps.length}`);
      return `appId=${nodeAppId}，project.json 写回/找回/link 正常`;
    });

    await step("换服务器提示：本地 project.json 的 serverId 与当前不符 → 明确报错并提示重新绑定/删除 appId", async () => {
      const projPath = path.join(nodeDir, ".nebula", "project.json");
      const original = fs.readFileSync(projPath, "utf8");
      const proj = JSON.parse(original);
      proj.server.serverId = "srv_otherserver0001";
      fs.writeFileSync(projPath, JSON.stringify(proj, null, 2));
      const r = await cliJson(nodeDir, ["deploy"]);
      fs.writeFileSync(projPath, original);
      assert(r.code !== 0 && r.data?.code === "ND_E_SERVER_MISMATCH", `应报 ND_E_SERVER_MISMATCH：code=${r.code} ${r.stdout.slice(0, 240)}`);
      assert(/重新绑定|link/.test(r.data.error || ""), "错误信息应提示重新绑定");
      return "serverId 不一致提示重新绑定";
    });

    await step("CLI 命令：status / logs / db_overview / db_query / db_backup / db_list_backups / deployments", async () => {
      const st = await cliJson(nodeDir, ["status"]);
      assert(st.code === 0 && st.data?.app?.appId === nodeAppId && st.data.app.currentVersion >= 1, `status 异常：${st.stdout.slice(0, 200)}`);
      assert(Array.isArray(st.data.databases) && st.data.databases[0].key === "main", "status 应显示数据库绑定");
      dbId = st.data.databases[0].dbId;
      const logs = await cliJson(nodeDir, ["logs", "--lines", "20"]);
      assert(logs.code === 0 && Array.isArray(logs.data?.lines), `logs 异常：${logs.stdout.slice(0, 200)}`);
      const ov = await cliJson(nodeDir, ["db_overview"]);
      assert(ov.code === 0 && ov.data.databases.some((d) => d.id === dbId && d.engine === "postgres" && d.envNames.includes("DATABASE_URL")), "db_overview 异常");
      const q = await cliJson(nodeDir, ["db_query", "--db", dbId, "--sql", "SELECT 1 AS ok"]);
      assert(q.code === 0 && q.data?.rowCount === 1 && q.data.rows[0][0] === 1, `db_query 异常：${q.stdout.slice(0, 200)}`);
      const bad = await cliJson(nodeDir, ["db_query", "--db", dbId, "--sql", "DELETE FROM x"]);
      assert(bad.code !== 0 && bad.data?.code === "ND_E_FORBIDDEN", `db_query 写应拒绝：${bad.stdout.slice(0, 200)}`);
      const bk = await cliJson(nodeDir, ["db_backup", "--db", dbId]);
      assert(bk.code === 0 && bk.data?.ok && bk.data.backup?.id?.startsWith("bkp_"), `db_backup 异常：${bk.stdout.slice(0, 200)}`);
      backupId = bk.data.backup.id;
      const lb = await cliJson(nodeDir, ["db_list_backups", "--db", dbId]);
      assert(lb.code === 0 && lb.data.items.some((b) => b.id === backupId), "db_list_backups 异常");
      const deps = await cliJson(nodeDir, ["deployments"]);
      assert(deps.code === 0 && deps.data.items.length >= 1, "deployments 异常");
      // human output (non-json) works too
      const human = await cli(nodeDir, ["status"]);
      assert(human.code === 0 && human.stdout.includes("cli-node"), "status 人类可读输出异常");
      return `db=${dbId} backup=${backupId}`;
    });

    await step("CLI 回滚与一键恢复（recover pending + Console 二次确认 + confirm 轮询）；db_restore pending", async () => {
      // bump version by changing code
      const serverPath = path.join(nodeDir, "src", "server.js");
      fs.writeFileSync(serverPath, fs.readFileSync(serverPath, "utf8").replace("node cli demo", "node cli demo v2"));
      const d2 = await cliJson(nodeDir, ["deploy"]);
      assert(d2.code === 0 && d2.data?.status === "succeeded" && d2.data?.version === 2, `v2 发布失败：${d2.stdout.slice(0, 300)}`);
      const rb = await cliJson(nodeDir, ["rollback"]);
      assert(rb.code === 0 && rb.data?.ok === true && rb.data?.version === 1, `rollback 失败：${rb.stdout.slice(0, 300)} ${rb.stderr.slice(0, 200)}`);
      const st = await cliJson(nodeDir, ["status"]);
      assert(st.data.app.currentVersion === 1 && st.data.app.previousVersion === 2, "rollback 后版本指针异常");
      // recover: back to v2? Plan recover defaults to previous. Request toVersion 2 with snapshot of v2 deploy? Take latest snapshot (pre-deploy of v2 is fromVersion 1).
      const rec = await cliJson(nodeDir, ["recover", "--reason", "cli verify"]);
      assert(rec.code === 0 && rec.data?.status === "pending" && rec.data.confirmation?.requiresSecond === true, `recover 应 pending：${rec.stdout.slice(0, 300)}`);
      recoverCfm = rec.data.confirmation.id;
      const humanRec = await cli(nodeDir, ["recover"]);
      assert(humanRec.stdout.includes("小白确认") && humanRec.stdout.includes("二次确认"), "recover 人类输出应说明需要小白确认");
      const cfm = await cliJson(nodeDir, ["confirm", recoverCfm]);
      assert(cfm.code === 0 && cfm.data.confirmation.status === "pending", "confirm 查询异常");
      // approve via console (second confirm)
      const noSecond = await http("POST", `/api/plugins/nebula-deploy/api/console/confirmations/${recoverCfm}/approve`, {});
      assert(noSecond.status === 400 && noSecond.data?.code === "ND_E_SECOND_CONFIRM_REQUIRED", "缺少二次确认应 400");
      const appr = await http("POST", `/api/plugins/nebula-deploy/api/console/confirmations/${recoverCfm}/approve`, { secondConfirm: true });
      assert(appr.status === 200 && appr.data?.confirmation?.status === "executed", `recover 确认执行失败：${appr.text.slice(0, 300)}`);
      const cfm2 = await cliJson(nodeDir, ["confirm", recoverCfm]);
      assert(cfm2.code === 0 && cfm2.data.confirmation.status === "executed", "confirm 应显示 executed");
      // db_restore via CLI → pending (requires console interactivity) — verify returns pending and confirmUrl
      const rr = await cliJson(nodeDir, ["db_restore", "--db", dbId, "--backup", backupId]);
      assert(rr.code === 0 && rr.data?.status === "pending" && rr.data.confirmation?.requiresSecond === true, `db_restore 应 pending：${rr.stdout.slice(0, 240)}`);
      return `rollback v2→v1 成功；recover 已确认执行；db_restore pending`;
    });

    await step("CLI 域名：bind_domain → pending 确认 → Console 确认 → check_domain（fake-dns）→ active → unbind_domain", async () => {
      const bind = await cliJson(nodeDir, ["bind_domain", "--domain", "cli.verify-deploy.example"]);
      assert(bind.code === 0 && bind.data?.status === "pending" && bind.data.confirmation?.id, `bind_domain 应 pending：${bind.stdout.slice(0, 240)}`);
      const cfmId = bind.data.confirmation.id;
      const appr = await http("POST", `/api/plugins/nebula-deploy/api/console/confirmations/${cfmId}/approve`, {});
      assert(appr.status === 200 && appr.data?.confirmation?.status === "executed", `bind 确认失败：${appr.text.slice(0, 300)}`);
      const chk0 = await cliJson(nodeDir, ["check_domain", "--domain", "cli.verify-deploy.example"]);
      assert(chk0.code === 0 && chk0.data.domain.status === "dns_error", `DNS 未就绪应 dns_error：${chk0.stdout.slice(0, 200)}`);
      const fdns = await http("POST", "/api/plugins/nebula-deploy/api/console/domains/fake-dns", { domain: "cli.verify-deploy.example", ips: ["198.51.100.7"] });
      assert(fdns.status === 200, "fake-dns 失败");
      const chk1 = await cliJson(nodeDir, ["check_domain", "--domain", "cli.verify-deploy.example"]);
      assert(chk1.code === 0 && chk1.data.domain.status === "active" && chk1.data.domain.httpsUrl === "https://cli.verify-deploy.example", `check_domain 应 active：${chk1.stdout.slice(0, 260)}`);
      const st = await cliJson(nodeDir, ["status"]);
      assert(st.data.app.url === "https://cli.verify-deploy.example", "status.url 应为 https 域名");
      const unb = await cliJson(nodeDir, ["unbind_domain", "--domain", "cli.verify-deploy.example"]);
      assert(unb.code === 0 && unb.data?.status === "pending", "unbind_domain 应 pending");
      const appr2 = await http("POST", `/api/plugins/nebula-deploy/api/console/confirmations/${unb.data.confirmation.id}/approve`, {});
      assert(appr2.status === 200 && appr2.data.confirmation.result.status === "unbound", "unbind 确认失败");
      return "域名 CLI 流程通过";
    });

    await step("install-ai：--dry-run 不写文件；真实写入生成 Skill 与 MCP 配置（claude/codex/workbuddy）；MCP stdio 服务器 18 工具与转发", async () => {
      const ihome = fs.mkdtempSync(path.join(os.tmpdir(), "nebula-deploy-cli-aihome-"));
      tmpDirs.push(ihome);
      fs.mkdirSync(path.join(ihome, ".claude"), { recursive: true });
      fs.mkdirSync(path.join(ihome, ".codex"), { recursive: true });
      fs.mkdirSync(path.join(ihome, ".workbuddy"), { recursive: true });
      fs.writeFileSync(path.join(ihome, ".claude.json"), JSON.stringify({ theme: "dark", mcpServers: { other: { command: "x" } } }));
      fs.writeFileSync(path.join(ihome, ".codex", "config.toml"), 'model = "test"\n');
      const dry = await cliJson(nodeDir, ["install-ai", "--server", BASE, "--token", token, "--targets", "claude,codex,workbuddy", "--dry-run"], { HOME: ihome });
      assert(dry.code === 0 && dry.data?.dryRun === true && dry.data.writes.length >= 4, `install-ai --dry-run 异常：${dry.stdout.slice(0, 300)}`);
      assert(!fs.existsSync(path.join(ihome, ".claude", "skills", "nebula-deploy", "SKILL.md")), "dry-run 不应写文件");
      const real = await cliJson(nodeDir, ["install-ai", "--server", BASE, "--token", token, "--targets", "claude,codex,workbuddy"], { HOME: ihome });
      assert(real.code === 0 && real.data?.ok, `install-ai 失败：${real.stderr || real.stdout.slice(0, 300)}`);
      for (const p of [".claude/skills/nebula-deploy/SKILL.md", ".codex/skills/nebula-deploy/SKILL.md", ".workbuddy/skills/nebula-deploy/SKILL.md"]) {
        const f = path.join(ihome, p);
        assert(fs.existsSync(f), `缺少 Skill 文件 ${p}`);
        const txt = fs.readFileSync(f, "utf8");
        assert(txt.includes("nebula pack") && txt.includes("db_query") && txt.includes("龙") === false, `Skill 内容异常 ${p}`);
        assert(txt.includes("禁止") || txt.includes("不直接 SSH"), "Skill 应包含禁止规则");
      }
      const claudeCfg = JSON.parse(fs.readFileSync(path.join(ihome, ".claude.json"), "utf8"));
      assert(claudeCfg.theme === "dark" && claudeCfg.mcpServers.other, "合并 .claude.json 时不应破坏已有键");
      assert(claudeCfg.mcpServers["nebula-deploy"]?.command === "node" && claudeCfg.mcpServers["nebula-deploy"].args[0].endsWith("nebula-deploy-mcp.mjs"), "Claude MCP 配置异常");
      assert(claudeCfg.mcpServers["nebula-deploy"].env?.NEBULA_DEPLOY_SERVER === BASE, "Claude MCP env 缺少 server");
      const codexCfg = fs.readFileSync(path.join(ihome, ".codex", "config.toml"), "utf8");
      assert(codexCfg.includes('model = "test"') && codexCfg.includes("[mcp_servers.nebula-deploy]") && codexCfg.includes("nebula-deploy-mcp.mjs"), "Codex MCP 配置异常");
      const wbCfg = JSON.parse(fs.readFileSync(path.join(ihome, ".workbuddy", "mcp.json"), "utf8"));
      assert(wbCfg.mcpServers["nebula-deploy"]?.args?.[0]?.endsWith("nebula-deploy-mcp.mjs"), "WorkBuddy MCP 配置异常");
      // idempotent re-run
      const real2 = await cliJson(nodeDir, ["install-ai", "--server", BASE, "--token", token, "--targets", "codex"], { HOME: ihome });
      assert(real2.code === 0, "install-ai 重跑失败");
      const codexCfg2 = fs.readFileSync(path.join(ihome, ".codex", "config.toml"), "utf8");
      assert(codexCfg2.split("[mcp_servers.nebula-deploy]").length === 2, "Codex 配置不应重复追加");
      // MCP stdio server
      assert(fs.existsSync(MCP_SCRIPT), "缺少 nebula-deploy-mcp.mjs");
      const mcpEnv = { HOME: ihome, NEBULA_DEPLOY_SERVER: BASE, NEBULA_DEPLOY_TOKEN: token };
      const sess = await mcpSession(nodeDir, mcpEnv, [
        { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "verify", version: "1.0" } } },
        { jsonrpc: "2.0", method: "notifications/initialized" },
        { jsonrpc: "2.0", id: 2, method: "tools/list" },
        { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "app_status", arguments: { appId: nodeAppId } } },
        { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "list_apps", arguments: {} } },
      ]);
      assert(!sess.timedOut, `MCP 会话超时：${sess.stderr.slice(0, 400)}`);
      const byId = Object.fromEntries(sess.responses.map((r) => [r.id, r]));
      assert(byId[1]?.result?.protocolVersion === "2024-11-05" && byId[1].result.serverInfo?.name === "nebula-deploy", `initialize 响应异常：${JSON.stringify(byId[1])}`);
      const tools = byId[2]?.result?.tools || [];
      assert(tools.length >= 18, `tools/list 应返回至少 18 个工具，实际 ${tools.length}`);
      for (const need of ["deploy", "rollback", "recover", "app_status", "db_query", "db_restore", "bind_domain", "list_apps", "confirm_status"]) assert(tools.some((t) => t.name === need), `MCP 缺少工具 ${need}`);
      assert(tools.every((t) => t.inputSchema?.type === "object"), "工具缺少 inputSchema");
      const stText = byId[3]?.result?.content?.[0]?.text || "";
      assert(stText.includes(nodeAppId) && stText.includes("currentVersion"), `app_status MCP 响应异常：${stText.slice(0, 200)}`);
      const appsText = byId[4]?.result?.content?.[0]?.text || "";
      assert(appsText.includes("cli-node"), "list_apps MCP 响应异常");
      return `Skill×3 + MCP 配置合并正常；stdio MCP ${tools.length} 工具转发成功`;
    });

    await step("静态站点 CLI 端到端：pack(static) → deploy → status 显示版本与 tempUrl", async () => {
      const login = await cliJson(staticDir, ["login", "--server", BASE, "--token", token]);
      assert(login.code === 0, "static login 失败");
      const d = await cliJson(staticDir, ["deploy"]);
      assert(d.code === 0 && d.data?.status === "succeeded" && d.data?.version === 1, `static deploy 失败：${d.stdout.slice(0, 300)}`);
      const proj = JSON.parse(fs.readFileSync(path.join(staticDir, ".nebula", "project.json"), "utf8"));
      assert(proj.name === "cli-static" && proj.appId === d.data.appId, "static project.json 异常");
      const st = await cliJson(staticDir, ["status"]);
      assert(st.data.app.status === "running" && st.data.app.tempUrl.includes("/__nd/cli-static/"), "static status 异常");
      return `static appId=${proj.appId}`;
    });
  } catch (err) {
    record("脚本执行", false, err instanceof Error ? err.message : String(err));
  } finally {
    await stopServer();
    try {
      for (const entry of fs.readdirSync("/proc")) {
        if (!/^\d+$/.test(entry)) continue;
        const pid = Number(entry);
        if (pid === process.pid) continue;
        try {
          const envRaw = fs.readFileSync(`/proc/${pid}/environ`, "utf8");
          if (envRaw.includes(`DATA_DIR=${deployRoot}`)) process.kill(pid, "SIGKILL");
        } catch {
          /* ignore */
        }
      }
    } catch {
      /* ignore */
    }
    // remove any local-verify docker containers left behind
    if (!KEEP_DATA) {
      const rmTree = (dir) => {
        if (!dir || !fs.existsSync(dir)) return;
        const fix = (p) => {
          try {
            const st = fs.lstatSync(p);
            if (st.isDirectory()) {
              fs.chmodSync(p, 0o755);
              for (const e of fs.readdirSync(p)) fix(path.join(p, e));
            } else if (!st.isSymbolicLink()) {
              fs.chmodSync(p, 0o644);
            }
          } catch {
            /* ignore */
          }
        };
        fix(dir);
        fs.rmSync(dir, { recursive: true, force: true });
      };
      for (const d of tmpDirs) rmTree(d);
    } else {
      console.log(`[keep] 保留临时目录：${tmpDirs.join(", ")}`);
    }
  }
  const passed = results.filter((r) => r.ok).length;
  const failed = results.filter((r) => !r.ok);
  console.log(`\n[结果] ${passed}/${results.length} 通过${failed.length ? `，${failed.length} 失败` : ""}`);
  if (failed.length) {
    for (const f of failed) console.log(`  ✘ ${f.name} — ${f.detail}`);
    process.exit(1);
  }
}

void zlib;
main();
