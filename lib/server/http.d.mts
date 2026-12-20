export function json(data: unknown, status?: number, headers?: Record<string, string>): Response;
export function errorJson(message: string, status?: number): Response;
export function readJsonBody(request: Request): Promise<{ ok: true; data: Record<string, unknown> } | { ok: false; error: string }>;
export function clientIpFromRequest(request: Request): string | undefined;
