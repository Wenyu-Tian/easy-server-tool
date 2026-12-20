export function buildSshConfig(creds: Record<string, unknown>, readyTimeout?: number): Record<string, unknown>;
export function getHostConnectionConfig(hostId: string): {
  id: string;
  name: string;
  host: string;
  port: number;
  username: string;
  authType: "password" | "privateKey";
  password?: string;
  privateKey?: string;
  passphrase?: string;
} ;
export function describeSshError(err: unknown): string;
export function connectSsh(credsOrConfig: unknown, readyTimeout?: number): Promise<import("ssh2").Client>;
export function testHostConnection(
  hostOrCreds: string | Record<string, unknown>,
  timeoutMs?: number,
): Promise<{ ok: boolean; latencyMs: number; error?: string; serverInfo?: string }>;
export function execSshCommand(
  client: import("ssh2").Client,
  command: string,
  timeoutMs?: number,
  options?: { cwd?: string; maxBytes?: number },
): Promise<{ code: number; stdout: string; stderr: string }>;
export function withSsh<T>(
  hostOrCreds: string | Record<string, unknown>,
  fn: (client: import("ssh2").Client) => Promise<T>,
  timeoutMs?: number,
): Promise<T>;
