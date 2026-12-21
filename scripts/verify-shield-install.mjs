#!/usr/bin/env node
/**
 * NEBULA Console — 安全卫士 Linux 一键安装 / 打包验收脚本（self 模式，timeout 240s）
 *
 * 依据：docs/designs/server-shield/CONTRACT.md §5/§6、docs/GO-server-shield.md。
 *
 * 覆盖（绝不修改真实宿主：始终使用 --dry-run --prefix <tmp>）：
 *   install-*     scripts/install-linux.sh --dry-run --prefix <tmp> --binary <tmp bin> --port 3999
 *                 → 暂存文件与权限（/opt/nebula/bin/nebula 0755、/etc/systemd/system/nebula.service 0644、
 *                   /etc/nebula/nebula.env 0640、/var/lib/nebula 0700）
 *                 → unit 内容（User=root / ExecStart / EnvironmentFile / Restart / StateDirectory）
 *                 → nebula.env 含 64 位 hex CONSOLE_ENCRYPTION_KEY、HOST/PORT；重复运行幂等保留密钥
 *                 → --unprivileged 暂存旧非 root 单元（User=nebula）
 *                 → 旧二进制升级时备份 .bak；--force 仍保留 CONSOLE_ENCRYPTION_KEY
 *                 → --uninstall 保留数据与配置；--uninstall --purge 删除
 *                 → 参数校验（--dry-run 无 --prefix 退出码 2；坏端口退出码 2；二进制缺失退出码 1）
 *   build-*      scripts/build-linux-install.sh --skip-web --arch amd64
 *                 → dist/desktop/nebula-console_<ver>_linux_amd64.tar.gz 含 nebula-console/{nebula,install.sh,nebula.service,nebula.env.example,README.txt}
 *                 → dist/desktop/nebula-console_<ver>_linux_amd64.deb（dpkg-deb -I / -c 验证二进制 + 单元 + postinst/prerm/postrm）
 *                 → 解包后运行 nebula --version；install.sh --dry-run 使用包内 unit 成功
 *
 * 用法：
 *   node scripts/verify-shield-install.mjs [--keep-data] [--skip-build-pkg]
 * 报告：/tmp/shield-install-report.json
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const REPORT_PATH = "/tmp/shield-install-report.json";
const INSTALL_SH = path.join(ROOT, "scripts", "install-linux.sh");
const BUILD_SH = path.join(ROOT, "scripts", "build-linux-install.sh");
const UNIT_SHIELD = path.join(ROOT, "deploy", "systemd", "nebula-shield.service");
const UNIT_LEGACY = path.join(ROOT, "deploy", "systemd", "nebula.service");
const args = process.argv.slice(2);
const KEEP_DATA = args.includes("--keep-data");
const SKIP_PKG_BUILD = args.includes("--skip-build-pkg");

const results = [];
let section = "";
function setSection(s) {
  section = s;
  console.log(`\n[${s}]`);
}
function record(name, ok, detail = "") {
  results.push({ name, ok: Boolean(ok), detail, section });
  console.log(`  ${ok ? "PASS" : "FAIL"}  ${name}${detail ? ` — ${detail}` : ""}`);
}
async function step(name, fn, timeoutMs = 120000) {
  const t0 = Date.now();
  let timer;
  try {
    const detail = await Promise.race([
      fn(),
      new Promise((_, rej) => {
        timer = setTimeout(() => rej(new Error(`步骤超时（${Math.round(timeoutMs / 1000)}s）`)), timeoutMs);
      }),
    ]);
    record(name, true, `${detail || ""}${detail ? " · " : ""}${Date.now() - t0}ms`);
    return true;
  } catch (err) {
    record(name, false, err instanceof Error ? err.message : String(err));
    return false;
  } finally {
    clearTimeout(timer);
  }
}
function skip(name, reason) {
  results.push({ name, ok: true, skipped: true, detail: reason, section });
  console.log(`  SKIP  ${name} — ${reason}`);
}
function assert(cond, msg) {
  if (!cond) throw new Error(msg || "断言失败");
}

function runCmd(cmd, cmdArgs, { env, cwd = ROOT, timeout = 300000 } = {}) {
  return new Promise((resolve) => {
    let out = "";
    let err = "";
    let settled = false;
    let child;
    try {
      child = spawn(cmd, cmdArgs, { cwd, env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"] });
    } catch (e) {
      resolve({ code: -1, stdout: "", stderr: String(e) });
      return;
    }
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

const mode = (p) => (fs.statSync(p).mode & 0o777).toString(8).padStart(4, "0");
const exists = (p) => fs.existsSync(p);
const read = (p) => fs.readFileSync(p, "utf8");
const VERSION = (() => {
  try {
    return JSON.parse(read(path.join(ROOT, "package.json"))).version || "0.0.1";
  } catch {
    return "0.0.1";
  }
})();

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "nebula-shield-install-"));

function cleanup() {
  if (KEEP_DATA) {
    console.log(`[cleanup] --keep-data：保留 ${TMP}`);
    return;
  }
  try {
    fs.rmSync(TMP, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
}

/* ------------------------------ 准备：二进制与 web 构建 ------------------------------ */

