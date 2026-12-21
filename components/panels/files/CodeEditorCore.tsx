"use client";

/**
 * CodeMirror 6 代码编辑器内核（按需动态加载：仅当用户打开预览/编辑对话框时才加载）。
 *
 * 能力：语言高亮（按扩展名/文件名/内容嗅探）、行号、当前行高亮、括号匹配与自动闭合、
 * 自动缩进、Tab/Shift+Tab 缩进（宽度与空格/Tab 可配）、代码折叠、多光标（Alt/Mod 点击、
 * Ctrl+D）、矩形选择（Alt+拖拽）、撤销/重做、查找替换面板（Ctrl+F / Ctrl+H，正则/大小写/
 * 全词/替换全部）、跳转到行（Ctrl+G / Alt+G）、注释切换（Ctrl+/）、选区匹配高亮、基础补全、
 * JSON 语法诊断（lint）、只读模式、换行开关、深色 NEBULA 主题。
 */
import * as React from "react";
import { EditorState, Compartment, Prec, type Extension } from "@codemirror/state";
import {
  EditorView,
  keymap,
  lineNumbers as cmLineNumbers,
  highlightActiveLine,
  highlightActiveLineGutter,
  highlightSpecialChars,
  drawSelection,
  dropCursor,
  rectangularSelection,
  crosshairCursor,
  highlightTrailingWhitespace,
  type ViewUpdate,
} from "@codemirror/view";
import { defaultKeymap, history, historyKeymap, indentWithTab, toggleComment, undo, redo } from "@codemirror/commands";
import {
  bracketMatching,
  foldGutter,
  foldKeymap,
  indentOnInput,
  indentUnit,
  syntaxHighlighting,
  defaultHighlightStyle,
  StreamLanguage,
  type LanguageSupport,
} from "@codemirror/language";
import {
  searchKeymap,
  highlightSelectionMatches,
  openSearchPanel,
  gotoLine,
  search,
} from "@codemirror/search";
import { autocompletion, closeBrackets, closeBracketsKeymap, completionKeymap, completeFromList, type Completion } from "@codemirror/autocomplete";
import { oneDark } from "@codemirror/theme-one-dark";
import { cn } from "@/lib/utils";
import { detectLanguage, keywordsFor, loadLanguageExtension, type EditorLanguageInfo } from "./fileEditorLanguage";
import type { EditorPrefs } from "./editorPrefs";

export interface CodeEditorHandle {
  /** 打开查找面板（Ctrl+F） */
  openSearch: () => void;
  /** 打开查找替换面板（Ctrl+H） */
  openReplace: () => void;
  /** 跳转到行（Ctrl+G） */
  goToLine: () => void;
  /** 撤销 / 重做 */
  undo: () => void;
  redo: () => void;
  focus: () => void;
  /** 当前文档内容 */
  getValue: () => string;
  /** 用新内容替换文档（会重置撤销历史，用于重新加载） */
  setValue: (value: string) => void;
  /** 选中全部 */
  selectAll: () => void;
}

export interface CodeEditorCoreProps {
  value: string;
  /** 文件名或远端路径，用于推断语言 */
  fileName: string;
  readOnly?: boolean;
  prefs: EditorPrefs;
  /** 文档或选区/光标变化时回调（用于未保存状态与状态栏） */
  onChange?: (value: string, info: { line: number; col: number; selectionLength: number; lines: number; selectedText: string }) => void;
  /** Ctrl+S / Cmd+S 保存 */
  onSave?: () => void;
  className?: string;
  testId?: string;
  /** 初始自动聚焦 */
  autoFocus?: boolean;
  ariaLabel?: string;
  /** 实例句柄（React 19 ref prop） */
  ref?: React.Ref<CodeEditorHandle>;
}

