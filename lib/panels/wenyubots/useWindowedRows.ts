"use client";

/**
 * 轻量固定行高窗口化 hook（无第三方依赖）。
 * - rows.length <= 200 时不做窗口化，返回全量 [0, total)。
 * - rows.length > 200 时按 scrollTop / rowHeight 计算 [start, end)，上下留 overscan 行。
 * - 滚动位置默认通过 document 捕获阶段 scroll 事件读取（能捕获任意内部滚动容器的 scrollTop，
 *   无需 ref；也兼容 window 滚动）。若调用方自己有滚动容器，推荐传第 5 个参数 scrollTop 精确控制。
 *
 * 用法：
 *   const win = useWindowedRows(rows, 52, 600);
 *   <div style={{ height: win.topPad }} />
 *   {rows.slice(win.start, win.end).map(...)}
 *   <div style={{ height: win.bottomPad }} />
 */
import { useEffect, useState } from "react";

export interface WindowedRows {
  /** 起始下标（含） */
  start: number;
  /** 结束下标（不含） */
  end: number;
  /** 上方占位高度（px） */
  topPad: number;
  /** 下方占位高度（px） */
  bottomPad: number;
  /** 总行数 */
  total: number;
}

export const WINDOW_THRESHOLD = 200;

function readDocumentScrollTop(): number {
  if (typeof window === "undefined") return 0;
  const doc = document.scrollingElement || document.documentElement;
  return window.scrollY || (doc ? doc.scrollTop : 0) || 0;
}

export function useWindowedRows<T>(
  rows: T[],
  rowHeight: number,
  viewportHeight: number,
  overscan = 8,
  scrollTopOverride?: number,
): WindowedRows {
  const total = rows.length;
  const enabled = total > WINDOW_THRESHOLD;
  const [trackedScrollTop, setTrackedScrollTop] = useState<number>(() => readDocumentScrollTop());

  useEffect(() => {
    if (!enabled || typeof window === "undefined") return;
    let raf = 0;
    const onScroll = (e: Event) => {
      const target = e.target;
      let next: number;
      if (target instanceof Element && target !== document.documentElement && target !== document.body) {
        next = target.scrollTop;
      } else {
        next = readDocumentScrollTop();
      }
      if (raf) return;
      raf = requestAnimationFrame(() => {
        raf = 0;
        setTrackedScrollTop(next);
      });
    };
    // scroll 事件不冒泡，但捕获阶段可以在 document 上收到所有滚动容器的 scroll
    document.addEventListener("scroll", onScroll, { capture: true, passive: true });
    setTrackedScrollTop(readDocumentScrollTop());
    return () => {
      document.removeEventListener("scroll", onScroll, { capture: true } as EventListenerOptions);
      if (raf) cancelAnimationFrame(raf);
    };
  }, [enabled]);

  if (!enabled || !(rowHeight > 0)) {
    return { start: 0, end: total, topPad: 0, bottomPad: 0, total };
  }

  const vh = Math.max(0, viewportHeight);
  const rawScrollTop = Math.max(0, scrollTopOverride !== undefined ? scrollTopOverride : trackedScrollTop);
  // 列表缩短后残留的滚动位置不会导致空窗口：夹到最大可滚动范围
  const maxScrollTop = Math.max(0, total * rowHeight - vh);
  const scrollTop = Math.min(rawScrollTop, maxScrollTop);
  const over = Math.max(0, Math.floor(overscan));
  const firstVisible = Math.floor(scrollTop / rowHeight);
  const lastVisible = Math.ceil((scrollTop + vh) / rowHeight);
  const start = Math.max(0, Math.min(total, firstVisible - over));
  const end = Math.max(start, Math.min(total, lastVisible + over));
  return {
    start,
    end,
    topPad: start * rowHeight,
    bottomPad: Math.max(0, (total - end) * rowHeight),
    total,
  };
}

export default useWindowedRows;