const TEST_BIN = path.join(TMP, "nebula-test-bin");

async function prepareWeb() {
  const emb = path.join(ROOT, "cmd", "nebula", "webui_dist", "index.html");
  if (exists(emb)) return "已存在 cmd/nebula/webui_dist/index.html";
  if (!exists(path.join(ROOT, "node_modules")) && !fs.existsSync(path.join(ROOT, "node_modules"))) {
    return "SKIP: 无 node_modules，跳过前端构建（将使用 placeholder 布局）";
  }
  console.log("[web] cmd/nebula/webui_dist/index.html 缺失，执行 npm run build:web …");
  const web = await runCmd("npm", ["run", "build:web"], { env: { NODE_OPTIONS: "" }, timeout: 300000 });
  if (web.code !== 0) {
    throw new Error(`前端构建失败：\n${(web.stderr || web.stdout).slice(-1500)}`);
  }
  return "npm run build:web 完成";
}

async function prepareBinary() {
  // 复用 dist/bin/nebula-linux-amd64（若 build-linux-install 已构建），否则现场 go build 一个最小测试二进制
  const pre = path.join(ROOT, "dist", "bin", "nebula-linux-amd64");
  const embReady = exists(path.join(ROOT, "cmd", "nebula", "webui_dist", "index.html"));
  if (embReady && exists(pre) && fs.statSync(pre).size > 1024 * 1024) {
    fs.copyFileSync(pre, TEST_BIN);
    fs.chmodSync(TEST_BIN, 0o755);
    return "复用 dist/bin/nebula-linux-amd64";
  }
  console.log(`[build] go build -o ${TEST_BIN} ./cmd/nebula`);
  const b = await runCmd("go", ["build", "-o", TEST_BIN, "./cmd/nebula"], { cwd: ROOT, timeout: 300000 });
  if (b.code !== 0) throw new Error(`Go 构建失败：\n${(b.stderr || b.stdout).slice(-1800)}`);
  fs.chmodSync(TEST_BIN, 0o755);
  return "go build 现场构建";
}

function runInstall(extraArgs, { timeout = 60000 } = {}) {
  return runCmd("bash", [INSTALL_SH, ...extraArgs], { cwd: ROOT, timeout });
}

/* ------------------------------ install-* ------------------------------ */

