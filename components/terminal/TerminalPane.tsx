"use client";

import * as React from "react";
import { Terminal as XTerm } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { SearchAddon } from "@xterm/addon-search";
import { WebLinksAddon } from "@xterm/addon-web-links";
import { WebglAddon } from "@xterm/addon-webgl";
import {
  Activity,
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  ChevronDown,
  ChevronUp,
  ClipboardPaste,
  Copy,
  Eraser,
  HeartPulse,
  Loader2,
  Maximize2,
  Minimize2,
  MoreHorizontal,
  Palette,
  PanelTop,
  PanelTopClose,
  PanelTopOpen,
  PanelsTopLeft,
  Plug,
  PlugZap,
  Radio,
  RefreshCw,
  Search,
  Shrink,
  Square,
  X,
} from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { cn, copyToClipboard, formatDuration } from "@/lib/utils";
import { anchorBelow } from "@/components/common/ContextMenu";
import {
  countTerminalBufferLines,
  extractTerminalBufferText,
  openTerminalContextMenu,
  openTmuxToolbarMenu,
  useTerminalMenuActions,
} from "@/components/context/TerminalContextMenu";
import { useTmuxStatus } from "@/components/context/TmuxQuickActions";
import type { Snippet } from "@/lib/types";
import {
  SHORTCUT_FOCUS_MODE,
  setFocusMode,
  setHeaderMode,
  toggleStatusBarCollapsed,
  useTerminalLayout,
} from "./TerminalChrome";
import type { ConnectionState, HostLite, SessionClient, SessionClientEvents } from "./sessionClient";
import { emitTerminalInput } from "./terminalBroadcast";
import {
  FONT_SIZE_MAX,
  FONT_SIZE_MIN,
  applyAppearanceToTerminal,
  getTerminalAppearance,
  hexToRgba,
  isLightColor,
  openTerminalSettings,
  resolveFontFamily,
  resolveTerminalTheme,
  updateTerminalAppearance,
  useTerminalAppearance,
  zoomTerminalFont,
  TERMINAL_THEME_PRESETS,
  type TerminalThemeId,
} from "./TerminalAppearance";

export interface TerminalPaneProps {
  client: SessionClient;
  host: HostLite;
  /** 是否为当前激活的标签 */
  active: boolean;
  /** 终端工作区当前是否处于可见状态（切换到其它视图时工作区仅 CSS 隐藏，终端实例保持常驻） */
  visible?: boolean;
  /** 是否处于专注模式（隐藏头部栏/底部状态栏，仅保留终端与悬浮退出按钮） */
  focusMode?: boolean;
  onActivate: () => void;
  onClose: () => void;
  onDuplicate?: () => void;
  /** 广播输入是否开启（开启时本标签的输入会同时发送到其他已连接标签） */
  broadcast?: boolean;
}


const STATE_META: Record<ConnectionState, { label: string; dot: string; badge: "default" | "success" | "warning" | "destructive" | "secondary" }> = {
  idle: { label: "待机", dot: "status-unknown", badge: "secondary" },
  connecting: { label: "连接中", dot: "status-connecting", badge: "warning" },
  connected: { label: "已连接", dot: "status-online", badge: "success" },
  disconnected: { label: "已断开", dot: "status-offline", badge: "secondary" },
  error: { label: "连接失败", dot: "status-offline", badge: "destructive" },
};

/** 将 ANSI 转义序列粗略剥离，便于在无障碍缓冲区中阅读纯文本 */
function stripAnsi(input: string): string {
  return input.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "").replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "");
}

const LIVE_BUFFER_LIMIT = 8192;

