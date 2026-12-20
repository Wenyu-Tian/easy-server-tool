"use client";
import * as React from "react";
import type { HostPublic } from "@/lib/types";
export interface SoftwareCenterProps { hosts?: HostPublic[]; hostId?: string; defaultHostId?: string; onNotify?: (msg: string, type?: "info" | "success" | "error") => void; }
export function SoftwareCenter(_props: SoftwareCenterProps) { return <div>软件中心加载中…</div>; }
export default SoftwareCenter;
