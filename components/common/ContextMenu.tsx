"use client";

/**
 * 通用自定义右键菜单（Portal 到 body，position: fixed）
 *
 * 用法：
 *   const handle = openContextMenu({ x, y, items, testId: "host-ctx-menu", ariaLabel: "主机操作" });
 *   handle.update(nextItems); // 异步检测结果返回后动态更新菜单（菜单已关闭时自动忽略）
 *
 * 能力：
 *   - 项类型：普通项（icon/label/hint/kbd/danger/disabled/checked/loading）、分组标题、分隔线、子菜单
 *   - 视口边界自动翻转（右/下越界），超长可滚动，窄屏自适应宽度
 *   - Esc / 点击外部 / 滚轮 / 窗口失焦 / resize 关闭
 *   - 键盘 ↑↓ Home End Enter Space → ← Esc 导航，打开聚焦首项，关闭归还焦点
 *   - role="menu" / role="menuitem" / aria-* 完整语义
 *   - 右键目标元素在菜单打开期间显示临时高亮
 */

import * as React from "react";
import { createPortal } from "react-dom";
import { Check, ChevronRight, Loader2 } from "lucide-react";
import { cn } from "@/lib/utils";

export type ContextMenuIcon = React.ComponentType<{ className?: string }>;

export type ContextMenuItem =
  | { type: "separator"; testId?: string }
  | { type: "label"; label: React.ReactNode; testId?: string }
  | {
      type?: "item";
      id?: string;
      label: React.ReactNode;
      icon?: ContextMenuIcon;
      hint?: React.ReactNode;
      kbd?: string;
      danger?: boolean;
      disabled?: boolean;
      loading?: boolean;
      checked?: boolean;
      testId?: string;
      onSelect?: () => void | Promise<unknown>;
      /** 选中后不自动关闭菜单（异步 loading 项配合使用） */
      keepOpen?: boolean;
      submenu?: ContextMenuItem[];
      submenuTestId?: string;
    };

export type ContextMenuEntry = Extract<ContextMenuItem, { type?: "item" }>;

function isItem(it: ContextMenuItem): it is ContextMenuEntry {
  return it.type !== "separator" && it.type !== "label";
}

export interface OpenContextMenuOptions {
  x: number;
  y: number;
  items: ContextMenuItem[];
  /** 菜单根元素的 data-testid，如 host-ctx-menu / term-ctx-menu / tab-ctx-menu / tmux-menu */
  testId?: string;
  ariaLabel?: string;
  /** 触发右键的元素：菜单打开期间高亮，关闭后恢复 */
  target?: HTMLElement | null;
  className?: string;
  width?: number;
  onClose?: () => void;
}

export interface ContextMenuHandle {
  /** 替换菜单项（仅当该菜单仍然打开时生效） */
  update: (items: ContextMenuItem[]) => void;
  close: () => void;
  isOpen: () => boolean;
}

interface MenuState extends OpenContextMenuOptions {
  id: number;
  prevActive: HTMLElement | null;
}

const MENU_ATTR = "data-nebula-context-menu";
const TARGET_CLASS = "nebula-ctx-target";

let current: MenuState | null = null;
let menuSeq = 0;
const listeners = new Set<() => void>();

function emit() {
  for (const fn of listeners) {
    try {
      fn();
    } catch {
      /* ignore */
    }
  }
}

function subscribe(fn: () => void): () => void {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}

function getSnapshot(): MenuState | null {
  return current;
}

function clearTargetHighlight() {
  if (typeof document === "undefined") return;
  document.querySelectorAll(`.${TARGET_CLASS}`).forEach((el) => el.classList.remove(TARGET_CLASS));
}

function applyTargetHighlight(target: HTMLElement | null | undefined) {
  if (!target || typeof document === "undefined") return;
  if (!document.contains(target)) return;
  target.classList.add(TARGET_CLASS);
}

