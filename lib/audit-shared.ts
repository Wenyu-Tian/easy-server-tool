/**
 * 审计事件的共享类型与常量（纯类型/常量，前后端均可安全 import；不含任何 Node 模块）。
 */

export const AUDIT_TYPES = [
  "connect",
  "disconnect",
  "error",
  "file-upload",
  "file-download",
  "install",
  "command",
  "session",
  "rename",
  "delete",
  "host",
  "snippet",
  "sshkey",
  "system",
  "storage",
  "test",
  "plugin",
  "file-chmod",
  "file-compress",
  "file-extract",
] as const;

export type AuditType = (typeof AUDIT_TYPES)[number];

/** 允许写入常见扩展类型（未知类型 UI 用通用图标兜底） */
export type AuditTypeInput = AuditType | (string & {});

export const AUDIT_TYPE_LABELS: Record<string, string> = {
  connect: "连接",
  disconnect: "断开",
  error: "错误",
  "file-upload": "上传",
  "file-download": "下载",
  install: "安装",
  command: "命令",
  session: "会话",
  rename: "重命名",
  delete: "删除",
  host: "主机",
  snippet: "快捷命令",
  sshkey: "主机密钥",
  system: "系统",
  storage: "对象存储",
  test: "连接测试",
  plugin: "插件",
  "file-chmod": "权限",
  "file-compress": "压缩",
  "file-extract": "解压",
};

export interface AuditEvent {
  id: string;
  ts: string;
  hostId?: string;
  hostName?: string;
  type: AuditTypeInput;
  message: string;
  meta?: Record<string, unknown>;
}

export interface AuditEventInput {
  type: AuditTypeInput;
  message: string;
  hostId?: string;
  hostName?: string;
  meta?: Record<string, unknown>;
  ts?: string | number | Date;
}

export interface AuditQuery {
  limit?: number;
  offset?: number;
  hostId?: string;
  type?: string;
  q?: string;
}

export interface AuditQueryResult {
  events: AuditEvent[];
  total: number;
  limit: number;
  offset: number;
  hasMore: boolean;
  counts?: Record<string, number>;
  totalAll?: number;
}

/** 审计类型对应的视觉配色（Tailwind 类名） */
export const AUDIT_TYPE_STYLES: Record<
  string,
  { label: string; text: string; bg: string; border: string; dot: string }
> = {
  connect: { label: "连接", text: "text-emerald-300", bg: "bg-emerald-400/10", border: "border-emerald-400/25", dot: "bg-emerald-400" },
  disconnect: { label: "断开", text: "text-slate-300", bg: "bg-slate-400/10", border: "border-slate-400/25", dot: "bg-slate-400" },
  error: { label: "错误", text: "text-rose-300", bg: "bg-rose-400/10", border: "border-rose-400/25", dot: "bg-rose-400" },
  "file-upload": { label: "上传", text: "text-sky-300", bg: "bg-sky-400/10", border: "border-sky-400/25", dot: "bg-sky-400" },
  "file-download": { label: "下载", text: "text-cyan-300", bg: "bg-cyan-400/10", border: "border-cyan-400/25", dot: "bg-cyan-400" },
  install: { label: "安装", text: "text-violet-300", bg: "bg-violet-400/10", border: "border-violet-400/25", dot: "bg-violet-400" },
  command: { label: "命令", text: "text-amber-300", bg: "bg-amber-400/10", border: "border-amber-400/25", dot: "bg-amber-400" },
  session: { label: "会话", text: "text-teal-300", bg: "bg-teal-400/10", border: "border-teal-400/25", dot: "bg-teal-400" },
  rename: { label: "重命名", text: "text-indigo-300", bg: "bg-indigo-400/10", border: "border-indigo-400/25", dot: "bg-indigo-400" },
  delete: { label: "删除", text: "text-orange-300", bg: "bg-orange-400/10", border: "border-orange-400/25", dot: "bg-orange-400" },
  host: { label: "主机", text: "text-blue-300", bg: "bg-blue-400/10", border: "border-blue-400/25", dot: "bg-blue-400" },
  snippet: { label: "快捷命令", text: "text-fuchsia-300", bg: "bg-fuchsia-400/10", border: "border-fuchsia-400/25", dot: "bg-fuchsia-400" },
  sshkey: { label: "主机密钥", text: "text-cyan-300", bg: "bg-cyan-400/10", border: "border-cyan-400/25", dot: "bg-cyan-400" },
  system: { label: "系统", text: "text-slate-300", bg: "bg-slate-400/10", border: "border-slate-400/25", dot: "bg-slate-400" },
  storage: { label: "对象存储", text: "text-sky-300", bg: "bg-sky-400/10", border: "border-sky-400/25", dot: "bg-sky-400" },
  test: { label: "连接测试", text: "text-emerald-300", bg: "bg-emerald-400/10", border: "border-emerald-400/25", dot: "bg-emerald-400" },
  plugin: { label: "插件", text: "text-violet-300", bg: "bg-violet-400/10", border: "border-violet-400/25", dot: "bg-violet-400" },
  "file-chmod": { label: "权限", text: "text-lime-300", bg: "bg-lime-400/10", border: "border-lime-400/25", dot: "bg-lime-400" },
  "file-compress": { label: "压缩", text: "text-amber-300", bg: "bg-amber-400/10", border: "border-amber-400/25", dot: "bg-amber-400" },
  "file-extract": { label: "解压", text: "text-orange-300", bg: "bg-orange-400/10", border: "border-orange-400/25", dot: "bg-orange-400" },
};

export function auditTypeLabel(type: string): string {
  return AUDIT_TYPE_STYLES[type]?.label || AUDIT_TYPE_LABELS[type] || type || "事件";
}

export function auditTypeStyle(type: string) {
  return (
    AUDIT_TYPE_STYLES[type] || {
      label: auditTypeLabel(type),
      text: "text-slate-300",
      bg: "bg-slate-400/10",
      border: "border-slate-400/25",
      dot: "bg-slate-400",
    }
  );
}
