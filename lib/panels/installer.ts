/**
 * 软件中心服务端：SSH 检测 & 安装脚本生成（固定白名单，不拼接用户输入）。
 */
import type { Client, ClientChannel } from "ssh2";
import { execSshCommand, connectSsh, getHostConnectionConfig, describeSshError } from "@/lib/ssh";
import { getHostCredentials } from "@/lib/db";
import { INSTALLER_TOOLS, getTool, type InstallerTool, type ToolCheck } from "./installer-catalog";

/** 统一的远端 shell 前缀：加载常见 PATH（nvm、~/.local/bin、/usr/local/bin），非交互式 */
export const SHELL_PREFIX =
  'export PATH="$HOME/.local/share/nvm/versions/node/*/bin:$HOME/.nvm/versions/node/*/bin:$HOME/.local/bin:$HOME/.npm-global/bin:/usr/local/bin:/usr/bin:/bin:$PATH"; '
  + 'if [ -s "$HOME/.nvm/nvm.sh" ]; then . "$HOME/.nvm/nvm.sh" >/dev/null 2>&1 || true; fi; ';

export function quote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/** 生成检测单个工具 PATH 的命令（只包含静态白名单内容） */
function buildCheckCommand(toolId: string): string {
  const tool = getTool(toolId);
  if (!tool) return "";
  const bins: { bin: string; cmd: string }[] = [
    { bin: tool.bin, cmd: tool.versionCmd },
    ...(tool.extraBins || []).map((b) => ({ bin: b.bin, cmd: b.versionCmd })),
  ];
  const lines: string[] = [];
  for (const { bin, cmd } of bins) {
    lines.push(
      `P=$(command -v ${bin} 2>/dev/null || true); ` +
        `if [ -n "$P" ]; then printf '%s\\t%s\\t%s\\n' ${quote(bin)} "$P" "$(${cmd} 2>&1 | head -n 1 | tr -d '\\r')"; ` +
        `else printf '%s\\t\\t\\n' ${quote(bin)}; fi`,
    );
  }
  return `${SHELL_PREFIX}${lines.join("; ")}`;
}

export interface HostPlatform {
  os: string;
  distro: string;
  pkgManager: "apt" | "dnf" | "yum" | "apk" | "pacman" | "unknown";
  sudo: "root" | "passwordless" | "none";
  user: string;
  home: string;
  node?: string;
  npmPrefixWritable?: string;
  nvm?: boolean;
}

const PLATFORM_SCRIPT = `${SHELL_PREFIX}
echo "OS=$(uname -s 2>/dev/null || echo unknown)"
if [ -r /etc/os-release ]; then . /etc/os-release 2>/dev/null; echo "DISTRO=\${ID:-unknown}"; echo "DISTRO_NAME=\${PRETTY_NAME:-\${NAME:-unknown}}"; else echo "DISTRO=unknown"; echo "DISTRO_NAME=unknown"; fi
echo "USER=$(id -un)"
echo "HOME=$HOME"
if [ "$(id -u)" = "0" ]; then echo "SUDO=root"; elif sudo -n true 2>/dev/null; then echo "SUDO=passwordless"; else echo "SUDO=none"; fi
if command -v apt-get >/dev/null 2>&1; then echo "PKG=apt"; elif command -v dnf >/dev/null 2>&1; then echo "PKG=dnf"; elif command -v yum >/dev/null 2>&1; then echo "PKG=yum"; elif command -v apk >/dev/null 2>&1; then echo "PKG=apk"; elif command -v pacman >/dev/null 2>&1; then echo "PKG=pacman"; else echo "PKG=unknown"; fi
if command -v node >/dev/null 2>&1; then echo "NODE=$(node -v 2>/dev/null)"; else echo "NODE="; fi
if [ -s "$HOME/.nvm/nvm.sh" ]; then echo "NVM=yes"; else echo "NVM=no"; fi
NP=$(npm config get prefix 2>/dev/null | head -n 1 || true)
if [ -n "$NP" ] && [ -w "$NP" -o -w "$NP/lib" ] 2>/dev/null; then echo "NPMPREFIX_WRITABLE=$NP"; else echo "NPMPREFIX_WRITABLE="; fi
echo "DONE=1"
`;

function parseKv(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of text.split(/\r?\n/)) {
    const idx = line.indexOf("=");
    if (idx <= 0) continue;
    out[line.slice(0, idx)] = line.slice(idx + 1);
  }
  return out;
}

