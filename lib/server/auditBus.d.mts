export interface AuditBusEvent {
  type: string;
  message: string;
  hostId?: string;
  hostName?: string;
  meta?: Record<string, unknown>;
  ts?: string;
}
export function bindAuditSink(sink: (event: AuditBusEvent) => unknown): void;
export function isAuditSinkBound(): boolean;
export function flushPendingAudit(): number;
export function emitAudit(event: AuditBusEvent): void;
