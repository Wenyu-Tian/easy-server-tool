"use client";

import * as React from "react";
import {
  Binary,
  File,
  FileArchive,
  FileAudio,
  FileCode2,
  FileCog,
  FileImage,
  FileSymlink,
  FileText,
  FileType2,
  FileVideo,
  Folder,
  type LucideIcon,
} from "lucide-react";
import { KIND_META, type FileKind } from "./fileUtils";

const ICONS: Record<FileKind, LucideIcon> = {
  folder: Folder,
  code: FileCode2,
  archive: FileArchive,
  image: FileImage,
  text: FileText,
  audio: FileAudio,
  video: FileVideo,
  pdf: FileType2,
  config: FileCog,
  binary: Binary,
  link: FileSymlink,
  other: File,
};

export function KindIcon({ kind, className, filled = false }: { kind: FileKind; className?: string; filled?: boolean }) {
  const Icon = ICONS[kind] || File;
  const meta = KIND_META[kind] || KIND_META.other;
  return (
    <span
      className={`inline-flex shrink-0 items-center justify-center rounded-lg ${className || "size-8"}`}
      style={{
        color: meta.color,
        backgroundColor: kind === "folder" ? "rgba(56,189,248,0.10)" : meta.bg,
        boxShadow: kind === "folder" ? "inset 0 0 0 1px rgba(56,189,248,0.14)" : "inset 0 0 0 1px rgba(255,255,255,0.04)",
      }}
      aria-hidden="true"
    >
      <Icon className="size-[58%]" strokeWidth={1.9} fill={filled && kind === "folder" ? "currentColor" : "none"} fillOpacity={0.22} />
    </span>
  );
}

export function KindLabel({ kind }: { kind: FileKind }) {
  const meta = KIND_META[kind] || KIND_META.other;
  return (
    <span
      className="inline-flex items-center rounded-full px-1.5 py-px text-[10px] font-medium leading-tight"
      style={{ color: meta.color, backgroundColor: meta.bg, boxShadow: `inset 0 0 0 1px ${meta.color}33` }}
    >
      {meta.label}
    </span>
  );
}