export async function detectPlatform(client: Client, timeoutMs = 12000): Promise<HostPlatform> {
  const res = await execSshCommand(client, PLATFORM_SCRIPT, timeoutMs, { maxBytes: 64 * 1024 });
  const kv = parseKv(res.stdout);
  return {
    os: kv.OS || "Linux",
    distro: kv.DISTRO || "unknown",
    pkgManager: (["apt", "dnf", "yum", "apk", "pacman"].includes(kv.PKG) ? kv.PKG : "unknown") as HostPlatform["pkgManager"],
    sudo: (kv.SUDO === "root" || kv.SUDO === "passwordless" ? kv.SUDO : "none") as HostPlatform["sudo"],
    user: kv.USER || "",
    home: kv.HOME || "~",
    node: kv.NODE || undefined,
    nvm: kv.NVM === "yes",
    npmPrefixWritable: kv.NPMPREFIX_WRITABLE || undefined,
  };
}

function parseCheckOutput(tool: InstallerTool, stdout: string): ToolCheck {
  const rows = new Map<string, { path: string; version: string }>();
  for (const line of stdout.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const [bin, p, ...rest] = line.split("\t");
    if (bin) rows.set(bin, { path: p || "", version: rest.join("\t").trim() });
  }
  const main = rows.get(tool.bin);
  if (main && main.path) {
    const extras = tool.extraBins || [];
    const missingExtras = extras.filter((e) => !rows.get(e.bin)?.path);
    if (missingExtras.length) {
      return {
        id: tool.id,
        installed: false,
        version: main.version || undefined,
        path: main.path,
        detail: `缺少 ${missingExtras.map((e) => e.label).join("、")}`,
      };
    }
    const extraText = extras
      .map((e) => {
        const r = rows.get(e.bin);
        return r?.version ? `${e.label} ${r.version}` : "";
      })
      .filter(Boolean)
      .join(" · ");
    return {
      id: tool.id,
      installed: true,
      version: extraText ? `${main.version}${main.version && extraText ? " · " : ""}${extraText}` : main.version || undefined,
      path: main.path,
    };
  }
  return { id: tool.id, installed: false, detail: "未检测到可执行文件" };
}

/** 检测单个工具（在已连接的 client 上） */
export async function checkTool(client: Client, toolId: string, timeoutMs = 10000): Promise<ToolCheck> {
  const tool = getTool(toolId);
  if (!tool) return { id: toolId, installed: false, detail: "未知工具" };
  try {
    const res = await execSshCommand(client, buildCheckCommand(toolId), timeoutMs, { maxBytes: 16 * 1024 });
    return parseCheckOutput(tool, res.stdout);
  } catch (err) {
    return { id: toolId, installed: false, detail: err instanceof Error ? err.message : "检测失败" };
  }
}

/** 并发检测多个工具（单个 SSH 连接） */
export async function checkTools(client: Client, toolIds: string[], concurrency = 4, timeoutMs = 12000): Promise<ToolCheck[]> {
  const queue = [...toolIds];
  const results: ToolCheck[] = [];
  const workers = Array.from({ length: Math.min(concurrency, queue.length) }, async () => {
    for (;;) {
      const id = queue.shift();
      if (!id) break;
      results.push(await checkTool(client, id, timeoutMs));
    }
  });
  await Promise.all(workers);
  // 保持请求顺序
  const order = new Map(toolIds.map((id, i) => [id, i]));
  results.sort((a, b) => (order.get(a.id) ?? 999) - (order.get(b.id) ?? 999));
  return results;
}

export async function checkToolsForHost(hostId: string, toolIds?: string[]): Promise<{ checks: ToolCheck[]; platform: HostPlatform }> {
  const ids = (toolIds && toolIds.length ? toolIds : INSTALLER_TOOLS.map((t) => t.id)).filter((id) => Boolean(getTool(id)));
  const creds = getHostConnectionConfig(hostId);
  const client = await connectSsh(creds, 15000);
  try {
    const platform = await detectPlatform(client);
    const checks = await checkTools(client, ids);
    return { checks, platform };
  } finally {
    try {
      client.end();
    } catch {
      /* ignore */
    }
  }
}

/* ------------------------------ 安装脚本 ------------------------------ */

export interface InstallPlanStep {
  phase: "check" | "prep" | "install" | "verify";
  label: string;
  command: string;
  timeoutMs: number;
}

export interface InstallPlan {
  tool: InstallerTool;
  platform: HostPlatform;
  steps: InstallPlanStep[];
  /** 是否需要先安装 Node */
  needsNodePrep: boolean;
  warnings: string[];
}

