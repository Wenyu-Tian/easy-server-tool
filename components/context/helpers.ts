/** 右键菜单共享的小工具函数 */

export interface HostLike {
  id: string;
  name: string;
  host: string;
  port: number;
  username: string;
}

const SAFE_TOKEN_RE = /^[A-Za-z0-9._-]+$/;

function quoteArg(value: string): string {
  if (SAFE_TOKEN_RE.test(value)) return value;
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/** `ssh -p <port> <user>@<host>`（用于复制 SSH 命令） */
export function buildSshCommand(h: Pick<HostLike, "username" | "host" | "port">): string {
  const target = `${quoteArg(h.username)}@${quoteArg(h.host)}`;
  return `ssh -p ${h.port || 22} ${target}`;
}

/** `user@host`（用于复制连接地址） */
export function buildHostAddress(h: Pick<HostLike, "username" | "host">): string {
  return `${h.username}@${h.host}`;
}

/** `user@host:port` */
export function buildHostAddressWithPort(h: Pick<HostLike, "username" | "host" | "port">): string {
  return `${h.username}@${h.host}:${h.port}`;
}
