/** 代码编辑器偏好（tab 宽度 / 空格缩进 / 自动换行 / 显示行号），持久化到 localStorage。 */

export interface EditorPrefs {
  /** Tab 宽度（空格数） */
  tabSize: number;
  /** true = 使用空格缩进；false = 使用 Tab 字符 */
  insertSpaces: boolean;
  /** 自动换行 */
  lineWrap: boolean;
  /** 显示行号 */
  lineNumbers: boolean;
  /** 自动缩进（输入时保持缩进） */
  autoIndent: boolean;
  /** 自动闭合括号 */
  autoCloseBrackets: boolean;
}

export const EDITOR_PREFS_KEY = "nebula:editor-prefs:v1";

export const DEFAULT_EDITOR_PREFS: EditorPrefs = {
  tabSize: 2,
  insertSpaces: true,
  lineWrap: false,
  lineNumbers: true,
  autoIndent: true,
  autoCloseBrackets: true,
};

export function loadEditorPrefs(): EditorPrefs {
  if (typeof window === "undefined") return { ...DEFAULT_EDITOR_PREFS };
  try {
    const raw = window.localStorage.getItem(EDITOR_PREFS_KEY);
    if (!raw) return { ...DEFAULT_EDITOR_PREFS };
    const parsed = JSON.parse(raw) as Partial<EditorPrefs>;
    const tabSize = typeof parsed.tabSize === "number" && parsed.tabSize >= 1 && parsed.tabSize <= 8 ? Math.round(parsed.tabSize) : DEFAULT_EDITOR_PREFS.tabSize;
    return {
      tabSize,
      insertSpaces: typeof parsed.insertSpaces === "boolean" ? parsed.insertSpaces : DEFAULT_EDITOR_PREFS.insertSpaces,
      lineWrap: typeof parsed.lineWrap === "boolean" ? parsed.lineWrap : DEFAULT_EDITOR_PREFS.lineWrap,
      lineNumbers: typeof parsed.lineNumbers === "boolean" ? parsed.lineNumbers : DEFAULT_EDITOR_PREFS.lineNumbers,
      autoIndent: typeof parsed.autoIndent === "boolean" ? parsed.autoIndent : DEFAULT_EDITOR_PREFS.autoIndent,
      autoCloseBrackets: typeof parsed.autoCloseBrackets === "boolean" ? parsed.autoCloseBrackets : DEFAULT_EDITOR_PREFS.autoCloseBrackets,
    };
  } catch {
    return { ...DEFAULT_EDITOR_PREFS };
  }
}

export function saveEditorPrefs(prefs: EditorPrefs): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(EDITOR_PREFS_KEY, JSON.stringify(prefs));
  } catch {
    /* ignore */
  }
}