export function TerminalPane({ client, host, active, visible = true, focusMode = false, onActivate, onClose, onDuplicate, broadcast = false }: TerminalPaneProps) {
  const containerRef = React.useRef<HTMLDivElement | null>(null);
  const { appearance } = useTerminalAppearance();
  const { layout } = useTerminalLayout();
  const activeTheme = React.useMemo(() => resolveTerminalTheme(appearance), [appearance]);
  const themeIsLight = React.useMemo(() => isLightColor(activeTheme.background), [activeTheme.background]);
  const liveBufferRef = React.useRef<HTMLPreElement | null>(null);
  const liveTextRef = React.useRef<string>("");
  const termRef = React.useRef<XTerm | null>(null);
  const fitRef = React.useRef<FitAddon | null>(null);
  const searchRef = React.useRef<SearchAddon | null>(null);
  const searchInputRef = React.useRef<HTMLInputElement | null>(null);
  const activeRef = React.useRef(active);
  const broadcastRef = React.useRef(broadcast);
  React.useEffect(() => {
    broadcastRef.current = broadcast;
  }, [broadcast]);
  // 统一输入发送：本地写入 + 广播模式下转发给其他已连接标签（由 TerminalWorkspace 注册的 dispatcher 执行）
  const sendInput = React.useCallback(
    (data: string) => {
      if (!data) return;
      client.sendInput(data);
      if (broadcastRef.current) emitTerminalInput(client.tabId, data);
    },
    [client],
  );
  /** 发送一行命令（或粘贴文本）；广播开启时同样转发其他已连接标签 */
  const sendCommand = React.useCallback(
    (command: string, appendEnter = true) => {
      if (!appendEnter) {
        sendInput(command);
        return;
      }
      const clean = command.replace(/\r?\n$/, "");
      const payload = `${clean}\r`;
      client.sendInput(payload);
      if (broadcastRef.current) emitTerminalInput(client.tabId, payload);
    },
    [client, sendInput],
  );
  const shownRef = React.useRef(active && visible);
  React.useEffect(() => {
    activeRef.current = active;
  }, [active]);
  React.useEffect(() => {
    shownRef.current = active && visible;
  }, [active, visible]);
  const searchOpenRef = React.useRef(false);
  const copyTipTimerRef = React.useRef<ReturnType<typeof setTimeout> | null>(null);
  const collapsedToolbarRef = React.useRef<HTMLDivElement | null>(null);
  const menuActions = useTerminalMenuActions();
  const menuActionsRef = React.useRef(menuActions);
  React.useEffect(() => {
    menuActionsRef.current = menuActions;
  }, [menuActions]);

  const [state, setState] = React.useState<ConnectionState>(client.state);
  const [error, setError] = React.useState<string | null>(client.lastError);
  const [message, setMessage] = React.useState<string | null>(client.lastMessage);
  const [latency, setLatency] = React.useState<number | null>(client.latencyMs);
  const [connectedAt, setConnectedAt] = React.useState<number | null>(client.connectedAt);
  const [elapsed, setElapsed] = React.useState(0);
  const [dims, setDims] = React.useState({ cols: client.cols, rows: client.rows });
  const [searchOpen, setSearchOpen] = React.useState(false);
  const [searchTerm, setSearchTerm] = React.useState("");
  const [searchResults, setSearchResults] = React.useState<{ resultIndex: number; resultCount: number } | null>(null);
  const [renderer, setRenderer] = React.useState<"webgl" | "canvas">("canvas");
  const [selectionText, setSelectionText] = React.useState("");
  const [copyTip, setCopyTip] = React.useState<string | null>(null);
  const [heartbeat, setHeartbeat] = React.useState<{ intervalMs: number; sshMs: number; wsMs: number; lastAt: number; count: number } | null>(null);

  const stateMeta = STATE_META[state];

  /* ---------------- 辅助函数 ---------------- */
  const showCopyTip = React.useCallback((text: string) => {
    setCopyTip(text);
    if (copyTipTimerRef.current) clearTimeout(copyTipTimerRef.current);
    copyTipTimerRef.current = setTimeout(() => setCopyTip(null), 2400);
  }, []);

  const appendLiveText = React.useCallback((data: string) => {
    const clean = stripAnsi(data).replace(/\r\n/g, "\n").replace(/\r/g, "\n");
    let next = liveTextRef.current + clean;
    if (next.length > LIVE_BUFFER_LIMIT) next = next.slice(next.length - LIVE_BUFFER_LIMIT);
    liveTextRef.current = next;
    if (liveBufferRef.current) liveBufferRef.current.textContent = next;
  }, []);

  const openSearch = React.useCallback(() => {
    setSearchOpen(true);
    window.setTimeout(() => {
      searchInputRef.current?.focus();
      searchInputRef.current?.select();
    }, 30);
  }, []);

  const closeSearch = React.useCallback(() => {
    setSearchOpen(false);
    setSearchTerm("");
    setSearchResults(null);
    searchRef.current?.clearDecorations();
    termRef.current?.focus();
  }, []);

  const SEARCH_DECORATIONS = React.useMemo(
    () => ({
      matchBackground: "#0e4f63",
      matchBorder: "#22d3ee",
      matchOverviewRuler: "#22d3ee",
      activeMatchBackground: "#a16207",
      activeMatchBorder: "#fde047",
      activeMatchColorOverviewRuler: "#fde047",
    }),
    [],
  );

  /** 直接遍历终端缓冲区统计匹配数量，作为 addon-search 结果事件的可靠兜底 */
  const countMatchesInBuffer = React.useCallback((needle: string): number => {
    const term = termRef.current;
    if (!term || !needle) return 0;
    const buf = term.buffer.active;
    const limit = buf.baseY + term.rows;
    const lowered = needle.toLowerCase();
    let count = 0;
    for (let i = 0; i < limit; i++) {
      const line = buf.getLine(i);
      if (!line || line.isWrapped) continue;
      let text = "";
      let j = i;
      for (;;) {
        const l = buf.getLine(j);
        if (!l) break;
        text += l.translateToString(true);
        const next = buf.getLine(j + 1);
        if (next && next.isWrapped) j++;
        else break;
      }
      const hay = text.toLowerCase();
      let from = 0;
      for (;;) {
        const idx = hay.indexOf(lowered, from);
        if (idx < 0) break;
        count++;
        from = idx + Math.max(1, lowered.length);
        if (count > 999) return count;
      }
    }
    return count;
  }, []);

  const runSearch = React.useCallback(
    (term: string, direction: "next" | "prev" = "next") => {
      const search = searchRef.current;
      if (!search) return;
      if (!term) {
        search.clearDecorations();
        setSearchResults(null);
        return;
      }
      const options = { caseSensitive: false, wholeWord: false, regex: false, decorations: SEARCH_DECORATIONS };
      const found = direction === "next" ? search.findNext(term, options) : search.findPrevious(term, options);
      const direct = (search as unknown as { searchResults?: unknown[] }).searchResults;
      if (found) {
        // 优先使用插件统计的匹配列表；若插件未提供（或计数为 0），使用缓冲区扫描结果兜底
        const total = Array.isArray(direct) && direct.length > 0 ? direct.length : countMatchesInBuffer(term);
        setSearchResults((prev) => {
          if (prev && prev.resultCount === total && prev.resultIndex >= 0) return prev;
          if (total > 0) {
            const nextIdx = prev && prev.resultCount === total && prev.resultIndex >= 0 ? (direction === "next" ? (prev.resultIndex + 1) % total : (prev.resultIndex - 1 + total) % total) : 0;
            return { resultIndex: nextIdx, resultCount: total };
          }
          return { resultIndex: 0, resultCount: 1 };
        });
      } else {
        setSearchResults({ resultIndex: -1, resultCount: 0 });
      }
    },
    [SEARCH_DECORATIONS, countMatchesInBuffer],
  );

  const fitAndSync = React.useCallback(() => {
    const term = termRef.current;
    const fit = fitRef.current;
    if (!term || !fit) return;
    const el = containerRef.current;
    if (!el || el.clientWidth < 20 || el.clientHeight < 20) return;
    try {
      fit.fit();
      const cols = term.cols;
      const rows = term.rows;
      setDims((d) => (d.cols === cols && d.rows === rows ? d : { cols, rows }));
      client.resize(cols, rows);
    } catch {
      /* ignore */
    }
  }, [client]);

  const handleReconnect = React.useCallback(() => {
    termRef.current?.reset();
    liveTextRef.current = "";
    if (liveBufferRef.current) liveBufferRef.current.textContent = "";
    client.reconnect();
    toast.info("正在重新连接…");
  }, [client]);

  /* ---------------- 同步 ref（在 effect 中更新，避免渲染期写 ref） ---------------- */
  React.useEffect(() => {
    searchOpenRef.current = searchOpen;
  }, [searchOpen]);

  /* ---------------- 绑定 SessionClient 事件 ---------------- */
  React.useEffect(() => {
    const handlers: SessionClientEvents = {
      onState: (s: ConnectionState, msg?: string, err?: string) => {
        setState(s);
        setMessage(msg ?? null);
        if (err) setError(err);
        if (s === "connected") setError(null);
      },
      onReady: () => {
        setConnectedAt(Date.now());
        setError(null);
        setMessage(null);
        setDims({ cols: client.cols, rows: client.rows });
        const hb = client.heartbeat;
        if (hb) {
          setHeartbeat({ intervalMs: hb.shellIntervalMs, sshMs: hb.sshKeepaliveMs, wsMs: hb.wsPingMs, lastAt: Date.now(), count: 0 });
        }
      },
      onHeartbeat: (info, lastAt, count) => {
        if (!info) return;
        setHeartbeat({ intervalMs: info.shellIntervalMs, sshMs: info.sshKeepaliveMs, wsMs: info.wsPingMs, lastAt, count });
      },
      onData: (data: string) => {
        appendLiveText(data);
        termRef.current?.write(data);
      },
      onExit: (info: { reason?: string }) => {
        const term = termRef.current;
        if (term && info?.reason) {
          term.write(`\r\n\x1b[38;5;244m── ${info.reason} ──\x1b[0m\r\n`);
        }
      },
      onLatency: (ms: number) => setLatency(ms),
    };
    client.setHandlers(handlers);
    return () => {
      client.setHandlers({
        onState: () => {},
        onData: () => {},
        onReady: () => {},
        onExit: () => {},
        onLatency: () => {},
      });
    };
  }, [client, appendLiveText]);

  /* ---------------- 初始化 xterm（仅挂载一次） ---------------- */
  React.useEffect(() => {
    const el = containerRef.current;
    if (!el) return;

    const initAppearance = getTerminalAppearance();
    const term = new XTerm({
      // xterm 6 的 registerDecoration（addon-search 的匹配高亮装饰）属于 proposed API，必须显式开启
      allowProposedApi: true,
      cursorBlink: initAppearance.cursorBlink,
      cursorStyle: initAppearance.cursorStyle,
      cursorInactiveStyle: "outline",
      fontFamily: resolveFontFamily(initAppearance),
      fontSize: initAppearance.fontSize,
      fontWeight: initAppearance.fontWeight,
      lineHeight: initAppearance.lineHeight,
      letterSpacing: initAppearance.letterSpacing,
      scrollback: initAppearance.scrollback,
      allowTransparency: false,
      theme: resolveTerminalTheme(initAppearance),
      macOptionIsMeta: true,
      rightClickSelectsWord: false,
      smoothScrollDuration: 80,
      drawBoldTextInBrightColors: true,
      minimumContrastRatio: 1,
      rescaleOverlappingGlyphs: true,
    });
    const fit = new FitAddon();
    const search = new SearchAddon();
    const links = new WebLinksAddon((_event, uri) => {
      window.open(uri, "_blank", "noopener,noreferrer");
    });
    term.loadAddon(fit);
    term.loadAddon(search);
    term.loadAddon(links);
    term.open(el);

    // 优先启用 WebGL 渲染（更清晰、更省 CPU）；失败或上下文丢失时自动回退到默认 canvas 渲染
    let webglAddon: WebglAddon | null = null;
    const tryEnableWebgl = () => {
      if (webglAddon || typeof window === "undefined" || /[?&]renderer=canvas/.test(window.location.search)) return;
      try {
        const addon = new WebglAddon();
        addon.onContextLoss(() => {
          try {
            addon.dispose();
          } catch {
            /* ignore */
          }
          webglAddon = null;
          setRenderer("canvas");
        });
        term.loadAddon(addon);
        webglAddon = addon;
        setRenderer("webgl");
      } catch {
        webglAddon = null;
        setRenderer("canvas");
      }
    };
    // 延迟到下一帧再启用并同步渲染器状态（避免在 effect 内同步 setState）
    const webglTimer = window.setTimeout(() => {
      tryEnableWebgl();
      if (el.clientWidth > 20 && el.clientHeight > 20) {
        try {
          fit.fit();
          setDims({ cols: term.cols, rows: term.rows });
          client.resize(term.cols, term.rows);
        } catch {
          /* ignore */
        }
      }
    }, 0);

    termRef.current = term;
    fitRef.current = fit;
    searchRef.current = search;


    const dataDisposable = term.onData((data) => {
      sendInput(data);
    });

    const selDisposable = term.onSelectionChange(() => {
      const sel = term.hasSelection() ? term.getSelection() : "";
      setSelectionText(sel);
      if (sel) term.focus();
    });

    const searchDisposable = search.onDidChangeResults((e) => {
      // 插件在 decorations 模式下会给出完整的匹配总数；resultCount 为 0（无 decorations）时保留 runSearch 的兜底计数
      if (e && e.resultCount > 0) {
        setSearchResults((prev) => ({ resultIndex: e.resultIndex >= 0 ? e.resultIndex : prev?.resultIndex ?? 0, resultCount: e.resultCount }));
      }
    });

    // 键盘快捷键
    term.attachCustomKeyEventHandler((ev: KeyboardEvent) => {
      if (ev.type !== "keydown") return true;
      const ctrlShift = (ev.ctrlKey || ev.metaKey) && ev.shiftKey;
      if (ctrlShift && (ev.key === "F" || ev.key === "f")) {
        ev.preventDefault();
        openSearch();
        return false;
      }
      if (ctrlShift && (ev.key === "C" || ev.key === "c")) {
        if (term.hasSelection()) {
          ev.preventDefault();
          const sel = term.getSelection();
          void copyToClipboard(sel).then((ok) => {
            showCopyTip(ok ? `已复制 ${sel.length} 个字符到剪贴板` : "复制失败，请手动复制");
            term.clearSelection();
          });
          return false;
        }
        return true;
      }
      if (ctrlShift && (ev.key === "V" || ev.key === "v")) {
        ev.preventDefault();
        void navigator.clipboard
          ?.readText()
          .then((text) => {
            if (text) {
              sendInput(text);
              showCopyTip(`已粘贴 ${text.length} 个字符`);
            }
          })
          .catch(() => {
            toast.error("无法读取剪贴板，请使用 Ctrl+V 或右键粘贴");
          });
        return false;
      }
      if (ctrlShift && (ev.key === "K" || ev.key === "k")) {
        ev.preventDefault();
        term.clear();
        showCopyTip("屏幕已清空");
        return false;
      }
      return true;
    });

    // 右键菜单由外层容器的 React onContextMenu 统一接管（阻止浏览器原生菜单并弹出自定义菜单）

    // 只读调试句柄（供端到端自动化读取终端缓冲区文本）
    (el as HTMLElement & { __nebulaTerm?: XTerm }).__nebulaTerm = term;

    const onSendCommand = (ev: Event) => {
      const detail = (ev as CustomEvent).detail;
      const command = typeof detail === "string" ? detail : detail && typeof detail === "object" ? (detail as { command?: string }).command : "";
      if (!command) return;
      const opts = detail && typeof detail === "object" ? (detail as { appendEnter?: boolean; mode?: string }) : {};
      const appendEnter = opts.appendEnter !== false && opts.mode !== "insert";
      if (activeRef.current) sendCommand(command, appendEnter);
    };
    const onCopyRequest = () => {
      if (term.hasSelection()) {
        const sel = term.getSelection();
        void copyToClipboard(sel).then((ok) => showCopyTip(ok ? `已复制 ${sel.length} 个字符到剪贴板` : "复制失败"));
      } else {
        showCopyTip("请先选中要复制的文本");
      }
    };
    const onFindRequest = () => openSearch();
    window.addEventListener("nebula:send-command", onSendCommand);
    window.addEventListener("nebula:term-copy", onCopyRequest);
    window.addEventListener("nebula:term-find", onFindRequest);

    // 回放连接建立前收到的输出
    client.attach();

    return () => {
      window.clearTimeout(webglTimer);
      window.removeEventListener("nebula:send-command", onSendCommand);
      window.removeEventListener("nebula:term-copy", onCopyRequest);
      window.removeEventListener("nebula:term-find", onFindRequest);
      client.detach();
      dataDisposable.dispose();
      selDisposable.dispose();
      searchDisposable.dispose();
      delete (el as HTMLElement & { __nebulaTerm?: XTerm }).__nebulaTerm;
      try {
        webglAddon?.dispose();
      } catch {
        /* ignore */
      }
      webglAddon = null;
      term.dispose();
      termRef.current = null;
      fitRef.current = null;
      searchRef.current = null;
    };
  }, [client, openSearch, showCopyTip, sendInput, sendCommand]);

  /* ---------------- 外观设置实时生效（所有已打开标签，无需重连） ---------------- */
  React.useEffect(() => {
    const term = termRef.current;
    if (!term) return;
    applyAppearanceToTerminal(term, appearance);
    // 字体/字号/行高/字间距变化会改变字符网格尺寸：重新 fit 并向远端发送 resize
    const t1 = window.setTimeout(() => {
      if (shownRef.current) {
        fitAndSync();
        try {
          term.refresh(0, Math.max(0, term.rows - 1));
        } catch {
          /* ignore */
        }
      }
    }, 30);
    return () => window.clearTimeout(t1);
  }, [appearance, fitAndSync]);

  /* ---------------- 字号缩放快捷键：Ctrl+= / Ctrl+- / Ctrl+0（兼容 Cmd 与数字键盘） ---------------- */
  React.useEffect(() => {
    if (!active || !visible) return;
    const onKeyDown = (ev: KeyboardEvent) => {
      if (!(ev.ctrlKey || ev.metaKey) || ev.altKey || ev.shiftKey) return;
      const target = ev.target as HTMLElement | null;
      const tag = target?.tagName;
      const isXtermTextarea = target?.classList?.contains("xterm-helper-textarea");
      if (!isXtermTextarea && (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || target?.isContentEditable)) return;
      if (target?.closest?.('[data-testid="terminal-settings-panel"]')) return;
      let action: "in" | "out" | "reset" | null = null;
      if (ev.key === "=" || ev.key === "+" || ev.code === "NumpadAdd") action = "in";
      else if (ev.key === "-" || ev.key === "_" || ev.code === "NumpadSubtract") action = "out";
      else if (ev.key === "0" || ev.code === "Numpad0") action = "reset";
      if (!action) return;
      ev.preventDefault();
      ev.stopPropagation();
      const before = getTerminalAppearance().fontSize;
      if (action === "reset") {
        zoomTerminalFont(0);
        showCopyTip(`字号已重置为 ${getTerminalAppearance().fontSize}px`);
      } else {
        zoomTerminalFont(action === "in" ? 1 : -1);
        const after = getTerminalAppearance().fontSize;
        if (after === before && (after === FONT_SIZE_MIN || after === FONT_SIZE_MAX)) {
          showCopyTip(`字号已达${after === FONT_SIZE_MAX ? "上限" : "下限"} ${after}px`);
        } else {
          showCopyTip(`字号 ${after}px（Ctrl+= / Ctrl+- / Ctrl+0）`);
        }
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [active, visible, showCopyTip]);

  /* ---------------- 尺寸监听 ---------------- */
  React.useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    let raf = 0;
    const schedule = () => {
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(() => {
        if (shownRef.current) {
          fitAndSync();
          termRef.current?.refresh(0, (termRef.current?.rows ?? 1) - 1);
        }
      });
    };
    const ro = new ResizeObserver(schedule);
    ro.observe(el);
    const onWinResize = () => {
      if (shownRef.current) schedule();
    };
    window.addEventListener("resize", onWinResize);
    return () => {
      cancelAnimationFrame(raf);
      ro.disconnect();
      window.removeEventListener("resize", onWinResize);
    };
  }, [fitAndSync]);

  // 标签激活或工作区重新可见时：重新 fit + 刷新 + 聚焦（切换视图时 xterm 实例保持常驻，历史不丢失）
  React.useEffect(() => {
    if (!active || !visible) return;
    // 先同步 activeRef，确保随后的 ResizeObserver 回调能看到最新可见状态
    activeRef.current = true;
    shownRef.current = true;
    const t1 = window.setTimeout(() => {
      fitAndSync();
      const term = termRef.current;
      if (term) {
        term.refresh(0, term.rows - 1);
        if (!searchOpenRef.current) term.focus();
      }
      if (searchOpenRef.current) searchInputRef.current?.focus();
    }, 40);
    const t2 = window.setTimeout(() => fitAndSync(), 220);
    return () => {
      window.clearTimeout(t1);
      window.clearTimeout(t2);
    };
  }, [active, visible, fitAndSync]);

  /* ---------------- 折叠 / 专注模式切换后重新 fit（过渡中 + 过渡结束） ---------------- */
  React.useEffect(() => {
    const timers = [0, 120, 240, 320].map((ms) =>
      window.setTimeout(() => {
        if (shownRef.current) {
          fitAndSync();
          const term = termRef.current;
          if (term) term.refresh(0, Math.max(0, term.rows - 1));
        }
      }, ms),
    );
    return () => timers.forEach((t) => window.clearTimeout(t));
  }, [layout.tabBarCollapsed, layout.headerMode, layout.statusBarCollapsed, layout.sidebarCollapsed, focusMode, fitAndSync]);

  /* ---------------- 计时器 ---------------- */
  React.useEffect(() => {
    if (state !== "connected" || !connectedAt) return;
    const tick = () => setElapsed(Math.floor((Date.now() - connectedAt) / 1000));
    tick();
    const id = setInterval(tick, 1000);
    return () => clearInterval(id);
  }, [state, connectedAt]);

  /* ---------------- 搜索 ---------------- */
  React.useEffect(() => {
    if (!searchOpen) return;
    const id = window.setTimeout(() => runSearch(searchTerm, "next"), 80);
    return () => window.clearTimeout(id);
  }, [searchTerm, searchOpen, runSearch]);

  const copySelectionText = React.useCallback(
    async (sel: string) => {
      if (!sel) return;
      const ok = await copyToClipboard(sel);
      showCopyTip(ok ? `已复制 ${sel.length} 个字符到剪贴板` : "复制失败，请手动复制");
      if (ok) {
        termRef.current?.clearSelection();
        toast.success("已复制选中内容到剪贴板", { description: `${sel.length} 个字符` });
      } else {
        toast.error("复制失败，请手动复制");
      }
    },
    [showCopyTip],
  );

  const handleCopy = React.useCallback(async () => {
    const term = termRef.current;
    if (!term) return;
    if (term.hasSelection()) {
      await copySelectionText(term.getSelection());
    } else {
      showCopyTip("请先在终端中拖选要复制的文本（或按 Ctrl+Shift+C）");
      toast.info("尚未选中任何文本", { description: "拖动鼠标选中终端文本后，按 Ctrl+Shift+C、右键或点击复制按钮。" });
    }
  }, [copySelectionText, showCopyTip]);

  const handleCopyBuffer = React.useCallback(async () => {
    const term = termRef.current;
    const text = extractTerminalBufferText(term, "all");
    if (!text) {
      toast.info("终端暂无输出可复制");
      return;
    }
    const ok = await copyToClipboard(text);
    if (ok) {
      const lines = text.split("\n").length;
      showCopyTip(`已复制全部输出（${text.length} 字符）`);
      toast.success("已复制终端输出", { description: `${lines} 行 · ${text.length} 个字符` });
    } else {
      toast.error("复制失败，请手动复制");
    }
  }, [showCopyTip]);

  const handleScrollToBottom = React.useCallback(() => {
    const term = termRef.current;
    if (!term) return;
    term.scrollToBottom();
    term.focus();
    showCopyTip("已滚动到底部");
  }, [showCopyTip]);

  const handleSelectTheme = React.useCallback((theme: TerminalThemeId) => {
    updateTerminalAppearance({ theme });
    const preset = TERMINAL_THEME_PRESETS.find((p) => p.id === theme);
    toast.success("已切换终端主题", { description: preset?.name || theme });
  }, []);

  const handleSendSnippet = React.useCallback(
    (snippet: Snippet) => {
      if (client.state !== "connected") {
        toast.warning("会话未连接，无法发送快捷命令");
        return;
      }
      sendCommand(snippet.command, snippet.appendEnter !== false);
      termRef.current?.focus();
      toast.success(`已发送快捷命令「${snippet.name}」`, { description: snippet.command });
    },
    [client, sendCommand],
  );

  const tmuxStatus = useTmuxStatus(host.id, state === "connected");
  const tmuxInstalled = Boolean(tmuxStatus?.installed);

  const openToolbarTmuxMenu = React.useCallback(
    (anchor: { x: number; y: number }, target?: HTMLElement | null) => {
      openTmuxToolbarMenu({
        x: anchor.x,
        y: anchor.y,
        target: target ?? null,
        host: { id: host.id, name: host.name },
        state: client.state,
        actions: menuActionsRef.current ?? null,
        onSendCommand: (command, appendEnter) => {
          sendCommand(command, appendEnter);
          termRef.current?.focus();
        },
      });
    },
    [client, host.id, host.name, sendCommand],
  );

  const handleTmuxButtonClick = React.useCallback(
    (ev: React.MouseEvent<HTMLElement>) => {
      ev.preventDefault();
      ev.stopPropagation();
      const el = ev.currentTarget as HTMLElement;
      openToolbarTmuxMenu(anchorBelow(el, { x: ev.clientX, y: ev.clientY }), el);
    },
    [openToolbarTmuxMenu],
  );

  const handlePaste = React.useCallback(async () => {
    if (state !== "connected") {
      toast.warning("会话未连接，无法粘贴");
      return;
    }
    try {
      const text = await navigator.clipboard.readText();
      if (!text) {
        toast.info("剪贴板为空");
        return;
      }
      sendInput(text);
      showCopyTip(`已粘贴 ${text.length} 个字符`);
      termRef.current?.focus();
      if (broadcastRef.current) toast.success("已广播粘贴内容到其他已连接会话", { id: "term-broadcast-paste" });
    } catch {
      toast.error("浏览器未授权读取剪贴板，请使用 Ctrl+V 或右键菜单粘贴");
    }
  }, [sendInput, state, showCopyTip]);

  const handleClear = React.useCallback(() => {
    termRef.current?.clear();
    termRef.current?.focus();
    showCopyTip("屏幕已清空");
  }, [showCopyTip]);

  const handleDisconnect = React.useCallback(() => {
    client.disconnect();
    toast.info("已断开终端连接");
  }, [client]);

  const handleTerminalContextMenu = React.useCallback(
    (ev: React.MouseEvent<HTMLElement>) => {
      const targetEl = ev.target as HTMLElement | null;
      // xterm 内部隐藏 textarea 上的右键同样走自定义菜单；仅对搜索框等界面输入控件保留原生菜单
      const inXterm = Boolean(targetEl && targetEl.closest && targetEl.closest(".xterm"));
      if (!inXterm && targetEl && targetEl.closest && targetEl.closest("input, textarea, [data-ctx-native='true']")) return;
      ev.preventDefault();
      ev.stopPropagation();
      const term = termRef.current;
      const selection = term && term.hasSelection() ? term.getSelection() : "";
      openTerminalContextMenu({
        x: ev.clientX,
        y: ev.clientY,
        target: (ev.currentTarget as HTMLElement) || null,
        host: { id: host.id, name: host.name },
        tabId: client.tabId,
        state: client.state,
        selection,
        appearanceTheme: appearance.theme,
        bufferLines: countTerminalBufferLines(term),
        actions: menuActionsRef.current ?? null,
        onCopySelection: (sel) => void copySelectionText(sel),
        onCopyBuffer: () => void handleCopyBuffer(),
        onPaste: () => void handlePaste(),
        onSearch: openSearch,
        onClear: handleClear,
        onReconnect: handleReconnect,
        onDisconnect: handleDisconnect,
        onScrollToBottom: handleScrollToBottom,
        onOpenAppearance: openTerminalSettings,
        onSelectTheme: handleSelectTheme,
        onSendCommand: (command, appendEnter) => {
          sendCommand(command, appendEnter);
          termRef.current?.focus();
        },
        onSendSnippet: handleSendSnippet,
        onDuplicate,
        onClose,
      });
    },
    [
      client,
      sendCommand,
      host.id,
      host.name,
      appearance.theme,
      copySelectionText,
      handleCopyBuffer,
      handlePaste,
      openSearch,
      handleClear,
      handleReconnect,
      handleDisconnect,
      handleScrollToBottom,
      handleSelectTheme,
      handleSendSnippet,
      onDuplicate,
      onClose,
    ],
  );


  const liveDot =
    state === "connected" ? "status-online" : state === "connecting" ? "status-connecting" : state === "error" || state === "disconnected" ? "status-offline" : "status-unknown";

  /* ---------------- 折叠 / 紧凑 / 专注模式派生状态 ---------------- */
  const headerMode = focusMode ? "hidden" : layout.headerMode;
  const headerCollapsed = headerMode === "hidden";
  const headerCompact = headerMode === "compact";
  const statusCollapsed = layout.statusBarCollapsed || focusMode;
  const isActiveTab = active && visible;
  const heartbeatTitle = heartbeat
    ? `心跳保活已启用：SSH 传输层每 ${Math.round(heartbeat.sshMs / 1000)}s 发送 keepalive；空闲时每 ${Math.round(heartbeat.intervalMs / 1000)}s 向远端 Shell 发送一次无感心跳（NUL）；WebSocket 每 ${Math.round(heartbeat.wsMs / 1000)}s ping。上次心跳：${new Date(heartbeat.lastAt).toLocaleTimeString("zh-CN", { hour12: false })}，累计 ${heartbeat.count} 次`
    : "心跳保活未启用";
  const searchLabelClass = headerCompact ? "sr-only" : "hidden 2xl:inline";
  const headerActionClass = headerCompact ? "h-8 w-8 px-0" : "h-8 px-2.5";

  return (
    <div
      className={cn("flex h-full min-h-0 flex-col gap-3", focusMode && "gap-0", active ? "flex" : "hidden")}
      data-testid={`terminal-pane-${client.tabId}`}
      data-active={active ? "true" : "false"}
      data-header-mode={headerMode}
      data-header-collapsed={headerCollapsed ? "true" : "false"}
      data-status-collapsed={statusCollapsed ? "true" : "false"}
      data-focus-mode={focusMode ? "true" : "false"}
      onMouseDown={() => {
        if (!active) onActivate();
      }}
    >
      {/* 会话信息条：完整 / 紧凑单行 / 折叠（只留悬浮小把手） */}
      <div
        className={cn(
          "terminal-header glass-panel relative flex shrink-0 items-center gap-x-3 gap-y-1 overflow-hidden rounded-xl transition-[max-height,opacity,padding,margin] duration-200 ease-out",
          headerCollapsed
            ? cn("max-h-0 min-h-0 border-0 p-0 opacity-0 pointer-events-none", !focusMode && "-mb-3")
            : headerCompact
              ? "max-h-12 h-10 flex-nowrap px-2.5 py-1"
              : "max-h-40 min-h-[54px] flex-wrap px-4 py-2.5",
        )}
        data-testid={`terminal-header-${client.tabId}`}
        onContextMenu={handleTerminalContextMenu}
        data-collapsed={headerCollapsed ? "true" : "false"}
        data-mode={headerMode}
        aria-hidden={headerCollapsed || undefined}
      >
        <div className="flex min-w-0 items-center gap-2.5">
          <span className={cn("status-dot", liveDot)} data-static={state === "connected" ? "false" : "true"} />
          {headerCompact ? (
            <>
              <span className="truncate text-xs font-semibold text-slate-50" data-testid="header-compact-host">{host.name}</span>
              <span className={cn(
                "inline-flex shrink-0 items-center gap-1 rounded-full border px-1.5 py-0 text-[10px] font-medium leading-4",
                stateMeta.badge === "success" && "border-emerald-400/30 bg-emerald-400/10 text-emerald-300",
                stateMeta.badge === "warning" && "border-amber-400/30 bg-amber-400/10 text-amber-300",
                stateMeta.badge === "destructive" && "border-rose-400/30 bg-rose-400/10 text-rose-300",
                stateMeta.badge === "secondary" && "border-[rgba(148,178,255,0.16)] bg-[rgba(148,178,255,0.08)] text-slate-300",
              )}>
                {state === "connecting" && <Loader2 className="size-2.5 animate-spin" />}
                {stateMeta.label}
              </span>
            </>
          ) : (
            <div className="min-w-0">
              <div className="flex items-center gap-2">
                <span className="truncate text-sm font-semibold text-slate-50">{host.name}</span>
                <span className={cn(
                  "inline-flex items-center gap-1.5 rounded-full border px-2 py-0.5 text-[11px] font-medium leading-tight",
                  stateMeta.badge === "success" && "border-emerald-400/30 bg-emerald-400/10 text-emerald-300",
                  stateMeta.badge === "warning" && "border-amber-400/30 bg-amber-400/10 text-amber-300",
                  stateMeta.badge === "destructive" && "border-rose-400/30 bg-rose-400/10 text-rose-300",
                  stateMeta.badge === "secondary" && "border-[rgba(148,178,255,0.16)] bg-[rgba(148,178,255,0.08)] text-slate-300",
                )}>
                  {state === "connecting" && <Loader2 className="size-3 animate-spin" />}
                  {stateMeta.label}
                </span>
              </div>
              <div className="mono mt-0.5 truncate text-[11px] text-slate-400">
                {host.username}@{host.host}:{host.port}
              </div>
            </div>
          )}
        </div>

        <div className={cn("h-8 w-px shrink-0 bg-[rgba(148,178,255,0.14)]", headerCompact ? "hidden xl:block" : "hidden lg:block")} />

        {headerCompact ? (
          <div className="flex min-w-0 flex-1 items-center gap-2 overflow-hidden text-[11px] text-slate-400">
            <span className="mono hidden shrink-0 truncate text-slate-500 md:inline" title={`${host.username}@${host.host}:${host.port}`}>{host.username}@{host.host}</span>
            <span className="inline-flex shrink-0 items-center gap-1" title="会话持续时间">
              <Radio className="size-3 text-cyan-300/80" />
              <span className="mono tabular-nums text-slate-200" data-testid={`session-duration-${client.tabId}`}>
                {formatDuration(elapsed)}
              </span>
            </span>
            <span className="inline-flex shrink-0 items-center gap-1" title="终端尺寸（列 × 行）">
              <Square className="size-3 text-violet-300/80" />
              <span className="mono tabular-nums text-slate-200" data-testid={`session-dims-${client.tabId}`}>
                {dims.cols} × {dims.rows}
              </span>
            </span>
            {latency !== null && (
              <span className="hidden shrink-0 items-center gap-1 sm:inline-flex" title="WebSocket 往返延迟">
                <span className={cn("size-1.5 rounded-full", latency < 80 ? "bg-emerald-400" : latency < 200 ? "bg-amber-400" : "bg-rose-400")} />
                <span className="mono tabular-nums text-slate-200">{latency} ms</span>
              </span>
            )}
          </div>
        ) : (
          <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-slate-400">
            <span className="inline-flex items-center gap-1.5" title="会话持续时间">
              <Radio className="size-3.5 text-cyan-300/80" />
              <span>时长</span>
              <span className="mono tabular-nums text-slate-200" data-testid={`session-duration-${client.tabId}`}>
                {formatDuration(elapsed)}
              </span>
            </span>
            <span className="inline-flex items-center gap-1.5" title="终端尺寸（列 × 行）">
              <Square className="size-3.5 text-violet-300/80" />
              <span>尺寸</span>
              <span className="mono tabular-nums text-slate-200" data-testid={`session-dims-${client.tabId}`}>
                {dims.cols} × {dims.rows}
              </span>
            </span>
            {latency !== null && (
              <span className="inline-flex items-center gap-1.5" title="WebSocket 往返延迟">
                <span className={cn("size-1.5 rounded-full", latency < 80 ? "bg-emerald-400" : latency < 200 ? "bg-amber-400" : "bg-rose-400")} />
                <span>延迟</span>
                <span className="mono tabular-nums text-slate-200">{latency} ms</span>
              </span>
            )}
          </div>
        )}

        <div className={cn("flex shrink-0 items-center gap-1", headerCompact ? "ml-auto" : "ml-auto")}>
          <Tooltip>
            <TooltipTrigger asChild>
              <Button variant="ghost" size="sm" onClick={openSearch} data-testid="btn-term-search" title="在终端中搜索 (Ctrl+Shift+F)" aria-label={headerCompact ? "在终端中搜索 (Ctrl+Shift+F)" : undefined} className={cn(headerActionClass, "text-slate-300")}>
                <Search className="size-3.5" />
                <span className={searchLabelClass}>搜索</span>
              </Button>
            </TooltipTrigger>
            <TooltipContent side="bottom">在终端中搜索 (Ctrl+Shift+F)</TooltipContent>
          </Tooltip>
          <Tooltip>
            <TooltipTrigger asChild>
              <Button variant="ghost" size="sm" onClick={handleCopy} data-testid="btn-term-copy" data-compact-optional="true" title="复制选中文本 (Ctrl+Shift+C / 右键)" aria-label={headerCompact ? "复制选中文本 (Ctrl+Shift+C / 右键)" : undefined} className={cn(headerActionClass, "text-slate-300")}>
                <Copy className="size-3.5" />
                <span className={searchLabelClass}>复制</span>
              </Button>
            </TooltipTrigger>
            <TooltipContent side="bottom">复制选中文本 (Ctrl+Shift+C / 右键)</TooltipContent>
          </Tooltip>
          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                variant="ghost"
                size="sm"
                onClick={handleTmuxButtonClick}
                data-testid="btn-term-tmux"
                data-tmux-installed={tmuxInstalled ? "true" : "false"}
                title={tmuxInstalled ? `tmux 快捷操作（${tmuxStatus?.version || "已安装"}）` : "tmux 快捷操作"}
                aria-label={headerCompact ? "tmux 快捷操作" : undefined}
                className={cn(headerActionClass, tmuxInstalled ? "text-emerald-300 hover:text-emerald-100" : "text-slate-300")}
              >
                <PanelsTopLeft className="size-3.5" />
                <span className={searchLabelClass}>tmux</span>
              </Button>
            </TooltipTrigger>
            <TooltipContent side="bottom">{tmuxInstalled ? `tmux 快捷操作（${tmuxStatus?.version || "已安装"}）` : "tmux 快捷操作"}</TooltipContent>
          </Tooltip>
          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                variant="ghost"
                size="sm"
                onClick={openTerminalSettings}
                data-testid="btn-term-appearance"
                title="终端外观设置"
                aria-label="终端外观设置"
                className={cn(headerActionClass, "text-slate-300")}
              >
                <Palette className="size-3.5" />
                <span className={searchLabelClass}>外观</span>
              </Button>
            </TooltipTrigger>
            <TooltipContent side="bottom">终端外观设置</TooltipContent>
          </Tooltip>
          <Tooltip>
            <TooltipTrigger asChild>
              <Button variant="ghost" size="sm" onClick={handlePaste} data-testid="btn-term-paste" data-compact-optional="true" title="粘贴剪贴板内容" aria-label={headerCompact ? "粘贴剪贴板内容" : undefined} className={cn(headerActionClass, "text-slate-300")}>
                <ClipboardPaste className="size-3.5" />
                <span className={searchLabelClass}>粘贴</span>
              </Button>
            </TooltipTrigger>
            <TooltipContent side="bottom">粘贴剪贴板内容</TooltipContent>
          </Tooltip>
          <Tooltip>
            <TooltipTrigger asChild>
              <Button variant="ghost" size="sm" onClick={handleClear} data-testid="btn-term-clear" data-compact-optional="true" title="清屏 (Ctrl+Shift+K)" aria-label={headerCompact ? "清屏 (Ctrl+Shift+K)" : undefined} className={cn(headerActionClass, "text-slate-300")}>
                <Eraser className="size-3.5" />
                <span className={searchLabelClass}>清屏</span>
              </Button>
            </TooltipTrigger>
            <TooltipContent side="bottom">清屏 (Ctrl+Shift+K)</TooltipContent>
          </Tooltip>
          <div className={cn("mx-1 h-5 w-px bg-[rgba(148,178,255,0.14)]", headerCompact && "mx-0.5")} />
          {state === "connected" || state === "connecting" ? (
            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  variant="outline"
                  size="sm"
                  onClick={handleDisconnect}
                  data-testid="btn-term-disconnect"
                  title="断开当前会话"
                  aria-label={headerCompact ? "断开当前会话" : undefined}
                  className={cn(headerCompact ? "h-8 w-8 px-0" : "h-8 px-2.5", "border-rose-400/30 text-rose-200 hover:border-rose-400/60 hover:bg-rose-500/15 hover:text-rose-100")}
                >
                  <Plug className="size-3.5" />
                  {!headerCompact && "断开"}
                </Button>
              </TooltipTrigger>
              <TooltipContent side="bottom">断开当前会话</TooltipContent>
            </Tooltip>
          ) : (
            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  variant="outline"
                  size="sm"
                  onClick={handleReconnect}
                  data-testid="btn-term-reconnect"
                  title="重新连接该主机"
                  aria-label={headerCompact ? "重新连接该主机" : undefined}
                  className={cn(headerCompact ? "h-8 w-8 px-0" : "h-8 px-2.5", "border-cyan-400/35 text-cyan-200 hover:border-cyan-300/70 hover:bg-cyan-400/15 hover:text-cyan-100")}
                >
                  <RefreshCw className="size-3.5" />
                  {!headerCompact && "重连"}
                </Button>
              </TooltipTrigger>
              <TooltipContent side="bottom">重新连接该主机</TooltipContent>
            </Tooltip>
          )}
          {onDuplicate && (
            <Tooltip>
              <TooltipTrigger asChild>
                <Button variant="ghost" size="icon-sm" onClick={onDuplicate} data-compact-optional="true" title="再开一个同主机会话标签" aria-label="再开一个会话" className="size-8 text-slate-400 hover:text-cyan-200">
                  <PlugZap className="size-3.5" />
                </Button>
              </TooltipTrigger>
              <TooltipContent side="bottom">再开一个同主机会话标签</TooltipContent>
            </Tooltip>
          )}
          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                variant="ghost"
                size="icon-sm"
                onClick={onClose}
                title="关闭标签"
                aria-label="关闭标签"
                data-testid={`btn-term-close-${client.tabId}`}
                className="size-8 text-slate-400 hover:bg-rose-500/15 hover:text-rose-200"
              >
                <X className="size-4" />
              </Button>
            </TooltipTrigger>
            <TooltipContent side="bottom">关闭标签</TooltipContent>
          </Tooltip>
          <div className="mx-0.5 h-5 w-px bg-[rgba(148,178,255,0.14)]" />
          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                variant="ghost"
                size="icon-sm"
                onClick={() => setHeaderMode(headerCompact ? "full" : "compact")}
                title={headerCompact ? "展开头部栏（完整模式）" : "切换头部栏为紧凑单行"}
                aria-label={headerCompact ? "展开头部栏（完整模式）" : "切换头部栏为紧凑单行"}
                aria-pressed={headerCompact}
                data-testid="btn-header-mode"
                className={cn("size-8 text-slate-400 hover:text-cyan-200", headerCompact && "bg-cyan-400/10 text-cyan-200")}
              >
                {headerCompact ? <PanelTopOpen className="size-4" /> : <Shrink className="size-3.5" />}
              </Button>
            </TooltipTrigger>
            <TooltipContent side="bottom">{headerCompact ? "展开头部栏（完整模式）" : "切换头部栏为紧凑单行"}</TooltipContent>
          </Tooltip>
          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                variant="ghost"
                size="icon-sm"
                onClick={() => setHeaderMode("hidden")}
                title="折叠头部栏"
                aria-label="折叠头部栏"
                data-testid="btn-toggle-header-inline"
                className="size-8 text-slate-400 hover:text-cyan-200"
              >
                <PanelTopClose className="size-4" />
              </Button>
            </TooltipTrigger>
            <TooltipContent side="bottom">折叠头部栏（仅保留终端右上角状态点与展开按钮）</TooltipContent>
          </Tooltip>
        </div>
      </div>

      {/* 终端主体：容器背景 / 描边跟随当前配色主题 */}
      <div
        className={cn(
          "terminal-shell relative min-h-0 flex-1 transition-[border-radius] duration-200",
          focusMode && "rounded-none",
        )}
        data-testid={`terminal-shell-${client.tabId}`}
        onContextMenu={handleTerminalContextMenu}
        data-terminal-theme={appearance.theme}
        style={{
          backgroundColor: activeTheme.background,
          backgroundImage: `radial-gradient(600px 200px at 0% 0%, ${hexToRgba(activeTheme.cursor, 0.08)}, transparent 70%)`,
          borderColor: focusMode ? "transparent" : hexToRgba(activeTheme.cursor, 0.32),
          boxShadow: focusMode
            ? "none"
            : `0 0 0 1px ${hexToRgba(activeTheme.cursor, 0.08)} inset, 0 0 36px -12px ${hexToRgba(activeTheme.cursor, 0.35)}, 0 24px 60px -30px rgba(0,0,0,0.9)`,
        }}
      >
        <div
          className="pointer-events-none absolute inset-x-0 top-0 z-[2] flex h-7 items-center justify-between px-3 text-[10px] uppercase tracking-[0.2em]"
          style={{ color: themeIsLight ? hexToRgba(activeTheme.foreground, 0.65) : hexToRgba(activeTheme.foreground, 0.5) }}
        >
          <span className="flex items-center gap-2">
            <span className={cn("status-dot", liveDot)} data-static="true" />
            <span className="mono">{host.username}@{host.host}</span>
          </span>
          {!headerCollapsed && <span className="mono hidden sm:inline">xterm-256color · truecolor</span>}
        </div>
        <div
          ref={containerRef}
          className="terminal-host absolute inset-x-0 bottom-0 top-7"
          data-testid={`terminal-container-${client.tabId}`}
          style={{ backgroundColor: activeTheme.background }}
          onClick={() => {
            if (!searchOpenRef.current) termRef.current?.focus();
          }}
        />
        {/* 无障碍 / 自动化：隐藏的纯文本终端缓冲区（最近 8KB） */}
        <pre
          ref={liveBufferRef}
          className="sr-only"
          data-testid="terminal-live-buffer"
          data-tab-id={client.tabId}
          aria-label={`${host.name} 终端文本输出`}
          role="log"
          aria-live="off"
        />

        {/* 头部栏折叠态：终端右上角悬浮展开把手（带连接状态点 + 操作菜单） */}
        {headerCollapsed && !focusMode && isActiveTab && (
          <div
            ref={collapsedToolbarRef}
            className="terminal-collapsed-toolbar absolute right-2.5 top-1.5 z-[6] flex items-center gap-1 rounded-full border border-[rgba(148,178,255,0.16)] bg-[#0a1122]/80 p-0.5 shadow-lg backdrop-blur-md"
            data-testid="terminal-collapsed-toolbar"
            onMouseDown={(e) => e.stopPropagation()}
          >
            <Tooltip>
              <TooltipTrigger asChild>
                <button
                  type="button"
                  onClick={() => setHeaderMode("compact")}
                  data-testid="btn-toggle-header"
                  data-expand-header="true"
                  aria-label={`展开头部栏（${stateMeta.label}）`}
                  title={`展开头部栏 · ${stateMeta.label}`}
                  className="relative flex size-7 items-center justify-center rounded-full text-slate-300 transition-colors hover:bg-cyan-400/15 hover:text-cyan-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-cyan-400/60"
                >
                  <ChevronDown className="size-4" />
                  <span
                    className={cn("absolute right-0.5 top-0.5 size-2 rounded-full ring-2 ring-[#0a1122]", liveDot)}
                    data-testid="header-collapsed-status-dot"
                    data-state={state}
                    title={stateMeta.label}
                    aria-hidden
                  />
                </button>
              </TooltipTrigger>
              <TooltipContent side="bottom" className="flex items-center gap-2">
                <span>展开头部栏（{stateMeta.label}）</span>
                {state === "connecting" && <Loader2 className="size-3 animate-spin" />}
              </TooltipContent>
            </Tooltip>
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <button
                  type="button"
                  data-testid="btn-collapsed-more"
                  aria-label="更多操作（搜索 / 清屏 / 断开 / 重连）"
                  title="更多操作"
                  className="flex size-7 items-center justify-center rounded-full text-slate-300 transition-colors hover:bg-cyan-400/15 hover:text-cyan-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-cyan-400/60"
                >
                  <MoreHorizontal className="size-4" />
                </button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="w-52">
                <DropdownMenuLabel>终端操作</DropdownMenuLabel>
                <DropdownMenuItem onSelect={openSearch} data-testid="btn-term-search-collapsed" className="gap-2">
                  <Search className="size-3.5" /> 搜索 <span className="ml-auto text-[10px] text-slate-500">Ctrl+Shift+F</span>
                </DropdownMenuItem>
                <DropdownMenuItem onSelect={() => void handleCopy()} data-testid="btn-term-copy-collapsed" className="gap-2">
                  <Copy className="size-3.5" /> 复制选中文本
                </DropdownMenuItem>
                <DropdownMenuItem onSelect={() => void handlePaste()} data-testid="btn-term-paste-collapsed" className="gap-2">
                  <ClipboardPaste className="size-3.5" /> 粘贴
                </DropdownMenuItem>
                <DropdownMenuItem onSelect={handleClear} data-testid="btn-term-clear-collapsed" className="gap-2">
                  <Eraser className="size-3.5" /> 清屏 <span className="ml-auto text-[10px] text-slate-500">Ctrl+Shift+K</span>
                </DropdownMenuItem>
                <DropdownMenuItem onSelect={openTerminalSettings} className="gap-2">
                  <Palette className="size-3.5" /> 终端外观设置
                </DropdownMenuItem>
                <DropdownMenuItem
                  onSelect={() => {
                    const rect = collapsedToolbarRef.current?.getBoundingClientRect();
                    openToolbarTmuxMenu(
                      rect ? { x: Math.round(rect.left), y: Math.round(rect.bottom + 4) } : { x: 16, y: 16 },
                      collapsedToolbarRef.current,
                    );
                  }}
                  data-testid="btn-term-tmux-collapsed"
                  className="gap-2"
                >
                  <PanelsTopLeft className="size-3.5" /> tmux 快捷操作
                </DropdownMenuItem>
                <DropdownMenuSeparator />
                <DropdownMenuItem onSelect={() => setHeaderMode("compact")} className="gap-2">
                  <PanelTopOpen className="size-3.5" /> 紧凑模式
                </DropdownMenuItem>
                <DropdownMenuItem onSelect={() => setHeaderMode("full")} className="gap-2">
                  <PanelTop className="size-3.5" /> 完整展开头部栏
                </DropdownMenuItem>
                <DropdownMenuItem onSelect={() => setFocusMode(true)} className="gap-2">
                  <Maximize2 className="size-3.5" /> 进入专注模式 <span className="ml-auto text-[10px] text-slate-500">{SHORTCUT_FOCUS_MODE}</span>
                </DropdownMenuItem>
                <DropdownMenuSeparator />
                {state === "connected" || state === "connecting" ? (
                  <DropdownMenuItem onSelect={handleDisconnect} data-testid="btn-term-disconnect-collapsed" className="gap-2 text-rose-300 focus:text-rose-200">
                    <Plug className="size-3.5" /> 断开连接
                  </DropdownMenuItem>
                ) : (
                  <DropdownMenuItem onSelect={handleReconnect} data-testid="btn-term-reconnect-collapsed" className="gap-2 text-cyan-300 focus:text-cyan-200">
                    <RefreshCw className="size-3.5" /> 重新连接
                  </DropdownMenuItem>
                )}
                {onDuplicate && (
                  <DropdownMenuItem onSelect={onDuplicate} className="gap-2">
                    <PlugZap className="size-3.5" /> 再开一个会话标签
                  </DropdownMenuItem>
                )}
                <DropdownMenuItem onSelect={onClose} className="gap-2 text-rose-300 focus:text-rose-200">
                  <X className="size-3.5" /> 关闭标签
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
        )}

        {/* 专注模式：右上角悬浮退出按钮 */}
        {focusMode && isActiveTab && (
          <Tooltip>
            <TooltipTrigger asChild>
              <button
                type="button"
                onClick={() => setFocusMode(false)}
                data-testid="btn-exit-focus-mode"
                aria-label={`退出专注模式 (${SHORTCUT_FOCUS_MODE})`}
                title={`退出专注模式 (${SHORTCUT_FOCUS_MODE})`}
                className="glass-strong absolute right-3 top-2.5 z-[7] inline-flex h-8 items-center gap-1.5 rounded-full px-3 text-[11px] font-medium text-slate-100 shadow-xl transition-colors hover:border-cyan-400/50 hover:text-cyan-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-cyan-400/60"
              >
                <Minimize2 className="size-3.5" />
                <span className="hidden sm:inline">退出专注</span>
                <span className="kbd hidden md:inline">{SHORTCUT_FOCUS_MODE}</span>
              </button>
            </TooltipTrigger>
            <TooltipContent side="bottom">退出专注模式（{SHORTCUT_FOCUS_MODE}）</TooltipContent>
          </Tooltip>
        )}

        {/* 搜索栏 */}
        {searchOpen && (
          <div
            className="glass-strong absolute right-3 top-9 z-10 flex items-center gap-1.5 rounded-xl p-1.5 pl-3 shadow-2xl animate-fade-in"
            onMouseDown={(e) => e.stopPropagation()}
          >
            <Search className="size-3.5 text-cyan-300" />
            <Input
              ref={searchInputRef}
              value={searchTerm}
              onChange={(e) => setSearchTerm(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  runSearch(searchTerm, e.shiftKey ? "prev" : "next");
                } else if (e.key === "Escape") {
                  e.preventDefault();
                  closeSearch();
                }
              }}
              placeholder="在终端中搜索…"
              data-testid="terminal-search-input"
              aria-label="在终端中搜索"
              className="h-7 w-52 border-transparent bg-transparent px-1 text-xs focus-visible:border-transparent focus-visible:bg-transparent focus-visible:ring-0"
            />
            <span className="mono min-w-[3.75rem] text-center text-[11px] text-slate-400" data-testid="terminal-search-count">
              {searchTerm
                ? searchResults && searchResults.resultCount > 0
                  ? `${Math.max(1, Math.min(searchResults.resultCount, searchResults.resultIndex + 1))}/${searchResults.resultCount}`
                  : "无结果"
                : "输入关键词"}
            </span>
            <Button variant="ghost" size="icon-sm" onClick={() => runSearch(searchTerm, "prev")} title="上一个 (Shift+Enter)" aria-label="上一个匹配" data-testid="terminal-search-prev" className="size-7">
              <ArrowUp className="size-3.5" />
            </Button>
            <Button variant="ghost" size="icon-sm" onClick={() => runSearch(searchTerm, "next")} title="下一个 (Enter)" aria-label="下一个匹配" data-testid="terminal-search-next" className="size-7">
              <ArrowDown className="size-3.5" />
            </Button>
            <Button variant="ghost" size="icon-sm" onClick={closeSearch} title="关闭搜索 (Esc)" aria-label="关闭搜索" data-testid="terminal-search-close" className="size-7">
              <X className="size-3.5" />
            </Button>
          </div>
        )}

        {/* 连接中遮罩 */}
        {state === "connecting" && (
          <div className="absolute inset-0 z-[5] flex flex-col items-center justify-center gap-3 bg-[#040812]/70 backdrop-blur-[2px]" data-testid="terminal-connecting">
            <div className="relative flex size-14 items-center justify-center">
              <span className="absolute inset-0 animate-ping rounded-full bg-cyan-400/20" />
              <span className="icon-tile size-14 rounded-2xl">
                <Loader2 className="size-6 animate-spin text-cyan-300" />
              </span>
            </div>
            <div className="text-sm font-medium text-slate-100">正在建立 SSH 安全隧道…</div>
            <div className="mono text-xs text-slate-400">{message || `${host.username}@${host.host}:${host.port}`}</div>
          </div>
        )}

        {/* 错误 / 断开遮罩 */}
        {(state === "error" || state === "disconnected") && (
          <div
            className="absolute inset-0 z-[5] flex flex-col items-center justify-center gap-3 bg-[#040812]/85 px-6 text-center backdrop-blur-[3px] animate-fade-in"
            data-testid={state === "error" ? "terminal-error" : "terminal-disconnected"}
          >
            <div className={cn("icon-tile size-14 rounded-2xl", state === "error" ? "text-rose-300" : "text-slate-300")}>
              {state === "error" ? <AlertTriangle className="size-6" /> : <Plug className="size-6" />}
            </div>
            <div className="text-base font-semibold text-slate-50">{state === "error" ? "连接失败" : "会话已断开"}</div>
            <div className="max-w-md text-sm leading-relaxed text-slate-300" data-testid="terminal-error-message">
              {state === "error" ? error || "无法连接到目标主机" : message || "当前终端会话已结束"}
            </div>
            {state === "error" && (
              <div className="mono max-w-md break-all rounded-lg border border-rose-400/20 bg-rose-500/10 px-3 py-1.5 text-xs text-rose-200">
                {host.username}@{host.host}:{host.port}
              </div>
            )}
            <div className="mt-1 flex items-center gap-2">
              <Button onClick={handleReconnect} data-testid="btn-term-reconnect-overlay" size="sm">
                <RefreshCw className="size-3.5" />
                重新连接
              </Button>
              {state === "error" && (
                <Button variant="outline" size="sm" onClick={onClose}>
                  <X className="size-3.5" />
                  关闭标签
                </Button>
              )}
            </div>
          </div>
        )}

        {/* 复制提示 */}
        {copyTip && (
          <div
            className="glass-strong absolute bottom-4 left-1/2 z-10 max-w-[90%] -translate-x-1/2 rounded-full px-4 py-1.5 text-center text-xs text-cyan-100 shadow-[0_0_24px_-6px_rgba(34,211,238,0.6)] animate-fade-up"
            data-testid="terminal-copy-tip"
          >
            {copyTip}
          </div>
        )}
      </div>

      {/* 底部状态栏：展开（完整一行） / 折叠（细条：状态点 + 关键信息 + 展开把手） */}
      <div
        className={cn(
          "terminal-statusbar glass-panel shrink-0 items-center gap-2 overflow-hidden transition-[height,padding,opacity] duration-200 ease-out",
          focusMode
            ? "hidden"
            : statusCollapsed
              ? "flex h-6 rounded-lg px-2.5 py-0 text-[10px] text-slate-400"
              : "flex min-h-[34px] flex-wrap justify-between gap-x-4 gap-y-1 rounded-xl px-4 py-2 text-[11px] text-slate-400",
        )}
        data-testid={`terminal-status-${client.tabId}`}
        data-collapsed={statusCollapsed ? "true" : "false"}
        title={statusCollapsed ? `会话状态：${stateMeta.label} · ${dims.cols} 列 × ${dims.rows} 行 · ${renderer === "webgl" ? "WebGL" : "Canvas"} 渲染` : undefined}
      >
        {statusCollapsed ? (
          <>
            {/* 折叠细条：状态点 + 关键指标（悬停查看完整信息） */}
            <span className="inline-flex shrink-0 items-center gap-1.5" title={`${stateMeta.label} · ${host.username}@${host.host}:${host.port}`}>
              <span className={cn("status-dot !size-[6px]", liveDot)} data-static="true" />
              <span className="text-slate-300">{stateMeta.label}</span>
            </span>
            <span className="mono shrink-0 tabular-nums text-slate-500">
              {dims.cols}×{dims.rows}
            </span>
            {state === "connected" && heartbeat && heartbeat.intervalMs > 0 && (
              <span
                className="inline-flex shrink-0 items-center gap-1 text-emerald-300/90"
                data-testid={`terminal-heartbeat-${client.tabId}`}
                title={heartbeatTitle}
              >
                <HeartPulse className="size-3" />
                <span className="mono">({heartbeat.count})</span>
              </span>
            )}
            <span className="min-w-0 flex-1" />
            <Tooltip>
              <TooltipTrigger asChild>
                <button
                  type="button"
                  onClick={() => toggleStatusBarCollapsed()}
                  data-testid="btn-toggle-status-bar"
                  aria-label="展开底部状态栏"
                  aria-expanded={false}
                  title="展开底部状态栏"
                  className="flex size-5 shrink-0 items-center justify-center rounded text-slate-400 transition-colors hover:bg-white/10 hover:text-cyan-200 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-cyan-400/60"
                >
                  <ChevronUp className="size-3.5" />
                </button>
              </TooltipTrigger>
              <TooltipContent side="top">展开底部状态栏</TooltipContent>
            </Tooltip>
          </>
        ) : (
          <>
            <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
              <span className="inline-flex items-center gap-1.5">
                <span className={cn("status-dot", liveDot)} data-static="true" />
                <span className="text-slate-300">{stateMeta.label}</span>
              </span>
              <span className="mono text-slate-300">
                {host.username}@{host.host}:{host.port}
              </span>
              <span className="mono tabular-nums">
                {dims.cols} 列 × {dims.rows} 行
              </span>
            </div>
            <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
              {selectionText && (
                <span className="inline-flex items-center gap-1.5 text-cyan-300">
                  <Copy className="size-3" />
                  已选中 {selectionText.replace(/\s+/g, " ").length} 字符 · Ctrl+Shift+C 复制
                </span>
              )}
              {!selectionText && state === "connected" && (
                <span className="hidden md:inline">
                  <span className="kbd">Ctrl+Shift+F</span> 搜索 · <span className="kbd">Ctrl+Shift+C</span> 复制
                </span>
              )}
              {state === "connected" && heartbeat && heartbeat.intervalMs > 0 && (
                <span
                  className="inline-flex items-center gap-1.5 text-emerald-300/90"
                  data-testid={`terminal-heartbeat-${client.tabId}`}
                  title={heartbeatTitle}
                >
                  <span className="relative flex size-2">
                    <span className="absolute inline-flex size-full animate-ping rounded-full bg-emerald-400/60" />
                    <span className="relative inline-flex size-2 rounded-full bg-emerald-400" />
                  </span>
                  <HeartPulse className="size-3" />
                  心跳保活 · 每 {Math.round(heartbeat.intervalMs / 1000)}s
                  <span className="mono text-slate-500">({heartbeat.count})</span>
                </span>
              )}
              <span className="inline-flex items-center gap-1.5" title={renderer === "webgl" ? "WebGL 硬件加速渲染" : "Canvas 渲染（兼容模式）"}>
                <Activity className="size-3 text-cyan-300/70" />
                xterm.js · {renderer === "webgl" ? "WebGL" : "Canvas"}
              </span>
              <Tooltip>
                <TooltipTrigger asChild>
                  <button
                    type="button"
                    onClick={() => toggleStatusBarCollapsed()}
                    data-testid="btn-toggle-status-bar"
                    aria-label="折叠底部状态栏"
                    aria-expanded={true}
                    title="折叠底部状态栏"
                    className="flex size-5 items-center justify-center rounded text-slate-400 transition-colors hover:bg-white/10 hover:text-cyan-200 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-cyan-400/60"
                  >
                    <ChevronDown className="size-3.5" />
                  </button>
                </TooltipTrigger>
                <TooltipContent side="top">折叠底部状态栏</TooltipContent>
              </Tooltip>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
