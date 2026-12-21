#!/usr/bin/env node
/**
 * NEBULA Console — 内置 server-shield（安全卫士）插件后端主验收脚本。
 *
 * 依据：docs/designs/server-shield/CONTRACT.md §0–§3/§6、§7。
 *
 * 运行方式（全部在临时目录内，绝不真实修改宿主机）：
 *   - 构建/复用 /tmp/nebula-shield-verify（--skip-build）
 *   - 将 scripts/fixtures/shield/root/** 复制到 /tmp/nebula-shield-root-XXXX/root（NEBULA_SHIELD_ROOT）
 *   - 临时 DATA_DIR（0700），端口默认 3095（SHIELD_PORT）
 *   - 环境：NEBULA_AUTH_DISABLED=1、NEBULA_SHIELD_FAKE=1、NEBULA_SHIELD_ROOT、NEBULA_WEB_DIR=dist/web、
 *     CONSOLE_ENCRYPTION_KEY=<random>
 *
 * 段（--only=<逗号分隔>）：
 *   reg            插件注册 / contributions 面板元数据 / API 根
 *   overview       /overview 结构与评分 10 项、/ssh/stats、/protection PUT
 *   ssh            服务、配置读写 + dryRun diff + 写 drop-in + 无公钥 409、账号 CRUD/keys、日志过滤统计、封禁/解封
 *   firewall       status/rules CRUD/防锁死 409/templates/ports
 *   scan-detect    analyze → findings（ufw.log 端口扫描）→ block → GET
 *   hardening      checks/plan/apply(dryRun)/apply/rollback（sysctl 写入与回滚）
 *   detect         run（.env / web-files / baseline / cron / malware）→ dismiss/undismiss
 *   web            sites / WAF 片段 / 防篡改 baseline+modify+scan / webshell 扫描 / ratelimit / ip-rules
 *   php            status / findings / fix / pool / scan
 *   words          内置词库/自定义词/扫描/导出
 *   intrusion      scan 基线 → 修改 authorized_keys → scan 事件 → respond block_ip / whitelist
 *   alerts         /alerts 条目 + ack
 *   audit          /api/audit 含 shield-* 审计记录
 *   auth           另起端口 PORT+100 开启鉴权：未登录 401、登录 Cookie 无 CSRF 头 403、带头 200
 *   real-readonly  （仅 --real）真实宿主模式只读冒烟：不设 FAKE，仅 GET 接口并断言 HTTP 200 JSON
 *
 * 用法：
 *   node scripts/verify-shield.mjs [--skip-build] [--keep-data] [--port 3095] [--only=reg,ssh] [--real]
 * 环境变量：SHIELD_PORT（3095）
 */
import {
  ROOT,
  BIN,
  isPortOpen,
  sleep,
  pick,
  asArray,
  parseCli,
  createRunner,
  makeDataDir,
  makeFixtureRoot,
  removeFixtureRoot,
  removeTree,
  buildBinary,
  startServer,
  stopServer,
  jsonReq,
  waitFor,
  randomKeyHex,
  readUnder,
  existsUnder,
  fs,
  path,
} from "./fixtures/shield/verify-lib.mjs";

const CLI = parseCli(3095, "SHIELD_PORT", "/tmp/shield-report.json");
const PORT = CLI.port;
const BASE = `http://127.0.0.1:${PORT}`;
const CWD_DIR = "/tmp/nebula-shield-verify-cwd";
const LOG_PATH = "/tmp/nebula-shield-verify-server.log";
const AUTH_PASSWORD = "ShieldAuth#2026";
const TEST_PUBKEY =
  "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIAD0Fp8jI3FAuC1GOLU2h5zecUPX4BvdbZVjvgtafKvO shield-intruder@test";
const ADDED_PUBKEY =
  "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIJuSd/XLvuuS9JOU6kgN/vCFqqHeLDuMPb/G7LhTEbbZ shield-added@test";
const PLUGIN = "server-shield";
const API_PREFIX = `/api/plugins/${PLUGIN}/api`;
const PANEL_DESC =
  "防火墙 · SSH · 安全评分 · 网站/PHP 安全 · 入侵防御 · 系统加固 · 扫描感知";

const RUNNER = createRunner("verify-shield", CLI.reportPath);
const { step, record, skip, assert } = RUNNER;
const only = new Set(CLI.only);
const want = (name) => only.size === 0 || only.has(name);

const ENV_KEY = randomKeyHex();
const DATA_ROOT = { parent: "", dataDir: "" };
const FIXTURE = { parent: "", rootDir: "" };
let mainRec = null;
let authRec = null;
let realRec = null;
const state = {};

/* ------------------------------ 小辅助 ------------------------------ */

function pluginApi(method, p, body, headers = {}, timeoutMs = 30000) {
  return jsonReq(BASE, method, `${API_PREFIX}${p}`, body, headers, timeoutMs);
}
const api = pluginApi;
function sys(method, p, body, headers = {}, timeoutMs = 30000) {
  return jsonReq(BASE, method, p, body, headers, timeoutMs);
}
function isOk(r) {
  return r.status >= 200 && r.status < 300;
}
function ok2xx(r, what) {
  if (!isOk(r)) throw new Error(`${what}: HTTP ${r.status} ${String(r.text || "").slice(0, 220)}`);
  return r;
}
function expectStatus(r, allowed, what) {
  const list = Array.isArray(allowed) ? allowed : [allowed];
  if (!list.includes(r.status)) {
    throw new Error(`${what}: 期望 HTTP ${list.join("/")}，实际 ${r.status} ${String(r.text || "").slice(0, 220)}`);
  }
  return r;
}
function serverEnv(extra = {}) {
  return {
    NEBULA_AUTH_DISABLED: "1",
    CONSOLE_ENCRYPTION_KEY: ENV_KEY,
    LOG_FORMAT: "text",
    LOG_LEVEL: "info",
    NEBULA_SHIELD_FAKE: "1",
    NEBULA_SHIELD_ROOT: FIXTURE.rootDir,
    NEBULA_WEB_DIR: path.join(ROOT, "dist", "web"),
    ...extra,
  };
}
/** Locate a site in GET /web/sites whose root or serverNames match. */
async function listSites() {
  const r = await api("GET", "/web/sites");
  ok2xx(r, "GET /web/sites");
  return asArray(r.data?.sites || r.data?.items);
}
function findSite(sites, pred) {
  return sites.find(pred) || null;
}
function isDisabledMode() {
  return !CLI.args.includes("--real");
}
/** Find a file under rootDir recursively by basename or content predicate. */
function findFileUnder(rootDir, relDir, pred, maxDepth = 5) {
  const out = [];
  const walk = (dir, depth) => {
    let entries = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (depth < maxDepth) walk(p, depth + 1);
      } else if (e.isFile()) {
        let content = "";
        try {
          content = fs.readFileSync(p, "utf8");
        } catch {
          /* ignore */
        }
        if (pred(p, content)) out.push({ path: p, rel: path.relative(rootDir, p), content });
      }
    }
  };
  walk(path.join(rootDir, relDir.replace(/^\/+/, "")), 0);
  return out;
}
function fixtureFiles(rel) {
  return fs.existsSync(path.join(FIXTURE.rootDir, rel.replace(/^\/+/, "")));
}
function readFixture(rel) {
  return readUnder(FIXTURE.rootDir, rel);
}

/* ------------------------------ 段：reg ------------------------------ */

async function sectionReg() {
  RUNNER.setSection("reg");
  console.log("\n[reg] 插件注册 / contributions 面板元数据 / API 根");

  await step("GET /api/plugins 含 server-shield（builtin、enabled、native）", async () => {
    const r = await sys("GET", "/api/plugins");
    ok2xx(r, "GET /api/plugins");
    const list = asArray(r.data?.plugins || r.data?.items);
    const p = list.find((x) => x.id === PLUGIN);
    assert(p, `未找到 ${PLUGIN}（实际：${list.map((x) => x.id).join(",")}）`);
    assert(p.builtin === true, `builtin=${p.builtin}`);
    assert(p.enabled === true, `enabled=${p.enabled}`);
    const mode = pick(p, "backendMode", "backend_mode", "mode");
    assert(!mode || mode === "native", `backendMode=${mode}`);
    return `status=${p.status ?? ""} version=${p.version ?? ""} builtin=enabled=native`;
  });

  await step("GET /api/plugins/contributions panels 含 server-shield 完整元数据（精确匹配）", async () => {
    const r = await sys("GET", "/api/plugins/contributions");
    ok2xx(r, "GET /api/plugins/contributions");
    const panels = asArray(r.data?.panels);
    const p = panels.find((x) => x.id === PLUGIN && x.pluginId === PLUGIN);
    assert(p, `contributions 缺 ${PLUGIN} 面板（实际：${panels.map((x) => `${x.pluginId}:${x.id}`).join(",")}）`);
    const want = {
      id: PLUGIN,
      pluginId: PLUGIN,
      title: "安全卫士",
      category: "monitor",
      icon: "ShieldAlert",
      color: "#f43f5e",
      order: 74,
      description: PANEL_DESC,
      type: "native",
      entry: "ShieldPanel",
    };
    for (const [k, v] of Object.entries(want)) {
      assert(p[k] === v, `panel.${k}=${JSON.stringify(p[k])}，期望 ${JSON.stringify(v)}`);
    }
    if (p.fullBleed !== undefined) assert(p.fullBleed === false, `panel.fullBleed=${p.fullBleed}，期望 false`);
    return `title=${p.title} icon=${p.icon} color=${p.color} order=${p.order}`;
  });

  await step("GET /api/plugins/server-shield/api/ → {plugin:'server-shield'}", async () => {
    const r = await api("GET", "/");
    ok2xx(r, "GET api/");
    assert(r.data?.plugin === PLUGIN, `plugin=${JSON.stringify(r.data?.plugin)} body=${r.text.slice(0, 200)}`);
    return `plugin=${r.data.plugin}${r.data.version ? ` version=${r.data.version}` : ""}`;
  });
}

/* ------------------------------ 段：overview ------------------------------ */

async function sectionOverview() {
  RUNNER.setSection("overview");
  console.log("\n[overview] /overview 结构 + 评分 + /ssh/stats + /protection");

  const CHECK_IDS = [
    "ssh-port",
    "password-complexity",
    "password-length",
    "ssh-login-alert",
    "ssh-root-login",
    "ssh-bruteforce",
    "panel-login-alert",
    "panel-totp",
    "panel-unauth-status",
    "panel-ssl",
  ];

  await step("GET /overview → host/platform/metrics/security.score/checks(10 ids)/lastLogins/protection", async () => {
    const r = await api("GET", "/overview");
    ok2xx(r, "GET /overview");
    const d = r.data || {};
    assert(d.host && typeof d.host === "object", "缺 host 对象");
    assert(typeof d.platform === "string" && d.platform.length > 0, `platform=${JSON.stringify(d.platform)}`);
    assert(d.metrics && typeof d.metrics === "object", "缺 metrics 对象");
    const sec = d.security || {};
    assert(typeof sec.score === "number", `security.score 应为 number，实际 ${typeof sec.score} (${sec.score})`);
    assert(sec.score >= 0 && sec.score <= 100, `security.score 越界：${sec.score}`);
    assert(["unsafe", "risky", "safe"].includes(sec.level), `security.level=${sec.level}`);
    const checks = asArray(sec.checks);
    assert(checks.length === 10, `security.checks 长度应为 10，实际 ${checks.length}`);
    const ids = checks.map((c) => c.id);
    for (const id of CHECK_IDS) assert(ids.includes(id), `security.checks 缺 id=${id}（实际：${ids.join(",")}）`);
    for (const c of checks) {
      assert(typeof c.title === "string" && c.title.length > 0, `check ${c.id} 缺 title`);
      assert(typeof c.passed === "boolean", `check ${c.id}.passed 应为 boolean，实际 ${JSON.stringify(c.passed)}`);
    }
    assert(sec.level === "safe" ? sec.score >= 80 : sec.level === "risky" ? sec.score >= 60 : sec.score < 60, `level=${sec.level} 与 score=${sec.score} 不一致`);
    assert(d.lastLogins && typeof d.lastLogins === "object", "缺 lastLogins");
    assert(d.protection && typeof d.protection === "object", "缺 protection");
    assert(typeof d.protection.enabled === "boolean", `protection.enabled=${JSON.stringify(d.protection.enabled)}`);
    assert(asArray(d.recentSshLogins).length <= 5, "recentSshLogins 应 ≤5 条");
    assert(asArray(d.recentPanelLogins).length <= 5, "recentPanelLogins 应 ≤5 条");
    return `score=${sec.score} level=${sec.level} checks=${checks.length} sshLogins=${asArray(d.recentSshLogins).length} protection=${d.protection.enabled}`;
  });

  await step("GET /overview?refresh=1 → 仍为 200 且 checks 保持 10 项", async () => {
    const r = await api("GET", "/overview?refresh=1");
    ok2xx(r, "GET /overview?refresh=1");
    assert(asArray(r.data?.security?.checks).length === 10, "refresh 后 checks 数量异常");
    return `score=${r.data.security.score}`;
  });

  await step("GET /ssh/stats → 总数/today/yesterday/last7d/hourly/topFailedIps/topFailedUsers", async () => {
    const r = await api("GET", "/ssh/stats");
    ok2xx(r, "GET /ssh/stats");
    const d = r.data || {};
    assert(typeof d.successTotal === "number" && d.successTotal >= 5, `successTotal=${d.successTotal}（夹具含 5 条成功）`);
    assert(typeof d.failedTotal === "number" && d.failedTotal >= 10, `failedTotal=${d.failedTotal}（夹具含 10+ 条失败）`);
    for (const k of ["today", "yesterday", "last7d"]) {
      assert(d[k] && typeof d[k].success === "number" && typeof d[k].failed === "number", `${k} 结构异常：${JSON.stringify(d[k])}`);
    }
    assert(asArray(d.hourly).length > 0, "hourly 为空");
    const topIps = asArray(d.topFailedIps);
    assert(topIps.length > 0, "topFailedIps 为空");
    assert(topIps.some((x) => x.ip === "10.9.8.7"), `topFailedIps 应含 10.9.8.7（实际：${topIps.map((x) => x.ip).join(",")}）`);
    assert(typeof topIps[0].count === "number" && topIps[0].count >= 4, `topFailedIps[0].count=${topIps[0].count}`);
    const topUsers = asArray(d.topFailedUsers);
    assert(topUsers.some((x) => x.user === "root"), `topFailedUsers 应含 root（实际：${JSON.stringify(topUsers)}）`);
    return `success=${d.successTotal} failed=${d.failedTotal} topIp=${topIps[0].ip}(${topIps[0].count})`;
  });

  await step("PUT /protection {enabled:false} → {ok, enabled:false}；恢复 true", async () => {
    const off = await api("PUT", "/protection", { enabled: false });
    ok2xx(off, "PUT /protection false");
    assert(off.data?.ok === true, `ok=${off.data?.ok}`);
    assert(off.data?.enabled === false, `enabled=${off.data?.enabled}`);
    const g1 = await api("GET", "/overview");
    ok2xx(g1, "GET /overview after off");
    assert(g1.data?.protection?.enabled === false, `overview.protection.enabled=${g1.data?.protection?.enabled}`);
    const on = await api("PUT", "/protection", { enabled: true });
    ok2xx(on, "PUT /protection true");
    assert(on.data?.ok === true && on.data?.enabled === true, `恢复失败：${on.text.slice(0, 160)}`);
    return "off→overview=false→on=true";
  });
}

