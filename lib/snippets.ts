/**
 * 快捷命令（命令片段库）服务端逻辑。
 *
 * 底层复用 worker A 的 lib/server/store.mjs（data/snippets.json，原生支持 tags 字段），
 * 本模块负责入参规范化、标签处理与内置示例命令加载。
 */
import {
  listSnippets as storeListSnippets,
  createSnippet as storeCreateSnippet,
  updateSnippet as storeUpdateSnippet,
  deleteSnippet as storeDeleteSnippet,
} from "./server/store.mjs";
import type { Snippet } from "./types";

export type SnippetWithTags = Snippet;

export interface SnippetCreateInput {
  name?: unknown;
  command?: unknown;
  description?: unknown;
  category?: unknown;
  tags?: unknown;
}

export interface PresetSnippet {
  name: string;
  command: string;
  description: string;
  category: string;
  tags: string[];
}

/** 内置预置示例命令（首次为空时可一键加载） */
export const PRESET_SNIPPETS: PresetSnippet[] = [
  {
    name: "系统信息",
    command: "uname -a",
    description: "查看内核版本与系统架构信息",
    category: "系统",
    tags: ["system", "info"],
  },
  {
    name: "磁盘使用情况",
    command: "df -h",
    description: "以人类可读格式查看各分区磁盘占用",
    category: "系统",
    tags: ["disk", "storage"],
  },
  {
    name: "实时进程监控",
    command: "htop",
    description: "交互式查看 CPU、内存与进程（如未安装可改用 top）",
    category: "监控",
    tags: ["process", "monitor"],
  },
  {
    name: "Docker 容器列表",
    command: "docker ps --format 'table {{.Names}}\\t{{.Image}}\\t{{.Status}}\\t{{.Ports}}'",
    description: "列出正在运行的容器（表格格式）",
    category: "容器",
    tags: ["docker", "container"],
  },
  {
    name: "PM2 进程列表",
    command: "pm2 list",
    description: "查看 PM2 管理的 Node 进程状态",
    category: "服务",
    tags: ["pm2", "node"],
  },
  {
    name: "查看监听端口",
    command: "ss -tulpn",
    description: "列出所有 TCP/UDP 监听端口及对应进程",
    category: "网络",
    tags: ["network", "port"],
  },
  {
    name: "内存使用 Top 10",
    command: "ps aux --sort=-%mem | head -n 11",
    description: "按内存占用降序查看前 10 个进程",
    category: "监控",
    tags: ["memory", "process"],
  },
  {
    name: "系统负载与运行时间",
    command: "uptime",
    description: "查看系统负载、运行时间与登录用户数",
    category: "系统",
    tags: ["uptime", "load"],
  },
  {
    name: "查看最近登录记录",
    command: "last -n 20",
    description: "查看最近的用户登录审计记录",
    category: "审计",
    tags: ["auth", "log"],
  },
  {
    name: "日志实时追踪",
    command: "journalctl -f -n 100",
    description: "实时追踪 systemd 日志最近 100 行",
    category: "日志",
    tags: ["log", "journal"],
  },
];

const MAX_TAGS = 10;
const MAX_TAG_LEN = 20;

/** 规范化标签：支持数组或逗号/中文逗号/分号/换行分隔的字符串，去重、限长、限量 */
export function normalizeTags(input: unknown): string[] {
  let raw: unknown[];
  if (Array.isArray(input)) raw = input;
  else if (typeof input === "string") raw = input.split(/[,，;；\n]+/);
  else return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (item === null || item === undefined) continue;
    const tag = String(item).trim().replace(/^#/, "").slice(0, MAX_TAG_LEN);
    if (!tag) continue;
    const key = tag.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(tag);
    if (out.length >= MAX_TAGS) break;
  }
  return out;
}

function clipStr(value: unknown, max: number): string {
  if (value === undefined || value === null) return "";
  return String(value).trim().slice(0, max);
}

function hasOwn(obj: unknown, key: string): boolean {
  return Boolean(obj && typeof obj === "object" && Object.prototype.hasOwnProperty.call(obj, key));
}

