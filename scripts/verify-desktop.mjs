#!/usr/bin/env node
/**
 * NEBULA Console — Desktop & packaging verification (Worker D)
 *
 * Usage:
 *   node scripts/verify-desktop.mjs             # full verification (builds packages if missing)
 *   node scripts/verify-desktop.mjs --no-build  # require existing dist/ artifacts, skip build-desktop.sh
 *
 * Checks:
 *   1. Cross-compile cmd/nebula and cmd/nebula-desktop for linux/windows/darwin (CGO_ENABLED=0)
 *      and inspect binary headers via `file`.
 *   2. Run the Linux desktop binary in --browser mode with DISPLAY unset:
 *      /api/health -> 200 JSON (godVersion, dbPath), / -> HTML, write API -> SQLite persists,
 *      SIGTERM -> exit code 0, nebula.db exists.
 *   3. If a webview-tagged binary exists and xvfb-run is available: launch with xvfb-run,
 *      confirm "运行模式: webview", HTTP 200, clean SIGTERM shutdown.
 *   4. Packaging: linux .deb (dpkg-deb -I / -c, extract + run --version), linux .tar.gz,
 *      windows .exe PE header + portable zip, macOS .app zip structure, Inno Setup .iss,
 *      Info.plist.
 *   5. Cleanup all temp dirs and processes.
 */
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const NO_BUILD = process.argv.includes("--no-build");
const VERSION = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8")).version || "0.0.1";
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "nebula-verify-desktop-"));

const results = [];
function record(name, ok, detail = "") {
  results.push({ name, ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? " — " + detail : ""}`);
}

function run(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, {
    cwd: ROOT,
    encoding: "utf8",
    env: { ...process.env, ...(opts.env || {}) },
    timeout: opts.timeout ?? 120000,
    maxBuffer: 32 * 1024 * 1024,
  });
  return { status: r.status, stdout: r.stdout || "", stderr: r.stderr || "", error: r.error };
}

function fileInfo(p) {
  const r = run("file", ["-b", p]);
  return r.status === 0 ? r.stdout.trim().replace(/, BuildID[^,]*/, "").replace(/, with debug_info.*$/, "") : r.stderr.trim();
}

function sizeMB(p) {
  return (fs.statSync(p).size / 1048576).toFixed(2) + " MB";
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function waitHealth(baseUrl, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${baseUrl}/api/health`);
      if (res.ok) return res;
    } catch {}
    await sleep(150);
  }
  return null;
}

async function stopAndWait(child, signal = "SIGTERM", timeoutMs = 8000) {
  return await new Promise((resolve) => {
    let done = false;
    const timer = setTimeout(() => {
      if (!done) {
        try { child.kill("SIGKILL"); } catch {}
      }
    }, timeoutMs);
    child.once("exit", (code, sig) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve({ code, sig });
    });
    try { child.kill(signal); } catch { done = true; clearTimeout(timer); resolve({ code: null, sig: null }); }
  });
}

/* ---------------- 1. Cross-compilation ---------------- */
console.log("\n== 1. Cross-compilation (CGO_ENABLED=0) ==");
const CROSS = [
  ["cmd/nebula", "linux", "amd64", "ELF 64-bit LSB executable, x86-64"],
  ["cmd/nebula", "windows", "amd64", "PE32+ executable"],
  ["cmd/nebula", "darwin", "arm64", "Mach-O 64-bit arm64"],
  ["cmd/nebula-desktop", "linux", "amd64", "ELF 64-bit LSB executable, x86-64"],
  ["cmd/nebula", "linux", "arm64", "ELF 64-bit LSB executable, ARM aarch64"],
  ["cmd/nebula-desktop", "windows", "amd64", "PE32+ executable"],
  ["cmd/nebula-desktop", "darwin", "arm64", "Mach-O 64-bit arm64"],
];
let linuxDesktopBin = "";
for (const [pkg, goos, goarch, expect] of CROSS) {
  const ext = goos === "windows" ? ".exe" : "";
  const out = path.join(TMP, `${path.basename(pkg)}-${goos}-${goarch}${ext}`);
  const ldflags = pkg.endsWith("nebula-desktop") ? `-s -w -X main.version=${VERSION}` : "-s -w";
  const r = run("go", ["build", "-trimpath", "-ldflags", ldflags, "-o", out, `./${pkg}`], {
    env: { CGO_ENABLED: "0", GOOS: goos, GOARCH: goarch },
    timeout: 180000,
  });
  if (r.status !== 0) {
    record(`cross-build ${pkg} ${goos}/${goarch}`, false, (r.stderr || r.stdout).trim().split("\n").slice(0, 3).join(" | "));
    continue;
  }
  const info = fileInfo(out);
  const ok = info.includes(expect);
  record(`cross-build ${pkg} ${goos}/${goarch}`, ok, `${sizeMB(out)}; ${info}`);
  if (pkg === "cmd/nebula-desktop" && goos === "linux" && goarch === "amd64") linuxDesktopBin = out;
}