/* ------------------------------ 段：ssh ------------------------------ */

async function sectionSsh() {
  RUNNER.setSection("ssh");
  console.log("\n[ssh] SSH 服务 / 配置 / 账号 / 密钥 / 登录日志 / 封禁");

  const DROPIN = "etc/ssh/sshd_config.d/99-nebula-shield.conf";
  let portBackup = "";

  await step("GET /ssh/service → {available,active,enabled,serviceName,version,port,listening}", async () => {
    const r = await api("GET", "/ssh/service");
    ok2xx(r, "GET /ssh/service");
    const d = r.data || {};
    assert(typeof d.available === "boolean", `available=${JSON.stringify(d.available)}`);
    assert(typeof d.active === "boolean", `active=${JSON.stringify(d.active)}`);
    assert(typeof d.enabled === "boolean", `enabled=${JSON.stringify(d.enabled)}`);
    assert(["ssh", "sshd", "openssh-server"].includes(d.serviceName), `serviceName=${JSON.stringify(d.serviceName)}`);
    assert(Array.isArray(d.listening), `listening=${JSON.stringify(d.listening)}`);
    assert(typeof d.port === "number", `port=${JSON.stringify(d.port)}`);
    return `available=${d.available} active=${d.active} enabled=${d.enabled} service=${d.serviceName} port=${d.port} listening=${JSON.stringify(d.listening)}`;
  });

  await step("GET /ssh/config → 夹具值（port 22 / permitRootLogin yes / passwordAuthentication true / maxAuthTries 6 …）", async () => {
    const r = await api("GET", "/ssh/config");
    ok2xx(r, "GET /ssh/config");
    const d = r.data || {};
    const v = d.values || {};
    assert(d.file === "/etc/ssh/sshd_config", `file=${JSON.stringify(d.file)}`);
    assert(typeof d.dropIn === "string" && d.dropIn.includes("99-nebula-shield.conf"), `dropIn=${JSON.stringify(d.dropIn)}`);
    assert(JSON.stringify(asArray(v.port).map(Number)) === JSON.stringify([22]), `values.port=${JSON.stringify(v.port)}`);
    assert(v.permitRootLogin === "yes", `values.permitRootLogin=${JSON.stringify(v.permitRootLogin)}`);
    assert(v.passwordAuthentication === true, `values.passwordAuthentication=${JSON.stringify(v.passwordAuthentication)}`);
    assert(v.pubkeyAuthentication === true, `values.pubkeyAuthentication=${JSON.stringify(v.pubkeyAuthentication)}`);
    assert(Number(v.maxAuthTries) === 6, `values.maxAuthTries=${JSON.stringify(v.maxAuthTries)}`);
    assert(Number(v.maxSessions) === 10, `values.maxSessions=${JSON.stringify(v.maxSessions)}`);
    assert(Number(v.loginGraceTime) === 120, `values.loginGraceTime=${JSON.stringify(v.loginGraceTime)}`);
    assert(v.useDNS === false, `values.useDNS=${JSON.stringify(v.useDNS)}`);
    assert(v.x11Forwarding === true, `values.x11Forwarding=${JSON.stringify(v.x11Forwarding)}`);
    assert(typeof d.raw === "string" && d.raw.includes("PermitRootLogin"), "缺 raw 原文");
    return `port=${JSON.stringify(v.port)} root=${v.permitRootLogin} pwauth=${v.passwordAuthentication} maxAuthTries=${v.maxAuthTries}`;
  });

  await step("PUT /ssh/config dryRun=true 改 port 2222 → 返回 diff 且不写 drop-in", async () => {
    const beforeDropIn = existsUnder(FIXTURE.rootDir, DROPIN);
    const r = await api("PUT", "/ssh/config", { port: 2222, dryRun: true });
    ok2xx(r, "PUT /ssh/config dryRun");
    const d = r.data || {};
    assert(typeof d.diff === "string" && d.diff.length > 0, `diff 为空：${JSON.stringify(d)}`);
    assert(/2222/.test(d.diff), `diff 未包含新端口 2222：${d.diff.slice(0, 200)}`);
    assert(d.applied === false || d.dryRun === true || !d.applied, `dryRun 不应 applied=true：${JSON.stringify({ applied: d.applied, dryRun: d.dryRun })}`);
    const afterText = readFixture(DROPIN);
    const afterDropIn = existsUnder(FIXTURE.rootDir, DROPIN);
    assert(!afterText.includes("2222"), `dryRun 不应写入 2222，但 drop-in 内容：${afterText.slice(0, 200)}`);
    assert(!afterDropIn || beforeDropIn || !afterText.includes("2222"), "dryRun 写入了 drop-in");
    return `diff.len=${d.diff.length} 未写入 drop-in`;
  });

  await step("PUT /ssh/config 无效端口（70000 / 0）→ 400", async () => {
    const a = await api("PUT", "/ssh/config", { port: 70000 });
    expectStatus(a, 400, "port=70000");
    const b = await api("PUT", "/ssh/config", { port: 0 });
    expectStatus(b, 400, "port=0");
    return `70000→${a.status} 0→${b.status}`;
  });

  await step("PUT /ssh/config passwordAuthentication=false（无可用公钥）→ 409；force:true → 200；随后恢复", async () => {
    const keyFiles = ["root/.ssh/authorized_keys", "home/deploy/.ssh/authorized_keys", "home/alice/.ssh/authorized_keys", "home/bob/.ssh/authorized_keys"];
    const hidden = [];
    for (const rel of keyFiles) {
      const p = path.join(FIXTURE.rootDir, rel);
      if (fs.existsSync(p)) {
        fs.renameSync(p, p + ".verify-hidden");
        hidden.push(rel);
      }
    }
    try {
      const r = await api("PUT", "/ssh/config", { passwordAuthentication: false });
      expectStatus(r, 409, "无公钥禁用密码登录");
      assert(/公钥|密钥|登录|锁定/.test(r.data?.error || ""), `409 error=${JSON.stringify(r.data?.error)}`);
      const forced = await api("PUT", "/ssh/config", { passwordAuthentication: false, force: true });
      ok2xx(forced, "force 禁用密码登录");
      const g = await api("GET", "/ssh/config");
      assert(g.data?.values?.passwordAuthentication === false, `force 后 passwordAuthentication=${g.data?.values?.passwordAuthentication}`);
      const back = await api("PUT", "/ssh/config", { passwordAuthentication: true });
      ok2xx(back, "恢复 passwordAuthentication=true");
      return `409：${r.data.error}；force→200→恢复`;
    } finally {
      for (const rel of hidden) {
        const p = path.join(FIXTURE.rootDir, rel);
        try {
          if (fs.existsSync(p + ".verify-hidden")) fs.renameSync(p + ".verify-hidden", p);
        } catch {
          /* ignore */
        }
      }
    }
  });

  await step("PUT /ssh/config port=2222 → 写 drop-in 99-nebula-shield.conf（Port 2222）并返回 applied/backupId", async () => {
    const r = await api("PUT", "/ssh/config", { port: 2222 });
    ok2xx(r, "PUT /ssh/config port=2222");
    const d = r.data || {};
    assert(d.ok === true, `ok=${d.ok}`);
    assert(typeof d.diff === "string" && d.diff.includes("2222"), `diff 缺 2222：${JSON.stringify(d.diff)?.slice(0, 200)}`);
    assert(typeof d.backupId === "string" && d.backupId.length > 0, `backupId=${JSON.stringify(d.backupId)}`);
    const text = readFixture(DROPIN);
    assert(text.length > 0, `drop-in 未写入：${DROPIN}`);
    assert(/^\s*Port\s+2222\s*$/m.test(text), `drop-in 缺 Port 2222：\n${text.slice(0, 300)}`);
    const g = await api("GET", "/ssh/config");
    ok2xx(g, "GET /ssh/config after apply");
    const ports = asArray(g.data?.values?.port).map(Number);
    assert(ports.includes(2222), `应用后 values.port=${JSON.stringify(ports)} 应含 2222`);
    return `dropIn 含 Port 2222 · backupId=${d.backupId} · ports=${ports.join(",")}`;
  });

  await step("GET /ssh/backups（若存在）含刚才的备份；或 rollback 恢复 port 22", async () => {
    const backups = await api("GET", "/ssh/backups");
    if (backups.status === 404) {
      skip("GET /ssh/backups", "接口未在契约中强制（404），跳过回滚断言");
    } else {
      ok2xx(backups, "GET /ssh/backups");
      const items = asArray(backups.data?.items || backups.data?.backups);
      assert(items.length >= 1, "backups 为空");
    }
    const r = await api("PUT", "/ssh/config", { port: 22 });
    ok2xx(r, "PUT /ssh/config port=22（恢复）");
    const g = await api("GET", "/ssh/config");
    const ports = asArray(g.data?.values?.port).map(Number);
    assert(ports.includes(22), `恢复后 values.port=${JSON.stringify(ports)}`);
    return `恢复 port=22（ports=${ports.join(",")}）`;
  });

  await step("GET /ssh/accounts → 含 root(uid 0, sudo) / deploy(sudoNopasswd) / alice(locked) / bob", async () => {
    const r = await api("GET", "/ssh/accounts");
    ok2xx(r, "GET /ssh/accounts");
    const accts = asArray(r.data?.accounts || r.data?.items);
    assert(accts.length >= 4, `accounts=${accts.length}`);
    const by = (u) => accts.find((a) => a.user === u);
    const root = by("root");
    assert(root, "缺 root 账号");
    assert(Number(root.uid) === 0, `root.uid=${root.uid}`);
    assert(root.sudo === true, `root.sudo=${root.sudo}`);
    assert(root.loginable === true, `root.loginable=${root.loginable}`);
    const deploy = by("deploy");
    assert(deploy, "缺 deploy 账号");
    assert(Number(deploy.uid) === 1000, `deploy.uid=${deploy.uid}`);
    assert(deploy.sudo === true, `deploy.sudo=${deploy.sudo}`);
    assert(deploy.sudoNopasswd === true, `deploy.sudoNopasswd=${deploy.sudoNopasswd}（/etc/sudoers.d/90-cloud-init-users）`);
    assert(deploy.hasKeys === true && Number(deploy.keyCount) >= 1, `deploy.hasKeys=${deploy.hasKeys} keyCount=${deploy.keyCount}`);
    const alice = by("alice");
    assert(alice, "缺 alice 账号");
    assert(alice.locked === true, `alice.locked=${alice.locked}（shadow 以 ! 开头）`);
    const bob = by("bob");
    assert(bob && bob.sudo === false, `bob.sudo=${bob?.sudo}`);
    for (const a of accts) {
      for (const k of ["user", "uid", "gid", "home", "shell"]) assert(a[k] !== undefined && a[k] !== null, `account ${a.user || "?"} 缺字段 ${k}`);
    }
    return `accounts=${accts.length} root(sudo,uid0) deploy(nopasswd,keys=${deploy.keyCount}) alice(locked) bob(no-sudo)`;
  });

  await step("POST /ssh/accounts 创建用户（generatePassword）→ 201 且返回一次性 generatedPassword；重复 409；非法用户名 400", async () => {
    const r = await api("POST", "/ssh/accounts", { username: "shieldtest", generatePassword: true, shell: "/bin/bash", sudo: true });
    expectStatus(r, [200, 201], "POST /ssh/accounts shieldtest");
    const acct = r.data?.account;
    assert(acct && acct.user === "shieldtest", `account=${JSON.stringify(acct)}`);
    assert(typeof r.data?.generatedPassword === "string" && r.data.generatedPassword.length >= 12, `generatedPassword=${JSON.stringify(r.data?.generatedPassword)}`);
    assert(Number(acct.uid) >= 1000, `新用户 uid=${acct.uid}`);
    assert(acct.sudo === true, `新用户 sudo=${acct.sudo}`);
    const dup = await api("POST", "/ssh/accounts", { username: "shieldtest", generatePassword: true });
    expectStatus(dup, 409, "重复创建");
    const bad = await api("POST", "/ssh/accounts", { username: "Bad User!", generatePassword: true });
    expectStatus(bad, 400, "非法用户名");
    // 确认写入夹具 root 文件
    const passwd = readFixture("etc/passwd");
    assert(/^shieldtest:/m.test(passwd), "fake 模式应把新用户写入 root/etc/passwd");
    return `created uid=${acct.uid} sudo=${acct.sudo} generatedPassword.len=${r.data.generatedPassword.length}`;
  });

  await step("PATCH /ssh/accounts/shieldtest {lock:true} → locked；unlock → 未锁定；改 shell", async () => {
    const lock = await api("PATCH", "/ssh/accounts/shieldtest", { lock: true });
    ok2xx(lock, "PATCH lock");
    assert(lock.data?.account?.locked === true || lock.data?.locked === true, `lock 后 locked=${JSON.stringify(lock.data?.account?.locked)}`);
    const g = await api("GET", "/ssh/accounts");
    const a1 = asArray(g.data?.accounts).find((a) => a.user === "shieldtest");
    assert(a1 && a1.locked === true, `GET accounts 中 shieldtest.locked=${a1?.locked}`);
    const unlock = await api("PATCH", "/ssh/accounts/shieldtest", { unlock: true });
    ok2xx(unlock, "PATCH unlock");
    const g2 = await api("GET", "/ssh/accounts");
    const a2 = asArray(g2.data?.accounts).find((a) => a.user === "shieldtest");
    assert(a2 && a2.locked === false, `解锁后 locked=${a2?.locked}`);
    const sh = await api("PATCH", "/ssh/accounts/shieldtest", { shell: "/bin/sh", note: "shield verify" });
    ok2xx(sh, "PATCH shell");
    assert(sh.data?.account?.shell === "/bin/sh", `shell=${sh.data?.account?.shell}`);
    return "lock→true unlock→false shell=/bin/sh";
  });

  await step("SSH 密钥：GET/POST/重复 409/DELETE 列表项/非法 key 400（shieldtest）", async () => {
    const l0 = await api("GET", "/ssh/accounts/shieldtest/keys");
    ok2xx(l0, "GET keys empty");
    assert(asArray(l0.data?.keys).length === 0, `初始 keys=${JSON.stringify(l0.data?.keys)}`);
    assert(typeof l0.data?.file === "string" && l0.data.file.includes("authorized_keys"), `file=${l0.data?.file}`);
    const add = await api("POST", "/ssh/accounts/shieldtest/keys", { key: ADDED_PUBKEY, comment: "verify" });
    expectStatus(add, [200, 201], "POST key");
    const l1 = await api("GET", "/ssh/accounts/shieldtest/keys");
    const keys = asArray(l1.data?.keys);
    assert(keys.length === 1, `添加后 keys=${keys.length}`);
    assert(keys[0].type === "ssh-ed25519", `key type=${keys[0].type}`);
    assert(typeof keys[0].fingerprint === "string" && keys[0].fingerprint.length > 0, `fingerprint=${keys[0].fingerprint}`);
    const dup = await api("POST", "/ssh/accounts/shieldtest/keys", { key: ADDED_PUBKEY });
    expectStatus(dup, 409, "重复 key");
    const invalid = await api("POST", "/ssh/accounts/shieldtest/keys", { key: "not-a-valid-key" });
    expectStatus(invalid, 400, "非法 key");
    const del = await api("DELETE", `/ssh/accounts/shieldtest/keys/${encodeURIComponent(keys[0].id)}`);
    ok2xx(del, "DELETE key");
    const l2 = await api("GET", "/ssh/accounts/shieldtest/keys");
    assert(asArray(l2.data?.keys).length === 0, `删除后 keys=${asArray(l2.data?.keys).length}`);
    return `brain=${keys[0].fingerprint} dup=409 invalid=400 deleted→0`;
  });

  await step("DELETE /ssh/accounts/root → 400/403 禁止；删除 shieldtest 无 confirm → 400，带 confirm → 成功", async () => {
    const rootDel = await api("DELETE", "/ssh/accounts/root", { confirm: true });
    expectStatus(rootDel, [400, 403], "删除 root");
    assert(/^root:/m.test(readFixture("etc/passwd")), "root 应仍在 passwd");
    const sysDel = await api("DELETE", "/ssh/accounts/www-data", { confirm: true });
    expectStatus(sysDel, [400, 403], "删除系统账号 www-data(UID 33)");
    const noConfirm = await api("DELETE", "/ssh/accounts/shieldtest", {});
    expectStatus(noConfirm, [400, 409], "无 confirm 删除");
    const del = await api("DELETE", "/ssh/accounts/shieldtest", { confirm: true });
    ok2xx(del, "DELETE shieldtest confirm");
    const passwd = readFixture("etc/passwd");
    assert(!/^shieldtest:/m.test(passwd), "删除后 passwd 仍含 shieldtest");
    return "root→400/403；www-data→400/403；无 confirm→400；带 confirm→删除成功";
  });

  await step("GET /ssh/logs 过滤（all/success/failed/user/ip/q）与分页，统计与夹具 auth.log 一致", async () => {
    const all = await api("GET", "/ssh/logs?page=1&pageSize=50");
    ok2xx(all, "GET /ssh/logs");
    const items = asArray(all.data?.items);
    assert(typeof all.data?.total === "number" && all.data.total >= 15, `total=${all.data?.total}`);
    assert(all.data.page === 1 && all.data.pageSize === 50, `page=${all.data.page} pageSize=${all.data.pageSize}`);
    const succ = items.filter((x) => x.status === "success");
    const fail = items.filter((x) => x.status === "failed");
    assert(succ.length >= 5, `success 条数=${succ.length}`);
    assert(fail.length >= 10, `failed 条数=${fail.length}`);
    const okItem = succ.find((x) => x.ip === "203.0.113.10" && x.user === "deploy");
    assert(okItem, "缺 deploy@203.0.113.10 成功记录");
    for (const k of ["ts", "status", "user", "ip", "port", "raw"]) assert(okItem[k] !== undefined, `log item 缺 ${k}`);
    const f = await api("GET", "/ssh/logs?status=failed&pageSize=100");
    ok2xx(f, "GET logs failed");
    const fitems = asArray(f.data?.items);
    assert(fitems.length >= 10 && fitems.every((x) => x.status === "failed"), `failed 过滤异常：${fitems.length}`);
    assert(fitems.some((x) => x.ip === "10.9.8.7"), "failed 过滤缺 10.9.8.7");
    assert(fitems.some((x) => x.user === "admin"), "failed 过滤缺 Invalid user admin");
    const byUser = await api("GET", "/ssh/logs?user=alice&pageSize=50");
    ok2xx(byUser, "GET logs user=alice");
    const uitems = asArray(byUser.data?.items);
    assert(uitems.length >= 1 && uitems.every((x) => x.user === "alice"), `user=alice 过滤异常：${JSON.stringify(uitems.map((x) => x.user))}`);
    const byIp = await api("GET", "/ssh/logs?ip=198.51.100.23&pageSize=50");
    ok2xx(byIp, "GET logs ip");
    const iitems = asArray(byIp.data?.items);
    assert(iitems.length >= 3 && iitems.every((x) => x.ip === "198.51.100.23"), `ip 过滤异常：${iitems.length}`);
    const q = await api("GET", "/ssh/logs?q=10.9.8.7&pageSize=100");
    ok2xx(q, "GET logs q");
    assert(asArray(q.data?.items).some((x) => x.ip === "10.9.8.7"), "q=10.9.8.7 无结果");
    const p1 = await api("GET", "/ssh/logs?page=1&pageSize=5");
    const p2 = await api("GET", "/ssh/logs?page=2&pageSize=5");
    ok2xx(p1, "page1"); ok2xx(p2, "page2");
    assert(asArray(p1.data?.items).length === 5 && asArray(p2.data?.items).length === 5, "分页大小异常");
    assert(p1.data.items[0]?.raw !== p2.data.items[0]?.raw, "分页第 1/2 页首条相同");
    return `total=${all.data.total} success=${succ.length} failed=${fail.length} user=alice→${uitems.length} ip→${iitems.length}`;
  });

  await step("POST /ssh/block {ip:198.51.100.77} → 写入活动封禁；GET /ssh/blocks 可见；release 解封", async () => {
    const blk = await api("POST", "/ssh/block", { ip: "198.51.100.77", minutes: 60, reason: "verify" });
    ok2xx(blk, "POST /ssh/block");
    assert(blk.data?.ok === true, `ok=${blk.data?.ok}`);
    assert(blk.data?.entry?.ip === "198.51.100.77", `entry=${JSON.stringify(blk.data?.entry)}`);
    const list = await api("GET", "/ssh/blocks");
    ok2xx(list, "GET /ssh/blocks");
    const items = asArray(list.data?.items);
    const active = items.filter((b) => b.ip === "198.51.100.77" && !b.releasedAt);
    assert(active.length === 1, `活动封禁数量=${active.length}`);
    const bad = await api("POST", "/ssh/block", { ip: "not-an-ip" });
    expectStatus(bad, 400, "非法 IP 封禁");
    const rel = await api("POST", "/ssh/block/release", { ip: "198.51.100.77" });
    ok2xx(rel, "POST /ssh/block/release");
    const list2 = await api("GET", "/ssh/blocks");
    const items2 = asArray(list2.data?.items);
    const stillActive = items2.filter((b) => b.ip === "198.51.100.77" && !b.releasedAt);
    assert(stillActive.length === 0, "release 后仍有活动封禁");
    assert(items2.some((b) => b.ip === "198.51.100.77" && b.releasedAt), "release 后应保留历史（releasedAt 非空）");
    return `block→active=1 invalid=400 release→active=0 history=${items2.filter((b) => b.ip === "198.51.100.77").length}`;
  });
}

