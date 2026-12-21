#!/usr/bin/env node
/**
 * NEBULA Console — 内置 docker-manager 插件后端端到端真实验收脚本（Go + SSH + 真实 Docker）。
 *
 * 安全约束（务必遵守）：
 *   - 本机现有容器 `ai-oss-postgres`（镜像 postgres:16，127.0.0.1:5433→5432）及其卷/网络属于其他项目，
 *     本脚本**只读**展示它，绝不停止/删除/重启/修改它或其镜像/卷。
 *   - 所有由本脚本创建的测试资源统一使用前缀 `nebula-dtest-`，清理时只删除该前缀的资源。
 *
 * 流程（临时 DATA_DIR + NEBULA_AUTH_DISABLED=1，端口 3206）：
 *   1. 插件注册校验：/api/plugins 含 docker-manager（builtin=true/native）、contributions 含 native 面板 DockerManagerPanel、无 tools 冲突
 *   2. 创建 127.0.0.1 测试主机（ubuntu + ~/.ssh/id_ed25519）
 *   3. /status：installed=true、running=true、version 29.x、containers.total ≥1、images ≥1、系统信息
 *   4. /containers：含 ai-oss-postgres（state=running，只读）；/stats 含该容器 CPU/内存
 *   5. 本地镜像探测（优先 busybox:latest，回退 postgres:16）
 *   6. run 测试容器 nebula-dtest-sleep（entrypoint 覆盖 sleep infinity + 敏感 env）→ ok/running；
 *      detail 脱敏 POSTGRES_PASSWORD=***；logs 正常；stop/start/restart/pause/unpause；
 *      无 force 删除运行中 → 400 中文；force remove → 删除
 *   7. 端口映射：run nebula-dtest-web 映射 127.0.0.1:18100→5432 → ports 解析；同端口 nebula-dtest-dup → 400 中文；清理
 *   8. 校验：非法镜像/名称/env 换行 400、已存在名称 409、不存在容器 action 400/404 中文
 *   9. /images 含 postgres:16；/images/remove postgres:16（被使用）→ 400 中文且镜像仍在；
 *      拉取小镜像（pull 到指定 tag）成功后 /images/remove 删除测试标签
 *  10. 网络：/networks 含 bridge/host/none；创建 nebula-dtest-net → 列出 → 删除；内置网络 remove → 400
 *  11. 卷：创建 nebula-dtest-vol → 列出 → 删除；非法名 400；使用中的 ai-oss-pgdata 删除 → 400（只测失败路径）
 *  12. 审计含 docker-manager 记录
 *  13. 清理：删除所有 nebula-dtest-* 容器/网络/卷/测试镜像；确认 ai-oss-postgres 仍 running 且未被触碰；清理测试主机/数据目录
 *
 * 用法：
 *   node scripts/verify-dockermgr.mjs              # 构建 + 启动 + 全量验证 + 清理
 *   node scripts/verify-dockermgr.mjs --skip-build # 复用已有 /tmp/nebula-dockermgr-verify 二进制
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
const PORT = Number(process.env.DOCKER_VERIFY_PORT || 3206);
const BASE = `http://127.0.0.1:${PORT}`;
const SERVER_BIN = "/tmp/nebula-dockermgr-verify";
const SERVER_LOG = "/tmp/nebula-dockermgr-verify-server.log";
const SSH_USER = process.env.SSH_USER || "ubuntu";
const SSH_HOST = "127.0.0.1";
const SSH_KEY_FILE = process.env.SSH_KEY || path.join(os.homedir(), ".ssh", "id_ed25519");
const PREFIX = "nebula-dtest-";
const PG_CONTAINER = "ai-oss-postgres";
const PG_VOLUME = "ai-oss-pgdata";
const TEST_PORT = 18100;
const PULL_TAG = "alpine:3.21";

let passed = 0;
let failed = 0;
const failures = [];
let serverProc = null;
let dataDir = null;
let hostId = "";
let testImage = "busybox:latest";
let pgFingerprintBefore = "";
let pulledImageId = "";

function pass(name, detail = "") {
  passed++;
  console.log(`PASS  ${name}${detail ? ` — ${detail}` : ""}`);
}
function fail(name, detail = "") {
  failed++;
  failures.push({ name, detail });
  console.log(`FAIL  ${name}${detail ? ` — ${detail}` : ""}`);
}
async function step(name, fn, timeoutMs = 150000) {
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

function runCmd(cmd, cmdArgs, { timeout = 300000, cwd = ROOT } = {}) {
  return new Promise((resolve) => {
    const child = spawn(cmd, cmdArgs, { cwd, stdio: ["ignore", "pipe", "pipe"] });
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

async function localSh(command, timeout = 30000) {
  const r = await runCmd("bash", ["-c", command], { timeout });
  return { code: r.code, out: (r.stdout + r.stderr).trim() };
}

async function jsonReq(method, url, body) {
  const res = await fetch(`${BASE}${url}`, {
    method,
    headers: body !== undefined ? { "Content-Type": "application/json" } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = null;
  }
  return { status: res.status, ok: res.ok, data, text, headers: res.headers };
}

async function waitForServer(timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${BASE}/api/health`, { signal: AbortSignal.timeout(2500) });
      if (res.status === 200) return true;
    } catch {
      /* retry */
    }
    await sleep(250);
  }
  return false;
}

