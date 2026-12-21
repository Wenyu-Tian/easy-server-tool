"use client";

import * as React from "react";

/**
 * 功能大全（Hub）专属标志图形。
 *
 * 每个卡片一个独立的手绘 SVG 轮廓（双色调：实心主体 + 描边/高光），
 * 使用 currentColor，由卡片按自身主题色着色。与通用 lucide 线性图标相比，
 * 轮廓差异化更强（仪表盘指针、终端提示符、鲸鱼+集装箱、机器人头等）。
 *
 * 以卡片 key（内置视图 key，或插件面板 id）为索引；未收录的 id 返回 false，
 * 调用方回退到卡片自带的 lucide 图标。
 */

export const HUB_GLYPH_IDS = [
  "dashboard",
  "terminal",
  "files",
  "software",
  "storage",
  "forwards",
  "batch",
  "snippets",
  "audit",
  "plugins",
  "nginx",
  "nginx-wizard",
  "nginx-ssl",
  "nginx-stats",
  "apps-manager",
  "cron-manager",
  "docker-manager",
  "database-manager",
  "monitor-center",
  "wenyu-bots",
] as const;

const GLYPH_SET: ReadonlySet<string> = new Set<string>(HUB_GLYPH_IDS);

export function hasHubGlyph(id: string | undefined | null): boolean {
  return Boolean(id && GLYPH_SET.has(id));
}