async function sectionInstall() {
  setSection("install");
  const prefix = path.join(TMP, "stage1");
  const binPath = path.join(prefix, "opt/nebula/bin/nebula");
  const unitPath = path.join(prefix, "etc/systemd/system/nebula.service");
  const envPath = path.join(prefix, "etc/nebula/nebula.env");
  const dataDir = path.join(prefix, "var/lib/nebula");

  let firstOut = "";
  await step("dry-run --prefix 首次安装：退出码 0，输出 [nebula-install] 与访问地址/首次密码提示", async () => {
    const r = await runInstall(["--dry-run", "--prefix", prefix, "--binary", TEST_BIN, "--port", "3999"]);
    firstOut = r.stdout + r.stderr;
    assert(r.code === 0, `退出码 ${r.code}\n${firstOut.slice(-800)}`);
    assert(/\[nebula-install\]/.test(r.stdout), "输出缺少 [nebula-install] 前缀");
    assert(/3999/.test(r.stdout), "输出未包含端口 3999 / 访问地址");
    assert(/initial-admin-password\.txt|首次登录/.test(r.stdout), "输出缺少首次登录密码提示");
    assert(/dry-run|暂存/.test(r.stdout), "输出未说明 dry-run/暂存模式");
    assert(!/systemctl daemon-reload\s*$/m.test(r.stderr), "dry-run 不应真正调用 systemctl");
    return `stdout ${r.stdout.split("\n").length} 行`;
  });

  await step("暂存文件与权限：binary 0755、unit 0644、nebula.env 0640、data 0700", async () => {
    for (const p of [binPath, unitPath, envPath, dataDir]) assert(exists(p), `缺少 ${p}`);
    assert(fs.statSync(dataDir).isDirectory(), "var/lib/nebula 不是目录");
    assert(mode(binPath) === "0755", `binary 权限 ${mode(binPath)} ≠ 0755`);
    assert(mode(unitPath) === "0644", `unit 权限 ${mode(unitPath)} ≠ 0644`);
    assert(mode(envPath) === "0640", `nebula.env 权限 ${mode(envPath)} ≠ 0640`);
    assert(mode(dataDir) === "0700", `data 目录权限 ${mode(dataDir)} ≠ 0700`);
    assert(fs.statSync(binPath).size === fs.statSync(TEST_BIN).size, `暂存二进制大小 ${fs.statSync(binPath).size} ≠ 源 ${fs.statSync(TEST_BIN).size}`);
    return `bin=${mode(binPath)} unit=${mode(unitPath)} env=${mode(envPath)} data=${mode(dataDir)}`;
  });

  await step("unit 内容：完整权限（User=root/Group=root/ExecStart/EnvironmentFile/StateDirectory/Restart/TimeoutStopSec/LimitNOFILE）", async () => {
    const u = read(unitPath);
    for (const re of [
      /^\[Unit\]/m,
      /^Description=.*NEBULA/m,
      /^Documentation=/m,
      /^User=root$/m,
      /^Group=root$/m,
      /^ExecStart=\/opt\/nebula\/bin\/nebula -host \$\{HOST\} -port \$\{PORT\} -data-dir \/var\/lib\/nebula$/m,
      /^EnvironmentFile=-\/etc\/nebula\/nebula\.env$/m,
      /^Environment=HOST=127\.0\.0\.1$/m,
      /^Environment=PORT=3000$/m,
      /^StateDirectory=nebula$/m,
      /^StateDirectoryMode=0700$/m,
      /^Restart=on-failure$/m,
      /^RestartSec=3$/m,
      /^TimeoutStopSec=15$/m,
      /^LimitNOFILE=65536$/m,
      /^ProtectSystem=false$/m,
      /^NoNewPrivileges=false$/m,
      /^\[Install\]$/m,
      /^WantedBy=multi-user\.target$/m,
    ]) {
      assert(re.test(u), `unit 缺少 ${re}`);
    }
    assert(u.includes("server-shield") || u.includes("安全卫士"), "unit 未说明安全卫士用途");
    assert(!/^User=nebula$/m.test(u), "完整权限 unit 不应为 User=nebula");
    assert(!/^CapabilityBoundingSet=/m.test(u), "root unit 不应收窄 CapabilityBoundingSet");
    return `unit ${u.split("\n").length} 行，User=root`;
  });

  let key1 = "";
  await step("nebula.env：CONSOLE_ENCRYPTION_KEY 为 64 位 hex、HOST=127.0.0.1、PORT=3999、含 NEBULA_SHIELD 说明", async () => {
    const e = read(envPath);
    const m = /^CONSOLE_ENCRYPTION_KEY=([0-9a-f]+)$/m.exec(e);
    assert(m, "nebula.env 缺 CONSOLE_ENCRYPTION_KEY=<hex>");
    key1 = m[1];
    assert(/^[0-9a-f]{64}$/.test(key1), `CONSOLE_ENCRYPTION_KEY 非 64 位 hex：len=${key1.length}`);
    assert(/^HOST=127\.0\.0\.1$/m.test(e), "nebula.env 缺 HOST=127.0.0.1");
    assert(/^PORT=3999$/m.test(e), "nebula.env 缺 PORT=3999");
    assert(/NEBULA_SHIELD_FAKE/.test(e), "nebula.env 缺 NEBULA_SHIELD_FAKE 说明");
    assert(!/^CONSOLE_ENCRYPTION_KEY=$/m.test(e), "CONSOLE_ENCRYPTION_KEY 为空");
    return `key=${key1.slice(0, 8)}…（64 hex）`;
  });

  await step("幂等：二次 dry-run 保留 CONSOLE_ENCRYPTION_KEY 与环境文件，二进制未重复备份", async () => {
    const r = await runInstall(["--dry-run", "--prefix", prefix, "--binary", TEST_BIN, "--port", "3999"]);
    assert(r.code === 0, `二次运行退出码 ${r.code}\n${(r.stdout + r.stderr).slice(-500)}`);
    const e = read(envPath);
    const m = /^CONSOLE_ENCRYPTION_KEY=([0-9a-f]+)$/m.exec(e);
    assert(m && m[1] === key1, "二次运行改变了 CONSOLE_ENCRYPTION_KEY");
    assert(mode(envPath) === "0640", `二次运行后 env 权限 ${mode(envPath)}`);
    assert(/保留已有/.test(r.stdout) || /已是最新/.test(r.stdout), "二次运行未提示保留/最新");
    assert(!exists(binPath + ".bak"), "内容相同的二进制不应产生 .bak");
    return "密钥保留、env 0640、无多余 .bak";
  });

  await step("升级：替换二进制 → 备份 .bak；--force 重写 env 仍保留原密钥", async () => {
    // 模拟升级：改一份二进制内容（追加字节）再安装
    const modified = path.join(TMP, "nebula-test-bin2");
    fs.copyFileSync(TEST_BIN, modified);
    fs.appendFileSync(modified, "UPGRADE");
    fs.chmodSync(modified, 0o755);
    const r1 = await runInstall(["--dry-run", "--prefix", prefix, "--binary", modified, "--port", "3999"]);
    assert(r1.code === 0, `升级运行退出码 ${r1.code}`);
    assert(exists(binPath + ".bak"), "升级未生成 .bak 备份");
    assert(/已备份旧二进制/.test(r1.stdout), "升级输出未提示备份");
    // 强制重写 env（端口变更 3999 → 4000）
    const r2 = await runInstall(["--dry-run", "--prefix", prefix, "--binary", modified, "--port", "4000", "--force"]);
    assert(r2.code === 0, `--force 运行退出码 ${r2.code}`);
    const e = read(envPath);
    const m = /^CONSOLE_ENCRYPTION_KEY=([0-9a-f]+)$/m.exec(e);
    assert(m && m[1] === key1, "--force 不应更换已有主密钥");
    assert(/^PORT=4000$/m.test(e), `--force 后 PORT 未更新为 4000`);
    assert(/^HOST=127\.0\.0\.1$/m.test(e), "--force 后缺 HOST");
    assert(mode(envPath) === "0640", `--force 后 env 权限 ${mode(envPath)}`);
    return "升级生成 .bak；--force 保留密钥并更新 PORT=4000";
  });

  await step("--unprivileged 独立 prefix：unit 为旧非 root 单元（User=nebula / ExecStart /usr/local/bin/nebula / ProtectSystem=strict）", async () => {
    const p2 = path.join(TMP, "stage-unpriv");
    const r = await runInstall(["--dry-run", "--prefix", p2, "--binary", TEST_BIN, "--port", "3001", "--unprivileged"]);
    assert(r.code === 0, `--unprivileged 退出码 ${r.code}\n${(r.stdout + r.stderr).slice(-600)}`);
    const u = read(path.join(p2, "etc/systemd/system/nebula.service"));
    const legacy = read(UNIT_LEGACY);
    assert(u === legacy, "--unprivileged 应暂存旧 deploy/systemd/nebula.service 原样内容");
    assert(/^User=nebula$/m.test(u), "旧单元应 User=nebula");
    assert(/^ExecStart=\/usr\/local\/bin\/nebula /m.test(u), "旧单元 ExecStart 应为 /usr/local/bin/nebula");
    assert(/^ProtectSystem=strict$/m.test(u), "旧单元应 ProtectSystem=strict");
    assert(/非 root/.test(r.stdout), "输出未说明非 root 模式");
    const e = read(path.join(p2, "etc/nebula/nebula.env"));
    assert(/^PORT=3001$/m.test(e), "unprivileged env PORT 未写入");
    return "暂存旧单元 User=nebula";
  });

  await step("参数与错误处理：--dry-run 无 --prefix → 退出码 2；坏端口 → 2；缺失二进制 → 1；未知参数 → 2", async () => {
    const a = await runInstall(["--dry-run", "--binary", TEST_BIN]);
    assert(a.code === 2, `--dry-run 无 --prefix 退出码 ${a.code}（期望 2）`);
    const b = await runInstall(["--dry-run", "--prefix", path.join(TMP, "bad-port"), "--binary", TEST_BIN, "--port", "99999"]);
    assert(b.code === 2, `坏端口退出码 ${b.code}（期望 2）`);
    const c = await runInstall(["--dry-run", "--prefix", path.join(TMP, "missing-bin"), "--binary", path.join(TMP, "nope")]);
    assert(c.code === 1, `缺失二进制退出码 ${c.code}（期望 1）`);
    assert(/不存在|未找到/.test(c.stderr + c.stdout), "缺失二进制错误信息不清晰");
    const d = await runInstall(["--dry-run", "--prefix", path.join(TMP, "x"), "--bogus"]);
    assert(d.code === 2, `未知参数退出码 ${d.code}（期望 2）`);
    const e = await runInstall(["--help"]);
    assert(e.code === 0 && /--prefix/.test(e.stdout) && /--uninstall/.test(e.stdout), "--help 输出不完整");
    return "退出码 2/2/1/2；--help 正常";
  });

  await step("--uninstall 保留数据与配置；--uninstall --purge 删除数据与配置", async () => {
    const marker = path.join(dataDir, "keep-me.txt");
    fs.writeFileSync(marker, "data");
    const u1 = await runInstall(["--dry-run", "--prefix", prefix, "--uninstall"]);
    assert(u1.code === 0, `uninstall 退出码 ${u1.code}`);
    assert(!exists(unitPath), "uninstall 后 unit 仍存在");
    assert(!exists(binPath), "uninstall 后二进制仍存在");
    assert(exists(dataDir) && exists(marker), "卸载默认应保留 /var/lib/nebula 数据");
    assert(exists(envPath), "卸载默认应保留 /etc/nebula");
    assert(/--purge/.test(u1.stdout), "卸载输出未提示 --purge");
    const u2 = await runInstall(["--dry-run", "--prefix", prefix, "--uninstall", "--purge"]);
    assert(u2.code === 0, `uninstall --purge 退出码 ${u2.code}`);
    assert(!exists(dataDir), "--purge 后数据目录仍存在");
    assert(!exists(envPath), "--purge 后配置仍存在");
    return "默认保留数据/配置；--purge 清除两者";
  });
}