const NEBULA_EDITOR_THEME = EditorView.theme(
  {
    "&": {
      color: "#e6edf7",
      backgroundColor: "#080d1c",
      fontSize: "13px",
      height: "100%",
    },
    ".cm-content": {
      fontFamily: "var(--font-mono)",
      caretColor: "#22d3ee",
      padding: "10px 0",
      lineHeight: "1.6",
    },
    ".cm-scroller": {
      fontFamily: "var(--font-mono)",
      overflow: "auto",
      lineHeight: "1.6",
    },
    ".cm-gutters": {
      backgroundColor: "#070b18",
      color: "#4b5b7a",
      border: "none",
      borderRight: "1px solid rgba(148,178,255,0.08)",
      paddingLeft: "4px",
    },
    ".cm-activeLineGutter": {
      backgroundColor: "rgba(34,211,238,0.08)",
      color: "#7dd3fc",
    },
    ".cm-activeLine": {
      backgroundColor: "rgba(34,211,238,0.055)",
    },
    ".cm-selectionBackground, &.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground, .cm-content ::selection": {
      backgroundColor: "rgba(34,211,238,0.24) !important",
    },
    ".cm-cursor, .cm-dropCursor": {
      borderLeftColor: "#22d3ee",
    },
    ".cm-matchingBracket": {
      backgroundColor: "rgba(34,211,238,0.22)",
      outline: "1px solid rgba(34,211,238,0.55)",
    },
    ".cm-nonmatchingBracket": {
      backgroundColor: "rgba(244,63,94,0.25)",
      outline: "1px solid rgba(244,63,94,0.7)",
    },
    ".cm-foldGutter span": {
      color: "#64748b",
      cursor: "pointer",
    },
    ".cm-foldPlaceholder": {
      backgroundColor: "rgba(148,178,255,0.12)",
      border: "1px solid rgba(148,178,255,0.22)",
      color: "#cbd5e1",
      padding: "0 6px",
      borderRadius: "4px",
      margin: "0 4px",
    },
    "&.cm-focused .cm-selectionMatch": {
      backgroundColor: "rgba(167,139,250,0.22)",
      outline: "1px solid rgba(167,139,250,0.45)",
    },
    ".cm-searchMatch": {
      backgroundColor: "rgba(251,191,36,0.22)",
      outline: "1px solid rgba(251,191,36,0.45)",
    },
    ".cm-searchMatch.cm-searchMatch-selected": {
      backgroundColor: "rgba(34,211,238,0.32)",
      outline: "1px solid rgba(34,211,238,0.75)",
    },
    ".cm-panels": {
      backgroundColor: "#0b1226",
      color: "#e6edf7",
      borderColor: "rgba(148,178,255,0.14)",
    },
    ".cm-panels.cm-panels-top": {
      borderBottom: "1px solid rgba(148,178,255,0.14)",
    },
    ".cm-search": {
      display: "flex",
      flexWrap: "wrap",
      alignItems: "center",
      gap: "4px 6px",
      padding: "6px 8px",
      fontFamily: "var(--font-sans)",
      fontSize: "12px",
    },
    ".cm-search br": {
      display: "none",
    },
    ".cm-textfield": {
      backgroundColor: "rgba(7,12,26,0.85)",
      border: "1px solid rgba(148,178,255,0.22)",
      borderRadius: "6px",
      color: "#e6edf7",
      padding: "3px 8px",
      fontSize: "12px",
      outline: "none",
      minWidth: "130px",
    },
    ".cm-textfield:focus": {
      borderColor: "rgba(34,211,238,0.65)",
      boxShadow: "0 0 0 2px rgba(34,211,238,0.15)",
    },
    ".cm-button": {
      backgroundImage: "none",
      backgroundColor: "rgba(148,178,255,0.1)",
      border: "1px solid rgba(148,178,255,0.18)",
      color: "#dbe6ff",
      borderRadius: "6px",
      padding: "2px 8px",
      fontSize: "12px",
      cursor: "pointer",
    },
    ".cm-button:hover": {
      backgroundColor: "rgba(34,211,238,0.16)",
      borderColor: "rgba(34,211,238,0.4)",
    },
    ".cm-search label": {
      display: "inline-flex",
      alignItems: "center",
      gap: "3px",
      color: "#94a3b8",
      fontSize: "11px",
      whiteSpace: "nowrap",
    },
    ".cm-tooltip": {
      backgroundColor: "#0c1428",
      border: "1px solid rgba(148,178,255,0.2)",
      borderRadius: "8px",
      color: "#e6edf7",
      boxShadow: "0 12px 32px -12px rgba(0,0,0,0.8)",
    },
    ".cm-tooltip-autocomplete > ul > li": {
      fontFamily: "var(--font-mono)",
      fontSize: "12px",
      padding: "2px 8px",
    },
    ".cm-tooltip-autocomplete > ul > li[aria-selected]": {
      backgroundColor: "rgba(34,211,238,0.2)",
      color: "#f0fdff",
    },
    ".cm-diagnostic-error": {
      borderLeft: "3px solid #f43f5e",
      paddingLeft: "8px",
    },
    ".cm-diagnostic-text": {
      fontFamily: "var(--font-mono)",
      fontSize: "12px",
    },
    ".cm-lint-marker-error": {
      content: "none",
    },
    ".cm-lintRange-error": {
      backgroundImage: "none",
      textDecoration: "underline wavy #f43f5e",
      textUnderlineOffset: "3px",
    },
    ".cm-gotoLine": {
      backgroundColor: "#0c1428",
      border: "1px solid rgba(148,178,255,0.25)",
      borderRadius: "10px",
      padding: "8px 10px",
      color: "#e6edf7",
      boxShadow: "0 12px 32px -12px rgba(0,0,0,0.8)",
    },
    ".cm-gotoLine label": {
      fontSize: "12px",
      color: "#cbd5e1",
      display: "flex",
      alignItems: "center",
      gap: "6px",
    },
  },
  { dark: true },
);