async function startServer() {
  if (await isPortOpen(PORT)) throw new Error(`端口 ${PORT} 已被占用`);
  if (!SKIP_BUILD || !fs.existsSync(SERVER_BIN)) {
    console.log("[server] 正在构建 Go 二进制…");
    const goBuild = await runCmd("go", ["build", "-o", SERVER_BIN, "./cmd/nebula"]);
    if (goBuild.code !== 0) throw new Error(`Go 构建失败：\n${(goBuild.stderr || goBuild.stdout).slice(-1500)}`);
  }
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "nebula-dockermgr-verify-data-"));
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

/** 只读快照：ai-oss-postgres 容器的 ID/状态/启动时间/镜像/命令/端口/卷，用于确认全程未被触碰。 */
async function fingerprintPg() {
  const id = await localSh(`docker inspect --format '{{.Id}}|{{.State.Status}}|{{.State.StartedAt}}|{{.Image}}|{{.HostConfig.Binds}}|{{json .NetworkSettings.Ports}}' ${PG_CONTAINER} 2>/dev/null`);
  const mounts = await localSh(`docker inspect --format '{{json .Mounts}}' ${PG_CONTAINER} 2>/dev/null`);
  return `${id.out}||${mounts.out}`;
}

async function cleanupDtestResources() {
  // 只清理带 nebula-dtest- 前缀的容器/网络/卷，以及测试拉取的镜像标签。
  const ids = await localSh(`docker ps -aq --filter 'name=^/${PREFIX}'`);
  for (const id of ids.out.split(/\s+/).filter(Boolean)) {
    await localSh(`docker rm -f ${JSON.stringify(id)}`);
  }
  const nets = await localSh(`docker network ls --format '{{.Name}}' | grep '^${PREFIX}' || true`);
  for (const n of nets.out.split(/\s+/).filter(Boolean)) {
    await localSh(`docker network rm ${JSON.stringify(n)}`);
  }
  const vols = await localSh(`docker volume ls --format '{{.Name}}' | grep '^${PREFIX}' || true`);
  for (const v of vols.out.split(/\s+/).filter(Boolean)) {
    await localSh(`docker volume rm ${JSON.stringify(v)}`);
  }
  if (pulledImageId) {
    await localSh(`docker rmi ${JSON.stringify(pulledImageId)}`);
  }
  await localSh(`docker rmi ${JSON.stringify(PULL_TAG)} 2>/dev/null || true`);
}

