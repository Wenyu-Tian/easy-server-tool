/** 文件管理前端工具（纯函数，无 Node 依赖） */
export interface RemoteEntry {
  name: string;
  path: string;
  type: "file" | "dir" | "symlink" | "other";
  size: number;
  mtime: number;
  mode: number;
  permissions: string;
  isHidden: boolean;
  target?: string;
}

export type FileKind =
  | "folder"
  | "code"
  | "archive"
  | "image"
  | "text"
  | "audio"
  | "video"
  | "pdf"
  | "config"
  | "binary"
  | "link"
  | "other";

const EXT_MAP: Record<string, FileKind> = {};
const add = (kind: FileKind, exts: string[]) => exts.forEach((e) => (EXT_MAP[e] = kind));
add("code", [
  "js", "mjs", "cjs", "jsx", "ts", "mts", "cts", "tsx", "py", "pyw", "rb", "go", "rs", "java", "kt", "kts", "c", "h", "cc",
  "cpp", "hpp", "cs", "php", "swift", "scala", "lua", "pl", "r", "dart", "vue", "svelte", "html", "htm", "css", "scss",
  "sass", "less", "sql", "graphql", "gql", "proto", "sh", "bash", "zsh", "fish", "ps1", "bat", "cmd", "asm", "vim",
]);
add("archive", ["zip", "tar", "gz", "tgz", "bz2", "xz", "7z", "rar", "zst", "lz4", "jar", "war", "deb", "rpm", "apk", "iso", "dmg"]);
add("image", ["png", "jpg", "jpeg", "gif", "webp", "svg", "bmp", "ico", "tiff", "tif", "avif", "heic", "psd", "ai", "eps"]);
add("text", ["txt", "md", "markdown", "rst", "log", "csv", "tsv", "rtf", "nfo", "readme", "license", "ini", "cfg", "conf", "properties"]);
add("config", ["json", "yaml", "yml", "toml", "xml", "env", "lock", "editorconfig", "gitignore", "dockerfile", "makefile"]);
add("audio", ["mp3", "wav", "flac", "ogg", "aac", "m4a", "opus", "wma", "mid", "midi"]);
add("video", ["mp4", "mkv", "webm", "avi", "mov", "wmv", "flv", "m4v", "mpg", "mpeg", "3gp"]);
add("pdf", ["pdf", "doc", "docx", "xls", "xlsx", "ppt", "pptx", "odt", "ods"]);
add("binary", ["bin", "exe", "dll", "so", "dylib", "o", "a", "class", "pyc", "wasm", "img", "qcow2", "vmdk", "db", "sqlite", "sqlite3"]);

export function fileKind(entry: Pick<RemoteEntry, "name" | "type">): FileKind {
  if (entry.type === "dir") return "folder";
  if (entry.type === "symlink") return "link";
  const lower = entry.name.toLowerCase();
  const base = lower.split("/").pop() || lower;
  if (base === "dockerfile" || base === "makefile" || base.startsWith(".env") || base === ".bashrc") return "config";
  if (base === "readme" || base.startsWith("readme.") || base === "license") return "text";
  const idx = lower.lastIndexOf(".");
  if (idx <= 0) return "other";
  return EXT_MAP[lower.slice(idx + 1)] ?? "other";
}

export const KIND_META: Record<FileKind, { label: string; color: string; bg: string }> = {
  folder: { label: "文件夹", color: "#38bdf8", bg: "rgba(56,189,248,0.12)" },
  code: { label: "代码", color: "#a5b4fc", bg: "rgba(165,180,252,0.12)" },
  archive: { label: "压缩包", color: "#fbbf24", bg: "rgba(251,191,36,0.12)" },
  image: { label: "图片", color: "#f472b6", bg: "rgba(244,114,182,0.12)" },
  text: { label: "文本", color: "#94a3b8", bg: "rgba(148,163,184,0.12)" },
  audio: { label: "音频", color: "#c084fc", bg: "rgba(192,132,252,0.12)" },
  video: { label: "视频", color: "#fb7185", bg: "rgba(251,113,133,0.12)" },
  pdf: { label: "文档", color: "#f87171", bg: "rgba(248,113,113,0.12)" },
  config: { label: "配置", color: "#2dd4bf", bg: "rgba(45,212,191,0.12)" },
  binary: { label: "二进制", color: "#9ca3af", bg: "rgba(156,163,175,0.12)" },
  link: { label: "符号链接", color: "#34d399", bg: "rgba(52,211,153,0.12)" },
  other: { label: "文件", color: "#8b9bb8", bg: "rgba(139,155,184,0.12)" },
};

export function formatSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "—";
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let value = bytes / 1024;
  let i = 0;
  while (value >= 1024 && i < units.length - 1) {
    value /= 1024;
    i++;
  }
  return `${value >= 100 ? value.toFixed(0) : value >= 10 ? value.toFixed(1) : value.toFixed(2)} ${units[i]}`;
}

export function formatMtime(ms: number): string {
  if (!ms || !Number.isFinite(ms)) return "—";
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return "—";
  const pad = (n: number) => String(n).padStart(2, "0");
  const now = new Date();
  const sameYear = d.getFullYear() === now.getFullYear();
  const date = `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  return sameYear ? date : `${d.getFullYear()}-${date}`;
}

export function formatFullTime(ms: number): string {
  if (!ms) return "—";
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return "—";
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

export function formatRelative(ms: number): string {
  if (!ms) return "";
  const diff = Date.now() - ms;
  const abs = Math.abs(diff);
  const future = diff < 0;
  const suffix = (s: string) => (future ? `${s}后` : `${s}前`);
  if (abs < 60_000) return future ? "即将" : "刚刚";
  const min = Math.floor(abs / 60_000);
  if (min < 60) return suffix(`${min} 分钟`);
  const hour = Math.floor(min / 60);
  if (hour < 24) return suffix(`${hour} 小时`);
  const day = Math.floor(hour / 24);
  if (day < 30) return suffix(`${day} 天`);
  const month = Math.floor(day / 30);
  if (month < 12) return suffix(`${month} 个月`);
  return suffix(`${Math.floor(day / 365)} 年`);
}

export function joinPath(dir: string, name: string): string {
  return dir === "/" ? `/${name}` : `${dir.replace(/\/+$/, "")}/${name}`;
}

export function parentPath(p: string): string {
  if (!p || p === "/") return "/";
  const idx = p.replace(/\/+$/, "").lastIndexOf("/");
  return idx <= 0 ? "/" : p.slice(0, idx);
}

export function splitSegments(p: string): { name: string; path: string }[] {
  const parts = p.split("/").filter(Boolean);
  const out: { name: string; path: string }[] = [];
  let acc = "";
  for (const part of parts) {
    acc += `/${part}`;
    out.push({ name: part, path: acc });
  }
  return out;
}
