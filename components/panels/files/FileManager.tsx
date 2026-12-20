"use client";
import * as React from "react";
import type { HostPublic } from "@/lib/types";
export interface FileManagerProps { hostId: string; hostName?: string; hosts?: HostPublic[]; initialPath?: string; onNotify?: (msg: string, type?: "info" | "success" | "error") => void; }
export function FileManager(_props: FileManagerProps) { return <div>文件管理加载中…</div>; }
export default FileManager;