function aptInstallCommand(pkg: string): string {
  return (
    `${SHELL_PREFIX}` +
    "if [ \"$(id -u)\" = \"0\" ]; then SUDO=''; else SUDO='sudo -n'; fi; " +
    `$SUDO env DEBIAN_FRONTEND=noninteractive apt-get update -qq && ` +
    `$SUDO env DEBIAN_FRONTEND=noninteractive apt-get install -y -qq -o Dpkg::Options::=--force-confdef -o Dpkg::Options::=--force-confold ${quote(pkg)}`
  );
}

const NVM_SNIPPET = (versionSpec: string) =>
  `${SHELL_PREFIX}` +
  "if [ ! -s \"$HOME/.nvm/nvm.sh\" ]; then " +
  "echo '[nebula] 未检测到 nvm，正在安装 nvm...'; " +
  "curl -fsSL https://raw.githubusercontent.com/nvm-sh/nvm/v0.40.3/install.sh -o /tmp/nebula-nvm-install.sh && bash /tmp/nebula-nvm-install.sh; rm -f /tmp/nebula-nvm-install.sh; " +
  "fi; " +
  ". \"$HOME/.nvm/nvm.sh\"; " +
  `echo '[nebula] 使用 nvm 安装 Node ${versionSpec} ...'; ` +
  `nvm install ${quote(versionSpec)} && nvm alias default ${quote(versionSpec)} && nvm use ${quote(versionSpec)} && ` +
  "echo \"[nebula] node $(node -v) / npm $(npm -v)\"";

function npmInstallCommand(pkg: string, platform: HostPlatform): { command: string; warnings: string[] } {
  const warnings: string[] = [];
  const base = `${SHELL_PREFIX}`;
  // 1) root 或免密 sudo 可用：直接安装到系统全局（保留当前 PATH，兼容 nvm 的 node）
  if (platform.sudo !== "none") {
    const sudo = platform.sudo === "root" ? "" : "sudo -n env PATH=\"$PATH\" ";
    return { command: `${base}${sudo}npm install -g --no-audit --no-fund ${quote(pkg)}`, warnings };
  }
  // 2) 无 sudo，但 npm 全局前缀当前用户可写
  if (platform.npmPrefixWritable) {
    return { command: `${base}npm install -g --no-audit --no-fund ${quote(pkg)}`, warnings };
  }
  // 3) 无 sudo 且全局前缀不可写：安装到用户目录 ~/.npm-global，并提示 PATH
  warnings.push("当前用户无免密 sudo，已安装到用户目录 ~/.npm-global/bin（已自动加入 PATH 与 ~/.bashrc）");
  return {
    command:
      `${base}` +
      "NPM_GLOBAL=\"$HOME/.npm-global\"; mkdir -p \"$NPM_GLOBAL\"; " +
      "export NPM_CONFIG_PREFIX=\"$NPM_GLOBAL\"; export PATH=\"$NPM_GLOBAL/bin:$PATH\"; " +
      `npm install -g --no-audit --no-fund ${quote(pkg)} && ` +
      "if ! grep -q 'npm-global/bin' \"$HOME/.bashrc\" 2>/dev/null; then printf '\\nexport PATH=\"$HOME/.npm-global/bin:$PATH\"\\n' >> \"$HOME/.bashrc\"; fi",
    warnings,
  };
}

/**
 * 生成安装计划。仅根据白名单工具的静态定义 + 平台检测结果拼装命令，不拼接用户输入。
 */
