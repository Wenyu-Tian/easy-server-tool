/** 网盘面板前端工具（纯函数 / 图标映射，无 Node 依赖） */
import {
  Binary,
  Cloud,
  CloudCog,
  CloudDownload,
  CloudUpload,
  File,
  FileArchive,
  FileAudio,
  FileCode2,
  FileCog,
  FileImage,
  FileText,
  FileType2,
  FileVideo,
  Folder,
  HardDrive,
  Server,
  type LucideIcon,
} from "lucide-react";
import { formatBytes, formatDateTime, formatRelativeTime } from "@/lib/utils";
import { providerPreset, type StorageProvider } from "@/lib/storage/types";

export { formatBytes, formatDateTime, formatRelativeTime };

export function providerIcon(provider: StorageProvider | string): LucideIcon {
  switch (provider) {
    case "aws":
      return CloudCog;
    case "r2":
      return Cloud;
    case "minio":
      return HardDrive;
    case "aliyun":
      return CloudUpload;
    case "tencent":
      return CloudDownload;
    default:
      return Server;
  }
}

export function providerColor(provider: StorageProvider | string): string {
  return providerPreset(provider).color;
}

export type StorageFileKind =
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
  | "other";

const EXT_MAP: Record<string, StorageFileKind> = {};
const add = (kind: StorageFileKind, exts: string[]) => exts.forEach((e) => (EXT_MAP[e] = kind));
add("code", [
  "js", "mjs", "cjs", "jsx", "ts", "mts", "cts", "tsx", "py", "rb", "go", "rs", "java", "kt", "c", "h", "cpp", "cs", "php",
  "swift", "lua", "vue", "svelte", "html", "htm", "css", "scss", "sql", "sh", "bash", "zsh", "ps1", "yaml", "yml",
]);
add("archive", ["zip", "tar", "gz", "tgz", "bz2", "xz", "7z", "rar", "zst", "jar", "war", "deb", "rpm", "iso"]);
add("image", ["png", "jpg", "jpeg", "gif", "webp", "svg", "bmp", "ico", "tiff", "avif", "psd"]);
add("text", ["txt", "md", "markdown", "rst", "log", "csv", "tsv", "rtf", "nfo", "readme", "license"]);
add("config", ["json", "toml", "xml", "env", "ini", "cfg", "conf", "lock", "dockerfile", "makefile"]);
add("audio", ["mp3", "wav", "flac", "ogg", "aac", "m4a", "opus"]);
add("video", ["mp4", "mkv", "webm", "avi", "mov", "wmv", "flv", "m4v"]);
add("pdf", ["pdf", "doc", "docx", "xls", "xlsx", "ppt", "pptx"]);
add("binary", ["bin", "exe", "dll", "so", "dylib", "o", "a", "class", "pyc", "wasm", "img", "db", "sqlite", "dat"]);

export function objectFileKind(name: string, isFolder = false): StorageFileKind {
  if (isFolder) return "folder";
  const lower = String(name || "").toLowerCase();
  const base = lower.split("/").pop() || lower;
  if (base === "dockerfile" || base === "makefile" || base.startsWith(".env")) return "config";
  if (base === "readme" || base.startsWith("readme.")) return "text";
  const idx = lower.lastIndexOf(".");
  if (idx <= 0) return "other";
  return EXT_MAP[lower.slice(idx + 1)] ?? "other";
}

export const STORAGE_KIND_META: Record<StorageFileKind, { label: string; color: string; icon: LucideIcon }> = {
  folder: { label: "文件夹", color: "#38bdf8", icon: Folder },
  code: { label: "代码", color: "#a5b4fc", icon: FileCode2 },
  archive: { label: "压缩包", color: "#fbbf24", icon: FileArchive },
  image: { label: "图片", color: "#f472b6", icon: FileImage },
  text: { label: "文本", color: "#94a3b8", icon: FileText },
  audio: { label: "音频", color: "#c084fc", icon: FileAudio },
  video: { label: "视频", color: "#fb7185", icon: FileVideo },
  pdf: { label: "文档", color: "#f87171", icon: FileType2 },
  config: { label: "配置", color: "#2dd4bf", icon: FileCog },
  binary: { label: "二进制", color: "#9ca3af", icon: Binary },
  other: { label: "文件", color: "#8b9bb8", icon: File },
};

/** 规范化前缀（前后端一致：无前导 /，空串表示根；目录前缀以 / 结尾的版本由 withSlash 提供） */
export function cleanPrefix(prefix: string | undefined | null): string {
  const raw = String(prefix || "").replace(/^\/+/, "").replace(/\/+$/, "");
  return raw;
}

export function withSlash(prefix: string | undefined | null): string {
  const p = cleanPrefix(prefix);
  return p ? `${p}/` : "";
}

export function joinPrefix(prefix: string | undefined | null, name: string): string {
  const p = withSlash(prefix);
  return `${p}${String(name || "").replace(/^\/+/, "")}`;
}

export function parentPrefix(prefix: string | undefined | null): string {
  const p = cleanPrefix(prefix);
  if (!p) return "";
  const idx = p.lastIndexOf("/");
  return idx < 0 ? "" : `${p.slice(0, idx)}/`;
}

export function splitPrefix(prefix: string | undefined | null): { name: string; prefix: string }[] {
  const p = cleanPrefix(prefix);
  if (!p) return [];
  const parts = p.split("/").filter(Boolean);
  const out: { name: string; prefix: string }[] = [];
  let acc = "";
  for (const part of parts) {
    acc += `${part}/`;
    out.push({ name: part, prefix: acc });
  }
  return out;
}

export function formatSpeed(bytesPerSec: number): string {
  if (!Number.isFinite(bytesPerSec) || bytesPerSec <= 0) return "—";
  return `${formatBytes(Math.round(bytesPerSec), 1)}/s`;
}

export function formatClock(iso?: string): string {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "—";
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

export function formatShortTime(iso?: string | null): string {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "—";
  const pad = (n: number) => String(n).padStart(2, "0");
  const now = new Date();
  const sameYear = d.getFullYear() === now.getFullYear();
  const md = `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  return sameYear ? md : `${d.getFullYear()}-${md}`;
}

export function expiryLabel(expiresSec: number): string {
  if (expiresSec >= 86400 && expiresSec % 86400 === 0) return `${expiresSec / 86400} 天`;
  if (expiresSec >= 3600) return `${Math.round(expiresSec / 3600)} 小时`;
  return `${Math.round(expiresSec / 60)} 分钟`;
}
