/**
 * 终端广播输入（Terminal Broadcast）共享状态。
 *
 * 设计：
 *  - 广播开关由 TerminalWorkspace 顶部的「广播」按钮控制（ConsoleShell 持有状态并传入）。
 *  - 每个 TerminalPane 持有自己的 SessionClient；发起输入的活动标签把 onData / 粘贴 / 快捷命令等
 *    所有write路径统一通过 `emitTerminalInput(tabId, data)` 发送，该函数调用由
 *    `setBroadcastDispatcher` 注册的转发器（TerminalWorkspace 注册），把同一份数据写入其他已连接标签的
 *    SessionClient.sendInput。
 *  - 由于只向「其他」标签转发（排除发起者自身），不会产生回环或重复输入。
 */

export type BroadcastDispatcher = (sourceTabId: string, data: string) => void;

let dispatcher: BroadcastDispatcher | null = null;

/** TerminalWorkspace 挂载时注册转发器；卸载时传 null 解除。 */
export function setBroadcastDispatcher(fn: BroadcastDispatcher | null): void {
  dispatcher = fn;
}

/** 供 TerminalPane 的所有输入发送路径调用：先写自身，再在广播开启时写到其他已连接标签。 */
export function emitTerminalInput(sourceTabId: string, data: string): void {
  if (!data || !dispatcher) return;
  try {
    dispatcher(sourceTabId, data);
  } catch {
    /* ignore */
  }
}

export function hasBroadcastDispatcher(): boolean {
  return dispatcher !== null;
}
