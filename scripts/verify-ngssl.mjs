#!/usr/bin/env node
/**
 * NEBULA Console — 内置 nginx-ssl 插件后端真实验收脚本（Go + SSH + 真实 nginx + openssl）。
 *
 * 流程：
 *   1. 构建 Go 二进制并启动临时 DATA_DIR 服务（默认端口 3202，NEBULA_AUTH_DISABLED=1）
 *   2. 校验插件注册：/api/plugins 含内置 nginx-ssl、contributions 含 native 面板 nginx-ssl
 *   3. 创建 127.0.0.1 测试主机（ubuntu + ~/.ssh/id_ed25519）
 *   4. 直接写入两个测试站点：sites-available/ssl-test1（127.0.0.1:18094）、ssl-test2（127.0.0.1:18095）+ sites-enabled 软链，reload nginx
 *   5. GET /overview → 站点列出、ssl.enabled=false、summary 正确
 *   6. 自签签发 ssl-test1 → curl -k https://127.0.0.1:18094/ 成功；overview 显示 valid/issuer；nginx -t ok
 *   7. 强制 HTTPS 开 → http 返回 301 Location https://...；关 → http 返回 200
 *   8. 上传自定义证书到 ssl-test2（10 天有效期 → expiring）；不匹配私钥 400 中文；非法 PEM 400；私钥不出现在任何 API 响应与审计
 *   9. 移除 SSL（deleteFiles=true）→ overview enabled=false、/etc/nginx/ssl/ssl-test1 删除
 *  10. 续期 self-signed → 400 中文；webroot 未安装/内网域名 → 400 中文；certbot 安装与版本探测；auto-renew
 *  11. 校验失败回滚路径：单测覆盖（见 docs），本脚本验证备份目录存在与 nginx -t 通过
 *  12. 清理：移除测试站点 SSL、删除站点文件、/etc/nginx/ssl/ssl-test*、测试主机、临时数据目录与进程
 *
 * 用法：
 *   node scripts/verify-ngssl.mjs              # 构建 + 启动 + 全量验证 + 清理
 *   node scripts/verify-ngssl.mjs --skip-build # 复用已有 /tmp/nebula-ngssl-verify 二进制
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const args = process.argv.slice(2);
const SKIP_BUILD = args.includes("--skip-build");
const PORT = Number(process.env.NGSSL_VERIFY_PORT || 3202);
const BASE = `http://127.0.0.1:${PORT}`;
const SERVER_BIN = "/tmp/nebula-ngssl-verify";
const SERVER_LOG = "/tmp/nebula-ngssl-verify-server.log";
const SITE1 = "ssl-test1";
const SITE2 = "ssl-test2";
const SITE1_PORT = 18094;
const SITE2_PORT = 18095;
const SITE1_CONF = `# verify-ngssl.mjs 测试站点 1\nserver {\n    listen 127.0.0.1:${SITE1_PORT};\n    server_name ssl-test1.local;\n\n    location / {\n        return 200 "ssltest1ok";\n        add_header Content-Type text/plain;\n    }\n}\n`;
const SITE2_CONF = `# verify-ngssl.mjs 测试站点 2\nserver {\n    listen 127.0.0.1:${SITE2_PORT};\n    server_name ssl-test2.local;\n\n    location / {\n        return 200 "ssltest2ok";\n        add_header Content-Type text/plain;\n    }\n}\n`;

let passed = 0;
let failed = 0;
const failures = [];
let serverProc = null;
let dataDir = null;
let hostId = "";
let certbotInstalledByTest = false;

function pass(name, detail = "") {
  passed++;
  console.log(`PASS  ${name}${detail ? ` — ${detail}` : ""}`);
}
function fail(name, detail = "") {
  failed++;
  failures.push({ name, detail });
  console.log(`FAIL  ${name}${detail ? ` — ${detail}` : ""}`);
}
async function step(name, fn, timeoutMs = 180000) {
  const started = Date.now();
  let timer;
  try {
    const detail = await Promise.race([
      fn(),
      new Promise((_, rej) => {
        timer = setTimeout(() => rej(new Error(`步骤超时（${Math.round(timeoutMs / 1000)}s）`)), timeoutMs);
      }),
    ]);
    pass(name, `${detail || ""}${detail ? " · " : ""}${Date.now() - started}ms`);
    return true;
  } catch (err) {
    fail(name, err instanceof Error ? err.message : String(err));
    return false;
  } finally {
    clearTimeout(timer);
  }
}
function assert(cond, msg) {
  if (!cond) throw new Error(msg);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function isPortOpen(port, host = "127.0.0.1") {
  return new Promise((resolve) => {
    const s = net.connect({ port, host });
    const done = (ok) => {
      s.destroy();
      resolve(ok);
    };
    s.setTimeout(700);
    s.once("connect", () => done(true));
    s.once("timeout", () => done(false));
    s.once("error", () => done(false));
  });
}

function runCmd(cmd, cmdArgs, { timeout = 300000, input } = {}) {
  return new Promise((resolve) => {
    const child = spawn(cmd, cmdArgs, { cwd: ROOT, stdio: ["pipe", "pipe", "pipe"] });
    let out = "";
    let err = "";
    let settled = false;
    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        /* ignore */
      }
    }, timeout);
    child.stdout.on("data", (d) => (out += d.toString()));
    child.stderr.on("data", (d) => (err += d.toString()));
    child.stdin.on("error", () => {});
    if (input) child.stdin.write(input);
    child.stdin.end();
    const finish = (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code, stdout: out, stderr: err });
    };
    child.on("close", (code) => finish(code));
    child.on("error", (e) => {
      err += String(e);
      finish(-1);
    });
  });
}