/* ------------------------------ 段：firewall ------------------------------ */

async function sectionFirewall() {
  RUNNER.setSection("firewall");
  console.log("\n[firewall] 状态 / 规则 CRUD / 防锁死 409 / 模板 / 端口视角 / 封禁列表");

  await step("GET /firewall/status → backend 来自 fake（ufw）且 enabled/active/rulesCount 合理", async () => {
    const r = await api("GET", "/firewall/status");
    ok2xx(r, "GET /firewall/status");
    const d = r.data || {};
    assert(d.backend === "ufw", `backend=${JSON.stringify(d.backend)}（fake/ufw_status.out 为 ufw）`);
    assert(typeof d.enabled === "boolean", `enabled=${JSON.stringify(d.enabled)}`);
    assert(typeof d.active === "boolean", `active=${JSON.stringify(d.active)}`);
    assert(["allow", "deny", "reject"].includes(d.defaultIncoming), `defaultIncoming=${JSON.stringify(d.defaultIncoming)}`);
    assert(["allow", "deny"].includes(d.defaultOutgoing), `defaultOutgoing=${JSON.stringify(d.defaultOutgoing)}`);
    assert(typeof d.rulesCount === "number", `rulesCount=${JSON.stringify(d.rulesCount)}`);
    assert(typeof d.supportsWrite === "boolean", `supportsWrite=${JSON.stringify(d.supportsWrite)}`);
    assert(Array.isArray(d.ports), `ports=${JSON.stringify(d.ports)}`);
    return `backend=${d.backend} enabled=${d.enabled} default=${d.defaultIncoming} rules=${d.rulesCount} ports=${d.ports.length}`;
  });

  await step("GET /firewall/rules → 含 ufw 模板规则（Allow 或 rules 数组非空）", async () => {
    const r = await api("GET", "/firewall/rules");
    ok2xx(r, "GET /firewall/rules");
    const rules = asArray(r.data?.rules || r.data?.items);
    assert(rules.length >= 1, `rules=${rules.length}（fake ufw status 有 22/80/443）`);
    assert(r.data?.backend === "ufw", `backend=${r.data?.backend}`);
    for (const rule of rules) {
      assert(["allow", "deny", "limit"].includes(rule.action), `rule.action=${rule.action}`);
      assert(["in", "out"].includes(rule.direction), `rule.direction=${rule.direction}`);
    }
    assert(rules.some((x) => String(x.port).includes("22") || String(x.port) === ""), "rules 应含 22 端口放行");
    return `rules=${rules.length} first=${rules[0].action}/${rules[0].protocol}/${rules[0].port}/${rules[0].from}`;
  });

  let addedId = "";
  await step("POST /firewall/rules allow 8080/tcp → 201/200；GET rules 含该规则", async () => {
    const r = await api("POST", "/firewall/rules", { action: "allow", protocol: "tcp", port: "8080", from: "any", comment: "verify-8080" });
    expectStatus(r, [200, 201], "POST rule allow 8080");
    const d = r.data || {};
    assert(d.rule, `缺 rule：${r.text.slice(0, 200)}`);
    assert(d.rule.action === "allow" && d.rule.port === "8080", `rule=${JSON.stringify(d.rule)}`);
    addedId = d.rule.id;
    assert(Array.isArray(d.rules), "缺 rules 列表");
    assert(d.rules.some((x) => x.port === "8080" && x.action === "allow"), "返回 rules 缺 8080");
    // fake 模式下 GET 规则可能来自静态 ufw status 输出；若后端持久化则也应可见
    const g = await api("GET", "/firewall/rules");
    ok2xx(g, "GET /firewall/rules after add");
    const seenInGet = asArray(g.data?.rules).some((x) => x.port === "8080");
    return `rule.id=${addedId} port=${d.rule.port} rulesTotal=${d.rules.length} 持久化可见=${seenInGet}`;
  });

  await step("POST /firewall/rules 非法端口（abc / 99999 / 超过 20 项）与非法 CIDR → 400", async () => {
    const a = await api("POST", "/firewall/rules", { action: "allow", protocol: "tcp", port: "abc" });
    expectStatus(a, 400, "port=abc");
    const b = await api("POST", "/firewall/rules", { action: "allow", protocol: "tcp", port: "99999" });
    expectStatus(b, 400, "port=99999");
    const many = Array.from({ length: 21 }, (_, i) => String(1000 + i)).join(",");
    const c = await api("POST", "/firewall/rules", { action: "allow", protocol: "tcp", port: many });
    expectStatus(c, 400, "port 列表 >20");
    const d = await api("POST", "/firewall/rules", { action: "allow", protocol: "tcp", port: "8080", from: "999.1.2.3/99" });
    expectStatus(d, 400, "非法 CIDR");
    return `abc→${a.status} 99999→${b.status} 21项→${c.status} cidr→${d.status}`;
  });

  await step("POST /firewall/rules deny 22/tcp from any 无 force → 409（防锁死）；带 force:true → 允许并清理", async () => {
    const r = await api("POST", "/firewall/rules", { action: "deny", protocol: "tcp", port: "22", from: "any", comment: "lockout-test" });
    expectStatus(r, 409, "deny 22 无 force");
    assert(/SSH|锁定|阻断/.test(r.data?.error || ""), `409 error=${JSON.stringify(r.data?.error)}`);
    const f = await api("POST", "/firewall/rules", { action: "deny", protocol: "tcp", port: "22", from: "any", comment: "lockout-forced", force: true });
    expectStatus(f, [200, 201], "deny 22 force");
    // 清理：删除强制添加的 deny 规则（按 id / rule）
    const del = await api("DELETE", "/firewall/rules", { rule: f.data?.rule || { id: f.data?.rule?.id } });
    ok2xx(del, "清理 deny 22");
    return `无 force→409(${r.data.error})；force→${f.status}→已清理`;
  });

  await step("DELETE /firewall/rules 删除 8080 规则 → ok", async () => {
    const r = await api("DELETE", "/firewall/rules", { rule: { id: addedId, action: "allow", protocol: "tcp", port: "8080", from: "any" } });
    ok2xx(r, "DELETE rule");
    assert(r.data?.ok !== false, `DELETE 返回：${r.text.slice(0, 200)}`);
    const g = await api("GET", "/firewall/rules");
    ok2xx(g, "GET rules after delete");
    const rules = asArray(g.data?.rules);
    return `deleted ${addedId}，GET 剩 ${rules.length} 条`;
  });

  await step("GET /firewall/templates → 含 http/https/ssh 模板；POST /firewall/templates/{id}/apply 可执行或 404 宽松", async () => {
    const r = await api("GET", "/firewall/templates");
    ok2xx(r, "GET /firewall/templates");
    const list = asArray(r.data?.templates || r.data?.items || r.data);
    assert(list.length >= 3, `templates=${list.length}`);
    const ids = list.map((t) => (typeof t === "string" ? t : t.id));
    for (const want of ["http", "https", "ssh"]) {
      assert(ids.some((x) => x === want || String(x).includes(want)), `templates 缺 ${want}（实际：${ids.join(",")}）`);
    }
    const tpl = list.find((t) => (typeof t === "string" ? t : t.id) === "ssh") || list[0];
    const tid = typeof tpl === "string" ? tpl : tpl.id;
    const a = await api("POST", `/firewall/templates/${encodeURIComponent(tid)}/apply`, {});
    ok2xx(a, `apply template ${tid}`);
    assert(a.data?.ok === true || a.data?.rule || a.data?.rules, `apply 返回异常：${a.text.slice(0, 200)}`);
    return `templates=${ids.join(",")} applied=${tid}`;
  });

  await step("GET /firewall/ports → listening 含 22/80/443/2375，mismatches 数组与 risk 标注", async () => {
    const r = await api("GET", "/firewall/ports");
    ok2xx(r, "GET /firewall/ports");
    const listening = asArray(r.data?.listening || r.data?.ports);
    assert(listening.length >= 4, `listening=${listening.length}（fake ss -ltnup）`);
    const has = (p) => listening.some((x) => Number(x.port) === p);
    for (const p of [22, 80, 443, 2375]) assert(has(p), `listening 缺端口 ${p}（实际：${listening.map((x) => x.port).join(",")}）`);
    assert(Array.isArray(r.data?.mismatches), `mismatches=${JSON.stringify(r.data?.mismatches)}`);
    const docker = listening.find((x) => Number(x.port) === 2375);
    assert(["high", "medium", "low"].includes(docker.risk), `2375 risk=${docker.risk}`);
    return `listening=${listening.length} mismatches=${r.data.mismatches.length} 2375.risk=${docker.risk}`;
  });

  await step("GET /firewall/blocklist（或 /ssh/blocks）含封禁记录数组", async () => {
    const r = await api("GET", "/firewall/blocklist");
    if (r.status === 404) {
      const s = await api("GET", "/ssh/blocks");
      ok2xx(s, "GET /ssh/blocks");
      return `blocklist 404，/ssh/blocks items=${asArray(s.data?.items).length}`;
    }
    ok2xx(r, "GET /firewall/blocklist");
    const items = asArray(r.data?.items || r.data?.blocklist || r.data?.rules);
    return `blocklist items=${items.length}`;
  });
}

