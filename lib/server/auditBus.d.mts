export interface AuditBusEvent {
  type: string;
  message: string;
  hostId?: string;
  hostName?: string;
  meta?: Record<string, unknown>;
  ts?: string;
}
export function bindAuditSink(sink: ((event: AuditBusEvent) => unknown) | null): void;
export function isAuditSinkBound(): boolean;
export function flushPendingAudit(): number;
export function emitAudit(event: AuditBusEvent): Record<string, unknown> | null;
export function invalidateAuditCache(): void;
