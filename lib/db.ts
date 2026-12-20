/**
 * 服务端主机 / 快捷命令 / 会话存储的统一入口（供 Next.js 路由与各功能模块 import）。
 *
 * 用法：
 *   import { listHosts, getHostPublic, getHostCredentials, createHost, updateHost, deleteHost, updateHostStatus } from "@/lib/db";
 *
 * - listHosts(): HostPublic[]（安全视图，不含任何密钥）
 * - getHostPublic(id): HostPublic | null
 * - getHostCredentials(id): 含明文 password / privateKey / passphrase 的对象（仅服务端使用！）
 * - createHost(input) / updateHost(id, input) / deleteHost(id)
 * - updateHostStatus(id, "online" | "offline", error?)
 */
import * as store from "./server/store.mjs";

export const toPublicHost = store.toPublicHost;
export const listHosts = store.listHosts;
export const getHostPublic = store.getHostPublic;
export const getHostRecord = store.getHostRecord;
export const getHostCredentials = store.getHostCredentials;
export const createHost = store.createHost;
export const updateHost = store.updateHost;
export const deleteHost = store.deleteHost;
export const updateHostStatus = store.updateHostStatus;
export const listSnippets = store.listSnippets;
export const createSnippet = store.createSnippet;
export const updateSnippet = store.updateSnippet;
export const deleteSnippet = store.deleteSnippet;
export const getSettings = store.getSettings;
export const updateSettings = store.updateSettings;
export const upsertSession = store.upsertSession;
export const listSessions = store.listSessions;
export const getSession = store.getSession;
export const deleteSession = store.deleteSession;
export const saveSessionOutput = store.saveSessionOutput;
export const readSessionOutput = store.readSessionOutput;
export const deleteSessionOutput = store.deleteSessionOutput;
export const invalidateStoreCache = store.invalidateStoreCache;
export const isEncrypted = store.isEncrypted;