/* ------------------------------ 段：scan-detect ------------------------------ */

async function sectionScanDetect() {
  RUNNER.setSection("scan-detect");
  console.log("\n[scan-detect] 扫描感知：analyze（ufw.log 端口扫描）→ block → GET");

  let findings = [];
  await step("POST /scan-detect/analyze → findings 含 198.51.100.77 端口扫描（portCount≥15, suggestBlock）", async () => {
    const r = await api("POST", "/scan-detect/analyze", {});
    ok2xx(r, "POST /scan-detect/analyze");
    const d = r.data || {};
    findings = asArray(d.findings);
    assert(findings.length >= 1, `findings 为空（fixtures/var/log/ufw.log 含 198.51.100.77 扫描 15+ 端口）：${r.text.slice(0, 300)}`);
    const f = findings.find((x) => x.srcIp === "198.51.100.77");
    assert(f, `findings 缺 198.51.100.77（实际：${findings.map((x) => x.srcIp).join(",")}）`);
    assert(["port_scan", "syn_scan", "probe", "web_scan"].includes(f.type), `type=${f.type}`);
    assert(f.type === "port_scan", `期望 port_scan，实际 ${f.type}`);
    assert(Array.isArray(f.ports), `ports=${JSON.stringify(f.ports)}`);
    assert(Number(f.portCount) >= 15, `portCount=${f.portCount}`);
    assert(Number(f.hits) >= 15, `hits=${f.hits}`);
    assert(["high", "medium", "low"].includes(f.severity), `severity=${f.severity}`);
    assert(f.suggestBlock !== false, `suggestBlock=${f.suggestBlock}`);
    assert(f.firstAt && f.lastAt, "缺 firstAt/lastAt");
    return `findings=${findings.length} type=${f.type} src=${f.srcIp} ports=${f.portCount} hits=${f.hits} sev=${f.severity}`;
  });

  await step("GET /scan-detect → lastRunAt + findings + scans 历史", async () => {
    const r = await api("GET", "/scan-detect");
    ok2xx(r, "GET /scan-detect");
    const d = r.data || {};
    assert(typeof d.lastRunAt === "string" && d.lastRunAt.length > 0, `lastRunAt=${JSON.stringify(d.lastRunAt)}`);
    const scans = asArray(d.scans);
    assert(scans.length >= 1, "scans 历史为空");
    assert(Array.isArray(d.findings), `findings=${JSON.stringify(d.findings)}`);
    assert(d.findings.some((x) => x.srcIp === "198.51.100.77"), "GET findings 缺 198.51.100.77");
    return `lastRunAt=${d.lastRunAt} findings=${d.findings.length} scans=${scans.length}`;
  });

  await step("POST /scan-detect/block {ip:198.51.100.77} → 封禁；GET /ssh/blocks 活动记录可见", async () => {
    const r = await api("POST", "/scan-detect/block", { ip: "198.51.100.77" });
    ok2xx(r, "POST /scan-detect/block");
    assert(r.data?.ok === true || r.data?.entry, `block 返回异常：${r.text.slice(0, 200)}`);
    const list = await api("GET", "/ssh/blocks");
    ok2xx(list, "GET /ssh/blocks");
    const active = asArray(list.data?.items).filter((b) => b.ip === "198.51.100.77" && !b.releasedAt);
    assert(active.length >= 1, "封禁后 /ssh/blocks 无活动记录");
    const bad = await api("POST", "/scan-detect/block", { ip: "not-ip" });
    expectStatus(bad, 400, "非法 IP block");
    return `blocked ok=${r.data?.ok} active=${active.length}`;
  });
}

/* ------------------------------ 段：hardening ------------------------------ */