/* ------------------------------ build-* ------------------------------ */

async function sectionBuild() {
  setSection("build");
  const outDir = path.join(ROOT, "dist", "desktop");
  const tarPath = path.join(outDir, `nebula-console_${VERSION}_linux_amd64.tar.gz`);
  const debPath = path.join(outDir, `nebula-console_${VERSION}_linux_amd64.deb`);
  const binPath = path.join(ROOT, "dist", "bin", "nebula-linux-amd64");

  if (SKIP_PKG_BUILD) {
    skip("build-linux-install.sh 构建", "--skip-build-pkg");
  } else {
    await step("scripts/build-linux-install.sh --skip-web --arch amd64 → 退出码 0，产出 tar.gz + deb", async () => {
      const r = await runCmd("bash", [BUILD_SH, "--skip-web", "--arch", "amd64", "--version", VERSION], { cwd: ROOT, timeout: 300000 });
      if (r.code !== 0) throw new Error(`构建失败（退出码 ${r.code}）：\n${(r.stderr || r.stdout).slice(-1500)}`);
      assert(exists(binPath), `缺少 ${binPath}`);
      assert(exists(tarPath), `缺少 ${tarPath}`);
      assert(exists(debPath), `缺少 ${debPath}`);
      return `tar=${(fs.statSync(tarPath).size / 1048576).toFixed(1)}MB deb=${(fs.statSync(debPath).size / 1048576).toFixed(1)}MB`;
    });
  }

  await step("tar.gz：包含 nebula-console/{nebula 0755, install.sh 0755, nebula.service, nebula.env.example, README.txt}", async () => {
    assert(exists(tarPath), `缺少 ${tarPath}`);
    const list = await runCmd("tar", ["-tzvf", tarPath]);
    assert(list.code === 0, `tar -tzvf 失败：${list.stderr}`);
    const entries = list.stdout;
    for (const name of ["nebula-console/nebula", "nebula-console/install.sh", "nebula-console/nebula.service", "nebula-console/nebula.env.example", "nebula-console/README.txt"]) {
      assert(new RegExp(`\\b${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`).test(entries), `tar 缺少 ${name}`);
    }
    assert(/^-rwxr-xr-x.*nebula-console\/nebula$/m.test(entries), "tar 中 nebula 权限应为 0755");
    assert(/^-rwxr-xr-x.*nebula-console\/install\.sh$/m.test(entries), "tar 中 install.sh 权限应为 0755");
    return `tar 条目 ${entries.trim().split("\n").length} 个`;
  });

  const extract = path.join(TMP, "tar-extract");
  await step("解包 tar.gz：包内 unit 为完整权限单元；install.sh --dry-run 使用包内二进制与单元成功", async () => {
    fs.mkdirSync(extract, { recursive: true });
    const x = await runCmd("tar", ["-xzf", tarPath, "-C", extract]);
    assert(x.code === 0, `解包失败：${x.stderr}`);
    const pkg = path.join(extract, "nebula-console");
    const u = read(path.join(pkg, "nebula.service"));
    assert(u === read(UNIT_SHIELD), "tar 包内 nebula.service 应为 deploy/systemd/nebula-shield.service");
    assert(/^User=root$/m.test(u), "tar 包内 unit 应 User=root");
    assert(read(path.join(pkg, "install.sh")) === read(INSTALL_SH), "tar 包内 install.sh 应为 scripts/install-linux.sh 副本");
    assert(/安全卫士/.test(read(path.join(pkg, "README.txt"))), "README.txt 应说明安全卫士");
    // 解包后的二进制能运行 --version
    // cmd/nebula --version 打印 NEBULA_VERSION（默认 2.0.0-go；此处以 NEBULA_VERSION 覆盖确认版本号透传）
    const ver = await runCmd(path.join(pkg, "nebula"), ["--version"], { env: { NEBULA_VERSION: VERSION } });
    assert(ver.code === 0, `解包二进制 --version 退出码 ${ver.code}：${ver.stderr.slice(0, 200)}`);
    assert((ver.stdout || "").trim().length > 0, `--version 无输出`);
    assert((ver.stdout || "").includes(VERSION), `--version 输出未反映版本 ${VERSION}：${ver.stdout.slice(0, 120)}`);
    // 使用包内 install.sh（无 --binary：自动发现同目录 ./nebula）
    const p2 = path.join(TMP, "stage-from-tar");
    const ins = await runCmd("bash", [path.join(pkg, "install.sh"), "--dry-run", "--prefix", p2, "--port", "3998"], { cwd: pkg, timeout: 60000 });
    assert(ins.code === 0, `包内 install.sh 退出码 ${ins.code}：\n${(ins.stdout + ins.stderr).slice(-600)}`);
    assert(exists(path.join(p2, "opt/nebula/bin/nebula")), "包内 install.sh 未暂存二进制");
    assert(read(path.join(p2, "etc/systemd/system/nebula.service")) === read(UNIT_SHIELD), "包内 install.sh 未安装完整权限单元");
    return `--version=${(ver.stdout || ver.stderr).trim().split("\n")[0].slice(0, 60)}；包内 install.sh 成功`;
  });

  await step("deb：dpkg-deb -I 元数据（Package nebula-console / Architecture amd64 / Version）", async () => {
    assert(exists(debPath), `缺少 ${debPath}`);
    const r = await runCmd("dpkg-deb", ["-I", debPath]);
    assert(r.code === 0, `dpkg-deb -I 失败：${r.stderr}`);
    assert(/Package: nebula-console/.test(r.stdout), "deb Package 不是 nebula-console");
    assert(new RegExp(`Version: ${VERSION.replace(/\./g, "\\.")}`).test(r.stdout), `deb Version 不是 ${VERSION}`);
    assert(/Architecture: amd64/.test(r.stdout), "deb Architecture 不是 amd64");
    assert(/Installed-Size: \d+/.test(r.stdout), "deb 缺 Installed-Size");
    return `dpkg-deb -I 正常（${VERSION}/amd64）`;
  });

  await step("deb：dpkg-deb -c 含 /opt/nebula/bin/nebula、/lib/systemd/system/nebula.service、/etc/nebula/nebula.env.example、postinst/prerm/postrm", async () => {
    const r = await runCmd("dpkg-deb", ["-c", debPath]);
    assert(r.code === 0, `dpkg-deb -c 失败：${r.stderr}`);
    const c = r.stdout;
    for (const p of [
      "./opt/nebula/bin/nebula",
      "./lib/systemd/system/nebula.service",
      "./etc/nebula/nebula.env.example",
      "./usr/share/doc/nebula-console/README.txt",
      "./opt/nebula/install-linux.sh",
    ]) {
      assert(c.includes(p), `deb 缺少 ${p}`);
    }
    assert(/^-rwxr-xr-x.*\.\/opt\/nebula\/bin\/nebula$/m.test(c), "deb 中二进制权限应为 0755");
    // 解出 deb 检查 control 脚本与 unit 内容
    const dex = path.join(TMP, "deb-extract");
    fs.mkdirSync(dex, { recursive: true });
    const x = await runCmd("dpkg-deb", ["-x", debPath, dex]);
    assert(x.code === 0, `dpkg-deb -x 失败：${x.stderr}`);
    const ctl = path.join(TMP, "deb-control");
    fs.mkdirSync(ctl, { recursive: true });
    const cx = await runCmd("dpkg-deb", ["-e", debPath, ctl]);
    assert(cx.code === 0, `dpkg-deb -e 失败：${cx.stderr}`);
    for (const s of ["postinst", "prerm", "postrm"]) {
      const sp = path.join(ctl, s);
      assert(exists(sp), `deb control 缺 ${s}`);
      const m = (fs.statSync(sp).mode & 0o777).toString(8).padStart(3, "0");
      assert(m === "755", `deb control/${s} 权限 ${m} ≠ 755`);
    }
    const postinst = read(path.join(ctl, "postinst"));
    assert(/systemctl daemon-reload/.test(postinst), "postinst 缺 systemctl daemon-reload");
    assert(/systemctl enable --now nebula/.test(postinst), "postinst 缺 systemctl enable --now nebula");
    assert(/\/var\/lib\/nebula/.test(postinst) && /0700|chmod 0700/.test(postinst), "postinst 缺 /var/lib/nebula 0700");
    assert(/CONSOLE_ENCRYPTION_KEY/.test(postinst), "postinst 未生成 CONSOLE_ENCRYPTION_KEY");
    assert(!/NEBULA_AUTH_PASSWORD=/.test(postinst), "postinst 不应写入固定密码");
    const prerm = read(path.join(ctl, "prerm"));
    assert(/systemctl stop nebula/.test(prerm), "prerm 缺 systemctl stop nebula");
    const postrm = read(path.join(ctl, "postrm"));
    assert(/purge/.test(postrm) && /rm -rf/.test(postrm), "postrm 缺 purge 清理");
    const unit = read(path.join(dex, "lib/systemd/system/nebula.service"));
    assert(/^User=root$/m.test(unit), "deb 内 unit 应为 User=root");
    assert(unit === read(UNIT_SHIELD), "deb 内 unit 应等于 deploy/systemd/nebula-shield.service");
    const envEx = read(path.join(dex, "etc/nebula/nebula.env.example"));
    assert(/NEBULA_SHIELD_FAKE/.test(envEx), "deb 内 nebula.env.example 缺 NEBULA_SHIELD_* 说明");
    const debBin = path.join(dex, "opt/nebula/bin/nebula");
    const ver = await runCmd(debBin, ["--version"]);
    assert(ver.code === 0, `deb 内二进制 --version 失败：${ver.stderr.slice(0, 160)}`);
    return `deb 内容与 control 脚本齐全；二进制 --version 正常`;
  });
}