export function openContextMenu(options: OpenContextMenuOptions): ContextMenuHandle {
  if (typeof document === "undefined") {
    return { update: () => {}, close: () => {}, isOpen: () => false };
  }
  const id = ++menuSeq;
  const active = document.activeElement as HTMLElement | null;
  let prevActive: HTMLElement | null = active;
  if (current) {
    // 已有菜单打开时直接切换：继承最初的焦点回收目标，避免记录到旧菜单内部节点
    prevActive = current.prevActive;
    try {
      current.onClose?.();
    } catch {
      /* ignore */
    }
  }
  clearTargetHighlight();
  applyTargetHighlight(options.target);
  current = { ...options, id, prevActive };
  emit();
  return {
    update(items) {
      if (current && current.id === id) {
        current = { ...current, items };
        emit();
      }
    },
    close() {
      if (current && current.id === id) closeContextMenu();
    },
    isOpen() {
      return Boolean(current && current.id === id);
    },
  };
}

export function closeContextMenu(): void {
  if (!current) return;
  const closing = current;
  current = null;
  clearTargetHighlight();
  emit();
  try {
    closing.onClose?.();
  } catch {
    /* ignore */
  }
  const prev = closing.prevActive;
  if (prev && typeof prev.focus === "function" && document.contains(prev)) {
    window.setTimeout(() => {
      if (current) return; // 期间又打开了新菜单
      const ae = document.activeElement;
      if (!ae || ae === document.body || !document.contains(ae)) {
        try {
          prev.focus({ preventScroll: true });
        } catch {
          /* ignore */
        }
      }
    }, 0);
  }
}

export function useContextMenu() {
  return React.useMemo(
    () => ({
      open: openContextMenu,
      close: closeContextMenu,
      update: (handle: ContextMenuHandle | null, items: ContextMenuItem[]) => handle?.update(items),
    }),
    [],
  );
}

export function isContextMenuOpen(): boolean {
  return current !== null;
}

/* ---------------- 样式注入（不修改 globals.css，避免与其他 worker 冲突） ---------------- */

const STYLE_ID = "nebula-context-menu-style";
const STYLE_TEXT = `
@keyframes nebula-ctx-in {
  from { opacity: 0; transform: scale(0.96); }
  to { opacity: 1; transform: scale(1); }
}
.${TARGET_CLASS} {
  outline: 2px solid rgba(34, 211, 238, 0.55) !important;
  outline-offset: -1px !important;
  box-shadow: 0 0 0 1px rgba(34, 211, 238, 0.2), 0 0 24px -8px rgba(34, 211, 238, 0.65) !important;
}
.nebula-ctx-scroll::-webkit-scrollbar { width: 6px; height: 6px; }
.nebula-ctx-scroll::-webkit-scrollbar-thumb { background: rgba(148, 178, 255, 0.22); border-radius: 999px; }
.nebula-ctx-scroll::-webkit-scrollbar-track { background: transparent; }
`;

function useInjectedStyle() {
  React.useEffect(() => {
    if (typeof document === "undefined") return;
    if (document.getElementById(STYLE_ID)) return;
    const style = document.createElement("style");
    style.id = STYLE_ID;
    style.textContent = STYLE_TEXT;
    document.head.appendChild(style);
  }, []);
}

/* ---------------- 定位辅助 ---------------- */

interface Placement {
  x: number;
  y: number;
  /** 若向右越界，使用该 X 作为右侧锚点（left = flipX - width）；缺省为 x - width */
  flipX?: number;
  /** 若向下越界，使用该 Y 作为底部锚点（top = flipY - height）；缺省为 y - height */
  flipY?: number;
}

const VIEWPORT_MARGIN = 8;

/* ---------------- 菜单面板 ---------------- */