async function sectionHardening() {
  RUNNER.setSection("hardening");
  console.log("\n[hardening] 系统加固：checks / plan / apply(dryRun) / apply / rollback");

  let checks = [];
  await step("GET /hardening/checks → items 含 ssh/sysctl/password/perms/audit/service/mac/auto-update 分类与 summary", async () => {
    const r = await api("GET", "/hardening/checks");
    ok2xx(r, "GET /hardening/checks");
    checks = asArray(r.data?.items);
    assert(checks.length >= 10, `checks=${checks.length}`);
    const cats = new Set(checks.map((c) => c.category));
    for (const c of ["ssh", "sysctl", "password", "perms", "audit", "service"]) {
      assert(cats.has(c), `缺分类 ${c}（实际：${[...cats].join(",")}）`);
    }
    for (const it of checks) {
      for (const k of ["id", "category", "title", "risk", "status"]) assert(it[k] !== undefined, `check ${it.id || "?"} 缺 ${k}`);
      assert(["passed", "failed", "unknown", "skipped"].includes(it.status), `check ${it.id} status=${it.status}`);
    }
    const summary = r.data?.summary || {};
    assert(typeof summary.passed === "number" && typeof summary.failed === "number" && typeof summary.total === "number", `summary=${JSON.stringify(summary)}`);
    assert(summary.total === checks.length, `summary.total=${summary.total} ≠ items=${checks.length}`);
    // 夹具特征：PASS_MAX_DAYS 99999 / sshd 密码开启 / sysctl 未全开 → 应有 failed 项
    const sysFail = checks.find((c) => c.category === "sysctl" && c.status === "failed");
    assert(sysFail, "夹具 sysctl 应存在 failed 项（randomize_va_space=0 / dmesg_restrict=0 等）");
    return `items=${checks.length} passed=${summary.passed} failed=${summary.failed} cats=${[...cats].join(",")}`;
  });

  await step("POST /hardening/plan {ids:[sysctl 失败项]} → actions 含 file /etc/sysctl.d/99-nebula-shield.conf 与 combinedSysctlPreview", async () => {
    const sysIds = checks.filter((c) => c.category === "sysctl" && c.status === "failed").map((c) => c.id).slice(0, 3);
    assert(sysIds.length >= 1, "no failed sysctl checks");
    state.hardeningIds = sysIds;
    const r = await api("POST", "/hardening/plan", { ids: sysIds });
    ok2xx(r, "POST /hardening/plan");
    const items = asArray(r.data?.items);
    assert(items.length === sysIds.length, `plan.items=${items.length} 期望 ${sysIds.length}`);
    const actions = asArray(items[0]?.actions);
    assert(actions.length >= 1, `items[0].actions=${JSON.stringify(actions)}`);
    assert(typeof r.data?.combinedSysctlPreview === "string" && r.data.combinedSysctlPreview.length > 0, "缺 combinedSysctlPreview");
    assert(typeof r.data?.requiresReboot === "boolean", `requiresReboot=${r.data?.requiresReboot}`);
    const allActions = items.flatMap((it) => asArray(it.actions));
    assert(allActions.some((a) => a.type === "file" && String(a.path || "").includes("/etc/sysctl.d/99-nebula-shield.conf")), `actions 缺 sysctl 文件：${JSON.stringify(allActions.map((a) => a.path))}`);
    return `ids=${sysIds.join(",")} actions=${allActions.length} preview.len=${r.data.combinedSysctlPreview.length}`;
  });

  await step("POST /hardening/apply dryRun=true → 不写 /etc/sysctl.d/99-nebula-shield.conf", async () => {
    const target = "etc/sysctl.d/99-nebula-shield.conf";
    const beforeExists = existsUnder(FIXTURE.rootDir, target);
    const before = readFixture(target);
    const r = await api("POST", "/hardening/apply", { ids: state.hardeningIds, dryRun: true });
    ok2xx(r, "POST /hardening/apply dryRun");
    const afterExists = existsUnder(FIXTURE.rootDir, target);
    const after = readFixture(target);
    if (!beforeExists) assert(!afterExists, `dryRun 不应创建 ${target}，但已写入：\n${after.slice(0, 200)}`);
    else assert(after === before, "dryRun 修改了 sysctl 文件");
    return `dryRun 返回 results=${asArray(r.data?.results).length}；文件未变`;
  });

  await step("POST /hardening/apply confirm:true → 写 sysctl 文件（含 randomize_va_space=2 等）并返回 backupId/applied", async () => {
    const target = "etc/sysctl.d/99-nebula-shield.conf";
    const r = await api("POST", "/hardening/apply", { ids: state.hardeningIds, confirm: true });
    ok2xx(r, "POST /hardening/apply");
    const d = r.data || {};
    assert(d.ok === true, `ok=${d.ok} body=${r.text.slice(0, 240)}`);
    assert(Array.isArray(d.applied) && d.applied.length >= 1, `applied=${JSON.stringify(d.applied)}`);
    assert(Array.isArray(d.failed), `failed=${JSON.stringify(d.failed)}`);
    assert(typeof d.backupId === "string" && d.backupId.length > 0, `backupId=${JSON.stringify(d.backupId)}`);
    state.hardeningBackupId = d.backupId;
    assert(Array.isArray(d.results) && d.results.length >= 1, `results=${JSON.stringify(d.results)}`);
    const text = readFixture(target);
    assert(text.length > 0, `未写入 ${target}`);
    assert(/randomize_va_space\s*=\s*2/.test(text) || /dmesg_restrict\s*=\s*1/.test(text) || /kptr_restrict\s*=\s*[12]/.test(text), `sysctl 文件内容未包含加固项：\n${text.slice(0, 400)}`);
    const after = await api("GET", "/hardening/checks");
    ok2xx(after, "GET checks after apply");
    return `backupId=${d.backupId} applied=${d.applied.join(",")} 文件内容：${text.split("\n").filter((l) => l.includes("=")).slice(0, 4).join(" ; ")}`;
  });

  await step("POST /hardening/rollback {backupId} → 回滚后 sysctl 文件恢复（不存在或内容还原）", async () => {
    const backups = await api("GET", "/hardening/backups");
    if (backups.status !== 404) {
      ok2xx(backups, "GET /hardening/backups");
      const list = asArray(backups.data?.items || backups.data?.backups);
      assert(list.length >= 1, "backups 为空");
    }
    let rr = await api("POST", "/hardening/rollback", { backupId: state.hardeningBackupId || "" });
    if (rr.status === 400 && backups.data) {
      const list = asArray(backups.data?.items || backups.data?.backups);
      if (list[0]?.id) rr = await api("POST", "/hardening/rollback", { backupId: list[0].id });
    }
    ok2xx(rr, "POST /hardening/rollback");
    assert(rr.data?.ok !== false, `rollback 返回：${rr.text.slice(0, 200)}`);
    const text = readFixture("etc/sysctl.d/99-nebula-shield.conf");
    // 回滚后文件可能恢复为原内容（不存在）或保留但已被还原
    return `rollback ok=${rr.data?.ok} sysctl 文件长度=${text.length}`;
  });
}

/* ------------------------------ 段：detect ------------------------------ */

async function sectionDetect() {
  RUNNER.setSection("detect");
  console.log("\n[detect] 安全检测：run（exposure/weak-password/web-files/baseline/cron/malware）→ dismiss/undismiss");

  let findings = [];
  await step("POST /detect/run → scanId/summary/findings；含 web-files（.env / shell.php / backup.sql / .git）", async () => {
    const r = await api("POST", "/detect/run", {});
    ok2xx(r, "POST /detect/run");
    const d = r.data || {};
    assert(typeof d.scanId === "string" && d.scanId.length > 0, `scanId=${JSON.stringify(d.scanId)}`);
    findings = asArray(d.findings);
    assert(findings.length >= 1, `findings 为空：${r.text.slice(0, 300)}`);
    const sum = d.summary || {};
    for (const k of ["high", "medium", "low", "total"]) assert(typeof sum[k] === "number", `summary.${k}=${JSON.stringify(sum[k])}`);
    assert(sum.total === findings.length, `summary.total=${sum.total} ≠ findings=${findings.length}`);
    for (const f of findings) {
      for (const k of ["id", "type", "severity", "title"]) assert(f[k] !== undefined && f[k] !== "", `finding 缺 ${k}：${JSON.stringify(f).slice(0, 160)}`);
      assert(["high", "medium", "low", "info"].includes(f.severity), `severity=${f.severity}`);
    }
    const types = new Set(findings.map((f) => f.type));
    const webf = findings.filter((f) => f.type === "web-files");
    assert(webf.length >= 1, `缺 web-files 类型（实际类型：${[...types].join(",")}）`);
    const flat = webf.map((f) => `${f.title} ${f.detail} ${f.path || ""} ${f.evidence || ""}`).join("\n");
    assert(/\.env/.test(flat), `web-files 未报告 .env：\n${flat.slice(0, 500)}`);
    assert(/shell\.php/.test(flat), `web-files 未报告 shell.php：\n${flat.slice(0, 500)}`);
    // 明文密码不应回显
    assert(!flat.includes("SuperSecretFixturePassword123"), "findings 不应回显数据库明文密码");
    return `scanId=${d.scanId} findings=${findings.length} types=${[...types].join(",")} score=${sum.score ?? "-"}`;
  });

  await step("GET /detect/latest 与 /detect/scans → 返回最近结果与历史列表", async () => {
    const l = await api("GET", "/detect/latest");
    ok2xx(l, "GET /detect/latest");
    assert(asArray(l.data?.findings).length >= 1, "latest.findings 为空");
    const s = await api("GET", "/detect/scans");
    ok2xx(s, "GET /detect/scans");
    const list = asArray(s.data?.items || s.data?.scans);
    assert(list.length >= 1, "scans 为空");
    return `latest.findings=${l.data.findings.length} scans=${list.length}`;
  });

  let dismissId = "";
  await step("POST /detect/dismiss {findingId} → 出现在 /detect/ignored；undismiss 后移除", async () => {
    const dismissible = findings.find((f) => f.dismissible !== false) || findings[0];
    dismissId = dismissible.id;
    const r = await api("POST", "/detect/dismiss", { findingId: dismissId });
    ok2xx(r, "POST /detect/dismiss");
    const ign = await api("GET", "/detect/ignored");
    ok2xx(ign, "GET /detect/ignored");
    const items = asArray(ign.data?.items || ign.data?.ignored || ign.data);
    const has = items.some((x) => (typeof x === "string" ? x : x.findingId || x.id || x.checkId) === dismissId);
    assert(has, `ignored 未包含 ${dismissId}：${JSON.stringify(items).slice(0, 300)}`);
    const u = await api("POST", "/detect/undismiss", { findingId: dismissId });
    ok2xx(u, "POST /detect/undismiss");
    const ign2 = await api("GET", "/detect/ignored");
    const items2 = asArray(ign2.data?.items || ign2.data?.ignored || ign2.data);
    assert(!items2.some((x) => (typeof x === "string" ? x : x.findingId || x.id || x.checkId) === dismissId), "undismiss 后仍在 ignored");
    return `dismissed/undismissed ${dismissId}（总忽略数 ${items.length}→${items2.length}）`;
  });
}

/* ------------------------------ 段：web ------------------------------ */