function sshExec(script) {
  return runCmd("bash", ["-lc", script], { timeout: 60000 });
}

async function waitForServer(timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${BASE}/api/health`, { signal: AbortSignal.timeout(3000) });
      if (res.status === 200) return true;
    } catch {
      /* retry */
    }
    await sleep(300);
  }
  return false;
}

async function startServer() {
  if (await isPortOpen(PORT)) throw new Error(`端口 ${PORT} 已被占用，请停止占用进程或设置 NGSSL_VERIFY_PORT`);
  if (!SKIP_BUILD) {
    console.log("[server] 正在构建 Go 二进制…");
    const goBuild = await runCmd("go", ["build", "-o", SERVER_BIN, "./cmd/nebula"]);
    if (goBuild.code !== 0) throw new Error(`Go 构建失败：\n${(goBuild.stderr || goBuild.stdout).slice(-1500)}`);
  } else if (!fs.existsSync(SERVER_BIN)) {
    const goBuild = await runCmd("go", ["build", "-o", SERVER_BIN, "./cmd/nebula"]);
    if (goBuild.code !== 0) throw new Error(`Go 构建失败：\n${(goBuild.stderr || goBuild.stdout).slice(-1500)}`);
  }
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "nebula-ngssl-verify-"));
  const logFd = fs.openSync(SERVER_LOG, "w");
  console.log(`[server] 启动 ${SERVER_BIN} -port ${PORT} -data-dir ${dataDir}`);
  serverProc = spawn(SERVER_BIN, ["-port", String(PORT), "-data-dir", dataDir], {
    cwd: ROOT,
    env: { ...process.env, NEBULA_AUTH_DISABLED: "1" },
    stdio: ["ignore", logFd, logFd],
    detached: true,
  });
  if (!(await waitForServer())) {
    let lg = "";
    try {
      lg = fs.readFileSync(SERVER_LOG, "utf8").slice(-1500);
    } catch {
      /* ignore */
    }
    throw new Error(`服务启动超时：${lg}`);
  }
  console.log(`[server] 服务已就绪：${BASE}`);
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
    }, 2500);
    proc.once("exit", () => {
      clearTimeout(t);
      resolve();
    });
  });
  console.log("[server] 已停止服务");
}

async function api(method, url, body) {
  const res = await fetch(`${BASE}${url}`, {
    method,
    headers: body !== undefined ? { "Content-Type": "application/json" } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  return { status: res.status, json, text };
}

const GQL = (method, p, body) => api(method, `/api/plugins/nginx-ssl/api${p}`, body);

async function curl(args, timeout = 8) {
  const r = await runCmd("curl", ["-si", "--max-time", String(timeout), ...args]);
  const all = r.stdout;
  const idx = all.indexOf("\r\n\r\n");
  const head = idx >= 0 ? all.slice(0, idx) : all;
  const body = idx >= 0 ? all.slice(idx + 4) : "";
  const statusLine = head.split(/\r?\n/)[0] || "";
  const m = statusLine.match(/HTTP\/[\d.]+\s+(\d+)/);
  const headers = {};
  for (const line of head.split(/\r?\n/).slice(1)) {
    const i = line.indexOf(":");
    if (i > 0) headers[line.slice(0, i).trim().toLowerCase()] = line.slice(i + 1).trim();
  }
  return { status: m ? Number(m[1]) : 0, headers, body, statusLine };
}

async function createTestHost() {
  const key = fs.readFileSync(path.join(os.homedir(), ".ssh", "id_ed25519"), "utf8");
  const created = await api("POST", "/api/hosts", {
    name: "SSL 证书测试主机",
    host: "127.0.0.1",
    port: 22,
    username: "ubuntu",
    authType: "privateKey",
    privateKey: key,
    group: "测试环境",
    notes: "verify-ngssl.mjs 自动化校验本地 SSH 测试主机",
  });
  assert(created.status === 201 && created.json?.host?.id, `创建测试主机失败：${created.status} ${created.text}`);
  return created.json.host;
}

const shQuote = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;

async function installTestSite(name, conf) {
  const r = await sshExec(`
set -e
sudo -n mkdir -p /etc/nginx/sites-available /etc/nginx/sites-enabled
printf '%s' ${shQuote(conf)} | sudo -n tee /etc/nginx/sites-available/${name} >/dev/null
sudo -n chmod 644 /etc/nginx/sites-available/${name}
sudo -n ln -sfn /etc/nginx/sites-available/${name} /etc/nginx/sites-enabled/${name}
sudo -n rm -rf /etc/nginx/ssl/${name}
sudo -n nginx -t 2>&1
ACT=$(systemctl is-active nginx 2>/dev/null || true)
if [ "$ACT" != "active" ] && [ "$ACT" != "reloading" ]; then sudo -n systemctl start nginx; else sudo -n systemctl reload nginx; fi
echo SITE_INSTALLED
`);
  assert(r.code === 0 && r.stdout.includes("SITE_INSTALLED"), `安装测试站点 ${name} 失败：${r.stdout} ${r.stderr}`);
}

async function removeTestSite(name) {
  await sshExec(`
sudo -n rm -f /etc/nginx/sites-enabled/${name} /etc/nginx/sites-available/${name} 2>/dev/null || true
sudo -n rm -rf /etc/nginx/ssl/${name} 2>/dev/null || true
for b in /etc/nginx/.nebula-backups/*-${name}; do [ -e "$b" ] && sudo -n rm -f -- "$b"; done 2>/dev/null || true
sudo -n nginx -t >/dev/null 2>&1 && systemctl is-active nginx >/dev/null 2>&1 && sudo -n systemctl reload nginx >/dev/null 2>&1 || true
`);
}

function findSite(overview, name) {
  return (overview?.sites || []).find((s) => s.name === name) || null;
}

async function main() {
  let opensslTmp = null;
  try {
    await startServer();

    /* 1. 插件注册与索引 */
    await step("插件注册：/api/plugins 含内置 nginx-ssl（builtin=true），contributions 含 native 面板", async () => {
      const list = await api("GET", "/api/plugins");
      assert(list.status === 200, `status=${list.status}`);
      const plugins = list.json?.plugins || [];
      const p = plugins.find((x) => (x.id || x.ID) === "nginx-ssl");
      assert(p, `未找到 nginx-ssl 插件：${JSON.stringify(plugins.map((x) => x.id || x.ID))}`);
      const contrib = await api("GET", "/api/plugins/contributions");
      const panels = contrib.json?.panels || [];
      const panel = panels.find((x) => x.pluginId === "nginx-ssl" || x.id === "nginx-ssl");
      assert(panel, `contributions 未含 nginx-ssl 面板：${JSON.stringify(panels)}`);
      assert(panel.entry === "NginxSslPanel" && panel.title === "SSL 证书", `面板信息不符：${JSON.stringify(panel)}`);
      const idx = await GQL("GET", "/");
      assert(idx.status === 200 && idx.json?.plugin === "nginx-ssl", `API 索引失败：${idx.status} ${idx.text}`);
      return `panel=${panel.id} entry=${panel.entry} order=${panel.order}`;
    });

    const host = await createTestHost();
    hostId = host.id;

    /* 2. 准备测试站点 */
    await step("准备两个测试站点（sites-available + sites-enabled 软链）并 reload nginx", async () => {
      await removeTestSite(SITE1);
      await removeTestSite(SITE2);
      await installTestSite(SITE1, SITE1_CONF);
      await installTestSite(SITE2, SITE2_CONF);
      const c1 = await curl([`http://127.0.0.1:${SITE1_PORT}/`]);
      assert(c1.status === 200 && c1.body.includes("ssltest1ok"), `站点 1 HTTP 异常：${c1.status} ${c1.body.slice(0, 80)}`);
      const c2 = await curl([`http://127.0.0.1:${SITE2_PORT}/`]);
      assert(c2.status === 200 && c2.body.includes("ssltest2ok"), `站点 2 HTTP 异常：${c2.status} ${c2.body.slice(0, 80)}`);
      return `site1=:${SITE1_PORT} site2=:${SITE2_PORT} HTTP 200`;
    });

    /* 3. 初始 overview */
    await step("GET /overview 列出站点且 ssl.enabled=false，summary 正确", async () => {
      const ov = await GQL("GET", `/overview?hostId=${hostId}`);
      assert(ov.status === 200, `overview 失败：${ov.status} ${ov.text}`);
      const s1 = findSite(ov.json, SITE1);
      const s2 = findSite(ov.json, SITE2);
      assert(s1 && s2, `overview 未列出测试站点：${(ov.json.sites || []).map((s) => s.name)}`);
      assert(s1.ssl.enabled === false && s1.ssl.forceHttps === false, `site1 ssl=${JSON.stringify(s1.ssl)}`);
      assert(s2.ssl.enabled === false, `site2 ssl=${JSON.stringify(s2.ssl)}`);
      assert((s1.domains || []).includes("ssl-test1.local"), `site1 domains=${s1.domains}`);
      const sm = ov.json.summary;
      assert(sm.total >= 3 && sm.noSsl >= 3, `summary 异常：${JSON.stringify(sm)}`);
      assert(sm.httpsSites === sm.total - sm.noSsl, `summary https/noSsl 不一致：${JSON.stringify(sm)}`);
      assert(typeof ov.json.certbot?.installed === "boolean", `certbot 字段缺失：${JSON.stringify(ov.json.certbot)}`);
      assert(ov.json.nginxTestOk === true, `nginxTestOk=${ov.json.nginxTestOk} out=${ov.json.nginxTestOut}`);
      return `total=${sm.total} https=${sm.httpsSites} noSsl=${sm.noSsl} certbot=${ov.json.certbot.installed ? ov.json.certbot.version : "未安装"}`;
    });

    /* 4. 自签签发 */
    await step("自签签发 ssl-test1：ok，curl -k https://127.0.0.1:18094/ 握手返回内容", async () => {
      const r = await GQL("POST", "/issue", {
        hostId,
        name: SITE1,
        scope: "sites-available",
        domains: ["ssl-test1.local"],
        method: "self-signed",
      });
      assert(r.status === 200 && r.json?.ok, `issue 失败：${r.status} ${r.text}`);
      assert(r.json.type === "self-signed", `type=${r.json.type}`);
      assert(r.json.cert?.status === "valid", `cert.status=${r.json.cert?.status}`);
      assert((r.json.cert?.issuer || "").includes("ssl-test1.local"), `issuer=${r.json.cert?.issuer}`);
      const ov = await GQL("GET", `/overview?hostId=${hostId}`);
      const s1 = findSite(ov.json, SITE1);
      assert(s1.ssl.enabled === true, `overview ssl.enabled=${s1.ssl.enabled}`);
      assert(s1.ssl.type === "self-signed", `overview type=${s1.ssl.type}`);
      assert((s1.ssl.cert?.issuer || "").includes("ssl-test1.local"), `overview issuer=${s1.ssl.cert?.issuer}`);
      assert(s1.ssl.cert?.status === "valid" && s1.ssl.cert?.daysLeft > 300, `cert=${JSON.stringify(s1.ssl.cert)}`);
      assert(new Date(s1.ssl.cert.notAfter).getTime() > Date.now(), `notAfter 不是未来：${s1.ssl.cert.notAfter}`);
      assert((s1.ssl.cert.sans || []).includes("ssl-test1.local"), `SAN 缺少域名：${s1.ssl.cert.sans}`);
      assert(s1.ssl.forceHttps === false, `forceHttps 应为 false`);
      assert(s1.ssl.certPath === `/etc/nginx/ssl/${SITE1}/cert.pem`, `certPath=${s1.ssl.certPath}`);
      assert(s1.ssl.keyPath === `/etc/nginx/ssl/${SITE1}/privkey.pem`, `keyPath=${s1.ssl.keyPath}`);
      assert(ov.json.summary.httpsSites >= 1 && ov.json.nginxTestOk === true, `summary=${JSON.stringify(ov.json.summary)} nginxTestOk=${ov.json.nginxTestOk}`);
      // 远端文件权限检查
      const perms = await sshExec(`sudo -n stat -c '%a' /etc/nginx/ssl/${SITE1} /etc/nginx/ssl/${SITE1}/privkey.pem /etc/nginx/ssl/${SITE1}/cert.pem | tr '\\n' ' '`);
      assert(perms.stdout.trim() === "700 600 644", `权限异常：${perms.stdout.trim()}`);
      // HTTPS 握手
      const https = await curl(["-k", `https://127.0.0.1:${SITE1_PORT}/`]);
      assert(https.status === 200 && https.body.includes("ssltest1ok"), `HTTPS 请求失败：${https.statusLine} ${https.body.slice(0, 80)}`);
      // HTTP 仍可用（200 回退）
      const http = await curl([`http://127.0.0.1:${SITE1_PORT}/`]);
      assert(http.status === 200 && http.body.includes("ssltest1ok"), `HTTP 请求失败：${http.statusLine} ${http.body.slice(0, 80)}`);
      // 证书文件与 openssl 直接校验
      const ossl = await sshExec(`sudo -n openssl x509 -in /etc/nginx/ssl/${SITE1}/cert.pem -noout -subject -ext subjectAltName`);
      assert(ossl.stdout.includes("CN = ssl-test1.local") && ossl.stdout.includes("DNS:ssl-test1.local"), `openssl 输出异常：${ossl.stdout}`);
      // 备份存在
      const backups = await sshExec(`ls /etc/nginx/.nebula-backups 2>/dev/null | grep -c '${SITE1}' || true`);
      assert(Number(backups.stdout.trim()) >= 1, "未找到站点配置备份");
      return `issuer=${s1.ssl.cert.issuer} daysLeft=${s1.ssl.cert.daysLeft} https=200 perms=${perms.stdout.trim()}`;
    });

    /* 5. 强制 HTTPS 开关 */
    await step("强制 HTTPS：开启后 HTTP 301 → https://；关闭后 HTTP 200", async () => {
      const on = await GQL("POST", "/force-https", { hostId, name: SITE1, scope: "sites-available", enabled: true });
      assert(on.status === 200 && on.json?.ok && on.json.forceHttps === true, `force-https on 失败：${on.status} ${on.text}`);
      const r301 = await curl(["-H", "Host: ssl-test1.local", `http://127.0.0.1:${SITE1_PORT}/abc?x=1`]);
      assert(r301.status === 301, `期望 301，实际 ${r301.statusLine}`);
      assert((r301.headers.location || "").startsWith("https://"), `Location=${r301.headers.location}`);
      assert((r301.headers.location || "").includes("/abc?x=1"), `Location 未保留路径：${r301.headers.location}`);
      const ov1 = await GQL("GET", `/overview?hostId=${hostId}`);
      assert(findSite(ov1.json, SITE1).ssl.forceHttps === true, "overview forceHttps 应为 true");
      const https1 = await curl(["-k", `https://127.0.0.1:${SITE1_PORT}/`]);
      assert(https1.status === 200 && https1.body.includes("ssltest1ok"), `HTTPS 应保持 200：${https1.statusLine}`);

      const off = await GQL("POST", "/force-https", { hostId, name: SITE1, scope: "sites-available", enabled: false });
      assert(off.status === 200 && off.json?.ok && off.json.forceHttps === false, `force-https off 失败：${off.status} ${off.text}`);
      const r200 = await curl([`http://127.0.0.1:${SITE1_PORT}/`]);
      assert(r200.status === 200 && r200.body.includes("ssltest1ok"), `关闭后期望 200，实际 ${r200.statusLine}`);
      const ov2 = await GQL("GET", `/overview?hostId=${hostId}`);
      assert(findSite(ov2.json, SITE1).ssl.forceHttps === false, "overview forceHttps 应为 false");
      // enable / disable 别名端点
      const en = await GQL("POST", "/enable", { hostId, name: SITE1, scope: "sites-available" });
      assert(en.status === 200 && en.json?.forceHttps === true, `enable 端点失败：${en.status} ${en.text}`);
      const r301b = await curl([`http://127.0.0.1:${SITE1_PORT}/`]);
      assert(r301b.status === 301, `enable 后期望 301，实际 ${r301b.statusLine}`);
      const dis = await GQL("POST", "/disable", { hostId, name: SITE1, scope: "sites-available" });
      assert(dis.status === 200 && dis.json?.forceHttps === false, `disable 端点失败：${dis.status} ${dis.text}`);
      const r200b = await curl([`http://127.0.0.1:${SITE1_PORT}/`]);
      assert(r200b.status === 200, `disable 后期望 200，实际 ${r200b.statusLine}`);
      return `on→301 Location=${r301.headers.location} · off→200 · enable/disable 别名可用`;
    });

    /* 6. 上传自定义证书 */
    opensslTmp = fs.mkdtempSync(path.join(os.tmpdir(), "nebula-ngssl-certs-"));
    const customCert = path.join(opensslTmp, "custom-cert.pem");
    const customKey = path.join(opensslTmp, "custom-key.pem");
    const otherKey = path.join(opensslTmp, "other-key.pem");
    const gen1 = await runCmd("openssl", [
      "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-subj", "/CN=custom-test.local",
      "-addext", "subjectAltName=DNS:custom-test.local,DNS:www.custom-test.local",
      "-days", "10", "-keyout", customKey, "-out", customCert,
    ]);
    assert(gen1.code === 0, `生成测试证书失败：${gen1.stderr}`);
    const gen2 = await runCmd("openssl", ["genrsa", "-out", otherKey, "2048"]);
    assert(gen2.code === 0, `生成不匹配私钥失败：${gen2.stderr}`);
    const certPem = fs.readFileSync(customCert, "utf8");
    const keyPem = fs.readFileSync(customKey, "utf8");
    const otherKeyPem = fs.readFileSync(otherKey, "utf8");
    const keyMarker = (keyPem.split("\n")[1] || "KEYLINE").slice(0, 24);

    await step("上传自定义证书到 ssl-test2：type custom、daysLeft≈10、status expiring；HTTPS 生效", async () => {
      const r = await GQL("POST", "/cert", {
        hostId, name: SITE2, scope: "sites-available", certPem, keyPem, chainPem: "",
      });
      assert(r.status === 200 && r.json?.ok, `上传失败：${r.status} ${r.text}`);
      assert(r.json.type === "custom", `type=${r.json.type}`);
      assert(!r.text.includes(keyMarker), "响应中出现了私钥内容");
      const ov = await GQL("GET", `/overview?hostId=${hostId}`);
      const s2 = findSite(ov.json, SITE2);
      assert(s2.ssl.enabled === true, `ssl.enabled=${s2.ssl.enabled}`);
      assert(s2.ssl.type === "custom", `overview type=${s2.ssl.type}`);
      assert(s2.ssl.cert?.daysLeft >= 9 && s2.ssl.cert?.daysLeft <= 10, `daysLeft=${s2.ssl.cert?.daysLeft}`);
      assert(s2.ssl.cert?.status === "expiring", `status=${s2.ssl.cert?.status}`);
      assert((s2.ssl.cert?.sans || []).includes("custom-test.local"), `sans=${s2.ssl.cert?.sans}`);
      assert(ov.json.summary.expiringSoon >= 1, `summary expiringSoon=${ov.json.summary.expiringSoon}`);
      const https = await curl(["-k", `https://127.0.0.1:${SITE2_PORT}/`]);
      assert(https.status === 200 && https.body.includes("ssltest2ok"), `HTTPS 请求失败：${https.statusLine}`);
      const subj = await sshExec(`echo | openssl s_client -connect 127.0.0.1:${SITE2_PORT} 2>/dev/null | openssl x509 -noout -subject`);
      assert(subj.stdout.includes("custom-test.local"), `实际握手证书不对：${subj.stdout}`);
      const mode = await sshExec(`sudo -n stat -c '%a' /etc/nginx/ssl/${SITE2}/privkey.pem /etc/nginx/ssl/${SITE2}/fullchain.pem | tr '\\n' ' '`);
      assert(mode.stdout.trim() === "600 644", `权限异常：${mode.stdout.trim()}`);
      return `daysLeft=${s2.ssl.cert.daysLeft} status=${s2.ssl.cert.status} https=200 keyMode=${mode.stdout.trim()}`;
    });

    await step("上传校验：不匹配私钥 → 400 中文；非法 PEM → 400；缺 hostId → 400", async () => {
      const mismatch = await GQL("POST", "/cert", { hostId, name: SITE2, scope: "sites-available", certPem, keyPem: otherKeyPem });
      assert(mismatch.status === 400, `期望 400，实际 ${mismatch.status} ${mismatch.text}`);
      assert((mismatch.json?.error || "").includes("不匹配"), `错误信息：${mismatch.json?.error}`);
      assert(!mismatch.text.includes(otherKeyPem.split("\n")[1]), "错误响应泄露私钥");
      const badCert = await GQL("POST", "/cert", { hostId, name: SITE2, scope: "sites-available", certPem: "not a pem", keyPem });
      assert(badCert.status === 400 && /PEM/.test(badCert.json?.error || ""), `非法证书：${badCert.status} ${badCert.text}`);
      const badKey = await GQL("POST", "/cert", { hostId, name: SITE2, scope: "sites-available", certPem, keyPem: "garbage-key" });
      assert(badKey.status === 400 && /PEM/.test(badKey.json?.error || ""), `非法私钥：${badKey.status} ${badKey.text}`);
      const noHost = await GQL("POST", "/cert", { name: SITE2, certPem, keyPem });
      assert(noHost.status === 400, `缺 hostId：${noHost.status} ${noHost.text}`);
      // 远端仍为原证书
      const ov = await GQL("GET", `/overview?hostId=${hostId}`);
      assert(findSite(ov.json, SITE2).ssl.cert?.subject.includes("custom-test.local"), "失败上传不应覆盖有效证书");
      return `mismatch=400「${mismatch.json.error}」 invalidCert=400 invalidKey=400`;
    });

    await step("私钥不落本服务磁盘、不出现在 API 响应与审计中", async () => {
      const ov = await GQL("GET", `/overview?hostId=${hostId}`);
      assert(!ov.text.includes(keyMarker), "overview 响应包含私钥");
      const ov2 = await GQL("GET", `/overview?hostId=${hostId}`);
      assert(!ov2.text.includes("PRIVATE KEY"), "overview 响应包含 PRIVATE KEY 字样");
      const audit = await api("GET", `/api/audit?limit=200&hostId=${hostId}`);
      assert(audit.status === 200, `audit status=${audit.status}`);
      assert(!audit.text.includes(keyMarker) && !audit.text.includes("PRIVATE KEY-----"), "审计记录包含私钥内容");
      assert(/SSL:/.test(audit.text), "审计未包含 SSL 插件事件");
      // 本服务数据目录检查：仅 nginx-ssl.json，且不含私钥
      const files = fs.readdirSync(dataDir);
      const metaPath = path.join(dataDir, "nginx-ssl.json");
      assert(fs.existsSync(metaPath), `缺少元数据文件 nginx-ssl.json：${files}`);
      const metaText = fs.readFileSync(metaPath, "utf8");
      assert(!metaText.includes("PRIVATE KEY") && !metaText.includes(keyMarker), "元数据文件包含私钥");
      assert(metaText.includes("custom-test.local") && metaText.includes('"type": "custom"'), `元数据内容异常：${metaText.slice(0, 300)}`);
      const mode = (fs.statSync(metaPath).mode & 0o777).toString(8);
      assert(mode === "600", `nginx-ssl.json 权限=${mode}`);
      // 服务日志也不应含私钥
      const srvLog = fs.readFileSync(SERVER_LOG, "utf8");
      assert(!srvLog.includes(keyMarker), "服务日志包含私钥");
      const audits = (audit.json?.events || []).filter((e) => /SSL:/.test(e.message || ""));
      return `auditEvents=${audits.length} metaMode=${mode} key leak=0`;
    });

    /* 7. 移除 SSL */
    await step("移除 SSL（deleteFiles=true）：overview enabled=false、/etc/nginx/ssl/ssl-test1 目录删除、HTTP 200", async () => {
      const r = await GQL("POST", "/remove", { hostId, name: SITE1, scope: "sites-available", deleteFiles: true });
      assert(r.status === 200 && r.json?.ok, `remove 失败：${r.status} ${r.text}`);
      assert(r.json.dirRemoved === true, `dirRemoved=${r.json.dirRemoved}`);
      const ov = await GQL("GET", `/overview?hostId=${hostId}`);
      const s1 = findSite(ov.json, SITE1);
      assert(s1.ssl.enabled === false && s1.ssl.status === "no-ssl", `移除后 ssl=${JSON.stringify(s1.ssl)}`);
      assert(!s1.ssl.certPath && !s1.ssl.forceHttps, `移除后仍残留字段：${JSON.stringify(s1.ssl)}`);
      const dir = await sshExec(`[ -d /etc/nginx/ssl/${SITE1} ] && echo EXISTS || echo GONE`);
      assert(dir.stdout.includes("GONE"), `/etc/nginx/ssl/${SITE1} 未删除`);
      const http = await curl([`http://127.0.0.1:${SITE1_PORT}/`]);
      assert(http.status === 200 && http.body.includes("ssltest1ok"), `移除后 HTTP 请求失败：${http.statusLine}`);
      // 移除后 meta 记录已删除
      const metaText = fs.readFileSync(path.join(dataDir, "nginx-ssl.json"), "utf8");
      assert(!metaText.includes(`"name": "${SITE1}"`), "元数据记录未删除");
      // 重复移除 → 400 中文
      const again = await GQL("POST", "/remove", { hostId, name: SITE1, scope: "sites-available" });
      assert(again.status === 400 && again.text.includes("未启用 SSL"), `重复移除：${again.status} ${again.text}`);
      return `dirRemoved=true http=200 meta 清理完成`;
    });

    /* 8. 续期 / 自动续期 / webroot 错误路径 */
    await step("续期与自动续期：self-signed/custom 返回 400 中文提示", async () => {
      // 重新为 site1 签发自签以便测试 auto-renew
      const re = await GQL("POST", "/issue", { hostId, name: SITE1, scope: "sites-available", domains: ["ssl-test1.local"], method: "self-signed" });
      assert(re.status === 200 && re.json?.ok, `重新签发失败：${re.status} ${re.text}`);
      const r1 = await GQL("POST", "/renew", { hostId, name: SITE1, scope: "sites-available" });
      assert(r1.status === 400 && (r1.json?.error || "").includes("不支持自动续期"), `self-signed renew：${r1.status} ${r1.text}`);
      const r2 = await GQL("POST", "/renew", { hostId, name: SITE2, scope: "sites-available" });
      assert(r2.status === 400 && (r2.json?.error || "").includes("不支持自动续期"), `custom renew：${r2.status} ${r2.text}`);
      // all=true：无 LE 站点 → 200 空结果（certbot 已安装时）或 400 未安装提示
      const r3 = await GQL("POST", "/renew", { hostId, all: true });
      if (r3.status === 200) {
        assert(r3.json?.ok === true && Array.isArray(r3.json.renewed) && r3.json.renewed.length === 0, `renew all 结果异常：${r3.text}`);
      } else {
        assert(r3.status === 400 && /certbot/.test(r3.json?.error || ""), `renew all 错误：${r3.status} ${r3.text}`);
      }
      return `self-signed=「${r1.json.error}」 · custom=「${r2.json.error}」 · all=${r3.status}`;
    });

    await step("webroot 签发错误路径：内网域名 / 未同意条款 / 未装 certbot 返回 400 中文（不发起真实 ACME 请求）", async () => {
      const local = await GQL("POST", "/issue", {
        hostId, name: SITE1, scope: "sites-available", domains: ["ssl-test1.local"], method: "webroot",
        email: "ops@example.com", agreeTos: true, webroot: "/var/www/html",
      });
      assert(local.status === 400 && /公网|自签/.test(local.json?.error || ""), `内网域名：${local.status} ${local.text}`);
      const noTos = await GQL("POST", "/issue", {
        hostId, name: SITE1, scope: "sites-available", domains: ["www.nebula-ssl-nonexistent.invalid"], method: "webroot",
        email: "ops@example.com", webroot: "/var/www/html",
      });
      assert(noTos.status === 400 && /条款/.test(noTos.json?.error || ""), `未同意条款：${noTos.status} ${noTos.text}`);
      // 公网格式域名 + 已装 certbot 时不应真的打 ACME staging：用 IP 之外的保留域名拦截，或检查未安装
      const ov = await GQL("GET", `/overview?hostId=${hostId}`);
      if (!ov.json.certbot?.installed) {
        const noCb = await GQL("POST", "/issue", {
          hostId, name: SITE1, scope: "sites-available", domains: ["ssl-public-test.example.org"], method: "webroot",
          email: "ops@example.com", agreeTos: true, webroot: "/var/www/html",
        });
        assert(noCb.status === 400 && /未安装 certbot/.test(noCb.json?.error || ""), `未装 certbot：${noCb.status} ${noCb.text}`);
        return `内网域名=400 · 未同意条款=400 · 未装 certbot=「${noCb.json.error}」`;
      }
      // certbot 已安装：使用 .example 保留域名确保在 ACME 之前被本地校验拦截（IsReservedDomain）
      const reserved = await GQL("POST", "/issue", {
        hostId, name: SITE1, scope: "sites-available", domains: ["www.example.com"], method: "webroot",
        email: "ops@example.com", agreeTos: true, webroot: "/var/www/html",
      });
      assert(reserved.status === 400 && /自签/.test(reserved.json?.error || ""), `保留域名：${reserved.status} ${reserved.text}`);
      return `内网域名=400 · 未同意条款=400 · certbot 已安装（${ov.json.certbot.version}）→ 保留域名=400`;
    });

    await step("certbot 状态/安装接口：POST /certbot/install 返回 ok+version（已装则秒回）", async () => {
      const before = await GQL("GET", `/overview?hostId=${hostId}`);
      const wasInstalled = Boolean(before.json?.certbot?.installed);
      const inst = await GQL("POST", "/certbot/install", { hostId });
      assert(inst.status === 200 && inst.json?.ok && inst.json?.installed === true, `install 失败：${inst.status} ${inst.text.slice(0, 500)}`);
      assert(/certbot\s+\d+/i.test(inst.json.version || ""), `version=${inst.json.version}`);
      if (!wasInstalled) certbotInstalledByTest = true;
      const after = await GQL("GET", `/overview?hostId=${hostId}`);
      assert(after.json.certbot.installed === true && after.json.certbot.version === inst.json.version, `overview certbot=${JSON.stringify(after.json.certbot)}`);
      // auto-renew 对已装 certbot：启用/停用 certbot.timer
      const arOn = await GQL("POST", "/auto-renew", { hostId, name: SITE1, scope: "sites-available", enabled: true });
      assert(arOn.status === 200 && arOn.json?.ok && arOn.json.enabled === true, `auto-renew on 失败：${arOn.status} ${arOn.text}`);
      assert(arOn.json.timerEnabled === "enabled", `timerEnabled=${arOn.json.timerEnabled}`);
      const ov2 = await GQL("GET", `/overview?hostId=${hostId}`);
      assert(ov2.json.certbot.autoRenewTimer === true, `autoRenewTimer=${JSON.stringify(ov2.json.certbot)}`);
      // self-signed 站点 autoRenew 标志记录（元数据）但续期仍拒绝
      const arOff = await GQL("POST", "/auto-renew", { hostId, name: SITE1, scope: "sites-available", enabled: false });
      assert(arOff.status === 200 && arOff.json?.ok, `auto-renew off 失败：${arOff.status} ${arOff.text}`);
      return `${wasInstalled ? "此前已安装" : "本次安装"} version=${inst.json.version} timer=${arOn.json.timerEnabled}/${arOn.json.timerActive}`;
    });

    await step("错误场景：缺 hostId 400、不存在主机 404、不存在站点 404、非法站点名 400", async () => {
      const a = await GQL("GET", "/overview");
      assert(a.status === 400 && /hostId/.test(a.json?.error || ""), `缺 hostId：${a.status} ${a.text}`);
      const b = await GQL("GET", "/overview?hostId=does-not-exist");
      assert(b.status === 404, `不存在主机：${b.status} ${b.text}`);
      const c = await GQL("POST", "/force-https", { hostId, name: "no-such-site", scope: "sites-available", enabled: true });
      assert(c.status === 404, `不存在站点：${c.status} ${c.text}`);
      const d = await GQL("POST", "/issue", { hostId, name: "../etc/passwd", scope: "sites-available", domains: ["a.example.com"], method: "self-signed" });
      assert(d.status === 400, `非法名称：${d.status} ${d.text}`);
      const e = await GQL("POST", "/issue", { hostId, name: SITE1, scope: "sites-available", domains: ["127.0.0.1"], method: "self-signed" });
      assert(e.status === 400 && /IP/.test(e.json?.error || ""), `IP 域名：${e.status} ${e.text}`);
      const f = await GQL("GET", "/nope");
      assert(f.status === 404 && /接口不存在/.test(f.json?.error || ""), `未知路径：${f.status} ${f.text}`);
      return `hostId 校验/404/站点 404/注入名称 400/IP 域名 400/未知接口 404 全部通过`;
    });
  } catch (err) {
    fail("未捕获错误", err instanceof Error ? err.stack || err.message : String(err));
  } finally {
    // 清理
    try {
      if (hostId) {
        await removeTestSite(SITE1);
        await removeTestSite(SITE2);
        await api("DELETE", `/api/hosts/${hostId}`).catch(() => {});
      } else {
        await removeTestSite(SITE1);
        await removeTestSite(SITE2);
      }
    } catch {
      /* ignore */
    }
    if (opensslTmp) {
      try {
        fs.rmSync(opensslTmp, { recursive: true, force: true });
      } catch {
        /* ignore */
      }
    }
    await stopServer();
    if (dataDir) {
      try {
        fs.rmSync(dataDir, { recursive: true, force: true });
      } catch {
        /* ignore */
      }
    }
  }

  // 最终清理确认
  await step("清理确认：测试站点与证书目录无残留，nginx -t 通过且服务 running", async () => {
    const r = await sshExec(`
LEFT=''
for n in ssl-test1 ssl-test2; do
  [ -e /etc/nginx/sites-available/$n ] && LEFT="$LEFT avail:$n"
  [ -e /etc/nginx/sites-enabled/$n ] && LEFT="$LEFT enabled:$n"
  [ -e /etc/nginx/ssl/$n ] && LEFT="$LEFT ssl:$n"
done
echo "LEFT=$LEFT"
sudo -n nginx -t >/dev/null 2>&1 && echo TEST_OK || echo TEST_FAIL
systemctl is-active nginx
`);
    assert(r.stdout.includes("LEFT=\n") || /LEFT=\s*\n/.test(r.stdout), `存在残留：${r.stdout}`);
    assert(r.stdout.includes("TEST_OK"), `nginx -t 失败：${r.stdout}`);
    assert(r.stdout.includes("active"), `nginx 未运行：${r.stdout}`);
    return `无残留 · nginx -t OK · nginx active${certbotInstalledByTest ? " · 本次测试安装了 certbot（保留）" : ""}`;
  });

  console.log("\n================ nginx-ssl 后端验证汇总 ================");
  console.log(`PASS: ${passed}  FAIL: ${failed}`);
  if (failures.length) {
    for (const f of failures) console.log(`  ✗ ${f.name} — ${f.detail}`);
  }
  process.exitCode = failed ? 1 : 0;
}

main().catch((err) => {
  console.error("未捕获错误：", err);
  process.exit(1);
});
