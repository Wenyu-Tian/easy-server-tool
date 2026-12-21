/**
 * SSH ~/.ssh/config 解析器（浏览器端，纯函数）。
 * 规则与后端 internal/api/hosts_io.go 的 ParseSSHConfig 保持一致：
 *  - `Host alias1 alias2` 每个具体别名生成一条记录（重复别名忽略）。
 *  - 含通配符（* ? !）的 Host 块（如 `Host *`）不导入，其设置作为默认值
 *    应用到未显式设置的主机，并记录一条文件级警告。
 *  - 支持 HostName / User / Port / IdentityFile / ProxyJump / ProxyCommand；
 *    ProxyJump / ProxyCommand 暂不支持导入，仅给出逐主机警告。
 *  - 默认端口 22、用户名 root、主机地址缺省为别名。
 */

export interface ParsedSSHHost {
  name: string;
  alias: string;
  host: string;
  port: number;
  username: string;
  identityFile?: string;
  proxyJump?: string;
  proxyCommand?: string;
  warnings: string[];
}

export interface SSHConfigParseResult {
  hosts: ParsedSSHHost[];
  warnings: string[];
}

interface Block {
  aliases: string[];
  hostName: string;
  user: string;
  port: number;
  hasPort: boolean;
  identity: string;
  proxy: string;
  proxyCmd: string;
}

function stripComment(line: string): string {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (c === "'" && !inDouble) inSingle = !inSingle;
    else if (c === '"' && !inSingle) inDouble = !inDouble;
    else if (c === "#" && !inSingle && !inDouble && (i === 0 || line[i - 1] === " " || line[i - 1] === "\t")) {
      return line.slice(0, i);
    }
  }
  return line;
}

/** 按空白切分参数，支持单/双引号包裹 */
export function splitSSHFields(input: string): string[] {
  const out: string[] = [];
  let cur = "";
  let inSingle = false;
  let inDouble = false;
  let started = false;
  for (let i = 0; i < input.length; i++) {
    const c = input[i];
    if (c === "'" && !inDouble) {
      inSingle = !inSingle;
      started = true;
    } else if (c === '"' && !inSingle) {
      inDouble = !inDouble;
      started = true;
    } else if ((c === " " || c === "\t") && !inSingle && !inDouble) {
      if (started) {
        out.push(cur);
        cur = "";
        started = false;
      }
    } else {
      cur += c;
      started = true;
    }
  }
  if (started) out.push(cur);
  return out;
}

export function hasSSHWildcard(pattern: string): boolean {
  return /[*?!]/.test(pattern);
}

export function parseSSHConfig(text: string): SSHConfigParseResult {
  const result: SSHConfigParseResult = { hosts: [], warnings: [] };
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  const blocks: Block[] = [];
  let cur: Block | null = null;
  const wildcardsSeen = new Set<string>();

  for (const raw of lines) {
    const line = stripComment(raw).trim();
    if (!line) continue;
    let key = line;
    let rest = "";
    const m = line.match(/^(\S+)(?:[ \t=]+)(.*)$/);
    if (m) {
      key = m[1];
      rest = m[2].trim();
    }
    const lk = key.toLowerCase();
    if (lk === "host") {
      const aliases = splitSSHFields(rest);
      cur = { aliases, hostName: "", user: "", port: 0, hasPort: false, identity: "", proxy: "", proxyCmd: "" };
      blocks.push(cur);
      for (const a of aliases) {
        if (hasSSHWildcard(a) && !wildcardsSeen.has(a)) {
          wildcardsSeen.add(a);
          result.warnings.push(`已跳过通配符配置块 Host ${a}（其通用设置仅作为默认值）`);
        }
      }
      continue;
    }
    if (lk === "match") {
      cur = { aliases: [], hostName: "", user: "", port: 0, hasPort: false, identity: "", proxy: "", proxyCmd: "" };
      blocks.push(cur);
      continue;
    }
    if (!cur) {
      cur = { aliases: ["*"], hostName: "", user: "", port: 0, hasPort: false, identity: "", proxy: "", proxyCmd: "" };
      blocks.push(cur);
      wildcardsSeen.add("*");
    }
    const fields = splitSSHFields(rest);
    const val = fields[0] || "";
    switch (lk) {
      case "hostname":
        if (!cur.hostName && val) cur.hostName = val;
        break;
      case "user":
        if (!cur.user && val) cur.user = val;
        break;
      case "port":
        if (!cur.hasPort && val) {
          const p = Number(val);
          if (/^\d+$/.test(val) && p >= 1 && p <= 65535) {
            cur.port = p;
            cur.hasPort = true;
          }
        }
        break;
      case "identityfile":
        if (!cur.identity && val) cur.identity = val;
        break;
      case "proxyjump":
        if (!cur.proxy && val && val.toLowerCase() !== "none") cur.proxy = val;
        break;
      case "proxycommand":
        if (!cur.proxyCmd && val && val.toLowerCase() !== "none") cur.proxyCmd = val;
        break;
      default:
        break;
    }
  }

  const wildcardBlocks: Block[] = [];
  const seen = new Set<string>();
  for (const b of blocks) {
    let wildcardOnly = b.aliases.length > 0;
    const concrete: string[] = [];
    for (const a of b.aliases) {
      if (hasSSHWildcard(a)) continue;
      wildcardOnly = false;
      if (!a || seen.has(a.toLowerCase())) continue;
      seen.add(a.toLowerCase());
      concrete.push(a);
    }
    if (wildcardOnly) {
      wildcardBlocks.push(b);
      continue;
    }
    for (const alias of concrete) {
      const entry: ParsedSSHHost = { name: alias, alias, host: alias, port: 22, username: "root", warnings: [] };
      const apply = (src: Block) => {
        if (entry.host === alias && src.hostName) entry.host = src.hostName;
        if (entry.port === 22 && src.hasPort) entry.port = src.port;
        if (entry.username === "root" && src.user) entry.username = src.user;
        if (!entry.identityFile && src.identity) entry.identityFile = src.identity;
        if (!entry.proxyJump && src.proxy) entry.proxyJump = src.proxy;
        if (!entry.proxyCommand && src.proxyCmd) entry.proxyCommand = src.proxyCmd;
      };
      apply(b);
      for (const wb of wildcardBlocks) apply(wb);
      if (entry.proxyJump) entry.warnings.push(`该主机的 ProxyJump（${entry.proxyJump}）暂不支持导入，已忽略`);
      if (entry.proxyCommand) entry.warnings.push("该主机的 ProxyCommand 暂不支持导入，已忽略");
      result.hosts.push(entry);
    }
  }
  return result;
}

/** 把 IdentityFile 的 ~/ 前缀展开为家目录路径（仅用于与本地读取到的私钥路径匹配） */
export function expandHome(p: string, home?: string): string {
  if (!p) return p;
  if (p === "~" && home) return home;
  if (p.startsWith("~/") && home) return `${home.replace(/\/+$/, "")}/${p.slice(2)}`;
  return p;
}
