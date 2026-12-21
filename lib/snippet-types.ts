/**
 * 快捷命令的前端共享类型（在 lib/types.ts 的 Snippet 基础上扩展 Orca 风格选项）。
 * 纯类型，无 Node 依赖，前后端均可 import。
 */
import type { Snippet } from "./types";

export type SnippetActionMode = "send" | "copy";

export interface SnippetView extends Snippet {
  /** 执行时是否自动追加回车（默认 true）；false 表示仅插入不执行 */
  appendEnter: boolean;
  /** 默认动作模式：send = 发送到活动终端；copy = 仅复制到剪贴板 */
  actionMode: SnippetActionMode;
  /** 由插件贡献的快捷命令：对应的插件 id（内置快捷命令无此字段） */
  fromPlugin?: string;
  /** 插件名称（用于展示） */
  pluginName?: string;
  /** 是否只读（插件贡献的快捷命令为 true，不可编辑/删除） */
  readOnly?: boolean;
}

export interface SnippetOptionsInput {
  appendEnter?: unknown;
  actionMode?: unknown;
}

export function normalizeActionMode(value: unknown): SnippetActionMode {
  return value === "copy" ? "copy" : "send";
}

export function normalizeAppendEnter(value: unknown): boolean {
  if (value === true || value === "true" || value === 1 || value === "1") return true;
  if (value === false || value === "false" || value === 0 || value === "0") return false;
  return true;
}