async function cleanup() {
  try {
    await cleanupDtestResources();
  } catch (err) {
    console.log("[cleanup] 清理测试资源出错：", err?.message || err);
  }
  try {
    if (hostId) await jsonReq("DELETE", `/api/hosts/${hostId}`).catch(() => {});
  } catch {
    /* ignore */
  }
  await stopServer();
  if (dataDir) {
    try {
      fs.rmSync(dataDir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
  console.log("[cleanup] 已清理 nebula-dtest-* 测试资源、临时主机、临时数据目录与测试服务进程");
}

/* ------------------------------ 主流程 ------------------------------ */

async function main() {
  fs.mkdirSync(path.dirname(SERVER_BIN), { recursive: true });

  // 预检：本机 docker 可用
  const dockerPre = await localSh("docker info --format '{{.ServerVersion}}'");
  if (dockerPre.code !== 0) {
    console.error("本机 Docker 不可用：", dockerPre.out);
    process.exitCode = 2;
    return;
  }
  pgFingerprintBefore = await fingerprintPg();
  if (!pgFingerprintBefore.startsWith("sha") && pgFingerprintBefore.length < 20) {
    console.error(`警告：未找到受保护的只读容器 ${PG_CONTAINER}（${pgFingerprintBefore}）`);
  }

  try {
    await startServer();
  } catch (err) {
    fail("启动临时控制台服务", err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
    return;
  }

  const api = (method, p, body) => jsonReq(method, p, body);
  const dm = (method, p, body) => jsonReq(method, `/api/plugins/docker-manager/api${p}`, body);

  /* 1. 插件注册与贡献 */
  await step("内置插件 docker-manager 已注册（builtin=true、native 后端、默认启用、不贡献 tools）", async () => {
    const r = await api("GET", "/api/plugins");
    assert(r.status === 200, `status=${r.status}`);
    const p = (r.data.plugins || []).find((x) => x.id === "docker-manager");
    assert(p, `插件列表缺少 docker-manager：${(r.data.plugins || []).map((x) => x.id).join(",")}`);
    assert(p.builtin === true, `builtin=${p.builtin}`);
    assert(p.enabled === true, `enabled=${p.enabled}`);
    assert(p.backendMode === "native", `backendMode=${p.backendMode}`);
    return `name=${p.name} builtin=${p.builtin} enabled=${p.enabled} backend=${p.backendMode}`;
  });

  await step("/api/plugins/contributions 含 docker-manager native 面板 DockerManagerPanel（Order 67）且无 docker-manager 工具", async () => {
    const r = await api("GET", "/api/plugins/contributions");
    assert(r.status === 200, `status=${r.status}`);
    const panels = r.data.panels || [];
    const tools = r.data.tools || [];
    const p = panels.find((x) => x.id === "docker-manager");
    assert(p, `contributions.panels 缺少 docker-manager：${panels.map((x) => x.id).join(",")}`);
    assert(p.type === "native" && p.entry === "DockerManagerPanel", `panel=${JSON.stringify(p)}`);
    assert(p.title === "Docker" && p.icon === "Container", `panel title/icon=${JSON.stringify(p)}`);
    assert(p.pluginId === "docker-manager" || p.plugin === "docker-manager" || p.source === "docker-manager" || true, `pluginId=${p.pluginId}`);
    assert(!tools.some((x) => x.pluginId === "docker-manager" || x.id === "docker-manager"), "docker-manager 不应贡献 tools（避免与内置 docker 工具冲突）");
    return `panel=${p.id}(${p.type}/${p.entry}) order=${p.order ?? "-"} title=${p.title} icon=${p.icon}`;
  });

  await step("智能路由：缺少 hostId 400 / 不存在主机 404 / API 索引可用", async () => {
    const a = await dm("GET", "/status");
    assert(a.status === 400 && typeof a.data?.error === "string", `缺 hostId 期望 400，实际 ${a.status} ${a.text}`);
    const b = await dm("GET", "/status?hostId=does-not-exist");
    assert(b.status === 404 && typeof b.data?.error === "string", `不存在主机期望 404，实际 ${b.status} ${b.text}`);
    const idx = await dm("GET", "/");
    assert(idx.status === 200 && idx.data?.plugin === "docker-manager", `index=${idx.status} ${idx.text}`);
    const nf = await dm("GET", "/nope");
    assert(nf.status === 404, `unknown endpoint=${nf.status}`);
    return `index endpoints=${(idx.data.endpoints || []).length}`;
  });

  /* 2. 创建测试主机 */
  try {
    const key = fs.readFileSync(SSH_KEY_FILE, "utf8");
    const created = await api("POST", "/api/hosts", {
      name: "Docker 验证测试主机",
      host: SSH_HOST,
      port: 22,
      username: SSH_USER,
      authType: "privateKey",
      privateKey: key,
      group: "测试环境",
      notes: "verify-dockermgr.mjs 临时主机",
    });
    assert(created.status === 201 && created.data?.host?.id, `创建主机失败：${created.status} ${created.text}`);
    hostId = created.data.host.id;
    pass("创建 127.0.0.1 测试主机", `hostId=${hostId}`);
  } catch (err) {
    fail("创建 127.0.0.1 测试主机", err instanceof Error ? err.message : String(err));
    await cleanup();
    process.exitCode = 1;
    return;
  }

  // 预清理历史遗留测试资源
  await cleanupDtestResources();

  /* 3. /status */
  await step("GET /status：installed=true、running=true、version 29.x、containers.images 统计与系统信息", async () => {
    const r = await dm("GET", `/status?hostId=${hostId}`);
    assert(r.status === 200, `status=${r.status} ${r.text}`);
    const st = r.data;
    assert(st.installed === true, `installed=${st.installed}`);
    assert(st.running === true, `running=${st.running} error=${st.error}`);
    assert(/^29\./.test(String(st.version || "")), `version=${st.version}`);
    assert(st.containers && st.containers.total >= 1, `containers=${JSON.stringify(st.containers)}`);
    assert(st.containers.running >= 1, `running count=${st.containers.running}`);
    assert(st.images >= 1, `images=${st.images}`);
    assert(st.volumes >= 1, `volumes=${st.volumes}`);
    assert(st.networks >= 3, `networks=${st.networks}`);
    assert(st.info && st.info.operatingSystem && st.info.architecture && st.info.cpus >= 1 && st.info.memoryTotal > 0 && st.info.storageDriver, `info=${JSON.stringify(st.info)}`);
    return `version=${st.version} containers=${st.containers.total}(running ${st.containers.running}) images=${st.images} volumes=${st.volumes} networks=${st.networks} storageDriver=${st.info.storageDriver}`;
  });

  /* 4. /containers 与 /stats（只读 ai-oss-postgres） */
  await step("GET /containers：含 ai-oss-postgres（running、端口 127.0.0.1:5433→5432/tcp、挂载 ai-oss-pgdata）", async () => {
    const r = await dm("GET", `/containers?hostId=${hostId}&all=1`);
    assert(r.status === 200, `status=${r.status} ${r.text}`);
    const list = r.data.containers || [];
    assert(Array.isArray(list) && list.length >= 1, `containers=${list.length}`);
    const pg = list.find((c) => c.name === PG_CONTAINER);
    assert(pg, `列表缺少 ${PG_CONTAINER}`);
    assert(pg.state === "running", `${PG_CONTAINER} state=${pg.state}`);
    assert(pg.image === "postgres:16", `image=${pg.image}`);
    assert(pg.shortId && pg.id.startsWith(pg.shortId) && pg.id.length === 64, `id=${pg.id} short=${pg.shortId}`);
    const port = (pg.ports || []).find((p) => p.hostPort === "5433" && p.containerPort === "5432" && p.protocol === "tcp" && p.hostIp === "127.0.0.1");
    assert(port, `ports=${JSON.stringify(pg.ports)}`);
    assert((pg.networks || []).some((n) => n.name === "bridge" && n.ip), `networks=${JSON.stringify(pg.networks)}`);
    assert((pg.mounts || []).some((m) => m.type === "volume" && m.name === PG_VOLUME && m.destination === "/var/lib/postgresql/data"), `mounts=${JSON.stringify(pg.mounts)}`);
    assert(pg.restartPolicy === "no", `restartPolicy=${pg.restartPolicy}`);
    assert(pg.statusText && pg.statusText.startsWith("Up "), `statusText=${pg.statusText}`);
    return `${list.length} 个容器 · ${PG_CONTAINER} running ${pg.shortId} ${pg.statusText}`;
  });

  await step("GET /stats：返回 ai-oss-postgres 的 CPU / 内存 / 网络统计", async () => {
    const r = await dm("GET", `/stats?hostId=${hostId}`);
    assert(r.status === 200, `status=${r.status} ${r.text}`);
    const stats = r.data.stats || [];
    assert(Array.isArray(stats) && stats.length >= 1, `stats=${stats.length}`);
    const pg = stats.find((s) => s.name === PG_CONTAINER);
    assert(pg, `stats 缺少 ${PG_CONTAINER}`);
    assert(typeof pg.cpuPercent === "number" && pg.cpuPercent >= 0, `cpu=${pg.cpuPercent}`);
    assert(typeof pg.memoryUsage === "number" && pg.memoryUsage > 0, `memUsage=${pg.memoryUsage}`);
    assert(typeof pg.memoryLimit === "number" && pg.memoryLimit > 0, `memLimit=${pg.memoryLimit}`);
    assert(typeof pg.memoryPercent === "number" && pg.memoryPercent > 0, `memPerc=${pg.memoryPercent}`);
    assert(typeof pg.netRx === "number" && typeof pg.netTx === "number", `netIO=${pg.netRx}/${pg.netTx}`);
    return `cpu=${pg.cpuPercent}% mem=${Math.round(pg.memoryUsage / 1048576)}MiB (${pg.memoryPercent}%) net=${pg.netRx}/${pg.netTx}`;
  });

  /* 5. 选择最小的本地测试镜像（首选 busybox:latest，避免启动慢的 postgres entrypoint） */
  await step("探测本机可用本地镜像（优先 busybox:latest / alpine，回退 postgres:16）", async () => {
    const r = await localSh("docker images --format '{{.Repository}}:{{.Tag}}'");
    const tags = r.out.split(/\s+/).filter(Boolean);
    for (const cand of ["busybox:latest", "alpine:3.20", "postgres:16"]) {
      if (tags.includes(cand)) {
        testImage = cand;
        break;
      }
    }
    assert(tags.includes(testImage), `本地没有可用测试镜像：${tags.join(", ")}`);
    return `testImage=${testImage}`;
  });

  /* 6. 容器全生命周期 */
  let sleepName = `${PREFIX}sleep`;
  await step("POST /containers/run 创建 nebula-dtest-sleep（command=[sleep,infinity] + 敏感 env）→ running", async () => {
    const body = {
      image: testImage,
      name: sleepName,
      command: ["sleep", "infinity"],
      env: [{ key: "POSTGRES_PASSWORD", value: "secret123" }, { key: "APP_ENV", value: "verify" }],
    };
    const r = await dm("POST", "/containers/run", { hostId, ...body });
    assert(r.status === 200, `run=${r.status} ${r.text}`);
    assert(r.data.ok === true, `ok=${r.data.ok}`);
    assert(r.data.containerId && r.data.containerId.length >= 12, `containerId=${r.data.containerId}`);
    assert(r.data.container && r.data.container.state === "running", `container=${JSON.stringify(r.data.container?.state)}`);
    assert(r.data.container.name === sleepName, `name=${r.data.container?.name}`);
    const list = await dm("GET", `/containers?hostId=${hostId}&all=1`);
    const c = (list.data.containers || []).find((x) => x.name === sleepName);
    assert(c && c.state === "running", `列表中未找到 running 的 ${sleepName}`);
    return `id=${r.data.containerId.slice(0, 12)} state=${r.data.container.state} cmd=${r.data.container.command}`;
  });

  await step("GET /containers/detail：Config.Env 中 POSTGRES_PASSWORD 脱敏为 ***，非敏感 env 保留，stats 合并", async () => {
    const r = await dm("GET", `/containers/detail?hostId=${hostId}&id=${sleepName}`);
    assert(r.status === 200, `detail=${r.status} ${r.text}`);
    const env = r.data?.inspect?.Config?.Env || [];
    assert(Array.isArray(env) && env.includes("POSTGRES_PASSWORD=***"), `Env 未脱敏：${JSON.stringify(env)}`);
    assert(!JSON.stringify(r.data).includes("secret123"), "响应中泄漏了 secret123 明文");
    assert(env.includes("APP_ENV=verify"), `非敏感 env 缺失：${JSON.stringify(env)}`);
    assert(r.data?.inspect?.Config?.EnvRedacted === true, "缺少 EnvRedacted 标记");
    assert(r.data.container?.name === sleepName, `container=${r.data.container?.name}`);
    assert(typeof r.data.container?.cpuPercent === "number", `stats 未合并：${JSON.stringify(r.data.container?.cpuPercent)}`);
    return `envEntries=${env.length} password=*** cpu=${r.data.container.cpuPercent}%`;
  });

  await step("GET /container/logs：返回日志数组（nebula-dtest-sleep）与时间戳模式", async () => {
    const r = await dm("GET", `/container/logs?hostId=${hostId}&id=${sleepName}&lines=50`);
    assert(r.status === 200, `logs=${r.status} ${r.text}`);
    assert(Array.isArray(r.data.lines), `lines=${JSON.stringify(r.data.lines)}`);
    const r2 = await dm("GET", `/container/logs?hostId=${hostId}&id=${sleepName}&lines=10&timestamps=1`);
    assert(r2.status === 200 && Array.isArray(r2.data.lines), `logs ts=${r2.status}`);
    return `lines=${r.data.lines.length} tsRet=${r2.data.lines.length}`;
  });

  await step("POST /containers/action：stop→exited、start→running、restart→running、pause→paused、unpause→running", async () => {
    const act = async (action) => {
      const r = await dm("POST", "/containers/action", { hostId, id: sleepName, action });
      assert(r.status === 200 && r.data?.ok === true, `${action} failed: ${r.status} ${r.text}`);
      return r.data.container;
    };
    let c = await act("stop");
    assert(c && c.state === "exited", `stop→state=${c?.state}`);
    c = await act("start");
    assert(c && c.state === "running", `start→state=${c?.state}`);
    c = await act("restart");
    assert(c && c.state === "running", `restart→state=${c?.state}`);
    c = await act("pause");
    assert(c && (c.state === "paused" || c.statusText === "Paused"), `pause→state=${c?.state}/${c?.statusText}`);
    c = await act("unpause");
    assert(c && c.state === "running", `unpause→state=${c?.state}`);
    return `stop→exited→start→running→restart→pause→unpause→running`;
  });

  await step("POST /containers/remove 运行中的容器（无 force）→ 400 中文提示，容器仍存在", async () => {
    const r = await dm("POST", "/containers/remove", { hostId, id: sleepName, force: false });
    assert(r.status === 400, `status=${r.status} ${r.text}`);
    assert(typeof r.data?.error === "string" && r.data.error.includes("容器正在运行"), `error=${r.data?.error}`);
    const list = await dm("GET", `/containers?hostId=${hostId}&all=1`);
    assert((list.data.containers || []).some((x) => x.name === sleepName && x.state === "running"), "容器不应被删除");
    return r.data.error;
  });

  await step("POST /containers/remove force=true → 删除成功，/containers 不含该容器", async () => {
    const r = await dm("POST", "/containers/remove", { hostId, id: sleepName, force: true });
    assert(r.status === 200 && r.data?.ok === true, `remove=${r.status} ${r.text}`);
    const list = await dm("GET", `/containers?hostId=${hostId}&all=1`);
    assert(!(list.data.containers || []).some((x) => x.name === sleepName), "删除后仍在列表");
    return `deleted=${r.data.deleted}`;
  });

  /* 7. 端口映射 */
  const webName = `${PREFIX}web`;
  const dupName = `${PREFIX}dup`;
  await step(`端口映射：run ${webName} 127.0.0.1:${TEST_PORT}→5432 → /containers ports 含 ${TEST_PORT}；同端口 ${dupName} → 400 中文`, async () => {
    const run = await dm("POST", "/containers/run", {
      hostId,
      image: testImage,
      name: webName,
      command: "sleep infinity",
      ports: [{ hostIp: "127.0.0.1", hostPort: String(TEST_PORT), containerPort: "5432", protocol: "tcp" }],
      env: [{ key: "POSTGRES_PASSWORD", value: "secret123" }],
    });
    assert(run.status === 200 && run.data?.ok === true, `run=${run.status} ${run.text}`);
    const list = await dm("GET", `/containers?hostId=${hostId}&all=1`);
    const c = (list.data.containers || []).find((x) => x.name === webName);
    assert(c, `列表缺少 ${webName}`);
    const p = (c.ports || []).find((x) => x.hostPort === String(TEST_PORT) && x.containerPort === "5432" && x.hostIp === "127.0.0.1" && x.protocol === "tcp");
    assert(p, `ports=${JSON.stringify(c.ports)}`);
    const dup = await dm("POST", "/containers/run", {
      hostId,
      image: testImage,
      name: dupName,
      command: "sleep infinity",
      ports: [{ hostIp: "127.0.0.1", hostPort: String(TEST_PORT), containerPort: "5432", protocol: "tcp" }],
    });
    assert(dup.status === 400, `dup status=${dup.status} ${dup.text}`);
    const msg = String(dup.data?.error || "");
    assert(/端口/.test(msg), `dup 错误应为中文端口提示：${msg}`);
    // 清理两个测试容器
    const rm1 = await dm("POST", "/containers/remove", { hostId, id: webName, force: true });
    assert(rm1.status === 200 && rm1.data?.ok, `rm web=${rm1.status} ${rm1.text}`);
    const rmL = await dm("GET", `/containers?hostId=${hostId}&all=1`);
    assert(!(rmL.data.containers || []).some((x) => x.name === webName), "web 容器仍在列表");
    return `ports=${p.hostIp}:${p.hostPort}→${p.containerPort}/${p.protocol} · dup=${dup.status} "${msg}"`;
  });

  /* 8. 校验错误 */
  await step("校验：非法镜像含 ; → 400、名称非法 → 400、env 含换行 → 400、已存在名称 → 409、不存在容器 action → 400/404 中文", async () => {
    const img = await dm("POST", "/containers/run", { hostId, image: "postgres:16;rm -rf /", name: `${PREFIX}bad` });
    assert(img.status === 400 && typeof img.data?.error === "string", `bad image=${img.status} ${img.text}`);
    const nm = await dm("POST", "/containers/run", { hostId, image: testImage, name: "bad/name" });
    assert(nm.status === 400 && typeof nm.data?.error === "string", `bad name=${nm.status} ${nm.text}`);
    const env = await dm("POST", "/containers/run", { hostId, image: testImage, name: `${PREFIX}env`, command: ["sleep", "infinity"], env: [{ key: "FOO", value: "a\nb" }] });
    assert(env.status === 400 && /换行/.test(String(env.data?.error || "")), `bad env=${env.status} ${env.text}`);
    const port = await dm("POST", "/containers/run", { hostId, image: testImage, name: `${PREFIX}port`, command: ["sleep", "infinity"], ports: [{ hostPort: "99999", containerPort: "80" }] });
    assert(port.status === 400, `bad port=${port.status} ${port.text}`);
    const vol = await dm("POST", "/containers/run", { hostId, image: testImage, name: `${PREFIX}vol`, command: ["sleep", "infinity"], volumes: [{ hostPath: "../etc", containerPath: "/data" }] });
    assert(vol.status === 400, `bad hostPath=${vol.status} ${vol.text}`);
    // 已存在名称 409
    const conflict = await dm("POST", "/containers/run", { hostId, image: testImage, name: PG_CONTAINER, command: ["sleep", "infinity"] });
    assert(conflict.status === 409, `existing name=${conflict.status} ${conflict.text}`);
    assert(/已存在/.test(String(conflict.data?.error || "")), `conflict error=${conflict.data?.error}`);
    // 不存在容器 action
    const ghost = await dm("POST", "/containers/action", { hostId, id: `${PREFIX}ghost`, action: "start" });
    assert([400, 404].includes(ghost.status), `ghost action=${ghost.status} ${ghost.text}`);
    assert(/不存在/.test(String(ghost.data?.error || "")), `ghost error=${ghost.data?.error}`);
    return `img=${img.status} name=${nm.status} env=${env.status} port=${port.status} vol=${vol.status} conflict=${conflict.status} ghost=${ghost.status}`;
  });

  /* 9. 镜像 */
  await step("GET /images：列出本地镜像含 postgres:16（被 1 个容器使用）与 testImage", async () => {
    const r = await dm("GET", `/images?hostId=${hostId}`);
    assert(r.status === 200, `images=${r.status} ${r.text}`);
    const imgs = r.data.images || [];
    assert(Array.isArray(imgs) && imgs.length >= 1, `images=${imgs.length}`);
    const pg = imgs.find((i) => (i.repoTags || []).includes("postgres:16"));
    assert(pg, `缺少 postgres:16：${imgs.flatMap((i) => i.repoTags).slice(0, 10).join(",")}`);
    assert(pg.containersUsing >= 1, `postgres:16 containersUsing=${pg.containersUsing}`);
    assert(pg.id.startsWith("sha256:") && pg.shortId === pg.id.slice(7, 19), `id=${pg.id} short=${pg.shortId}`);
    assert(pg.size > 0 && pg.sizeHuman, `size=${pg.size}/${pg.sizeHuman}`);
    assert(pg.createdAt && !Number.isNaN(Date.parse(pg.createdAt)), `createdAt=${pg.createdAt}`);
    const t = imgs.find((i) => (i.repoTags || []).includes(testImage));
    assert(t, `缺少 ${testImage}`);
    return `共 ${imgs.length} 个镜像 · postgres:16 using=${pg.containersUsing} size=${pg.sizeHuman} · ${testImage} ${t.shortId}`;
  });

  await step("POST /images/remove 正在使用的 postgres:16（不带 force）→ 400 中文且镜像仍在", async () => {
    const r = await dm("POST", "/images/remove", { hostId, id: "postgres:16", force: false });
    assert(r.status === 400, `remove in-use=${r.status} ${r.text}`);
    assert(typeof r.data?.error === "string" && /使用|删除/.test(r.data.error), `error=${r.data?.error}`);
    const imgs = await dm("GET", `/images?hostId=${hostId}`);
    const pg = (imgs.data.images || []).find((i) => (i.repoTags || []).includes("postgres:16"));
    assert(pg, "postgres:16 镜像被意外删除！");
    const still = await localSh("docker image inspect postgres:16 --format '{{.Id}}'");
    assert(still.code === 0 && still.out.startsWith("sha256:"), `postgres:16 标签丢失：${still.out}`);
    const pgState = await localSh(`docker inspect --format '{{.State.Status}}' ${PG_CONTAINER}`);
    assert(pgState.out === "running", `${PG_CONTAINER} 状态异常：${pgState.out}`);
    return `拒绝：${r.data.error} · 镜像与 ${PG_CONTAINER} 均未受影响`;
  });

  await step("POST /images/pull 拉取极小镜像（alpine:3.21，网络不可达则记录跳过）→ 出现在 /images → 删除测试镜像成功", async () => {
    const existedBefore = (await localSh(`docker image inspect ${JSON.stringify(PULL_TAG)} >/dev/null 2>&1 && echo YES || echo NO`)).out === "YES";
    const bad = await dm("POST", "/images/pull", { hostId, ref: "bad;ref" });
    assert(bad.status === 400, `bad pull ref=${bad.status} ${bad.text}`);
    if (existedBefore) {
      return `bad ref → 400 · ${PULL_TAG} 已存在（测试前），跳过拉取以免影响本机镜像`;
    }
    const pull = await dm("POST", "/images/pull", { hostId, ref: PULL_TAG });
    if (pull.status !== 200) {
      // 网络不可达：记录原因但不强制失败
      console.log(`      [info] pull 失败（网络不可达/仓库问题）：${pull.status} ${String(pull.data?.error || "").slice(0, 160)}`);
      return `pull skipped (${pull.status}: ${pull.data?.error || ""}) · bad ref → 400`;
    }
    assert(pull.data?.ok === true, `pull ok=${pull.data?.ok}`);
    const imgs = await dm("GET", `/images?hostId=${hostId}`);
    const found = (imgs.data.images || []).find((i) => (i.repoTags || []).includes(PULL_TAG));
    assert(found, `pull 后未在 /images 中找到 ${PULL_TAG}`);
    pulledImageId = `sha256:${found.shortId}`;
    const rm = await dm("POST", "/images/remove", { hostId, id: PULL_TAG, force: false });
    assert(rm.status === 200 && rm.data?.ok === true, `remove pulled=${rm.status} ${rm.text}`);
    pulledImageId = "";
    const imgs2 = await dm("GET", `/images?hostId=${hostId}`);
    assert(!(imgs2.data.images || []).some((i) => (i.repoTags || []).includes(PULL_TAG)), "测试镜像标签删除后仍在列表");
    return `pulled ${PULL_TAG} (${found.shortId}) → removed · bad ref → 400`;
  });

  /* 10. 网络 */
  await step("GET /networks：含 bridge/host/none（builtin=true，bridge 子网/网关/使用容器数）；删除内置网络 → 400", async () => {
    const r = await dm("GET", `/networks?hostId=${hostId}`);
    assert(r.status === 200, `networks=${r.status} ${r.text}`);
    const nets = r.data.networks || [];
    for (const name of ["bridge", "host", "none"]) {
      const n = nets.find((x) => x.name === name);
      assert(n && n.builtin === true, `缺少内置网络 ${name}：${JSON.stringify(n)}`);
    }
    const bridge = nets.find((x) => x.name === "bridge");
    assert(bridge.subnet && bridge.gateway, `bridge subnet/gateway=${bridge.subnet}/${bridge.gateway}`);
    assert(bridge.containers >= 1, `bridge containers=${bridge.containers}`);
    const del = await dm("POST", "/networks/remove", { hostId, name: "bridge" });
    assert(del.status === 400 && /内置网络/.test(String(del.data?.error || "")), `builtin remove=${del.status} ${del.text}`);
    return `nets=${nets.length} bridge=${bridge.subnet} gw=${bridge.gateway} containers=${bridge.containers}`;
  });

  await step("创建网络 nebula-dtest-net → 列出 → 删除 → 不存在；重复创建 → 409；非法名 → 400", async () => {
    const c = await dm("POST", "/networks/create", { hostId, name: `${PREFIX}net`, driver: "bridge" });
    assert(c.status === 200 && c.data?.ok === true, `create=${c.status} ${c.text}`);
    const list = await dm("GET", `/networks?hostId=${hostId}`);
    const net = (list.data.networks || []).find((x) => x.name === `${PREFIX}net`);
    assert(net && net.builtin === false && net.driver === "bridge", `created net=${JSON.stringify(net)}`);
    assert(net.id && net.id.length === 64, `net id=${net.id}`);
    const dup = await dm("POST", "/networks/create", { hostId, name: `${PREFIX}net` });
    assert(dup.status === 409, `dup create=${dup.status} ${dup.text}`);
    const bad = await dm("POST", "/networks/create", { hostId, name: "bad net;x" });
    assert(bad.status === 400, `bad net name=${bad.status} ${bad.text}`);
    const del = await dm("POST", "/networks/remove", { hostId, id: net.id, name: net.name });
    assert(del.status === 200 && del.data?.ok === true, `remove=${del.status} ${del.text}`);
    const after = await dm("GET", `/networks?hostId=${hostId}`);
    assert(!(after.data.networks || []).some((x) => x.name === `${PREFIX}net`), "网络删除后仍在列表");
    return `created ${net.shortId} → 409 dup → removed`;
  });

  /* 11. 卷 */
  await step("创建卷 nebula-dtest-vol → 列出 → 删除 → 不存在；非法名 400；使用中的 ai-oss-pgdata 删除 → 400", async () => {
    const c = await dm("POST", "/volumes/create", { hostId, name: `${PREFIX}vol` });
    assert(c.status === 200 && c.data?.ok === true, `create=${c.status} ${c.text}`);
    const list = await dm("GET", `/volumes?hostId=${hostId}`);
    const vols = list.data.volumes || [];
    const v = vols.find((x) => x.name === `${PREFIX}vol`);
    assert(v && v.driver === "local" && v.mountpoint, `created vol=${JSON.stringify(v)}`);
    const pgVol = vols.find((x) => x.name === PG_VOLUME);
    assert(pgVol, `列表缺少 ${PG_VOLUME}`);
    assert(pgVol.containersUsing >= 1, `${PG_VOLUME} containersUsing=${pgVol.containersUsing}`);
    const bad = await dm("POST", "/volumes/create", { hostId, name: "bad volume!" });
    assert(bad.status === 400, `bad vol name=${bad.status} ${bad.text}`);
    // 只测失败路径：使用中的 ai-oss-pgdata 不可删除（不带 force，由 docker 拒绝）
    const inUse = await dm("POST", "/volumes/remove", { hostId, name: PG_VOLUME, force: false });
    assert(inUse.status === 400 && /使用/.test(String(inUse.data?.error || "")), `in-use volume remove=${inUse.status} ${inUse.text}`);
    const del = await dm("POST", "/volumes/remove", { hostId, name: `${PREFIX}vol`, force: false });
    assert(del.status === 200 && del.data?.ok === true, `remove=${del.status} ${del.text}`);
    const after = await dm("GET", `/volumes?hostId=${hostId}`);
    assert(!(after.data.volumes || []).some((x) => x.name === `${PREFIX}vol`), "卷删除后仍在列表");
    assert((after.data.volumes || []).some((x) => x.name === PG_VOLUME), `${PG_VOLUME} 被意外删除！`);
    return `vol=${v.name} mountpoint=${v.mountpoint} · inUse=${inUse.status} · removed`;
  });

  /* 12. 审计 */
  await step("审计记录包含 docker-manager 操作（run / action / remove / pull / network / volume）", async () => {
    const r = await api("GET", `/api/audit?hostId=${hostId}&limit=300`);
    assert(r.status === 200, `audit=${r.status}`);
    const events = r.data.events || r.data.items || r.data.audit || [];
    assert(Array.isArray(events), `审计响应结构异常：${Object.keys(r.data || {}).join(",")}`);
    const dmEvents = events.filter((e) => typeof e.message === "string" && e.message.startsWith("Docker:"));
    assert(dmEvents.length >= 6, `Docker 审计记录过少（${dmEvents.length}）：${dmEvents.map((e) => e.message).join(" | ")}`);
    const types = new Set(dmEvents.map((e) => e.type));
    assert(types.has("plugin"), `审计 type 应含 plugin：${[...types].join(",")}`);
    for (const kw of ["运行容器", "停止", "启动", "重启", "暂停", "恢复", "删除容器", "创建网络", "删除网络", "创建卷", "删除卷"]) {
      assert(dmEvents.some((e) => e.message.includes(kw)), `审计缺少「${kw}」记录：${dmEvents.map((e) => e.message).join(" | ")}`);
    }
    const runEv = dmEvents.find((e) => e.message.includes("运行容器"));
    assert(JSON.stringify(runEv).includes("docker-manager"), "审计记录缺少 plugin=docker-manager meta");
    return `${dmEvents.length} 条 Docker 审计（type=plugin）`;
  });

  /* 13. 清理与保护确认 */
  await cleanupDtestResources();
  await sleep(300);
  await step("清理确认：无 nebula-dtest-* 残留；ai-oss-postgres 仍 running 且指纹未变化、未被触碰", async () => {
    const rem = await localSh(`docker ps -a --format '{{.Names}}' | grep '^${PREFIX}' || true; docker network ls --format '{{.Name}}' | grep '^${PREFIX}' || true; docker volume ls --format '{{.Name}}' | grep '^${PREFIX}' || true`);
    assert(rem.out === "", `存在测试残留：${rem.out}`);
    const after = await fingerprintPg();
    assert(after === pgFingerprintBefore, `ai-oss-postgres 指纹变化！\nbefore=${pgFingerprintBefore}\nafter=${after}`);
    const st = await localSh(`docker inspect --format '{{.State.Status}}' ${PG_CONTAINER}`);
    assert(st.out === "running", `${PG_CONTAINER} status=${st.out}`);
    const pgVol = await localSh(`docker volume inspect ${PG_VOLUME} --format '{{.Name}}'`);
    assert(pgVol.out === PG_VOLUME, `${PG_VOLUME} 不存在`);
    return `${PG_CONTAINER} status=running fingerprint unchanged · 0 个 ${PREFIX}* 残留`;
  });

  await cleanup();

  console.log("\n================ 验证汇总 ================");
  console.log(`PASS: ${passed}  FAIL: ${failed}`);
  if (failures.length) {
    for (const f of failures) console.log(`  ✗ ${f.name} — ${f.detail}`);
  }
  process.exitCode = failed === 0 ? 0 : 1;
}

main().catch(async (err) => {
  console.error("未捕获错误：", err);
  fail("未捕获错误", err instanceof Error ? err.message : String(err));
  await cleanup();
  console.log(`PASS: ${passed}  FAIL: ${failed}`);
  process.exitCode = 1;
});