function GlyphBody({ id }: { id: string }): React.ReactElement | null {
  switch (id) {
    /* ---------------- 核心 ---------------- */
    case "dashboard":
      return (
        <>
          <path d="M5 17a8.2 8.2 0 1 1 14 0" fill="currentColor" opacity="0.2" />
          <path d="M5 17a8.2 8.2 0 1 1 14 0" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" fill="none" />
          <path d="M6.8 9.2 8.2 10.5M12 6.6v1.8M17.2 9.2l-1.4 1.3" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" opacity="0.75" />
          <path d="M12 14.8 16.4 9.3" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" />
          <circle cx="12" cy="15" r="2" fill="currentColor" />
          <path d="M6.4 19.4h11.2" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" opacity="0.55" />
        </>
      );
    case "terminal":
      return (
        <>
          <rect x="2.5" y="4" width="19" height="16" rx="3.6" fill="currentColor" opacity="0.18" />
          <rect x="2.5" y="4" width="19" height="16" rx="3.6" stroke="currentColor" strokeWidth="1.8" />
          <path d="M2.5 8.2h19" stroke="currentColor" strokeWidth="1.5" opacity="0.55" />
          <circle cx="5.8" cy="6.1" r="0.8" fill="currentColor" opacity="0.8" />
          <circle cx="8.4" cy="6.1" r="0.8" fill="currentColor" opacity="0.55" />
          <path d="M6.4 11.8 9.6 14.3 6.4 16.8" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" fill="none" />
          <path d="M11.8 16.9h5.4" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
        </>
      );
    case "files":
      return (
        <>
          <path d="M3.2 8.2A2.3 2.3 0 0 1 5.5 6h3.6l1.9 2h7.5A2.5 2.5 0 0 1 21 10.5v6.3a2.5 2.5 0 0 1-2.5 2.5h-13A2.5 2.5 0 0 1 3 16.8Z" fill="currentColor" opacity="0.24" stroke="currentColor" strokeWidth="1.7" strokeLinejoin="round" />
          <path d="M8.6 6V3.6h5.3l2.3 2.3v7.3" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" fill="none" />
          <path d="M7.4 12h9.2M7.4 15.2h5.8" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
        </>
      );
    case "software":
      return (
        <>
          <path d="M12 3.6 19.6 8v8L12 20.4 4.4 16V8Z" fill="currentColor" opacity="0.2" stroke="currentColor" strokeWidth="1.8" strokeLinejoin="round" />
          <path d="M4.6 8.1 12 12.4l7.4-4.3M12 12.4v7.6" stroke="currentColor" strokeWidth="1.5" opacity="0.7" strokeLinejoin="round" fill="none" />
          <path d="M12 9.2v5.4m0 0-2.3-2.3M12 14.6l2.3-2.3" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" fill="none" />
        </>
      );

    /* ---------------- 主机与终端 / Web ---------------- */
    case "forwards":
      return (
        <>
          <rect x="9.8" y="9.6" width="4.4" height="4.8" rx="1.3" fill="currentColor" opacity="0.35" stroke="currentColor" strokeWidth="1.5" />
          <path d="M3 8.2h12.4M12.6 5.4l2.8 2.8-2.8 2.8" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" fill="none" />
          <path d="M21 15.8H8.6M11.4 13l-2.8 2.8 2.8 2.8" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" fill="none" />
        </>
      );
    case "batch":
      return (
        <>
          <rect x="3" y="4.2" width="18" height="4.4" rx="1.8" fill="currentColor" opacity="0.32" />
          <rect x="3" y="9.8" width="18" height="4.4" rx="1.8" fill="currentColor" opacity="0.18" stroke="currentColor" strokeWidth="1.3" />
          <rect x="3" y="15.4" width="18" height="4.4" rx="1.8" fill="currentColor" opacity="0.32" />
          <path d="M6.1 6.4h.02M6.1 12h.02M6.1 17.6h.02" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" />
          <path d="M11 6.4h6.4M11 12h6.4M11 17.6h6.4" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" opacity="0.75" />
        </>
      );
    case "snippets":
      return (
        <>
          <rect x="2.6" y="4.6" width="18.8" height="14.8" rx="4.4" fill="currentColor" opacity="0.18" stroke="currentColor" strokeWidth="1.8" />
          <path d="M13.4 7.6 8.6 13.1h3.3l-.8 3.8 4.9-5.6h-3.4Z" fill="currentColor" />
        </>
      );
    case "nginx":
      return (
        <>
          <path d="M12 2.6 20.2 7.2v9.6L12 21.4 3.8 16.8V7.2Z" fill="currentColor" opacity="0.2" stroke="currentColor" strokeWidth="1.9" strokeLinejoin="round" />
          <path d="M8.4 16.4V7.8l7.2 8.4V7.8" stroke="currentColor" strokeWidth="2.3" strokeLinecap="round" strokeLinejoin="round" fill="none" />
        </>
      );
    case "nginx-wizard":
      return (
        <>
          <rect x="2.5" y="4.2" width="14.8" height="11.6" rx="2.6" fill="currentColor" opacity="0.2" stroke="currentColor" strokeWidth="1.7" />
          <path d="M2.5 8h14.8" stroke="currentColor" strokeWidth="1.5" opacity="0.7" />
          <path d="M13.6 20.2 19.8 14" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" />
          <path d="m19.8 14 .5-2.6 2.1 2.1Z" fill="currentColor" />
          <path d="M18.2 5.2v2.4M17 6.4h2.4M15.2 11.2v1.6M14.4 12h1.6" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" />
          <circle cx="19.6" cy="3.4" r="0.9" fill="currentColor" />
        </>
      );
    case "nginx-ssl":
      return (
        <>
          <path d="M12 2.8 19.2 5.8v5.6c0 4.5-3 7.9-7.2 9.8-4.2-1.9-7.2-5.3-7.2-9.8V5.8Z" fill="currentColor" opacity="0.2" stroke="currentColor" strokeWidth="1.8" strokeLinejoin="round" />
          <rect x="8.8" y="11" width="6.4" height="5" rx="1.3" fill="currentColor" />
          <path d="M10.2 11V9.7a1.8 1.8 0 0 1 3.6 0V11" stroke="currentColor" strokeWidth="1.9" fill="none" strokeLinecap="round" />
        </>
      );
    case "nginx-stats":
      return (
        <>
          <rect x="3.4" y="14" width="3.4" height="6.2" rx="1.1" fill="currentColor" opacity="0.4" />
          <rect x="8.6" y="11" width="3.4" height="9.2" rx="1.1" fill="currentColor" opacity="0.65" />
          <rect x="13.8" y="8.2" width="3.4" height="12" rx="1.1" fill="currentColor" />
          <path d="M4 10.6 9 6.8l3.8 1.8L19.6 4" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" fill="none" />
          <path d="M16.6 4h3.4v3.4" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" fill="none" />
        </>
      );
    case "apps-manager":
      return (
        <>
          <rect x="3.2" y="3.6" width="8" height="7.4" rx="2.2" fill="currentColor" opacity="0.55" />
          <rect x="12.8" y="3.6" width="8" height="7.4" rx="2.2" fill="currentColor" opacity="0.14" stroke="currentColor" strokeWidth="1.6" />
          <rect x="3.2" y="13" width="8" height="7.4" rx="2.2" fill="currentColor" opacity="0.14" stroke="currentColor" strokeWidth="1.6" />
          <rect x="12.8" y="13" width="8" height="7.4" rx="2.2" fill="currentColor" opacity="0.55" />
          <path d="M15 16.1v1.2M18.6 16.1v1.2" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" opacity="0.9" />
        </>
      );
    case "cron-manager":
      return (
        <>
          <circle cx="12" cy="13.4" r="7" fill="currentColor" opacity="0.2" stroke="currentColor" strokeWidth="1.8" />
          <path d="M5.6 6 7.6 4.2M18.4 6l-2-1.8" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
          <path d="M4.2 8.6a4 4 0 0 1 2-3.4M19.8 8.6a4 4 0 0 0-2-3.4" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" opacity="0.65" fill="none" />
          <path d="M12 9.6v4l2.6 1.7" stroke="currentColor" strokeWidth="2.1" strokeLinecap="round" strokeLinejoin="round" fill="none" />
          <circle cx="12" cy="13.4" r="1.1" fill="currentColor" />
        </>
      );
    case "docker-manager":
      return (
        <>
          <rect x="7.4" y="11" width="2.6" height="2.6" rx="0.5" fill="currentColor" />
          <rect x="10.4" y="11" width="2.6" height="2.6" rx="0.5" fill="currentColor" />
          <rect x="13.4" y="11" width="2.6" height="2.6" rx="0.5" fill="currentColor" />
          <rect x="10.4" y="7.9" width="2.6" height="2.6" rx="0.5" fill="currentColor" opacity="0.75" />
          <rect x="13.4" y="7.9" width="2.6" height="2.6" rx="0.5" fill="currentColor" opacity="0.75" />
          <path d="M3 14.2h16.4c1.2 0 1.8-.8 1.9-1.9 1 .4 1.5 1.2 1.6 2.4-1.5 3.4-4.7 5.2-9.4 5.2-3.9 0-6.9-1.2-8.7-3.6-.9-.6-1.5-1.3-1.8-2.1Z" fill="currentColor" />
        </>
      );

    /* ---------------- 数据 / 监控 / 扩展 ---------------- */
    case "storage":
      return (
        <>
          <path d="M7 18.4h9.8a4.1 4.1 0 0 0 .6-8.15A6 6 0 0 0 5.7 9.3 4.6 4.6 0 0 0 7 18.4Z" fill="currentColor" opacity="0.22" stroke="currentColor" strokeWidth="1.8" strokeLinejoin="round" />
          <path d="M12 15.6v-5.2m0 0-2.2 2.2M12 10.4l2.2 2.2" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" fill="none" />
        </>
      );
    case "database-manager":
      return (
        <>
          <ellipse cx="12" cy="5.8" rx="7" ry="2.8" fill="currentColor" opacity="0.35" stroke="currentColor" strokeWidth="1.6" />
          <path d="M5 5.8v4.8c0 1.5 3.1 2.8 7 2.8s7-1.3 7-2.8V5.8" stroke="currentColor" strokeWidth="1.7" fill="none" />
          <path d="M5 10.6v4.8c0 1.5 3.1 2.8 7 2.8.7 0 1.4-.05 2-.15" stroke="currentColor" strokeWidth="1.7" fill="none" strokeLinecap="round" />
          <circle cx="17.2" cy="17.4" r="3.6" fill="currentColor" opacity="0.28" stroke="currentColor" strokeWidth="1.6" />
          <path d="M15.9 16 14.7 17.4l1.2 1.4M18.5 16l1.2 1.4-1.2 1.4" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" fill="none" />
        </>
      );
    case "audit":
      return (
        <>
          <rect x="2.6" y="5" width="18.8" height="14" rx="3.2" fill="currentColor" opacity="0.18" stroke="currentColor" strokeWidth="1.8" />
          <circle cx="8" cy="12" r="2.5" fill="currentColor" opacity="0.55" />
          <circle cx="16" cy="12" r="2.5" fill="currentColor" opacity="0.55" />
          <circle cx="8" cy="12" r="0.8" fill="currentColor" />
          <circle cx="16" cy="12" r="0.8" fill="currentColor" />
          <path d="M10.5 12h3" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" opacity="0.75" />
        </>
      );
    case "monitor-center":
      return (
        <>
          <rect x="2.4" y="3.8" width="19.2" height="13" rx="2.8" fill="currentColor" opacity="0.18" stroke="currentColor" strokeWidth="1.8" />
          <path d="M5.2 11h3l1.7-3.2 2.5 5.8 1.7-3.2h4.7" stroke="currentColor" strokeWidth="2.1" strokeLinecap="round" strokeLinejoin="round" fill="none" />
          <path d="M8.8 20h6.4M12 16.8V20" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
        </>
      );
    case "plugins":
      return (
        <>
          <path d="M9.8 6.3a2.2 2.2 0 0 1 4.4 0V6.6h2.3A1.5 1.5 0 0 1 18 8.1v2.1h.3a2.2 2.2 0 0 1 0 4.4H18v2.1a1.5 1.5 0 0 1-1.5 1.5h-2.3v.3a2.2 2.2 0 0 1-4.4 0V18H7.5A1.5 1.5 0 0 1 6 16.5v-2h-.3a2.2 2.2 0 0 1 0-4.4H6V8.1a1.5 1.5 0 0 1 1.5-1.5h2.3Z" fill="currentColor" opacity="0.25" stroke="currentColor" strokeWidth="1.8" strokeLinejoin="round" />
          <circle cx="12" cy="12.2" r="1.7" fill="currentColor" />
        </>
      );
    case "wenyu-bots":
      return (
        <>
          <rect x="4" y="7.4" width="16" height="11.8" rx="4.2" fill="currentColor" opacity="0.22" stroke="currentColor" strokeWidth="1.9" />
          <path d="M12 7.4V4.8" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" />
          <circle cx="12" cy="3.6" r="1.5" fill="currentColor" />
          <path d="M2.2 12.2v2.6M21.8 12.2v2.6" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
          <circle cx="9" cy="12.8" r="1.6" fill="currentColor" />
          <circle cx="15" cy="12.8" r="1.6" fill="currentColor" />
          <path d="M9.1 16.2c.8.7 1.8 1.05 2.9 1.05s2.1-.35 2.9-1.05" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" fill="none" />
        </>
      );
    default:
      return null;
  }
}

export interface HubGlyphProps {
  id: string;
  className?: string;
}

export function HubGlyph({ id, className }: HubGlyphProps) {
  if (!GLYPH_SET.has(id)) return null;
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      aria-hidden="true"
      data-testid={`hub-glyph-${id}`}
      className={className}
      style={{ overflow: "visible" }}
    >
      <GlyphBody id={id} />
    </svg>
  );
}

/** 卡片 key → 图形 id：插件面板取 panelId（plugin-panel:<pluginId>:<panelId>） */
export function hubGlyphIdForCard(key: string): string {
  if (key.startsWith("plugin-panel:")) {
    const parts = key.split(":");
    if (parts.length >= 3) return parts[2];
  }
  return key;
}

export default HubGlyph;