const READONLY_COMPARTMENT_KEY = "readOnly";

function docInfo(state: EditorState) {
  const sel = state.selection.main;
  const line = state.doc.lineAt(sel.head);
  return {
    line: line.number,
    col: sel.head - line.from + 1,
    selectionLength: Math.abs(sel.to - sel.from),
    lines: state.doc.lines,
    selectedText: sel.to > sel.from ? state.sliceDoc(sel.from, Math.min(sel.to, sel.from + 200)) : "",
  };
}

export default function CodeEditorCore({
  value,
  fileName,
  readOnly = false,
  prefs,
  onChange,
  onSave,
  className,
  testId,
  autoFocus = false,
  ariaLabel,
  ref,
}: CodeEditorCoreProps) {
  const hostRef = React.useRef<HTMLDivElement | null>(null);
  const viewRef = React.useRef<EditorView | null>(null);
  const onChangeRef = React.useRef(onChange);
  const onSaveRef = React.useRef(onSave);
  const lastEmittedRef = React.useRef(value);
  React.useEffect(() => {
    onChangeRef.current = onChange;
    onSaveRef.current = onSave;
  });

  // 每个实例独立的 Compartments
  const compartments = React.useRef<{
    language: Compartment;
    readOnly: Compartment;
    tab: Compartment;
    wrap: Compartment;
    lineNumbers: Compartment;
    autoIndent: Compartment;
    autoClose: Compartment;
    completion: Compartment;
  } | null>(null);
  if (!compartments.current) {
    compartments.current = {
      language: new Compartment(),
      readOnly: new Compartment(),
      tab: new Compartment(),
      wrap: new Compartment(),
      lineNumbers: new Compartment(),
      autoIndent: new Compartment(),
      autoClose: new Compartment(),
      completion: new Compartment(),
    };
  }

  const [langInfo, setLangInfo] = React.useState<EditorLanguageInfo>(() => detectLanguage(fileName, value));
  const langInfoRef = React.useRef(langInfo);
  React.useEffect(() => {
    langInfoRef.current = langInfo;
  }, [langInfo]);

  const buildTabExtension = (p: EditorPrefs): Extension => [
    EditorState.tabSize.of(p.tabSize),
    indentUnit.of(p.insertSpaces ? " ".repeat(p.tabSize) : "\t"),
  ];

  const buildWrapExtension = (p: EditorPrefs): Extension => (p.lineWrap ? EditorView.lineWrapping : []);

  const buildReadOnlyExtension = (ro: boolean): Extension => [
    EditorState.readOnly.of(ro),
    EditorView.editable.of(!ro),
    EditorView.contentAttributes.of({ "aria-readonly": ro ? "true" : "false" }),
  ];

  const buildAutoIndent = (p: EditorPrefs): Extension => (p.autoIndent ? indentOnInput() : []);

  const buildAutoClose = (p: EditorPrefs): Extension => (p.autoCloseBrackets && !readOnly ? closeBrackets() : []);

  const buildCompletion = (info: EditorLanguageInfo, ro: boolean): Extension => {
    if (ro) return [];
    const kws = keywordsFor(info.id);
    if (!kws.length) return [];
    const options: Completion[] = kws.map((label) => ({ label, type: "keyword" }));
    return autocompletion({
      override: [completeFromList(options)],
      activateOnTyping: true,
      maxRenderedOptions: 50,
    });
  };

  // 初始化编辑器（仅一次）
  React.useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const c = compartments.current!;
    const p = prefs;
    const saveKeymap = keymap.of([
      {
        key: "Mod-s",
        preventDefault: true,
        run: () => {
          onSaveRef.current?.();
          return true;
        },
      },
      {
        key: "Mod-h",
        preventDefault: true,
        run: openSearchPanel,
      },
      {
        key: "Mod-g",
        preventDefault: true,
        run: (view) => gotoLine(view),
      },
      {
        key: "Alt-g",
        preventDefault: true,
        run: (view) => gotoLine(view),
      },
    ]);
    const extraKeymap = keymap.of([
      { key: "Mod-/", preventDefault: true, run: toggleComment },
      { key: "Mod-z", preventDefault: true, run: undo },
      { key: "Mod-Shift-z", preventDefault: true, run: redo },
      { key: "Mod-y", preventDefault: true, run: redo },
      { key: "Ctrl-/", preventDefault: true, run: toggleComment },
    ]);
    const tabBinding = keymap.of([indentWithTab]);
    const state = EditorState.create({
      doc: value,
      extensions: [
        Prec.highest(saveKeymap),
        c.lineNumbers.of(p.lineNumbers ? cmLineNumbers() : []),
        highlightActiveLineGutter(),
        highlightSpecialChars(),
        history(),
        drawSelection(),
        dropCursor(),
        EditorState.allowMultipleSelections.of(true),
        EditorState.phrases.of({
          Find: "查找",
          Replace: "替换",
          next: "下一个",
          previous: "上一个",
          all: "全选匹配",
          "match case": "区分大小写",
          regexp: "正则",
          "by word": "全词",
          replace: "替换",
          "replace all": "全部替换",
          close: "关闭",
          "Go to line": "跳转到行",
          go: "跳转",
          "current match": "当前匹配",
          "on line": "位于行",
          "replaced match on line $": "已替换第 $ 行的匹配",
          "replaced $ matches": "已替换 $ 处匹配",
        }),
        c.tab.of(buildTabExtension(p)),
        c.wrap.of(buildWrapExtension(p)),
        foldGutter(),
        bracketMatching(),
        c.autoIndent.of(buildAutoIndent(p)),
        c.autoClose.of(buildAutoClose(p)),
        rectangularSelection({ eventFilter: (ev) => ev.altKey && ev.button === 0 }),
        crosshairCursor(),
        highlightActiveLine(),
        highlightSelectionMatches(),
        highlightTrailingWhitespace(),
        search({ top: true }),
        c.completion.of(buildCompletion(langInfoRef.current, readOnly)),
        c.language.of([]),
        c.readOnly.of(buildReadOnlyExtension(readOnly)),
        syntaxHighlighting(defaultHighlightStyle, { fallback: true }),
        NEBULA_EDITOR_THEME,
        oneDark,
        tabBinding,
        keymap.of([...closeBracketsKeymap, ...completionKeymap, ...searchKeymap, ...foldKeymap, ...historyKeymap, ...defaultKeymap]),
        extraKeymap,
        EditorView.updateListener.of((vu: ViewUpdate) => {
          if (!vu.docChanged && !vu.selectionSet) return;
          const current = vu.state.doc.toString();
          lastEmittedRef.current = current;
          if (vu.docChanged || vu.selectionSet) {
            onChangeRef.current?.(current, docInfo(vu.state));
          }
        }),
        EditorView.contentAttributes.of({
          "aria-label": ariaLabel || "代码编辑器",
          spellcheck: "false",
          autocapitalize: "off",
          autocomplete: "off",
        }),
      ],
    });
    const view = new EditorView({ state, parent: host });
    viewRef.current = view;
    // 初次上报文档信息
    onChangeRef.current?.(value, docInfo(state));
    if (autoFocus && !readOnly) {
      window.setTimeout(() => view.focus(), 30);
    }
    return () => {
      view.destroy();
      viewRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // 异步加载语言扩展（依据文件名/内容）
  React.useEffect(() => {
    let cancelled = false;
    const info = detectLanguage(fileName, value);
    setLangInfo(info);
    const view = viewRef.current;
    if (!view) return;
    (async () => {
      let ext: Extension = [];
      try {
        ext = await loadLanguageExtension(info);
      } catch {
        ext = [];
      }
      if (cancelled || !viewRef.current) return;
      const c = compartments.current!;
      const updates: Parameters<EditorView["dispatch"]>[0][] = [];
      try {
        view.dispatch({ effects: c.language.reconfigure(ext) });
      } catch {
        void updates;
      }
    })();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fileName]);

  // 偏好变化：动态重配置
  React.useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    const c = compartments.current!;
    view.dispatch({
      effects: [
        c.tab.reconfigure(buildTabExtension(prefs)),
        c.wrap.reconfigure(buildWrapExtension(prefs)),
        c.lineNumbers.reconfigure(prefs.lineNumbers ? cmLineNumbers() : []),
        c.autoIndent.reconfigure(buildAutoIndent(prefs)),
      ],
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [prefs.tabSize, prefs.insertSpaces, prefs.lineWrap, prefs.lineNumbers, prefs.autoIndent]);

  // 自动闭合括号 & 补全在只读变化时重配置
  React.useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    const c = compartments.current!;
    view.dispatch({
      effects: [
        c.readOnly.reconfigure(buildReadOnlyExtension(readOnly)),
        c.autoClose.reconfigure(buildAutoClose(prefs)),
        c.completion.reconfigure(buildCompletion(langInfoRef.current, readOnly)),
      ],
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [readOnly, prefs.autoCloseBrackets]);

  // 语言变化后更新补全关键词
  React.useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    const c = compartments.current!;
    view.dispatch({ effects: c.completion.reconfigure(buildCompletion(langInfo, readOnly)) });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [langInfo.id]);

  // 暴露句柄给父组件
  React.useEffect(() => {
    const api: CodeEditorHandle = {
      openSearch: () => {
        const v = viewRef.current;
        if (!v) return;
        v.focus();
        openSearchPanel(v);
      },
      openReplace: () => {
        const v = viewRef.current;
        if (!v) return;
        v.focus();
        openSearchPanel(v);
      },
      goToLine: () => {
        const v = viewRef.current;
        if (!v) return;
        v.focus();
        gotoLine(v);
      },
      undo: () => {
        const v = viewRef.current;
        if (v) undo(v);
      },
      redo: () => {
        const v = viewRef.current;
        if (v) redo(v);
      },
      focus: () => viewRef.current?.focus(),
      getValue: () => viewRef.current?.state.doc.toString() ?? value,
      setValue: (next: string) => {
        const v = viewRef.current;
        if (!v) return;
        lastEmittedRef.current = next;
        v.dispatch({ changes: { from: 0, to: v.state.doc.length, insert: next } });
      },
      selectAll: () => {
        const v = viewRef.current;
        if (v) v.dispatch({ selection: { anchor: 0, head: v.state.doc.length } });
      },
    };
    handleRef.current = api;
    if (ref && typeof ref === "function") ref(api);
    else if (ref && typeof ref === "object") (ref as React.RefObject<CodeEditorHandle | null>).current = api;
    const host = hostRef.current;
    if (host) (host as HTMLElement & { __nebulaEditor?: CodeEditorHandle }).__nebulaEditor = api;
    return () => {
      handleRef.current = null;
      if (ref && typeof ref === "function") ref(null);
      else if (ref && typeof ref === "object") (ref as React.RefObject<CodeEditorHandle | null>).current = null;
      if (host) delete (host as HTMLElement & { __nebulaEditor?: CodeEditorHandle }).__nebulaEditor;
    };
  }, [ref, value]);

  const handleRef = React.useRef<CodeEditorHandle | null>(null);

  return (
    <div
      ref={hostRef}
      className={cn("nebula-cm-host h-full w-full min-h-0 overflow-hidden [&_.cm-editor]:h-full [&_.cm-editor.cm-focused]:outline-none", className)}
      data-testid={testId}
      data-language={langInfo.id}
      data-readonly={readOnly ? "true" : "false"}
    />
  );
}
