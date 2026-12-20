import type { RemoteListResponse } from "./types";
import type { SFTPWrapper, Stats, FileEntryWithStats } from "ssh2";

export function normalizeRemotePath(input: unknown, fallback?: string): string;
export function joinRemote(dir: string, name: string): string;
export function parentRemote(p: string): string;
export function sftpFromClient(client: import("ssh2").Client, timeoutMs?: number): Promise<SFTPWrapper>;
export function withSftp<T>(hostId: string, fn: (sftp: SFTPWrapper, client: import("ssh2").Client) => Promise<T>, timeoutMs?: number): Promise<T>;
export function sftpCall<T = void>(sftp: SFTPWrapper, method: string, ...args: unknown[]): Promise<T>;
export function sftpStat(sftp: SFTPWrapper, p: string): Promise<Stats>;
export function sftpLstat(sftp: SFTPWrapper, p: string): Promise<Stats>;
export function sftpReaddir(sftp: SFTPWrapper, p: string): Promise<FileEntryWithStats[]>;
export function sftpMkdirp(sftp: SFTPWrapper, dir: string): Promise<void>;
export function listRemoteDir(hostId: string, pathInput?: string): Promise<RemoteListResponse>;