export function buildInstallPlan(toolId: string, platform: HostPlatform): InstallPlan {
  const tool = getTool(toolId);
  if (!tool) throw new Error("未知工具");
  const steps: InstallPlanStep[] = [];
  const warnings: string[] = [];
  let needsNodePrep = false;
  let effectiveNode = platform.node;

  if (tool.needsNode && !platform.node) {
    needsNodePrep = true;
    if (platform.pkgManager !== "apt" && !platform.nvm) {
      warnings.push("未检测到 Node.js，且系统不是 apt 系；将尝试通过 nvm 安装 Node LTS。");
    }
    steps.push({
      phase: "prep",
      label: "安装 Node.js LTS 运行时（nvm）",
      command: NVM_SNIPPET("lts/*") + "; export PATH=\"$HOME/.nvm/versions/node/$(ls \"$HOME/.nvm/versions/node\" 2>/dev/null | sort -V | tail -n 1)/bin:$PATH\"",
      timeoutMs: 480000,
    });
    effectiveNode = "lts";
  }

  if (tool.method === "nvm") {
    const already = Boolean(platform.node);
    steps.push({
      phase: "install",
      label: already ? "通过 nvm 确认 / 升级 Node.js LTS" : "通过 nvm 安装 Node.js LTS",
      command: NVM_SNIPPET("lts/*"),
      timeoutMs: 480000,
    });
  } else if (tool.method === "npm") {
    const { command, warnings: w } = npmInstallCommand(tool.pkg, { ...platform, node: effectiveNode });
    warnings.push(...w);
    steps.push({
      phase: "install",
      label: `npm 全局安装 ${tool.pkg}`,
      command,
      timeoutMs: 420000,
    });
  } else if (tool.method === "apt") {
    if (platform.pkgManager === "apt") {
      if (platform.sudo === "none") {
        throw new Error("该工具需要通过 apt-get 安装，但当前用户没有 root 权限且 sudo 需要密码。请为管理员配置免密 sudo，或手动以 root 身份安装。");
      }
      steps.push({
        phase: "install",
        label: `apt-get 安装 ${tool.pkg}`,
        command: aptInstallCommand(tool.pkg),
        timeoutMs: 480000,
      });
    } else if (platform.pkgManager === "dnf" || platform.pkgManager === "yum") {
      const sudo = platform.sudo === "root" ? "" : "sudo -n ";
      if (platform.sudo === "none") throw new Error("该工具需要通过系统包管理器安装，但当前用户没有 sudo 权限。");
      const pm = platform.pkgManager;
      steps.push({
        phase: "install",
        label: `${pm} 安装 ${tool.pkg}`,
        command: `${SHELL_PREFIX}${sudo}${pm} install -y ${quote(tool.pkg)}`,
        timeoutMs: 480000,
      });
      warnings.push(`系统为 ${platform.distro}，已使用 ${pm} 尝试安装同名软件包；若包名不同请手动安装。`);
    } else if (platform.pkgManager === "apk") {
      const sudo = platform.sudo === "root" ? "" : "sudo -n ";
      steps.push({
        phase: "install",
        label: `apk 安装 ${tool.pkg}`,
        command: `${SHELL_PREFIX}${sudo}apk add --no-cache ${quote(tool.pkg)}`,
        timeoutMs: 480000,
      });
      warnings.push("系统为 Alpine，已使用 apk 尝试安装同名软件包。");
    } else if (platform.pkgManager === "pacman") {
      const sudo = platform.sudo === "root" ? "" : "sudo -n ";
      steps.push({
        phase: "install",
        label: `pacman 安装 ${tool.pkg === "ripgrep" ? "ripgrep" : tool.pkg}`,
        command: `${SHELL_PREFIX}${sudo}pacman -Sy --noconfirm ${quote(tool.pkg)}`,
        timeoutMs: 480000,
      });
    } else {
      throw new Error(`不支持的 Linux 发行版（${platform.distro}）：未找到 apt-get/dnf/yum/apk/pacman，请手动安装 ${tool.name}。`);
    }
  }

  // 已安装的工具再次安装时也先给出当前版本提示
  return { tool, platform, steps, needsNodePrep, warnings };
}

/** 安装后的版本验证命令（多路径回退，兼容 nvm 用户目录） */
export function buildVerifyCommand(toolId: string): string {
  const tool = getTool(toolId);
  if (!tool) return "";
  const bins: { bin: string; cmd: string }[] = [
    { bin: tool.bin, cmd: tool.versionCmd },
    ...(tool.extraBins || []).map((b) => ({ bin: b.bin, cmd: b.versionCmd })),
  ];
  const lines = bins.map(
    ({ bin, cmd }) =>
      `P=$(command -v ${bin} 2>/dev/null || true); ` +
      `if [ -n "$P" ]; then printf 'NEBULA_OK %s\\t%s\\t%s\\n' ${quote(bin)} "$P" "$(${cmd} 2>&1 | head -n 1 | tr -d '\\r')"; ` +
      `else printf 'NEBULA_MISS %s\\n' ${quote(bin)}; fi`,
  );
  return `${SHELL_PREFIX}${lines.join("; ")}`;
}

export function verifySucceeded(toolId: string, stdout: string): boolean {
  const tool = getTool(toolId);
  if (!tool) return false;
  const bins = [tool.bin, ...(tool.extraBins || []).map((b) => b.bin)];
  const ok = new Set<string>();
  for (const line of stdout.split(/\r?\n/)) {
    const m = /^NEBULA_OK (\S+)\t/.exec(line);
    if (m) ok.add(m[1]);
  }
  return bins.every((b) => ok.has(b));
}

