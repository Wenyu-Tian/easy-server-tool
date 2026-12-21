/**
 * 左栏树构建（纯函数）：
 *  - matchesQuery(text, q)：大小写不敏感子串匹配；空 q 恒匹配
 *  - countUnread(snapshot)：未读总数（bot.unread 优先，缺失时聚合 chat.unreadCount）
 *  - findWorkspace(snapshot, id)：在 bots 与 projects 两个区查找工作区
 *  - buildLeftRows(snapshot, opts)：扁平行数组（section/bot/chat/workspace/add-chat/project/project-ws/empty）
 *
 * 约定：行 id：bot/chat/workspace/project/project-ws 为实体 id；add-chat 为 `add-chat:<botId>`；
 * section 为 "bots"|"projects"；empty 为 `empty-*`。消费方请以 `kind + id` 作为 React key。
 */
import type {
  BotNode,
  ChatBrief,
  LeftRow,
  LeftRowBuildOptions,
  ProjectNode,
  SidebarSnapshot,
  WorkspaceBrief,
} from "./types";

/** 大小写不敏感子串匹配；q 为空/空白时恒为 true。 */
export function matchesQuery(text: string | undefined | null, q: string): boolean {
  const needle = (q ?? "").trim().toLowerCase();
  if (!needle) return true;
  if (text === undefined || text === null) return false;
  return String(text).toLowerCase().includes(needle);
}

/** 工作区是否处于错误态（删除失败等）。 */
export function workspaceHasError(ws: WorkspaceBrief): boolean {
  return ws.status === "delete_failed" || Boolean(ws.error);
}

/** 未读总数：优先 bot.unread，缺失时聚合其 chats[].unreadCount。 */
export function countUnread(snapshot: SidebarSnapshot | null): number {
  if (!snapshot) return 0;
  let total = 0;
  for (const bot of snapshot.bots ?? []) {
    if (typeof bot.unread === "number") {
      total += bot.unread;
    } else {
      for (const c of bot.chats ?? []) total += c.unreadCount || 0;
    }
  }
  return total;
}

/** 在快照的 bot 工作区与项目工作区中查找工作区；找不到返回 null。 */
export function findWorkspace(snapshot: SidebarSnapshot | null, id: string | null | undefined): WorkspaceBrief | null {
  if (!snapshot || !id) return null;
  for (const bot of snapshot.bots ?? []) {
    for (const ws of bot.workspaces ?? []) {
      if (ws.id === id) return ws;
    }
  }
  for (const project of snapshot.projects ?? []) {
    for (const ws of project.workspaces ?? []) {
      if (ws.id === id) return ws;
    }
  }
  return null;
}

/** 查找 bot 节点 */
export function findBot(snapshot: SidebarSnapshot | null, botId: string | null | undefined): BotNode | null {
  if (!snapshot || !botId) return null;
  return (snapshot.bots ?? []).find((b) => b.id === botId) ?? null;
}

/** 查找聊天摘要（跨 bot），返回 { chat, bot } */
export function findChat(
  snapshot: SidebarSnapshot | null,
  chatId: string | null | undefined,
): { chat: ChatBrief; bot: BotNode } | null {
  if (!snapshot || !chatId) return null;
  for (const bot of snapshot.bots ?? []) {
    const chat = (bot.chats ?? []).find((c) => c.id === chatId);
    if (chat) return { chat, bot };
  }
  return null;
}

function workspaceMatchesQuery(ws: WorkspaceBrief, q: string, projectById: Map<string, ProjectNode>): boolean {
  if (matchesQuery(ws.name, q)) return true;
  if (matchesQuery(ws.projectAbbr, q)) return true;
  const project = projectById.get(ws.projectId);
  if (project && (matchesQuery(project.name, q) || matchesQuery(project.abbr, q))) return true;
  return false;
}

function botUnread(bot: BotNode): number {
  if (typeof bot.unread === "number") return bot.unread;
  return (bot.chats ?? []).reduce((sum, c) => sum + (c.unreadCount || 0), 0);
}

/**
 * 把 SidebarSnapshot 展平为左栏行。
 * - filter "needs"：仅保留 pendingNeedsYou > 0 的 bot（其 chats/workspaces 一并保留）；项目区仅保留含错误工作区的项目。
 * - filter "working"：仅保留 status === "working" 的 bot；项目区仅保留有活跃派发（activeDispatches > 0）的工作区。
 * - query：匹配 bot 名、chat 标题/lastText、workspace 名、项目名/缩写；匹配 bot 时含全部子项并在搜索时强制展开；
 *   仅子项匹配时只列出匹配子项；项目名/缩写匹配时含其全部（过滤后）工作区。
 */