/* ---------------- 1b. Windows GUI subsystem (no console window) ---------------- */
{
  const guiExe = path.join(TMP, "nebula-desktop-windows-gui.exe");
  const ld = `-H=windowsgui -s -w -X main.version=${VERSION}`;
  const r = run("go", ["build", "-trimpath", "-ldflags", ld, "-o", guiExe, "./cmd/nebula-desktop"], {
    env: { CGO_ENABLED: "0", GOOS: "windows", GOARCH: "amd64" },
    timeout: 180000,
  });
  if (r.status === 0 && fs.existsSync(guiExe)) {
    const d = fs.readFileSync(guiExe);
    const peOff = d.readUInt32LE(0x3c);
    const optOff = peOff + 24;
    const magic = d.readUInt16LE(optOff);
    const subsystem = magic === 0x20b ? d.readUInt16LE(optOff + 68) : d.readUInt16LE(optOff + 68);
    record("windows desktop launcher GUI subsystem (no console window)", subsystem === 2, `PE subsystem=${subsystem} (2=GUI, 3=console); ${sizeMB(guiExe)}`);
  } else {
    record("windows desktop launcher GUI subsystem (no console window)", false, (r.stderr || r.stdout).trim().split("\n").slice(0, 3).join(" | "));
  }
}

/* ---------------- 2. Runtime test: --browser headless ---------------- */
console.log("\n== 2. Runtime: desktop binary --browser (DISPLAY unset) ==");
if (linuxDesktopBin) {
  const dataDir = path.join(TMP, "data-headless");
  const port = 3192;
  const base = `http://127.0.0.1:${port}`;
  const env = { ...process.env };
  delete env.DISPLAY;
  delete env.WAYLAND_DISPLAY;
  env.NEBULA_NO_BROWSER = "1";
  env.NEBULA_AUTH_DISABLED = "1";
  const child = spawn(linuxDesktopBin, ["--browser", "-data-dir", dataDir, "-port", String(port)], {
    cwd: ROOT,
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let log = "";
  child.stdout.on("data", (d) => (log += d.toString()));
  child.stderr.on("data", (d) => (log += d.toString()));

  const healthRes = await waitHealth(base);
  if (!healthRes) {
    record("startup --browser headless + /api/health 200", false, "service did not become healthy; log: " + log.slice(0, 400));
  } else {
    const health = await healthRes.json();
    const ok = health.ok === true && typeof health.godVersion === "string" && typeof health.dbPath === "string" && health.dbPath.endsWith("nebula.db");
    record("startup --browser headless + /api/health 200 JSON", ok, `godVersion=${health.godVersion} version=${health.version} dbPath=${health.dbPath}`);

    const idxRes = await fetch(`${base}/`);
    const idxText = await idxRes.text();
    const htmlOk = idxRes.status === 200 && /<html/i.test(idxText) && /NEBULA Console/i.test(idxText);
    record("GET / serves embedded index.html", htmlOk, `HTTP ${idxRes.status}, ${idxText.length} bytes`);

    // Write API -> SQLite persistence check
    const createRes = await fetch(`${base}/api/hosts`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "verify-desktop-host", host: "127.0.0.1", port: 22, username: "demo", authType: "password", password: "secret" }),
    });
    const created = await createRes.json().catch(() => ({}));
    const listRes = await fetch(`${base}/api/hosts`);
    const list = await listRes.json().catch(() => ({}));
    const hosts = Array.isArray(list.hosts) ? list.hosts : [];
    const hostOk = createRes.status < 300 && hosts.some((h) => h.name === "verify-desktop-host") && !JSON.stringify(list).includes('"secret"');
    record("POST /api/hosts persists to SQLite and hides password", hostOk, `create HTTP ${createRes.status}, hosts=${hosts.length}`);

    const exit = await stopAndWait(child);
    record("SIGTERM graceful exit code 0", exit.code === 0, `code=${exit.code} sig=${exit.sig}`);
    const dbExists = fs.existsSync(path.join(dataDir, "nebula.db"));
    record("SQLite file created at <data-dir>/nebula.db", dbExists, dbExists ? `${(fs.statSync(path.join(dataDir, "nebula.db")).size / 1024).toFixed(0)} KB` : "missing");
    record("log prints listen URL / data dir / SQLite path", /本地访问: http:\/\/127\.0\.0\.1:3192/.test(log) && log.includes(dataDir) && log.includes("nebula.db"), "ok");
  }
} else {
  record("runtime --browser headless", false, "linux desktop binary not built");
}