export interface ExecEvent {
  stream: "stdout" | "stderr";
  line: string;
}

/**
 * 以流式方式在 SSH 连接上执行固定命令，逐行回调。
 * 支持外部取消（调用返回的 cancel → 发送 SIGTERM/SIGKILL 并关闭通道）。
 */
export function execStreaming(
  client: Client,
  command: string,
  opts: {
    timeoutMs: number;
    onEvent: (ev: ExecEvent) => void;
    signal?: AbortSignal;
  },
): { done: Promise<{ code: number; cancelled: boolean; timedOut: boolean; stderrTail: string }>; cancel: () => void } {
  let channel: ClientChannel | null = null;
  let settled = false;
  let cancelled = false;
  let timedOut = false;
  let stderrTail = "";
  let timer: NodeJS.Timeout | null = null;

  const done = new Promise<{ code: number; cancelled: boolean; timedOut: boolean; stderrTail: string }>((resolve, reject) => {
    const finish = (code: number) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      opts.signal?.removeEventListener("abort", onAbort);
      resolve({ code, cancelled, timedOut, stderrTail });
    };

    const kill = () => {
      if (!channel) return;
      try {
        channel.signal("TERM");
      } catch {
        /* ignore */
      }
      const ch = channel;
      setTimeout(() => {
        try {
          ch.signal("KILL");
        } catch {
          /* ignore */
        }
        try {
          ch.close();
        } catch {
          /* ignore */
        }
      }, 1500).unref?.();
    };

    const onAbort = () => {
      if (settled) return;
      cancelled = true;
      kill();
      // 若远端不响应，3 秒后强制结束
      setTimeout(() => {
        if (!settled) {
          try {
            channel?.close();
          } catch {
            /* ignore */
          }
          finish(130);
        }
      }, 3500).unref?.();
    };

    if (opts.signal?.aborted) {
      cancelled = true;
      finish(130);
      return;
    }
    opts.signal?.addEventListener("abort", onAbort, { once: true });

    timer = setTimeout(() => {
      timedOut = true;
      kill();
      setTimeout(() => finish(124), 2500).unref?.();
    }, opts.timeoutMs);

    client.exec(command, { pty: false }, (err, stream) => {
      if (err) {
        if (!settled) {
          settled = true;
          if (timer) clearTimeout(timer);
          opts.signal?.removeEventListener("abort", onAbort);
          reject(err);
        }
        return;
      }
      channel = stream;
      const splitter = (which: "stdout" | "stderr") => {
        let partial = "";
        return (chunk: Buffer) => {
          partial += chunk.toString("utf8");
          const parts = partial.split(/\r?\n/);
          partial = parts.pop() || "";
          for (const line of parts) {
            if (line.length === 0) continue;
            const clean = line.replace(/\r/g, "").replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "");
            if (which === "stderr") {
              stderrTail = (stderrTail + "\n" + clean).slice(-4000);
            }
            opts.onEvent({ stream: which, line: clean.slice(0, 4000) });
          }
        };
      };
      const outHandler = splitter("stdout");
      const errHandler = splitter("stderr");
      stream.on("data", outHandler);
      stream.stderr.on("data", errHandler);
      let exitCode: number | null = null;
      stream.on("exit", (code: number | null) => {
        if (typeof code === "number") exitCode = code;
      });
      stream.on("close", () => {
        // 冲刷残留行
        for (const [which, h] of [["stdout", outHandler], ["stderr", errHandler]] as const) {
          void h;
        }
        if (settled) return;
        const code = cancelled ? 130 : timedOut ? 124 : exitCode === null ? 0 : exitCode;
        finish(typeof code === "number" ? code : 0);
      });
      stream.on("error", (e: Error) => {
        if (!settled) {
          settled = true;
          if (timer) clearTimeout(timer);
          opts.signal?.removeEventListener("abort", onAbort);
          reject(e);
        }
      });
    });
  });

  return {
    done,
    cancel: () => {
      if (cancelled || settled) return;
      cancelled = true;
      try {
        channel?.signal("TERM");
      } catch {
        /* ignore */
      }
      const ch = channel;
      setTimeout(() => {
        try {
          ch?.signal("KILL");
        } catch {
          /* ignore */
        }
        try {
          ch?.close();
        } catch {
          /* ignore */
        }
      }, 1200).unref?.();
    },
  };
}

export { describeSshError, getHostCredentials };
