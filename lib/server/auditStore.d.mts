export const AUDIT_TYPES: string[];
export function loadAuditEvents(): Array<Record<string, unknown> & { id: string; ts: string; type: string; message: string }>;
export function persistAuditEvents(events: Array<Record<string, unknown>>): void;
export function invalidateAuditCache(): void;
export function appendAuditEvent(event: Record<string, unknown>): Record<string, unknown>;
export function clearAuditEvents(): void;