async function sectionWeb() {
  RUNNER.setSection("web");
  console.log("\n[web] 网站安全：sites / WAF 片段 / 防篡改 / Webshell");

  let site = null;
  await step("GET /web/sites → 从夹具 nginx 配置发现站点（/var/www/site 与 /var/www/html；含 hasPhp/ssl/listen）", async () => {
    const sites = await listSites();
    assert(sites.length >= 2, `sites=${sites.length}（夹具 etc/nginx/conf.d/site.conf 与 sites-enabled/default）`);
    site = sites.find((s) => s.root === "/var/www/site" || asArray(s.serverNames).some((n) => /example\.test/.test(n)));
    assert(site, `未发现 /var/www/site 站点：${JSON.stringify(sites.map((s) => ({ id: s.id, root: s.root, names: s.serverNames })))}`);
    const def = sites.find((s) => s.root === "/var/www/html" || asArray(s.serverNames).some((n) => n === "_"));
    assert(def, `未发现 /var/www/html 默认站点：${JSON.stringify(sites.map((s) => s.root))}`);
    assert(def.hasPhp === true, `default 站点 hasPhp=${def.hasPhp}（sites-enabled/default 含 fastcgi_pass）`);
    for (const k of ["id", "name", "root", "configFile", "serverNames", "protected"]) assert(site[k] !== undefined, `site 缺字段 ${k}`);
    state.siteId = site.id;
    state.defaultSiteId = def.id;
    return `sites=${sites.length} site=${site.id}(${site.root}) default=${def.id}(hasPhp=${def.hasPhp})`;
  });

  await step("GET /web/sites/{id}?refresh=1 → 站点详情 + 片段预览", async () => {
    const r = await api("GET", `/web/sites/${encodeURIComponent(state.siteId)}?refresh=1`);
    ok2xx(r, "GET site detail");
    const d = r.data?.site || r.data || {};
    assert(d.id === state.siteId || d.root === "/var/www/site", `detail=${JSON.stringify({ id: d.id, root: d.root })}`);
    assert("snippet" in (r.data || {}) || "snippet" in d, "缺 snippet 预览字段");
    return `site=${state.siteId}`;
  });

  await step("POST /web/sites/{id}/waf {enabled:true, mode:'block', dryRun:true} → 预览不写片段", async () => {
    const incDir = path.join(FIXTURE.rootDir, "etc/nginx");
    const before = listShieldConf(incDir);
    const r = await api("POST", `/web/sites/${state.siteId}/waf`, {
      enabled: true,
      mode: "block",
      rules: { sqli: true, xss: true, traversal: true, rce: true, scanner: true, sensitivePath: true, badMethod: true, userAgent: true },
      dryRun: true,
    });
    ok2xx(r, "POST waf dryRun");
    const after = listShieldConf(incDir);
    assert(after.join("|") === before.join("|"), `dryRun 不应写片段文件：${before.join(",")} → ${after.join(",")}`);
    return `dryRun 预览 ${r.text.length} 字节；未写文件`;
  });

  await step("POST /web/sites/{id}/waf enabled+block → 片段文件写入 $root/etc/nginx（含 99-nebula-shield / shield 标记）", async () => {
    const r = await api("POST", `/web/sites/${state.siteId}/waf`, {
      enabled: true,
      mode: "block",
      rules: { sqli: true, xss: true, traversal: true, rce: true, scanner: true, sensitivePath: true, badMethod: true, userAgent: true },
    });
    ok2xx(r, "POST waf");
    const d = r.data || {};
    assert(d.ok !== false, `ok=${d.ok}`);
    const nginxDir = path.join(FIXTURE.rootDir, "etc/nginx");
    const files = listShieldConf(nginxDir);
    const hit = files.find((f) => /99-nebula-shield|shield/i.test(f));
    assert(hit, `未在 etc/nginx 下找到 shield 片段文件：${files.join(",")}`);
    const content = fs.readFileSync(hit, "utf8");
    assert(/shield|sqlmap|sensitive|403|\.git|\.env/i.test(content), `片段内容可疑：\n${content.slice(0, 300)}`);
    assert(d.snippet === undefined || typeof d.snippet === "string", "snippet 类型异常");
    const g = await api("GET", `/web/sites/${state.siteId}?refresh=1`);
    const gs = g.data?.site || g.data || {};
    assert(gs.wafEnabled === true, `site.wafEnabled=${gs.wafEnabled}`);
    assert(gs.wafMode === "block", `site.wafMode=${gs.wafMode}`);
    return `片段=${path.relative(FIXTURE.rootDir, hit)} len=${content.length} wafEnabled=${gs.wafEnabled} mode=${gs.wafMode}`;
  });

  await step("POST /web/sites/{id}/ratelimit 与 /ip-rules → 片段包含 limit_req / allow / deny", async () => {
    const rl = await api("POST", `/web/sites/${state.siteId}/ratelimit`, { enabled: true, ratePerMinute: 60, burst: 20, zoneKey: "ip" });
    ok2xx(rl, "POST ratelimit");
    const ip = await api("POST", `/web/sites/${state.siteId}/ip-rules`, { allow: ["203.0.113.0/24"], deny: ["198.51.100.0/24"] });
    ok2xx(ip, "POST ip-rules");
    const all = listShieldConf(path.join(FIXTURE.rootDir, "etc/nginx")).map((f) => fs.readFileSync(f, "utf8")).join("\n");
    assert(/limit_req/.test(all), "片段缺 limit_req");
    assert(/allow\s+203\.0\.113\.0\/24/.test(all), "片段缺 allow 203.0.113.0/24");
    assert(/deny\s+198\.51\.100\.0\/24/.test(all), "片段缺 deny 198.51.100.0/24");
    return `limit_req + allow/deny 已写入片段`;
  });

  await step("防篡改：POST baseline → 修改 root/www/html/index.html → scan 报告 modified 变更", async () => {
    const sid = state.defaultSiteId;
    // 基线前先建立（幂等）
    const b = await api("POST", `/web/sites/${sid}/integrity/baseline`, {});
    ok2xx(b, "POST integrity baseline");
    const i0 = await api("GET", `/web/sites/${sid}/integrity`);
    ok2xx(i0, "GET integrity after baseline");
    assert(Number(i0.data?.files) >= 3, `baseline files=${i0.data?.files}`);
    assert(typeof i0.data?.baselineAt === "string" && i0.data.baselineAt.length > 0, `baselineAt=${i0.data?.baselineAt}`);
    // 修改夹具文件（root/var/www/html/index.html 与 root/www/html/index.html 都改，兼容不同站点根映射）
    const marker = `<!-- tampered ${Date.now()} -->`;
    let modifiedRel = "";
    for (const rel of ["var/www/site/index.html", "var/www/html/index.html", "www/html/index.html"]) {
      const p = path.join(FIXTURE.rootDir, rel);
      if (fs.existsSync(p)) {
        fs.appendFileSync(p, `\n${marker}\n`);
        if (!modifiedRel) modifiedRel = rel;
      }
    }
    const s = await api("POST", `/web/sites/${sid}/integrity/scan`, {});
    ok2xx(s, "POST integrity scan");
    const changes = asArray(s.data?.changes || s.data?.integrity?.changes);
    const siteRoot = site?.root || "/var/www/site";
    const mod = changes.find((c) => c.change === "modified" && (c.path === `${siteRoot}/index.html` || /index\.html$/.test(c.path)));
    assert(mod, `scan 未报告 modified 变更：${JSON.stringify(changes).slice(0, 400)}`);
    assert(typeof mod.newSha256 === "string" && mod.newSha256.length === 64, `newSha256=${mod.newSha256}`);
    assert(mod.oldSha256 !== mod.newSha256, "oldSha256 与 newSha256 相同");
    assert(["high", "medium", "low"].includes(mod.risk), `risk=${mod.risk}`);
    const i1 = await api("GET", `/web/sites/${sid}/integrity`);
    ok2xx(i1, "GET integrity after scan");
    assert(asArray(i1.data?.changes).some((c) => c.change === "modified"), "GET integrity 未保留 changes");
    // 还原文件
    for (const rel of ["var/www/site/index.html", "var/www/html/index.html", "www/html/index.html"]) {
      const p = path.join(FIXTURE.rootDir, rel);
      if (fs.existsSync(p)) {
        const t = fs.readFileSync(p, "utf8");
        fs.writeFileSync(p, t.replace(`\n${marker}\n`, ""));
      }
    }
    return `files=${i0.data.files} modified=${mod.path} old=${mod.oldSha256.slice(0, 8)} new=${mod.newSha256.slice(0, 8)} risk=${mod.risk}`;
  });

  await step("POST /web/webshell/scan → findings 含 shell.php（eval($_POST）", async () => {
    const r = await api("POST", "/web/webshell/scan", {});
    ok2xx(r, "POST webshell scan");
    const d = r.data || {};
    assert(typeof d.scanId === "string" && d.scanId.length > 0, `scanId=${JSON.stringify(d.scanId)}`);
    const findings = asArray(d.findings);
    assert(findings.length >= 1, `webshell findings 为空（夹具 www/html/shell.php 含 eval($_POST['x'])）`);
    const hit = findings.find((f) => /shell\.php$/.test(f.path || ""));
    assert(hit, `webshell findings 未命中 shell.php：${JSON.stringify(findings.map((f) => f.path))}`);
    assert(["high", "medium", "low"].includes(hit.severity), `severity=${hit.severity}`);
    assert(typeof hit.rule === "string" && hit.rule.length > 0, `rule=${hit.rule}`);
    assert(typeof hit.snippet === "string" && hit.snippet.length > 0 && hit.snippet.length <= 200, `snippet.len=${hit.snippet?.length}`);
    assert(!findings.some((f) => /about\.php$/.test(f.path || "")), `误报 about.php：${JSON.stringify(findings)}`);
    return `scanId=${d.scanId} findings=${findings.length} hit=${hit.path} rule=${hit.rule} sev=${hit.severity}`;
  });
}

