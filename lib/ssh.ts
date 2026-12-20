/**
 * SSH 连接工具统一入口（供各路由处理程序 import）。
 *
 *   import { getHostConnectionConfig, connectSsh, execSshCommand, withSsh, testHostConnection, describeSshError } from "@/lib/ssh";
 *
 * - getHostConnectionConfig(hostId): 解密凭据并返回 { host, port, username, authType, password?, privateKey?, passphrase? }
 * - connectSsh(hostOrCreds, readyTimeout?): Promise<ssh2.Client>（已 ready）
 * - withSsh(hostOrCreds, async (client) => {...}): 自动关闭连接
 * - execSshCommand(client, cmd, timeoutMs?, { cwd?, maxBytes? }): Promise<{ code, stdout, stderr }>
 * - testHostConnection(hostIdOrCreds, timeoutMs?): Promise<{ ok, latencyMs, error?, serverInfo? }>
 */
export {
  buildSshConfig,
  getHostConnectionConfig,
  describeSshError,
  connectSsh,
  testHostConnection,
  execSshCommand,
  withSsh,
} from "./server/ssh.mjs";