/* ------------------------------ 主流程 ------------------------------ */

async function main() {
  const t0 = Date.now();
  console.log(`\n== NEBULA Console 安全卫士 Linux 安装/打包验收（VERSION=${VERSION}）==`);
  try {
    await step("前置：bash -n 语法检查 install-linux.sh / build-linux-install.sh；deploy unit 存在", async () => {
      for (const f of [INSTALL_SH, BUILD_SH]) {
        assert(exists(f), `缺少 ${f}`);
        const r = await runCmd("bash", ["-n", f]);
        assert(r.code === 0, `bash -n ${path.basename(f)} 失败：${r.stderr}`);
      }
      assert(exists(UNIT_SHIELD) && exists(UNIT_LEGACY), "缺少 systemd unit 文件");
      return "bash -n OK；unit 文件齐全";
    });
    await step("准备测试二进制（go build ./cmd/nebula → 临时文件）", async () => {
      return prepareBinary();
    });
    await step("准备前端（如需；缺失时 npm run build:web）", async () => {
      return prepareWeb();
    });
    await sectionInstall();
    await sectionBuild();
  } catch (err) {
    record("脚本执行", false, err instanceof Error ? err.stack || err.message : String(err));
  } finally {
    cleanup();
  }
  const passed = results.filter((x) => x.ok && !x.skipped).length;
  const skipped = results.filter((x) => x.skipped).length;
  const failed = results.filter((x) => !x.ok);
  const report = {
    script: "verify-shield-install",
    ts: new Date().toISOString(),
    finishedAt: new Date().toISOString(),
    root: ROOT,
    version: VERSION,
    durationMs: Date.now() - t0,
    passed,
    failed: failed.length,
    skipped,
    results,
  };
  try {
    fs.writeFileSync(REPORT_PATH, JSON.stringify(report, null, 2) + "\n");
  } catch {
    /* ignore */
  }
  console.log(`\n[结果] ${passed}/${passed + failed.length} 通过${failed.length ? `，${failed.length} 失败` : ""}${skipped ? `，${skipped} 跳过` : ""} · ${(Date.now() - t0) / 1000}s`);
  for (const f of failed) console.log(`  ✗ ${f.name}: ${f.detail}`);
  console.log(`报告: ${REPORT_PATH}`);
  process.exit(failed.length ? 1 : 0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