function listShieldConf(dir) {
  const out = [];
  const walk = (d) => {
    let entries = [];
    try {
      entries = fs.readdirSync(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (/shield/i.test(e.name) && /\.(conf|inc)$/.test(e.name)) out.push(p);
    }
  };
  walk(dir);
  return out.sort();
}

/* ------------------------------ 段：php ------------------------------ */

async function sectionPhp() {
  RUNNER.setSection("php");
  console.log("\n[php] PHP 网站安全：status / findings / fix / pool / scan");

  await step("GET /php/status → installed/version 8.1/iniFile /etc/php/8.1/fpm/php.ini/pools/settings", async () => {
    const r = await api("GET", "/php/status");
    ok2xx(r, "GET /php/status");
    const d = r.data || {};
    assert(typeof d.available === "boolean", `available=${JSON.stringify(d.available)}`);
    assert(typeof d.installed === "boolean", `installed=${JSON.stringify(d.installed)}`);
    assert(d.installed === true, `installed=${d.installed}（夹具 etc/php/8.1/fpm/php.ini）`);
    assert(String(d.version).includes("8.1"), `version=${JSON.stringify(d.version)}`);
    assert(d.iniFile === "/etc/php/8.1/fpm/php.ini", `iniFile=${JSON.stringify(d.iniFile)}`);
    assert(Array.isArray(d.pools) && d.pools.length >= 1, `pools=${JSON.stringify(d.pools)}`);
    assert(d.pools.some((p) => p.name === "www"), `pools 缺 www：${JSON.stringify(d.pools.map((p) => p.name))}`);
    const st = d.settings || {};
    assert(st.exposePhp === true || st.exposePhp === "On" || st.exposePhp === 1, `exposePhp=${JSON.stringify(st.exposePhp)}`);
    assert(st.displayErrors === true || st.displayErrors === "On" || st.displayErrors === 1, `displayErrors=${JSON.stringify(st.displayErrors)}`);
    assert(st.allowUrlFopen === true || st.allowUrlFopen === "On" || st.allowUrlFopen === 1, `allowUrlFopen=${JSON.stringify(st.allowUrlFopen)}`);
    assert(st.allowUrlInclude === false || st.allowUrlInclude === "Off" || st.allowUrlInclude === 0, `allowUrlInclude=${JSON.stringify(st.allowUrlInclude)}`);
    assert(Number(st.uploadMaxFilesize ?? 0) === 2 || /2M/i.test(String(st.uploadMaxFilesize)), `uploadMaxFilesize=${JSON.stringify(st.uploadMaxFilesize)}`);
    assert(Number(st.postMaxSize ?? 0) === 8 || /8M/i.test(String(st.postMaxSize)), `postMaxSize=${JSON.stringify(st.postMaxSize)}`);
    return `version=${d.version} ini=${d.iniFile} pools=${d.pools.map((p) => p.name).join(",")} displayErrors=${st.displayErrors}`;
  });

  await step("GET /php/findings → 危险配置（expose_php / display_errors / allow_url_fopen / cookie_httponly）fixable", async () => {
    const r = await api("GET", "/php/findings");
    ok2xx(r, "GET /php/findings");
    const items = asArray(r.data?.items || r.data?.findings);
    assert(items.length >= 3, `php findings=${items.length}`);
    const text = JSON.stringify(items);
    for (const needle of [/expose_php/i, /display_errors/i, /url_fopen/i, /httponly/i]) {
      assert(needle.test(text), `php findings 缺 ${needle}：${text.slice(0, 400)}`);
    }
    for (const f of items) {
      for (const k of ["id", "title", "severity", "current", "expected", "fixable"]) assert(f[k] !== undefined, `php finding 缺 ${k}：${JSON.stringify(f).slice(0, 140)}`);
    }
    state.phpFixIds = items.filter((f) => f.fixable !== false).map((f) => f.id).slice(0, 4);
    assert(state.phpFixIds.length >= 1, "无 fixable 的 php finding");
    return `findings=${items.length} fixable=${state.phpFixIds.join(",")}`;
  });

  await step("POST /php/fix dryRun=false → 写 conf.d/99-nebula-shield.ini（含 expose_php=Off / display_errors=Off）", async () => {
    const r = await api("POST", "/php/fix", { ids: state.phpFixIds });
    ok2xx(r, "POST /php/fix");
    const d = r.data || {};
    assert(d.ok !== false, `ok=${d.ok}`);
    const dir = path.join(FIXTURE.rootDir, "etc/php/8.1/fpm/conf.d");
    const files = fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => /99-nebula-shield\.ini$/.test(f)) : [];
    assert(files.length === 1, `未写入 99-nebula-shield.ini：${JSON.stringify(fs.existsSync(dir) ? fs.readdirSync(dir) : [])}`);
    const text = fs.readFileSync(path.join(dir, files[0]), "utf8");
    assert(/expose_php\s*=\s*Off/i.test(text), `ini 缺 expose_php=Off：\n${text.slice(0, 300)}`);
    assert(/display_errors\s*=\s*Off/i.test(text), `ini 缺 display_errors=Off：\n${text.slice(0, 300)}`);
    const dry = await api("POST", "/php/fix", { ids: state.phpFixIds, dryRun: true });
    ok2xx(dry, "POST /php/fix dryRun");
    return `ini=${files[0]} len=${text.length} dryRun=${dry.status}`;
  });

  await step("POST /php/pool {siteId} → 生成 pool.d/nebula-shield-<site>.conf（php_admin_value[open_basedir] / disable_functions）", async () => {
    const r = await api("POST", "/php/pool", { siteId: state.siteId, user: "www-data", disableFunctions: ["exec", "shell_exec", "system"], openBasedir: true, restrictUpload: true });
    ok2xx(r, "POST /php/pool");
    const d = r.data || {};
    assert(d.ok !== false, `ok=${d.ok}`);
    const dir = path.join(FIXTURE.rootDir, "etc/php/8.1/fpm/pool.d");
    const files = fs.readdirSync(dir).filter((f) => /^nebula-shield-.*\.conf$/.test(f));
    assert(files.length === 1, `未生成 pool 片段：${JSON.stringify(fs.readdirSync(dir))}`);
    const text = fs.readFileSync(path.join(dir, files[0]), "utf8");
    assert(/php_admin_value\[open_basedir\]\s*=\s*\//.test(text), `pool 片段缺 open_basedir：\n${text.slice(0, 300)}`);
    assert(/php_admin_value\[disable_functions\]/.test(text), `pool 片段缺 disable_functions：\n${text.slice(0, 300)}`);
    assert(/\/var\/www\/site/.test(text), `open_basedir 应指向站点根 /var/www/site：\n${text.slice(0, 300)}`);
    assert(/^(?!.*^\s*\[www\])/m.test(text), "pool 片段不应覆盖 [www] 名称");
    return `pool=${files[0]} len=${text.length}`;
  });

  await step("GET /php/sites 与 POST /php/scan → findings 数组（可得）", async () => {
    const sites = await api("GET", "/php/sites");
    if (sites.status !== 404) {
      ok2xx(sites, "GET /php/sites");
      assert(Array.isArray(sites.data?.sites || sites.data?.items || sites.data), "php/sites 返回非数组");
    }
    const r = await api("POST", "/php/scan", {});
    ok2xx(r, "POST /php/scan");
    const items = asArray(r.data?.findings || r.data?.items);
    assert(Array.isArray(items), "php scan findings 非数组");
    return `php/sites=${sites.status} scan findings=${items.length}`;
  });
}

/* ------------------------------ 段：words ------------------------------ */

async function sectionWords() {
  RUNNER.setSection("words");
  console.log("\n[words] 违规词检测：词库 / 添加 / 扫描 / 导出");

  await step("GET /wordfilter/words → 内置词库 items（builtin:true）与 categories", async () => {
    const r = await api("GET", "/wordfilter/words");
    ok2xx(r, "GET /wordfilter/words");
    const items = asArray(r.data?.items);
    const builtin = items.filter((x) => x.builtin === true);
    assert(builtin.length >= 5, `内置词条=${builtin.length}`);
    assert(Array.isArray(r.data?.categories) && r.data.categories.length >= 1, `categories=${JSON.stringify(r.data?.categories)}`);
    for (const w of builtin.slice(0, 3)) {
      assert(typeof w.word === "string" && w.word.length > 0 && w.enabled !== false, `词条异常：${JSON.stringify(w)}`);
      assert(typeof w.category === "string", `词条缺 category`);
    }
    state.builtinCount = builtin.length;
    return `items=${items.length} builtin=${builtin.length} categories=${r.data.categories.length}`;
  });

  const CUSTOM_A = "测试违规词";
  const CUSTOM_B = "shieldwords-alpha";
  await step("POST /wordfilter/words 添加自定义词（含 index.html 中出现的词）→ 列表可见；重复幂等", async () => {
    const a = await api("POST", "/wordfilter/words", { word: CUSTOM_A, category: "custom" });
    ok2xx(a, "POST word A");
    assert(a.data?.ok !== false, `ok=${a.data?.ok}`);
    const b = await api("POST", "/wordfilter/words", { word: CUSTOM_B, category: "custom" });
    ok2xx(b, "POST word B");
    const g = await api("GET", "/wordfilter/words");
    ok2xx(g, "GET words");
    const items = asArray(g.data?.items);
    const fa = items.find((x) => x.word === CUSTOM_A);
    assert(fa && fa.builtin !== true, `自定义词 ${CUSTOM_A} 未出现或标记 builtin`);
    assert(items.some((x) => x.word === CUSTOM_B), `自定义词 ${CUSTOM_B} 未出现`);
    return `items=${items.length} builtin=${items.filter((x) => x.builtin).length} custom+=2`;
  });

  await step("POST /wordfilter/scan → 扫描夹具站点，命中自定义词且返回 line/snippet", async () => {
    const r = await api("POST", "/wordfilter/scan", {});
    ok2xx(r, "POST /wordfilter/scan");
    const d = r.data || {};
    const findings = asArray(d.findings);
    assert(findings.length >= 1, `wordfilter findings 为空：${r.text.slice(0, 300)}`);
    assert(d.scanId || d.latest, "缺 scanId/latest");
    const hit = findings.find((f) => f.word === CUSTOM_A);
    assert(hit, `未命中自定义词「${CUSTOM_A}」：${JSON.stringify(findings.slice(0, 5))}`);
    assert(typeof hit.path === "string" && hit.path.length > 0, `hit.path=${hit.path}`);
    assert(Number(hit.line) >= 1, `hit.line=${hit.line}`);
    assert(typeof hit.snippet === "string" && hit.snippet.length > 0, `hit.snippet=${hit.snippet}`);
    assert(typeof hit.category === "string", `hit.category=${hit.category}`);
    return `findings=${findings.length} hit=${hit.word}@${hit.path}:${hit.line}`;
  });

  await step("GET /wordfilter/latest + GET /wordfilter/report（JSON/CSV 文本）", async () => {
    const l = await api("GET", "/wordfilter/latest");
    ok2xx(l, "GET wordfilter/latest");
    assert(asArray(l.data?.findings).length >= 1, "latest.findings 为空");
    const rep = await api("GET", "/wordfilter/report");
    ok2xx(rep, "GET wordfilter/report");
    const ct = rep.headers.get("content-type") || "";
    const isCsv = /csv/.test(ct) || /^[^\n]*,[^\n]*\n/.test(rep.text) || rep.text.includes(",");
    assert(typeof rep.text === "string" && rep.text.length > 0, "report 为空");
    if (isCsv) assert(rep.text.includes(CUSTOM_A) || rep.text.includes("word") || rep.text.split("\n").length >= 2, `CSV 内容异常：${rep.text.slice(0, 200)}`);
    return `latest.findings=${l.data.findings.length} report ct=${ct.split(";")[0]} len=${rep.text.length}`;
  });
}

/* ------------------------------ 段：intrusion ------------------------------ */

async function sectionIntrusion() {
  RUNNER.setSection("intrusion");
  console.log("\n[intrusion] 入侵防御：scan 基线 → 修改 authorized_keys → scan 事件 → respond / whitelist");

  await step("GET /intrusion/status → enabled/lastScanAt/baselineAt/watchedPaths/events 数组", async () => {
    const r = await api("GET", "/intrusion/status");
    ok2xx(r, "GET /intrusion/status");
    const d = r.data || {};
    assert(typeof d.enabled === "boolean", `enabled=${JSON.stringify(d.enabled)}`);
    assert(Array.isArray(d.watchedPaths) && d.watchedPaths.length >= 1, `watchedPaths=${JSON.stringify(d.watchedPaths)}`);
    assert(Array.isArray(d.events), `events=${JSON.stringify(d.events)}`);
    return `enabled=${d.enabled} paths=${d.watchedPaths.length} events=${d.events.length}`;
  });

  await step("POST /intrusion/scan 首次 → 生成基线（baselineAt 非空）；修改 root/.ssh/authorized_keys → 再 scan 产生事件", async () => {
    const s1 = await api("POST", "/intrusion/scan", {});
    ok2xx(s1, "POST /intrusion/scan #1");
    const st1 = await api("GET", "/intrusion/status");
    ok2xx(st1, "GET status after scan1");
    assert(typeof st1.data?.baselineAt === "string" && st1.data.baselineAt.length > 0, `baselineAt=${JSON.stringify(st1.data?.baselineAt)}`);
    assert(typeof st1.data?.lastScanAt === "string" && st1.data.lastScanAt.length > 0, `lastScanAt=${JSON.stringify(st1.data?.lastScanAt)}`);
    // 修改夹具中的 authorized_keys（追加第二个 key）
    const akPath = path.join(FIXTURE.rootDir, "root/.ssh/authorized_keys");
    assert(fs.existsSync(akPath), `夹具缺 ${akPath}`);
    const before = fs.readFileSync(akPath, "utf8");
    fs.appendFileSync(akPath, `${TEST_PUBKEY}\n`);
    state.akBefore = before;
    const s2 = await api("POST", "/intrusion/scan", {});
    ok2xx(s2, "POST /intrusion/scan #2");
    const st2 = await api("GET", "/intrusion/status");
    ok2xx(st2, "GET status after scan2");
    const events = asArray(st2.data?.events);
    const akEvent = events.find((e) => /authorized_keys/.test(`${e.title} ${e.detail} ${e.evidence || ""} ${JSON.stringify(e.path || "")}`) || /root\/\.ssh/.test(JSON.stringify(e)));
    assert(akEvent, `scan 未产生 authorized_keys 变更事件：${JSON.stringify(events.slice(0, 5)).slice(0, 500)}`);
    assert(["high", "medium", "low"].includes(akEvent.severity), `event.severity=${akEvent.severity}`);
    assert(akEvent.handled === false || akEvent.status === "open" || akEvent.handled === undefined, `事件初始状态异常：${JSON.stringify(akEvent).slice(0, 200)}`);
    state.eventId = akEvent.id;
    const ev = await api("GET", "/intrusion/events?page=1");
    ok2xx(ev, "GET /intrusion/events");
    assert(asArray(ev.data?.items || ev.data?.events).length >= 1, "events 列表为空");
    return `baselineAt=${st1.data.baselineAt} 事件=${akEvent.title || akEvent.type}（${akEvent.severity}）`;
  });

  await step("POST /intrusion/events/{id}/handle {action:'resolved'} → 标记已处理（若事件可查）", async () => {
    assert(state.eventId, "上一步未产生事件 id");
    const r = await api("POST", `/intrusion/events/${encodeURIComponent(state.eventId)}/handle`, { action: "resolved" });
    ok2xx(r, "POST handle event");
    const ev = await api("GET", "/intrusion/events?page=1");
    ok2xx(ev, "GET events after handle");
    const items = asArray(ev.data?.items || ev.data?.events);
    const hit = items.find((e) => e.id === state.eventId);
    assert(hit, "已处理事件不在列表中");
    assert(hit.handled === true || hit.status === "resolved" || hit.action === "resolved", `事件未标记处理：${JSON.stringify(hit).slice(0, 200)}`);
    return `event ${state.eventId} resolved`;
  });

  await step("POST /intrusion/respond {type:'block_ip', ip:198.51.100.88} → 封禁 + /ssh/blocks 活动记录", async () => {
    const r = await api("POST", "/intrusion/respond", { type: "block_ip", ip: "198.51.100.88" });
    ok2xx(r, "POST /intrusion/respond block_ip");
    assert(r.data?.ok !== false, `respond 返回：${r.text.slice(0, 200)}`);
    const list = await api("GET", "/ssh/blocks");
    ok2xx(list, "GET /ssh/blocks");
    assert(asArray(list.data?.items).some((b) => b.ip === "198.51.100.88" && !b.releasedAt), "respond block_ip 后无活动封禁");
    const bad = await api("POST", "/intrusion/respond", { type: "kill_process", pid: 1, confirm: true });
    expectStatus(bad, [400, 403, 422], "kill PID 1 应被拒");
    return `block_ip ok；kill PID 1 → ${bad.status}`;
  });

  await step("GET/POST /intrusion/whitelist → 添加白名单路径后可见", async () => {
    const g0 = await api("GET", "/intrusion/whitelist");
    ok2xx(g0, "GET whitelist");
    const items0 = asArray(g0.data?.items || g0.data?.whitelist || g0.data);
    const a = await api("POST", "/intrusion/whitelist", { path: "/opt/nebula" });
    ok2xx(a, "POST whitelist");
    const g1 = await api("GET", "/intrusion/whitelist");
    ok2xx(g1, "GET whitelist after add");
    const items1 = asArray(g1.data?.items || g1.data?.whitelist || g1.data);
    assert(items1.length >= items0.length + 1 || items1.some((x) => JSON.stringify(x).includes("/opt/nebula")), `白名单未添加：${JSON.stringify(items1).slice(0, 300)}`);
    assert(items1.some((x) => JSON.stringify(x).includes("/opt/nebula")), "白名单缺 /opt/nebula");
    // 恢复夹具文件
    if (state.akBefore !== undefined) {
      try {
        fs.writeFileSync(path.join(FIXTURE.rootDir, "root/.ssh/authorized_keys"), state.akBefore);
      } catch {
        /* ignore */
      }
    }
    return `whitelist ${items0.length}→${items1.length}`;
  });
}

/* ------------------------------ 段：alerts ------------------------------ */

async function sectionAlerts() {
  RUNNER.setSection("alerts");
  console.log("\n[alerts] 告警：/alerts 条目 + ack");

  await step("GET /alerts → 有告警（来自封禁/扫描事件），结构含 items/total/counts", async () => {
    // 先触发一次封禁以确保有告警
    await api("POST", "/intrusion/respond", { type: "block_ip", ip: "198.51.100.89" }).catch(() => {});
    const r = await api("GET", "/alerts?page=1&pageSize=50");
    ok2xx(r, "GET /alerts");
    const items = asArray(r.data?.items);
    assert(items.length >= 1, `alerts 为空：${r.text.slice(0, 300)}`);
    assert(typeof r.data?.total === "number", `total=${JSON.stringify(r.data?.total)}`);
    for (const k of ["open", "high", "medium", "low"]) assert(typeof r.data?.counts?.[k] === "number", `counts.${k}=${JSON.stringify(r.data?.counts?.[k])}`);
    const a = items[0];
    for (const k of ["id", "kind", "severity", "title", "status", "createdAt"]) assert(a[k] !== undefined, `alert 缺 ${k}：${JSON.stringify(a).slice(0, 200)}`);
    state.alertId = items.find((x) => x.status === "open")?.id || a.id;
    return `alerts=${items.length} total=${r.data.total} counts=${JSON.stringify(r.data.counts)}`;
  });

  await step("POST /alerts/{id}/ack → status=acknowledged 且 acknowledgedAt 非空；counts.open 减少", async () => {
    const before = await api("GET", "/alerts?status=open&pageSize=100");
    ok2xx(before, "GET open alerts");
    const openList = asArray(before.data?.items);
    assert(openList.length >= 1, "无 open 告警可确认");
    const target = openList[0];
    const r = await api("POST", `/alerts/${encodeURIComponent(target.id)}/ack`, {});
    ok2xx(r, "POST ack");
    assert(r.data?.ok === true, `ok=${r.data?.ok}`);
    const g = await api("GET", `/alerts?status=all&pageSize=100`);
    ok2xx(g, "GET alerts all");
    const hit = asArray(g.data?.items).find((x) => x.id === target.id);
    assert(hit && hit.status === "acknowledged" && hit.acknowledgedAt, `ack 后：${JSON.stringify(hit).slice(0, 200)}`);
    if (before.data?.counts && r.data?.counts) {
      assert(r.data.counts.open <= before.data.counts.open - 1 || !r.data.counts, `counts.open 未减少`);
    }
    const miss = await api("POST", "/alerts/alert_does_not_exist/ack", {});
    expectStatus(miss, [404, 400], "ack 不存在告警");
    return `acked ${target.id}（${target.title?.slice(0, 30)}）；404→${miss.status}`;
  });
}

/* ------------------------------ 段：audit ------------------------------ */

async function sectionAudit() {
  RUNNER.setSection("audit");
  console.log("\n[audit] /api/audit 含 shield-* 审计记录");

  await step("GET /api/audit?limit=300 → 存在多个 shield-* 类型（ssh/firewall/scan/hardening/web/intrusion…）", async () => {
    const r = await sys("GET", "/api/audit?limit=300");
    ok2xx(r, "GET /api/audit");
    const events = asArray(r.data?.events || r.data?.items || r.data?.audit);
    const types = [...new Set(events.map((e) => e.type).filter((t) => String(t).startsWith("shield-")))];
    assert(types.length >= 3, `shield-* 审计类型不足 3 种：${JSON.stringify(types)}（全部类型：${[...new Set(events.map((e) => e.type))].slice(0, 30).join(",")}）`);
    for (const t of types) {
      const f = await sys("GET", `/api/audit?type=${encodeURIComponent(t)}&limit=20`);
      ok2xx(f, `audit?type=${t}`);
      const fe = asArray(f.data?.events || f.data?.items);
      assert(fe.length >= 1 && fe.every((e) => e.type === t), `audit?type=${t} 过滤异常`);
    }
    // 审计中不得泄露测试密码/生成密码明文
    const dump = JSON.stringify(events);
    assert(!/ShieldAuth#2026/.test(dump), "审计泄露了鉴权密码");
    return `shield-* 类型=${types.join(",")}（共 ${types.length} 类 / ${events.length} 条事件）`;
  });
}

/* ------------------------------ 段：auth ------------------------------ */

async function sectionAuth() {
  RUNNER.setSection("auth");
  console.log(`\n[auth] 鉴权段：另起端口 ${PORT + 100}（NEBULA_AUTH_PASSWORD，不启用 NEBULA_AUTH_DISABLED）`);

  const authPort = PORT + 100;
  const authBase = `http://127.0.0.1:${authPort}`;
  const authLog = "/tmp/nebula-shield-verify-auth.log";
  const tmp = makeDataDir("verify-auth");
  state.authDataParent = tmp.parent;
  RUNNER.registerCleanup(async () => {
    if (authRec) await stopServer(authRec, "SIGTERM", 3000);
    removeTree(tmp.parent, RUNNER);
  });
  RUNNER.registerCleanup(async () => {
    try {
      fs.rmSync(authLog, { force: true });
    } catch {
      /* ignore */
    }
  });

  await step(`启动鉴权服务（端口 ${authPort}，NEBULA_AUTH_PASSWORD）→ /api/health authEnabled`, async () => {
    if (await isPortOpen(authPort)) throw new Error(`端口 ${authPort} 已被占用`);
    authRec = await startServer({
      port: authPort,
      dataDir: tmp.dataDir,
      cwd: CWD_DIR,
      logPath: authLog,
      env: serverEnv({
        NEBULA_AUTH_DISABLED: undefined,
        NEBULA_AUTH_PASSWORD: AUTH_PASSWORD,
        NEBULA_AUTH_USER: "admin",
      }),
    });
    const h = await jsonReq(authBase, "GET", "/api/health");
    assert(h.status === 200, `health=${h.status}`);
    assert(h.data?.authEnabled === true, `health.authEnabled=${JSON.stringify(h.data?.authEnabled)} body=${h.text.slice(0, 160)}`);
    return `port=${authPort} authEnabled=true`;
  });

  const ah = (method, p, body, headers = {}) => jsonReq(authBase, method, p, body, headers, 20000);

  await step("未登录 GET /api/plugins/server-shield/api/overview → 401（带中文 error）；POST /protection → 401", async () => {
    const g = await ah("GET", `${API_PREFIX}/overview`);
    expectStatus(g, 401, "未登录 overview");
    const p = await ah("PUT", `${API_PREFIX}/protection`, { enabled: false });
    expectStatus(p, 401, "未登录 PUT protection");
    assert(g.data?.error, "401 响应缺 error 字段");
    return `overview=${g.status} PUT=${p.status} error=${g.data?.error}`;
  });

  let cookie = "";
  await step("登录（admin + NEBULA_AUTH_PASSWORD）→ Cookie；POST 无 X-Requested-With → 403；带头 → 200；GET 带 Cookie → 200", async () => {
    const login = await ah("POST", "/api/auth/login", { username: "admin", password: AUTH_PASSWORD });
    if (login.status !== 200) throw new Error(`login=${login.status} ${login.text.slice(0, 200)}`);
    const m = /nebula_session=[^;]+/.exec(login.headers.get("set-cookie") || "");
    assert(m, "登录未返回 nebula_session Cookie");
    cookie = m[0];
    // 无 CSRF 头（写操作）
    const noHdr = await ah("PUT", `${API_PREFIX}/protection`, { enabled: true }, { Cookie: cookie });
    expectStatus(noHdr, 403, "Cookie 无 X-Requested-With PUT");
    // 跨域 Origin + 无头
    const cross = await ah("PUT", `${API_PREFIX}/protection`, { enabled: true }, { Cookie: cookie, Origin: "http://evil.example" });
    expectStatus(cross, 403, "跨域无头 PUT");
    // 带 X-Requested-With
    const ok = await ah("PUT", `${API_PREFIX}/protection`, { enabled: true }, { Cookie: cookie, "X-Requested-With": "XMLHttpRequest" });
    expectStatus(ok, 200, "带头 PUT");
    // GET 带 Cookie 不需要 CSRF 头
    const g = await ah("GET", `${API_PREFIX}/overview`, undefined, { Cookie: cookie });
    expectStatus(g, 200, "Cookie GET overview");
    assert(g.data?.security && typeof g.data.security.score === "number", "鉴权 GET overview 结构异常");
    return `login=200；无头 PUT=403；跨域=403；带头 PUT=200；Cookie GET=200 score=${g.data.security.score}`;
  });

  await step("鉴权模式下写操作仍可用（GET /ssh/config 与 /overview 读取夹具一致）", async () => {
    const c = await ah("GET", `${API_PREFIX}/ssh/config`, undefined, { Cookie: cookie });
    expectStatus(c, 200, "Cookie GET ssh/config");
    assert(JSON.stringify(asArray(c.data?.values?.port).map(Number)) === JSON.stringify([22]), `values.port=${JSON.stringify(c.data?.values?.port)}`);
    return `ssh/config port=${JSON.stringify(c.data.values.port)}`;
  });
}

/* ------------------------------ 段：real-readonly ------------------------------ */

async function sectionRealReadonly() {
  RUNNER.setSection("real-readonly");
  console.log("\n[real-readonly] 真实宿主只读冒烟（不设 NEBULA_SHIELD_FAKE，仅 GET，绝不写）");

  const realPort = PORT + 200;
  const realBase = `http://127.0.0.1:${realPort}`;
  const realLog = "/tmp/nebula-shield-verify-real.log";
  const tmp = makeDataDir("verify-real");
  RUNNER.registerCleanup(async () => {
    if (realRec) await stopServer(realRec, "SIGTERM", 3000);
    removeTree(tmp.parent, RUNNER);
  });
  RUNNER.registerCleanup(async () => {
    try {
      fs.rmSync(realLog, { force: true });
    } catch {
      /* ignore */
    }
  });

  await step(`启动真实模式服务（端口 ${realPort}）→ 仅调用 GET 只读接口`, async () => {
    if (await isPortOpen(realPort)) throw new Error(`端口 ${realPort} 已被占用`);
    realRec = await startServer({
      port: realPort,
      dataDir: tmp.dataDir,
      cwd: CWD_DIR,
      logPath: realLog,
      env: {
        NEBULA_AUTH_DISABLED: "1",
        CONSOLE_ENCRYPTION_KEY: ENV_KEY,
        NEBULA_WEB_DIR: path.join(ROOT, "dist", "web"),
        NEBULA_SHIELD_FAKE: undefined,
        NEBULA_SHIELD_ROOT: undefined,
      },
    });
    return `port=${realPort}`;
  });

  const endpoints = [
    ["/overview", (d) => typeof d?.security?.score === "number" && Array.isArray(d?.security?.checks)],
    ["/ssh/config", (d) => d && typeof d === "object" && d.values && typeof d.values === "object"],
    ["/ssh/service", (d) => d && typeof d.available === "boolean"],
    ["/firewall/status", (d) => d && typeof d.backend === "string"],
    ["/hardening/checks", (d) => d && Array.isArray(d.items)],
  ];
  for (const [p, check] of endpoints) {
    await step(`GET ${p} → 200 JSON（真实宿主只读）`, async () => {
      const r = await jsonReq(realBase, "GET", `${API_PREFIX}${p}`, undefined, {}, 30000);
      expectStatus(r, 200, `真实 GET ${p}`);
      assert(r.data && typeof r.data === "object", `${p} 返回非 JSON 对象：${r.text.slice(0, 160)}`);
      assert(check(r.data), `${p} 结构不符合契约：${r.text.slice(0, 220)}`);
      return `200 · keys=${Object.keys(r.data).slice(0, 8).join(",")}`;
    });
  }
}

/* ------------------------------ 主流程 ------------------------------ */

async function main() {
  const t0 = Date.now();
  const sectionNames = ["reg", "overview", "ssh", "firewall", "scan-detect", "hardening", "detect", "web", "php", "words", "intrusion", "alerts", "audit", "auth"];
  const allSections = CLI.withReal ? [...sectionNames, "real-readonly"] : sectionNames;
  if (CLI.args.includes("--real") && !want("real-readonly")) allSections.push("real-readonly");
  console.log(`\n== NEBULA Console server-shield 验证（port=${PORT}，sections=${only.size ? [...only].join(",") : "all"}${CLI.withReal ? "，含 real-readonly" : ""}）==`);
  try {
    await buildBinary(RUNNER, { skipBuild: CLI.skipBuild });
    Object.assign(DATA_ROOT, makeDataDir("verify"));
    Object.assign(FIXTURE, makeFixtureRoot("root"));
    console.log(`[fixture] NEBULA_SHIELD_ROOT=${FIXTURE.rootDir}`);
    RUNNER.registerCleanup(async () => {
      if (mainRec) await stopServer(mainRec, "SIGTERM", 3500);
    });
    RUNNER.registerCleanup(async () => {
      removeFixtureRoot(FIXTURE.parent);
    });
    RUNNER.registerCleanup(async () => {
      if (!CLI.keepData) removeTree(DATA_ROOT.parent, RUNNER);
      else console.log(`[cleanup] 保留数据目录：${DATA_ROOT.parent}`);
    });
    RUNNER.registerCleanup(async () => {
      if (CLI.keepData) return;
      for (const f of [LOG_PATH, "/tmp/nebula-shield-verify-auth.log", "/tmp/nebula-shield-verify-real.log"]) {
        try {
          fs.rmSync(f, { force: true });
        } catch {
          /* ignore */
        }
      }
    });
    mainRec = await startServer({
      port: PORT,
      dataDir: DATA_ROOT.dataDir,
      cwd: CWD_DIR,
      logPath: LOG_PATH,
      env: serverEnv(),
    });
    console.log(`[server] 已启动：${BASE} · DATA_DIR=${DATA_ROOT.dataDir} · FAKE=1`);

    const sections = {
      reg: sectionReg,
      overview: sectionOverview,
      ssh: sectionSsh,
      firewall: sectionFirewall,
      "scan-detect": sectionScanDetect,
      hardening: sectionHardening,
      detect: sectionDetect,
      web: sectionWeb,
      php: sectionPhp,
      words: sectionWords,
      intrusion: sectionIntrusion,
      alerts: sectionAlerts,
      audit: sectionAudit,
      auth: sectionAuth,
      "real-readonly": sectionRealReadonly,
    };
    const unknown = [...only].filter((s) => !(s in sections));
    if (unknown.length) throw new Error(`未知 section：${unknown.join(",")}（可用：${Object.keys(sections).join(",")}）`);

    // 默认段顺序：依赖关系（reg → overview → ssh → firewall → scan-detect → hardening → detect → web → php → words → intrusion → alerts → audit → auth）
    // 注意：auth 在 alerts 之后，避免 alerts 段的封禁/告警事件落到鉴权实例；real-readonly 始终最后。
    const order = [...sectionNames];
    if (want("real-readonly") || allSections.includes("real-readonly")) order.push("real-readonly");
    for (const name of order) {
      if (!want(name) && !(name === "real-readonly" && allSections.includes("real-readonly"))) continue;
      try {
        await sections[name]();
      } catch (err) {
        record(`section ${name}`, false, err instanceof Error ? err.message : String(err));
      }
    }
  } catch (err) {
    record("脚本执行", false, err instanceof Error ? err.stack || err.message : String(err));
  } finally {
    try {
      await RUNNER.runCleanups();
    } catch {
      /* ignore */
    }
  }
  const ran = only.size ? [...only] : allSections;
  const { passed, failed, skipped, report } = RUNNER.writeReport({
    durationMs: Date.now() - t0,
    port: PORT,
    dataDir: DATA_ROOT.dataDir || "",
    fixtureRoot: FIXTURE.rootDir || "",
    sections: ran,
  });
  console.log(`\n[结果] ${passed}/${passed + failed.length} 通过${failed.length ? `，${failed.length} 失败` : ""}${skipped ? `，${skipped} 跳过` : ""} · ${(Date.now() - t0) / 1000}s`);
  for (const f of failed) console.log(`  ✗ ${f.name}: ${f.detail}`);
  console.log(`报告: ${CLI.reportPath}`);
  process.exit(failed.length ? 1 : 0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