export function listSnippets(): SnippetWithTags[] {
  return storeListSnippets() as SnippetWithTags[];
}

export function getSnippet(id: string): SnippetWithTags | null {
  return listSnippets().find((s) => s.id === id) || null;
}

export function createSnippet(input: SnippetCreateInput): { snippet?: SnippetWithTags; error?: string } {
  const name = clipStr(input?.name, 80);
  const command = input?.command === undefined || input?.command === null ? "" : String(input.command).trim();
  if (!name) return { error: "命令名称不能为空" };
  if (!command) return { error: "命令内容不能为空" };
  if (name.length > 80) return { error: "命令名称不能超过 80 个字符" };
  if (command.length > 8000) return { error: "命令内容不能超过 8000 个字符" };
  const cats = clipStr(input?.category, 30) || "通用";
  const payload: Record<string, unknown> = {
    name,
    command,
    description: clipStr(input?.description, 300),
    category: cats,
    tags: normalizeTags(input?.tags),
  };
  const res = storeCreateSnippet(payload) as { snippet?: SnippetWithTags; error?: string };
  if (res.error || !res.snippet) return { error: res.error || "创建快捷命令失败" };
  return { snippet: res.snippet };
}

export function updateSnippet(
  id: string,
  input: SnippetCreateInput,
): { snippet?: SnippetWithTags; error?: string; status?: number } {
  if (!id) return { error: "缺少命令 ID", status: 400 };
  const patch: Record<string, unknown> = {};
  if (hasOwn(input, "name")) {
    const name = clipStr(input.name, 80);
    if (!name) return { error: "命令名称不能为空", status: 400 };
    patch.name = name;
  }
  if (hasOwn(input, "command")) {
    const command = input.command === undefined || input.command === null ? "" : String(input.command).trim();
    if (!command) return { error: "命令内容不能为空", status: 400 };
    if (command.length > 8000) return { error: "命令内容不能超过 8000 个字符", status: 400 };
    patch.command = command;
  }
  if (hasOwn(input, "description")) patch.description = clipStr(input.description, 300);
  if (hasOwn(input, "category")) patch.category = clipStr(input.category, 30) || "通用";
  if (hasOwn(input, "tags")) patch.tags = normalizeTags(input.tags);

  if (Object.keys(patch).length === 0) {
    const existing = getSnippet(id);
    if (!existing) return { error: "快捷命令不存在", status: 404 };
    return { snippet: existing };
  }
  const res = storeUpdateSnippet(id, patch) as {
    snippet?: SnippetWithTags;
    error?: string;
    status?: number;
  };
  if (res.error || !res.snippet) {
    return { error: res.error || "更新快捷命令失败", status: res.status || 500 };
  }
  return { snippet: res.snippet };
}

export function deleteSnippet(id: string): { snippet?: SnippetWithTags; error?: string; status?: number } {
  const res = storeDeleteSnippet(id) as { snippet?: SnippetWithTags; error?: string; status?: number };
  if (res.error || !res.snippet) {
    return { error: res.error || "删除快捷命令失败", status: res.status || 500 };
  }
  return { snippet: res.snippet };
}

/** 加载内置示例命令；skipExisting=true 时跳过同名/同命令已存在的条目。 */
export function loadPresets(skipExisting = true): { added: number; skipped: number; snippets: SnippetWithTags[] } {
  const existing = listSnippets();
  const existingNames = new Set(existing.map((s) => s.name.toLowerCase()));
  const existingCmds = new Set(existing.map((s) => s.command.trim()));
  let added = 0;
  let skipped = 0;
  for (const preset of PRESET_SNIPPETS) {
    if (skipExisting && (existingNames.has(preset.name.toLowerCase()) || existingCmds.has(preset.command.trim()))) {
      skipped += 1;
      continue;
    }
    const res = storeCreateSnippet({
      name: preset.name,
      command: preset.command,
      description: preset.description,
      category: preset.category,
      tags: preset.tags,
    }) as { snippet?: SnippetWithTags; error?: string };
    if (res.snippet && !res.error) added += 1;
  }
  return { added, skipped, snippets: listSnippets() };
}