interface MenuPanelProps {
  items: ContextMenuItem[];
  place: Placement;
  depth: number;
  testId?: string;
  submenuTestId?: string;
  ariaLabel?: string;
  className?: string;
  width?: number;
  autoFocusFirst?: boolean;
  /** Esc / ArrowLeft：顶层关闭整个菜单，子面板关闭子菜单并把焦点还给父项 */
  onRequestClose: (focusParent?: boolean) => void;
  /** 选中菜单项后关闭整个菜单（含所有子菜单） */
  onCloseAll?: () => void;
  onSubmenuOpenChange?: (open: boolean) => void;
  /** 子菜单关闭时把焦点还给父项 */
  parentItemTestId?: string;
  onMouseEnterItem?: () => void;
}

function MenuPanel({
  items,
  place,
  depth,
  testId,
  submenuTestId,
  ariaLabel,
  className,
  width,
  autoFocusFirst,
  onRequestClose,
  onCloseAll,
  onSubmenuOpenChange,
  parentItemTestId,
  onMouseEnterItem,
}: MenuPanelProps) {
  const panelRef = React.useRef<HTMLDivElement | null>(null);
  const itemRefs = React.useRef<Map<number, HTMLButtonElement | null>>(new Map());
  const [pos, setPos] = React.useState<{ left: number; top: number; originX: "left" | "right"; originY: "top" | "bottom"; maxHeight: number } | null>(null);
  const [activeIndex, setActiveIndex] = React.useState<number>(() => {
    const idx = items.findIndex((it) => isItem(it) && !it.disabled && !it.loading);
    return idx >= 0 ? idx : 0;
  });
  const [subOpenIndex, setSubOpenIndex] = React.useState<number | null>(null);
  const [subPlace, setSubPlace] = React.useState<{ x: number; y: number; flipX: number; flipY: number } | null>(null);
  const [subAutoFocus, setSubAutoFocus] = React.useState(false);
  const [busyIndex, setBusyIndex] = React.useState<number | null>(null);
  const didInitialFocus = React.useRef(false);
  const activeIndexRef = React.useRef(activeIndex);
  React.useEffect(() => {
    activeIndexRef.current = activeIndex;
  }, [activeIndex]);

  const enabledIndices = React.useMemo(() => {
    const list: number[] = [];
    items.forEach((it, i) => {
      if (isItem(it) && !it.disabled && !it.loading) list.push(i);
    });
    return list;
  }, [items]);

  // 菜单项更新（如异步加载完成）后，保证 activeIndex 指向可用项
  React.useEffect(() => {
    if (enabledIndices.length === 0) return;
    if (!enabledIndices.includes(activeIndexRef.current)) {
      setActiveIndex(enabledIndices[0]);
    }
  }, [enabledIndices]);

  // 定位：首次测量后按视口边界翻转/钳制
  React.useLayoutEffect(() => {
    const el = panelRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    let left = place.x;
    let top = place.y;
    let originX: "left" | "right" = "left";
    let originY: "top" | "bottom" = "top";
    if (left + rect.width > vw - VIEWPORT_MARGIN) {
      left = place.flipX !== undefined ? place.flipX - rect.width : place.x - rect.width;
      originX = "right";
    }
    if (left < VIEWPORT_MARGIN) left = VIEWPORT_MARGIN;
    if (left + rect.width > vw - VIEWPORT_MARGIN) left = Math.max(VIEWPORT_MARGIN, vw - VIEWPORT_MARGIN - rect.width);
    if (top + rect.height > vh - VIEWPORT_MARGIN) {
      top = place.flipY !== undefined ? place.flipY - rect.height : place.y - rect.height;
      originY = "bottom";
    }
    if (top < VIEWPORT_MARGIN) top = VIEWPORT_MARGIN;
    const maxHeight = Math.max(120, vh - VIEWPORT_MARGIN * 2);
    setPos((prev) => {
      if (prev && prev.left === left && prev.top === top && prev.originX === originX && prev.originY === originY && prev.maxHeight === maxHeight) return prev;
      return { left, top, originX, originY, maxHeight };
    });
  }, [place.x, place.y, place.flipX, place.flipY, items]);

  // 打开时聚焦首个可用项 / 面板
  React.useEffect(() => {
    if (!pos || !autoFocusFirst || didInitialFocus.current) return;
    didInitialFocus.current = true;
    const target = enabledIndices.length > 0 ? itemRefs.current.get(enabledIndices[0]) : panelRef.current;
    try {
      target?.focus({ preventScroll: true });
    } catch {
      /* ignore */
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pos, autoFocusFirst]);

  const focusItem = React.useCallback((index: number) => {
    setActiveIndex(index);
    const el = itemRefs.current.get(index);
    if (el) {
      try {
        el.focus({ preventScroll: true });
        el.scrollIntoView({ block: "nearest" });
      } catch {
        /* ignore */
      }
    }
  }, []);

  const closeSubmenu = React.useCallback(
    (focusParent: boolean) => {
      setSubOpenIndex(null);
      setSubPlace(null);
      setSubAutoFocus(false);
      onSubmenuOpenChange?.(false);
      if (focusParent && parentItemTestId) {
        const parentIdx = items.findIndex((it) => isItem(it) && it.testId === parentItemTestId);
        if (parentIdx >= 0) focusItem(parentIdx);
      }
    },
    [focusItem, items, onSubmenuOpenChange, parentItemTestId],
  );

  const openSubmenu = React.useCallback(
    (index: number, opts?: { focus?: boolean }) => {
      const it = items[index];
      if (!isItem(it) || !it.submenu || it.disabled) return;
      const btn = itemRefs.current.get(index);
      if (!btn) return;
      const rect = btn.getBoundingClientRect();
      setSubOpenIndex(index);
      setSubPlace({ x: rect.right + 4, y: rect.top - 6, flipX: rect.left - 4, flipY: rect.bottom + 6 });
      setSubAutoFocus(Boolean(opts?.focus));
      onSubmenuOpenChange?.(true);
    },
    [items, onSubmenuOpenChange],
  );

  const dismissSubmenuIfOther = React.useCallback(
    (index: number) => {
      if (subOpenIndex !== null && subOpenIndex !== index) {
        setSubOpenIndex(null);
        setSubPlace(null);
        setSubAutoFocus(false);
        onSubmenuOpenChange?.(false);
      }
    },
    [onSubmenuOpenChange, subOpenIndex],
  );

  const activate = React.useCallback(
    (index: number, viaKeyboard: boolean) => {
      const it = items[index];
      if (!isItem(it) || it.disabled || it.loading) return;
      if (it.submenu) {
        if (subOpenIndex === index) {
          closeSubmenu(false);
        } else {
          openSubmenu(index, { focus: viaKeyboard });
        }
        return;
      }
      const closeAll = () => {
        if (onCloseAll) onCloseAll();
        else onRequestClose(false);
      };
      if (!it.onSelect) {
        if (!it.keepOpen) closeAll();
        return;
      }
      let result: void | Promise<unknown>;
      try {
        result = it.onSelect();
      } catch {
        result = undefined;
      }
      if (result && typeof (result as Promise<unknown>).then === "function") {
        if (it.keepOpen) {
          setBusyIndex(index);
          Promise.resolve(result)
            .catch(() => {})
            .finally(() => {
              setBusyIndex((cur) => (cur === index ? null : cur));
            });
        } else {
          closeAll();
        }
      } else if (!it.keepOpen) {
        closeAll();
      }
    },
    [closeSubmenu, items, onCloseAll, onRequestClose, openSubmenu, subOpenIndex],
  );

  const onKeyDown = (ev: React.KeyboardEvent<HTMLDivElement>) => {
    const key = ev.key;
    if (key === "ArrowDown" || key === "ArrowUp" || key === "Home" || key === "End") {
      ev.preventDefault();
      ev.stopPropagation();
      if (enabledIndices.length === 0) return;
      if (subOpenIndex !== null) closeSubmenu(false);
      let posIdx = enabledIndices.indexOf(activeIndexRef.current);
      if (posIdx < 0) posIdx = 0;
      if (key === "Home") posIdx = 0;
      else if (key === "End") posIdx = enabledIndices.length - 1;
      else if (key === "ArrowDown") posIdx = (posIdx + 1) % enabledIndices.length;
      else posIdx = (posIdx - 1 + enabledIndices.length) % enabledIndices.length;
      focusItem(enabledIndices[posIdx]);
      return;
    }
    if (key === "Enter" || key === " ") {
      ev.preventDefault();
      ev.stopPropagation();
      activate(activeIndexRef.current, true);
      return;
    }
    if (key === "ArrowRight") {
      ev.preventDefault();
      ev.stopPropagation();
      const it = items[activeIndexRef.current];
      if (isItem(it) && it.submenu) openSubmenu(activeIndexRef.current, { focus: true });
      return;
    }
    if (key === "ArrowLeft") {
      ev.preventDefault();
      ev.stopPropagation();
      if (subOpenIndex !== null) {
        closeSubmenu(true);
      } else if (depth > 0) {
        onRequestClose(true);
      }
      return;
    }
    if (key === "Escape") {
      ev.preventDefault();
      ev.stopPropagation();
      if (subOpenIndex !== null) {
        closeSubmenu(true);
      } else if (depth > 0) {
        onRequestClose(true);
      } else {
        onRequestClose(false);
      }
      return;
    }
    if (key === "Tab") {
      ev.preventDefault();
      ev.stopPropagation();
      onRequestClose(false);
    }
  };

  const subItem = subOpenIndex !== null ? items[subOpenIndex] : null;
  const subItems = subItem && isItem(subItem) ? subItem.submenu : null;

  return (
    <>
      <div
        ref={panelRef}
        role="menu"
        aria-label={ariaLabel}
        aria-orientation="vertical"
        data-testid={testId}
        data-nebula-context-menu="true"
        data-ctx-depth={depth}
        tabIndex={-1}
        onKeyDown={onKeyDown}
        onContextMenu={(e) => {
          e.preventDefault();
          e.stopPropagation();
        }}
        className={cn(
          "nebula-ctx-scroll fixed z-[130] overflow-y-auto overflow-x-hidden rounded-xl border border-[rgba(148,178,255,0.2)] bg-[linear-gradient(180deg,rgba(13,20,42,0.97)_0%,rgba(6,11,24,0.98)_100%)] p-1.5 text-slate-100 shadow-[0_24px_64px_-16px_rgba(0,0,0,0.88),0_0_0_1px_rgba(34,211,238,0.06),inset_0_1px_0_rgba(255,255,255,0.05)] outline-none backdrop-blur-xl",
          className,
        )}
        style={{
          left: pos ? pos.left : place.x,
          top: pos ? pos.top : place.y,
          maxHeight: `calc(100dvh - ${VIEWPORT_MARGIN * 2}px)`,
          width: width ? Math.min(width, typeof window !== "undefined" ? window.innerWidth - VIEWPORT_MARGIN * 2 : width) : undefined,
          maxWidth: `calc(100vw - ${VIEWPORT_MARGIN * 2}px)`,
          transformOrigin: `${pos?.originX === "right" ? "right" : "left"} ${pos?.originY === "bottom" ? "bottom" : "top"}`,
          visibility: pos ? "visible" : "hidden",
          animation: "nebula-ctx-in 150ms cubic-bezier(0.22, 1, 0.36, 1) both",
        }}
      >
        {items.map((it, index) => {
          if (it.type === "separator") {
            return <div key={`sep-${index}`} role="separator" data-testid={it.testId} className="-mx-1 my-1 h-px bg-[rgba(148,178,255,0.12)]" />;
          }
          if (it.type === "label") {
            return (
              <div
                key={`label-${index}`}
                role="presentation"
                data-testid={it.testId}
                className="truncate px-2.5 pb-1 pt-2 text-[10px] font-semibold tracking-wider text-slate-500 first:pt-1"
              >
                {it.label}
              </div>
            );
          }
          const Icon = it.icon;
          const hasSubmenu = Boolean(it.submenu);
          const disabled = Boolean(it.disabled) || Boolean(it.loading);
          const busy = busyIndex === index;
          const active = activeIndex === index;
          const hasCheck = it.checked !== undefined;
          return (
            <button
              key={it.id || it.testId || `item-${index}`}
              ref={(el) => {
                itemRefs.current.set(index, el);
              }}
              type="button"
              role="menuitem"
              tabIndex={-1}
              data-testid={it.testId}
              data-active={active ? "true" : undefined}
              data-danger={it.danger ? "true" : undefined}
              aria-disabled={disabled || undefined}
              aria-haspopup={hasSubmenu ? "menu" : undefined}
              aria-expanded={hasSubmenu ? subOpenIndex === index : undefined}
              aria-checked={hasCheck ? Boolean(it.checked) : undefined}
              aria-busy={it.loading || busy ? true : undefined}
              disabled={disabled && !hasSubmenu ? true : undefined}
              onClick={(e) => {
                e.preventDefault();
                e.stopPropagation();
                if (disabled) return;
                setActiveIndex(index);
                activate(index, false);
              }}
              onMouseEnter={(e) => {
                if (disabled) return;
                setActiveIndex(index);
                dismissSubmenuIfOther(index);
                onMouseEnterItem?.();
                if (hasSubmenu) openSubmenu(index, { focus: false });
                try {
                  e.currentTarget.focus({ preventScroll: true });
                } catch {
                  /* ignore */
                }
              }}
              onMouseMove={(e) => {
                // React 的 onMouseEnter 在元素被聚焦/菜单重排时可能不触发，mousemove 兜底保持 active
                if (activeIndexRef.current !== index && !disabled) setActiveIndex(index);
                void e;
              }}
              onFocus={() => setActiveIndex(index)}
              className={cn(
                "group relative flex w-full cursor-pointer select-none items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-left text-[13px] leading-5 outline-none transition-colors",
                it.danger
                  ? "text-rose-300 hover:bg-rose-500/15 hover:text-rose-100 focus-visible:bg-rose-500/15"
                  : "text-slate-200 hover:bg-cyan-400/12 hover:text-cyan-50 focus-visible:bg-cyan-400/12",
                active && !disabled && (it.danger ? "bg-rose-500/15 text-rose-100" : "bg-cyan-400/12 text-cyan-50"),
                disabled && "cursor-not-allowed opacity-45 hover:bg-transparent hover:text-slate-400",
                (it.loading || busy) && "opacity-80",
              )}
            >
              <span className="flex size-4 shrink-0 items-center justify-center">
                {it.loading || busy ? (
                  <Loader2 className={cn("size-4 animate-spin", it.danger ? "text-rose-300" : "text-cyan-300")} />
                ) : Icon ? (
                  <Icon
                    className={cn(
                      "size-4 shrink-0 transition-colors",
                      it.danger ? "text-rose-300" : disabled ? "text-slate-500" : active ? "text-cyan-300" : "text-slate-400 group-hover:text-cyan-300",
                    )}
                  />
                ) : null}
              </span>
              <span className="min-w-0 flex-1 truncate">{it.label}</span>
              {it.hint !== undefined && it.hint !== null && it.hint !== "" && (
                <span className={cn("max-w-[9.5rem] shrink-0 truncate text-[11px]", it.danger ? "text-rose-300/70" : "text-slate-500")}>{it.hint}</span>
              )}
              {it.kbd && <span className="kbd shrink-0 !h-5 !min-w-0 !px-1.5 text-[10px] text-slate-400">{it.kbd}</span>}
              {hasCheck && (
                <span className="flex size-4 shrink-0 items-center justify-center">
                  {it.checked ? <Check className="size-3.5 text-cyan-300" /> : null}
                </span>
              )}
              {hasSubmenu && <ChevronRight className={cn("size-3.5 shrink-0", subOpenIndex === index ? "text-cyan-300" : "text-slate-500")} />}
            </button>
          );
        })}
      </div>
      {subItems && subPlace && subItem && isItem(subItem) && (
        <MenuPanel
          key={`sub-${subOpenIndex}`}
          items={subItems}
          place={{ x: subPlace.x, y: subPlace.y, flipX: subPlace.flipX, flipY: subPlace.flipY }}
          depth={depth + 1}
          testId={subItem.submenuTestId || (subItem.testId ? `${subItem.testId}-submenu` : undefined)}
          ariaLabel={typeof subItem.label === "string" ? subItem.label : undefined}
          autoFocusFirst={subAutoFocus}
          parentItemTestId={subItem.testId}
          onRequestClose={(focusParent) => closeSubmenu(Boolean(focusParent))}
          onCloseAll={onCloseAll}
          onSubmenuOpenChange={onSubmenuOpenChange}
        />
      )}
    </>
  );
}

/* ---------------- 宿主组件（在 ConsoleShell 挂载一次） ---------------- */

function ContextMenuRoot({ state }: { state: MenuState }) {
  useInjectedStyle();
  React.useEffect(() => {
    const onPointerDown = (ev: MouseEvent) => {
      const target = ev.target as Element | null;
      if (target && target.closest && target.closest(`[${MENU_ATTR}="true"]`)) return;
      closeContextMenu();
    };
    const onWheel = (ev: WheelEvent) => {
      const target = ev.target as Element | null;
      if (target && target.closest && target.closest(`[${MENU_ATTR}="true"]`)) return;
      closeContextMenu();
    };
    const onScroll = (ev: Event) => {
      const target = ev.target as Element | null;
      if (target && target.closest && target.closest(`[${MENU_ATTR}="true"]`)) return;
      closeContextMenu();
    };
    const onBlur = () => closeContextMenu();
    const onResize = () => closeContextMenu();
    document.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("mousedown", onPointerDown, true);
    document.addEventListener("wheel", onWheel, true);
    document.addEventListener("scroll", onScroll, true);
    window.addEventListener("blur", onBlur);
    window.addEventListener("resize", onResize);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      document.removeEventListener("mousedown", onPointerDown, true);
      document.removeEventListener("wheel", onWheel, true);
      document.removeEventListener("scroll", onScroll, true);
      window.removeEventListener("blur", onBlur);
      window.removeEventListener("resize", onResize);
    };
  }, []);

  // 打开期间监听 Esc（捕获阶段，避免被 xterm / 其他组件抢先处理）
  React.useEffect(() => {
    const onKey = (ev: KeyboardEvent) => {
      if (ev.key !== "Escape") return;
      // 子菜单/面板自身已处理时阻止冒泡，这里只做兜底（焦点在菜单外的情况）
      const target = ev.target as Element | null;
      if (target && target.closest && target.closest(`[${MENU_ATTR}="true"]`)) return;
      ev.preventDefault();
      ev.stopPropagation();
      closeContextMenu();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, []);

  if (typeof document === "undefined") return null;
  return createPortal(
    <MenuPanel
      key={state.id}
      items={state.items}
      place={{ x: state.x, y: state.y }}
      depth={0}
      testId={state.testId}
      ariaLabel={state.ariaLabel || "右键菜单"}
      className={state.className}
      width={state.width}
      autoFocusFirst
      onRequestClose={(focusParent) => {
        if (focusParent) return;
        closeContextMenu();
      }}
      onCloseAll={() => closeContextMenu()}
    />,
    document.body,
  );
}

export function ContextMenuHost() {
  const state = React.useSyncExternalStore(subscribe, getSnapshot, () => null);
  if (!state) return null;
  return <ContextMenuRoot state={state} />;
}

/**
 * 计算在元素附近弹出菜单的坐标（用于工具栏按钮 / 下拉触发）
 */
export function anchorBelow(el: Element | null, fallback?: { x: number; y: number }): { x: number; y: number } {
  if (!el) return fallback || { x: 16, y: 16 };
  const rect = el.getBoundingClientRect();
  return { x: Math.round(rect.left), y: Math.round(rect.bottom + 4) };
}