/* ---------------- 3. Webview (xvfb) ---------------- */
console.log("\n== 3. Native webview (-tags desktop) under xvfb ==");
const webviewBinCandidates = [
  path.join(ROOT, "dist", "bin", "nebula-console-linux-amd64-webview"),
  path.join(TMP, "nebula-console-webview"),
];
const hasXvfb = run("which", ["xvfb-run"]).status === 0;
let webviewBin = webviewBinCandidates.find((p) => fs.existsSync(p));
if (!webviewBin && run("pkg-config", ["--exists", "gtk+-3.0", "webkit2gtk-4.0"]).status === 0) {
  const out = path.join(TMP, "nebula-console-webview");
  const r = run("go", ["build", "-trimpath", "-tags", "desktop", "-ldflags", `-s -w -X main.version=${VERSION}`, "-o", out, "./cmd/nebula-desktop"], {
    env: { CGO_ENABLED: "1" },
    timeout: 180000,
  });
  if (r.status === 0) webviewBin = out;
  else record("webview build (-tags desktop)", false, (r.stderr || "").split("\n").slice(0, 3).join(" | "));
}
if (webviewBin && hasXvfb) {
  const dataDir = path.join(TMP, "data-webview");
  const port = 3290 + (process.pid % 300);
  const base = `http://127.0.0.1:${port}`;
  // Wrap in `sh -c 'echo $$ > pidfile; exec <binary> ...'` so we can send
  // SIGTERM to the actual desktop binary (not the xvfb-run shell wrapper).
  const pidFile = path.join(TMP, "webview.pid");
  const wrapper = `echo $$ > "${pidFile}"; exec "${webviewBin}" -data-dir "${dataDir}" -port ${port}`;
  const child = spawn("xvfb-run", ["-a", "sh", "-c", wrapper], {
    cwd: ROOT,
    env: { ...process.env, NEBULA_NO_BROWSER: "1" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let log = "";
  child.stdout.on("data", (d) => (log += d.toString()));
  child.stderr.on("data", (d) => (log += d.toString()));
  const healthRes = await waitHealth(base, 10000);
  const healthOk = !!healthRes && healthRes.status === 200;
  record("webview binary starts under xvfb + /api/health 200", healthOk && /运行模式: webview/.test(log), healthOk ? "webview window loop running" : "no health; log: " + log.slice(0, 300));
  // Send SIGTERM to the binary itself and wait for xvfb-run to reap it.
  let pid = 0;
  try { pid = parseInt(fs.readFileSync(pidFile, "utf8").trim(), 10); } catch {}
  if (pid > 0) { try { process.kill(pid, "SIGTERM"); } catch {} }
  const exit = await new Promise((resolve) => {
    const t = setTimeout(() => {
      try { if (pid > 0) process.kill(pid, "SIGKILL"); } catch {}
      try { child.kill("SIGKILL"); } catch {}
      resolve({ code: null, sig: "timeout" });
    }, 6000);
    child.once("exit", (code, sig) => { clearTimeout(t); resolve({ code, sig }); });
  });
  await sleep(200);
  const logClean = /NEBULA Console Desktop 已退出/.test(log);
  record("webview SIGTERM graceful shutdown (binary logs 已退出)", logClean && exit.sig !== "timeout", logClean ? "binary exited via signal handler; xvfb-run exit=" + exit.code : `no clean-shutdown log; exit=${exit.code} sig=${exit.sig}; log: ${log.slice(-200)}`);
} else {
  record("webview binary under xvfb", false, !webviewBin ? "webview binary not available (no WebKitGTK dev libs)" : "xvfb-run not installed");
}

/* ---------------- 4. Packaging artifacts ---------------- */
console.log("\n== 4. Packaging artifacts ==");
const OUT = path.join(ROOT, "dist", "desktop");
const BIN = path.join(ROOT, "dist", "bin");
if (!fs.existsSync(path.join(OUT, "nebula-console_" + VERSION + "_amd64.deb")) && !NO_BUILD) {
  console.log("  dist/desktop missing artifacts — running scripts/build-desktop.sh --skip-web ...");
  const r = spawnSync("bash", ["scripts/build-desktop.sh", "--skip-web"], { cwd: ROOT, stdio: "inherit", timeout: 900000 });
  if (r.status !== 0) record("scripts/build-desktop.sh --skip-web", false, `exit ${r.status}`);
}

const hostArch = process.arch === "x64" ? "amd64" : process.arch === "arm64" ? "arm64" : process.arch;
const deb = path.join(OUT, `nebula-console_${VERSION}_${hostArch}.deb`);
const tarball = path.join(OUT, `nebula-console_${VERSION}_linux_${hostArch}.tar.gz`);
const winZip = path.join(OUT, `nebula-console_${VERSION}_windows_amd64.zip`);
const macZip = path.join(OUT, `nebula-console_${VERSION}_macos_amd64.zip`);
const winBin = path.join(BIN, "nebula-console-windows-amd64.exe");
const coreWinBin = path.join(BIN, "nebula-windows-amd64.exe");
const macBin = path.join(BIN, "nebula-console-darwin-arm64");
const coreMacBin = path.join(BIN, "nebula-darwin-arm64");

if (fs.existsSync(deb)) {
  const info = run("dpkg-deb", ["-I", deb]);
  const contents = run("dpkg-deb", ["-c", deb]);
  const okInfo = info.status === 0 && /Package: nebula-console/.test(info.stdout) && /Architecture: amd64/.test(info.stdout) && /Version:/.test(info.stdout);
  const okContent = contents.status === 0 && contents.stdout.includes("/opt/nebula-console/nebula-console") && contents.stdout.includes("/usr/bin/nebula-console -> /opt/nebula-console/nebula-console") && contents.stdout.includes("nebula-console.desktop") && contents.stdout.includes("nebula-console.png");
  record("deb: dpkg-deb -I metadata", okInfo, `${sizeMB(deb)}; ${(info.stdout.match(/Version: .*/) || [""])[0]}`);
  record("deb: dpkg-deb -c contents (binary, /usr/bin symlink, .desktop, icons)", okContent, `${contents.stdout.split("\n").length} entries`);
  const extract = path.join(TMP, "deb-extract");
  fs.mkdirSync(extract, { recursive: true });
  const x = run("dpkg-deb", ["-x", deb, extract]);
  if (x.status === 0) {
    const exe = path.join(extract, "opt/nebula-console/nebula-console");
    const v = run(exe, ["--version"]);
    record("deb: extract + run --version", v.status === 0 && v.stdout.includes(VERSION), v.stdout.trim());
  } else {
    record("deb: extract", false, x.stderr.trim());
  }
} else {
  record("deb artifact exists", false, deb);
}

if (fs.existsSync(tarball)) {
  const t = run("tar", ["-tzf", tarball]);
  const ok = t.status === 0 && ["nebula-console/nebula-console", "nebula-console/nebula-console.desktop", "nebula-console/nebula.png", "nebula-console/nebula.svg", "nebula-console/README.txt"].every((n) => t.stdout.includes(n));
  record("tar.gz: contents", ok, `${sizeMB(tarball)}; ${t.stdout.trim().split("\n").length} entries`);
} else {
  record("tar.gz artifact exists", false, tarball);
}

if (fs.existsSync(winBin) && fs.existsSync(coreWinBin)) {
  const hdr = fs.readFileSync(winBin).subarray(0, 2).toString("ascii");
  const hdrCore = fs.readFileSync(coreWinBin).subarray(0, 2).toString("ascii");
  record("windows exe: PE header + size", hdr === "MZ" && hdrCore === "MZ", `desktop ${sizeMB(winBin)} [${fileInfo(winBin)}]; core ${sizeMB(coreWinBin)}`);
} else {
  record("windows exe exists", false, `${winBin} / ${coreWinBin}`);
}
if (fs.existsSync(winZip)) {
  record("windows portable zip exists", true, `${sizeMB(winZip)}`);
}

if (fs.existsSync(macBin) && fs.existsSync(coreMacBin)) {
  const info = fileInfo(macBin);
  record("macos binaries (darwin/arm64, Mach-O)", info.includes("Mach-O 64-bit arm64") && fileInfo(coreMacBin).includes("Mach-O 64-bit arm64"), `desktop ${sizeMB(macBin)}; core ${sizeMB(coreMacBin)}`);
} else {
  record("macos binaries exist", false, macBin);
}
if (fs.existsSync(macZip)) {
  const z = run("unzip", ["-Z1", macZip]);
  const need = ["NEBULA Console.app/Contents/Info.plist", "NEBULA Console.app/Contents/MacOS/nebula-console", "NEBULA Console.app/Contents/Resources/nebula.icns", "NEBULA Console.app/Contents/PkgInfo"];
  const ok = z.status === 0 && need.every((n) => z.stdout.includes(n));
  record("macOS .app bundle zip structure", ok, `${sizeMB(macZip)}; ${z.stdout.trim().split("\n").length} entries`);
} else {
  record("macOS .app zip exists", false, macZip);
}

// Static checks for Windows/macOS packaging sources
const issPath = path.join(ROOT, "packaging", "windows", "nebula.iss");
const iss = fs.existsSync(issPath) ? fs.readFileSync(issPath, "utf8") : "";
const issOk = ["[Setup]", "[Files]", "[Icons]", "[Run]", "OutputBaseFilename=", "SetupIconFile=", "Source:"].every((s) => iss.includes(s));
record("Inno Setup script packaging/windows/nebula.iss (static)", issOk, issOk ? "sections present" : "missing sections");

const plistPath = path.join(ROOT, "packaging", "macos", "Info.plist");
const plist = fs.existsSync(plistPath) ? fs.readFileSync(plistPath, "utf8") : "";
const plistOk = plist.includes("<?xml") && plist.includes("<key>CFBundleExecutable</key>") && plist.includes("nebula-console") && plist.includes("<key>CFBundleIdentifier</key>") && plist.includes("@VERSION@");
record("macOS Info.plist template (static)", plistOk, plistOk ? "keys present" : "invalid");

const desktopFile = path.join(ROOT, "packaging", "linux", "nebula-console.desktop");
const df = fs.existsSync(desktopFile) ? fs.readFileSync(desktopFile, "utf8") : "";
record("Linux .desktop entry (static)", df.includes("[Desktop Entry]") && df.includes("Exec=nebula-console") && df.includes("Icon=nebula-console") && df.includes("Type=Application"), "Exec/Icon/Categories");

for (const wf of [".github/workflows/desktop-release.yml"]) {
  const p = path.join(ROOT, wf);
  const s = fs.existsSync(p) ? fs.readFileSync(p, "utf8") : "";
  const ok = s.includes("windows-latest") && s.includes("macos-latest") && s.includes("ubuntu-22.04") && s.includes("actions/upload-artifact@v4") && s.includes("softprops/action-gh-release@v2") && s.includes("iscc") && s.includes("create-dmg");
  record("GitHub Actions workflow static check", ok, wf);
}

/* ---------------- 5. Cleanup + summary ---------------- */
console.log("\n== 5. Cleanup ==");
try { fs.rmSync(TMP, { recursive: true, force: true }); } catch {}
run("bash", ["-c", "pkill -f 'nebula-verify-desktop' 2>/dev/null || true; pkill -f 'nebula-console-linux-amd64-webview' 2>/dev/null || true"]);
console.log("  removed " + TMP);

const passed = results.filter((r) => r.ok).length;
const failed = results.filter((r) => !r.ok);
console.log(`\n== Summary: ${passed}/${results.length} PASS, ${failed.length} FAIL ==`);
if (failed.length) {
  for (const f of failed) console.log(`  FAIL: ${f.name} — ${f.detail}`);
  process.exit(1);
}