export function buildLeftRows(snapshot: SidebarSnapshot | null, opts: LeftRowBuildOptions): LeftRow[] {
  if (!snapshot) return [];
  const q = (opts.query ?? "").trim();
  const hasQuery = q.length > 0;
  const filter = opts.filter ?? "all";
  const collapsedBots = opts.collapsedBots ?? {};
  const collapsedProjects = opts.collapsedProjects ?? {};
  const bots = snapshot.bots ?? [];
  const projects = snapshot.projects ?? [];
  const projectById = new Map<string, ProjectNode>(projects.map((p) => [p.id, p]));

  const sel = opts.selection ?? {};
  const activeBotId = opts.activeBotId !== undefined ? opts.activeBotId : (sel.botId ?? null);
  const activeChatId = opts.activeChatId !== undefined ? opts.activeChatId : (sel.chatId ?? null);
  const activeWorkspaceId = opts.activeWorkspaceId !== undefined ? opts.activeWorkspaceId : (sel.workspaceId ?? null);

  const rows: LeftRow[] = [];

  /* ---------------- Bots 区 ---------------- */
  const botRows: LeftRow[] = [];
  for (const bot of bots) {
    if (filter === "needs" && !(bot.pendingNeedsYou > 0)) continue;
    if (filter === "working" && bot.status !== "working") continue;

    const chats = bot.chats ?? [];
    const workspaces = bot.workspaces ?? [];
    const botMatched = !hasQuery || matchesQuery(bot.name, q);
    const matchedChats = hasQuery ? chats.filter((c) => matchesQuery(c.title, q) || matchesQuery(c.lastText, q)) : chats;
    const matchedWs = hasQuery ? workspaces.filter((w) => workspaceMatchesQuery(w, q, projectById)) : workspaces;

    if (hasQuery && !botMatched && matchedChats.length === 0 && matchedWs.length === 0) continue;

    // 搜索时强制展开，确保匹配子项可见；无搜索时按折叠状态
    const collapsed = hasQuery ? false : Boolean(collapsedBots[bot.id]);
    botRows.push({
      kind: "bot",
      id: bot.id,
      bot,
      active: activeBotId === bot.id,
      collapsed,
      needsCount: bot.pendingNeedsYou ?? 0,
      unread: botUnread(bot),
      status: bot.status,
    });
    if (collapsed) continue;

    const chatList = hasQuery && !botMatched ? matchedChats : chats;
    const wsList = hasQuery && !botMatched ? matchedWs : workspaces;
    for (const chat of chatList) {
      botRows.push({
        kind: "chat",
        id: chat.id,
        botId: bot.id,
        chat,
        active: activeChatId !== null && activeChatId === chat.id,
      });
    }
    for (const ws of wsList) {
      botRows.push({
        kind: "workspace",
        id: ws.id,
        botId: bot.id,
        ws,
        active: activeWorkspaceId !== null && activeWorkspaceId === ws.id,
      });
    }
    if (!hasQuery || botMatched) {
      botRows.push({ kind: "add-chat", id: `add-chat:${bot.id}`, botId: bot.id });
    }
  }

  if (bots.length === 0) {
    rows.push({ kind: "section", id: "bots", label: "Bots" });
    rows.push({ kind: "empty", id: "empty-bots", text: "还没有 Bot", action: "new-bot" });
  } else if (botRows.length > 0) {
    rows.push({ kind: "section", id: "bots", label: "Bots" });
    rows.push(...botRows);
  } else {
    // 有 bot 但被搜索/过滤清空
    const text = hasQuery
      ? `没有匹配「${q}」的 Bot`
      : filter === "needs"
        ? "没有待你处理的 Bot"
        : "没有运行中的 Bot";
    rows.push({ kind: "empty", id: "empty-bots-filter", text });
  }

  /* ---------------- 项目区 ---------------- */
  const projectRows: LeftRow[] = [];
  for (const project of projects) {
    const allWs = project.workspaces ?? [];
    let wsFiltered = allWs;
    if (filter === "needs") wsFiltered = allWs.filter((w) => workspaceHasError(w));
    else if (filter === "working") wsFiltered = allWs.filter((w) => (w.activeDispatches ?? 0) > 0);

    if (filter !== "all" && wsFiltered.length === 0) continue;

    const projectMatched = !hasQuery || matchesQuery(project.name, q) || matchesQuery(project.abbr, q);
    const matchedWs = hasQuery ? wsFiltered.filter((w) => workspaceMatchesQuery(w, q, projectById)) : wsFiltered;
    if (hasQuery && !projectMatched && matchedWs.length === 0) continue;

    const wsList = hasQuery && !projectMatched ? matchedWs : wsFiltered;
    const collapsed = hasQuery ? false : Boolean(collapsedProjects[project.id]);
    const active =
      activeWorkspaceId !== null &&
      (allWs.some((w) => w.id === activeWorkspaceId) || wsList.some((w) => w.id === activeWorkspaceId));
    projectRows.push({ kind: "project", id: project.id, project, collapsed, active });
    if (collapsed) continue;
    for (const ws of wsList) {
      projectRows.push({
        kind: "project-ws",
        id: ws.id,
        projectId: project.id,
        ws,
        active: activeWorkspaceId !== null && activeWorkspaceId === ws.id,
      });
    }
  }

  if (projectRows.length > 0) {
    rows.push({ kind: "section", id: "projects", label: "项目" });
    rows.push(...projectRows);
  }

  return rows;
}
