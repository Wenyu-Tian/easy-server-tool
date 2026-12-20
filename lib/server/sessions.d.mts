export interface ActiveSessionInfo {
  id: string;
  hostId: string;
  hostName: string;
  host: string;
  port: number;
  username: string;
  title: string;
  startedAt: string;
  status: string;
  bytesIn: number;
  bytesOut: number;
  clientIp?: string;
  connectedAt?: string;
}
export function registerActiveSession(session: Record<string, unknown> & { id: string }): Record<string, unknown>;
export function unregisterActiveSession(id: string): void;
export function getActiveSession(id: string): Record<string, unknown> | null;
export function listActiveSessions(): ActiveSessionInfo[];
export function closeActiveSession(id: string, reason?: string): boolean;
export function countActiveSessions(): number;
