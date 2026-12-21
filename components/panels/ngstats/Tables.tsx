"use client";

import * as React from "react";
import { ArrowDown, ArrowUp, ExternalLink, Globe2, Inbox, Search, ShieldAlert, UserRound } from "lucide-react";
import { Input } from "@/components/ui/input";
import { cn, formatBytes } from "@/lib/utils";
import { fmtNumber, fmtPercent, shortPath, type IPStat, type PathStat, type RefererStat, type UAStat } from "./types";

function ShareBar({ share, color = "#22d3ee" }: { share: number; color?: string }) {
  return (
    <div className="relative h-1.5 w-full min-w-[44px] overflow-hidden rounded-full bg-[rgba(148,178,255,0.10)]">
      <div
        className="h-full rounded-full"
        style={{ width: `${Math.max(share > 0 ? 3 : 0, Math.min(100, share * 100))}%`, background: `linear-gradient(90deg, ${color}, ${color}99)`, boxShadow: `0 0 8px ${color}55` }}
      />
    </div>
  );
}

function TableEmpty({ text }: { text: string }) {
  return (
    <div className="flex flex-col items-center justify-center gap-2 py-10 text-center text-xs text-slate-500">
      <Inbox className="size-6 text-slate-600" />
      <span>{text}</span>
    </div>
  );
}

function CardShell({
  title,
  icon,
  count,
  extra,
  testId,
  children,
}: {
  title: string;
  icon: React.ReactNode;
  count?: number;
  extra?: React.ReactNode;
  testId: string;
  children: React.ReactNode;
}) {
  return (
    <div className="glass-subtle flex min-w-0 flex-col rounded-2xl border border-white/[0.06]" data-testid={testId}>
      <div className="flex shrink-0 items-center justify-between gap-2 border-b border-white/[0.06] px-3.5 py-2.5">
        <div className="flex min-w-0 items-center gap-2">
          <span className="flex size-6 items-center justify-center rounded-lg bg-cyan-400/10 text-cyan-300">{icon}</span>
          <h3 className="truncate text-xs font-semibold tracking-tight text-slate-100">{title}</h3>
          {typeof count === "number" ? (
            <span className="mono rounded-full bg-white/[0.06] px-1.5 py-px text-[10px] text-slate-400">{count}</span>
          ) : null}
        </div>
        {extra}
      </div>
      <div className="min-w-0">{children}</div>
    </div>
  );
}

function ShowMore({ total, shown, onMore, step = 10 }: { total: number; shown: number; onMore: () => void; step?: number }) {
  if (total <= shown) return null;
  return (
    <div className="border-t border-white/[0.05] px-3.5 py-2">
      <button
        type="button"
        onClick={onMore}
        className="w-full rounded-lg px-2 py-1.5 text-[11px] text-cyan-300 transition-colors hover:bg-cyan-400/10 hover:text-cyan-200"
        data-testid="stats-show-more-top-paths"
      >
        显示更多（还有 {Math.min(step, total - shown)} 条，共 {total} 条）
      </button>
    </div>
  );
}

/* ------------------------------ Top paths ------------------------------ */

export function TopPathsCard({ paths, totalRequests }: { paths: PathStat[]; totalRequests: number }) {
  const [query, setQuery] = React.useState("");
  const [sortKey, setSortKey] = React.useState<"count" | "bytes" | "errors" | "path">("count");
  const [asc, setAsc] = React.useState(false);
  const [limit, setLimit] = React.useState(10);

  const rows = React.useMemo(() => {
    const q = query.trim().toLowerCase();
    const filtered = q ? paths.filter((p) => p.path.toLowerCase().includes(q)) : paths;
    const sorted = [...filtered].sort((a, b) => {
      let d = 0;
      if (sortKey === "count") d = a.count - b.count;
      else if (sortKey === "bytes") d = a.bytes - b.bytes;
      else if (sortKey === "errors") d = a.errors - b.errors;
      else d = a.path.localeCompare(b.path);
      return asc ? d : -d;
    });
    return sorted;
  }, [paths, query, sortKey, asc]);

  const toggleSort = (k: typeof sortKey) => {
    if (sortKey === k) setAsc((v) => !v);
    else {
      setSortKey(k);
      setAsc(false);
    }
  };
  const SortIcon = ({ k }: { k: typeof sortKey }) =>
    sortKey === k ? asc ? <ArrowUp className="size-3" /> : <ArrowDown className="size-3" /> : null;

  const visible = rows.slice(0, limit);
  return (
    <CardShell
      title="Top 路径"
      icon={<ExternalLink className="size-3.5" />}
      count={paths.length}
      testId="stats-top-paths-card"
      extra={
        <div className="relative w-32 sm:w-40">
          <Search className="pointer-events-none absolute left-2 top-1/2 size-3 -translate-y-1/2 text-slate-500" />
          <Input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="搜索路径…"
            className="h-7 pl-7 text-[11px]"
            aria-label="搜索路径"
            data-testid="stats-path-search"
          />
        </div>
      }
    >
      <div className="scrollbar-thin max-h-[420px] overflow-auto" data-testid="stats-top-paths-table">
        {paths.length === 0 ? (
          <TableEmpty text="当前时间范围内没有请求路径数据" />
        ) : rows.length === 0 ? (
          <TableEmpty text="没有匹配的路径" />
        ) : (
          <table className="w-full table-fixed border-collapse text-xs">
            <thead className="sticky top-0 z-10 bg-[#0a1020]/95 backdrop-blur-sm">
              <tr className="border-b border-white/[0.06] text-[10.5px] uppercase tracking-wide text-slate-500">
                <th className="w-[38%] px-3 py-2 text-left font-medium">
                  <button type="button" className="inline-flex items-center gap-1 hover:text-cyan-200" onClick={() => toggleSort("path")}>
                    路径 <SortIcon k="path" />
                  </button>
                </th>
                <th className="w-[12%] px-2 py-2 text-right font-medium">
                  <button type="button" className="inline-flex items-center justify-end gap-1 hover:text-cyan-200" onClick={() => toggleSort("count")}>
                    请求 <SortIcon k="count" />
                  </button>
                </th>
                <th className="w-[19%] px-2 py-2 text-left font-medium">占比</th>
                <th className="w-[17%] px-2 py-2 text-right font-medium">
                  <button type="button" className="inline-flex items-center justify-end gap-1 hover:text-cyan-200" onClick={() => toggleSort("bytes")}>
                    流量 <SortIcon k="bytes" />
                  </button>
                </th>
                <th className="w-[14%] px-2.5 py-2 text-right font-medium">
                  <button type="button" className="inline-flex items-center justify-end gap-1 hover:text-cyan-200" onClick={() => toggleSort("errors")}>
                    错误 <SortIcon k="errors" />
                  </button>
                </th>
              </tr>
            </thead>
            <tbody>
              {visible.map((p, i) => (
                <tr key={p.path} className="group border-b border-white/[0.04] last:border-0 hover:bg-white/[0.03]" data-testid={`stats-path-row-${i}`}>
                  <td className="px-3 py-2">
                    <span className="mono block truncate text-[11.5px] text-slate-200" title={p.path}>
                      {shortPath(p.path, 64)}
                    </span>
                  </td>
                  <td className="mono px-2 py-2 text-right tabular-nums text-slate-100">{fmtNumber(p.count)}</td>
                  <td className="px-2 py-2">
                    <div className="flex items-center gap-1.5">
                      <span className="min-w-0 flex-1">
                        <ShareBar share={p.share} color="#22d3ee" />
                      </span>
                      <span className="mono w-11 shrink-0 text-right text-[10.5px] tabular-nums text-slate-400">{fmtPercent(p.share)}</span>
                    </div>
                  </td>
                  <td className="mono px-2 py-2 text-right text-[11px] tabular-nums text-slate-300">{formatBytes(p.bytes)}</td>
                  <td className={cn("mono px-2.5 py-2 text-right text-[11px] tabular-nums", p.errors > 0 ? "text-rose-300" : "text-slate-600")}>
                    {p.errors > 0 ? fmtNumber(p.errors) : "0"}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
      <ShowMore total={rows.length} shown={visible.length} onMore={() => setLimit((n) => n + 10)} />
      {totalRequests > 0 ? (
        <div className="border-t border-white/[0.05] px-3.5 py-1.5 text-[10px] text-slate-500">
          占比基于当前范围的总请求数（{fmtNumber(totalRequests)}）
        </div>
      ) : null}
    </CardShell>
  );
}

/* ------------------------------ Top referers ------------------------------ */

export function TopReferersCard({ referers }: { referers: RefererStat[] }) {
  const [limit, setLimit] = React.useState(10);
  const visible = referers.slice(0, limit);
  return (
    <CardShell title="Top 来源 Referer" icon={<Globe2 className="size-3.5" />} count={referers.length} testId="stats-top-referers-card">
      <div className="scrollbar-thin max-h-[360px] overflow-auto" data-testid="stats-top-referers-table">
        {referers.length === 0 ? (
          <TableEmpty text="暂无来源数据" />
        ) : (
          <ul className="divide-y divide-white/[0.04]">
            {visible.map((r, i) => (
              <li key={r.referer} className="flex items-center gap-2.5 px-3.5 py-2 hover:bg-white/[0.03]" data-testid={`stats-referer-row-${i}`}>
                <span className="mono w-4 shrink-0 text-[10px] text-slate-600">{i + 1}</span>
                <span className={cn("mono min-w-0 flex-1 truncate text-[11.5px]", r.referer === "-" ? "text-slate-500" : "text-slate-200")} title={r.referer}>
                  {r.referer === "-" ? "（直接访问 / 无来源）" : r.referer}
                </span>
                <span className="mono shrink-0 text-[11px] tabular-nums text-slate-100">{fmtNumber(r.count)}</span>
                <span className="mono w-11 shrink-0 text-right text-[10.5px] tabular-nums text-slate-400">{fmtPercent(r.share)}</span>
              </li>
            ))}
          </ul>
        )}
      </div>
      {referers.length > visible.length ? (
        <div className="border-t border-white/[0.05] px-3.5 py-2">
          <button type="button" onClick={() => setLimit((n) => n + 10)} className="w-full rounded-lg px-2 py-1.5 text-[11px] text-cyan-300 hover:bg-cyan-400/10" data-testid="stats-show-more-referers">
            显示更多（共 {referers.length} 条）
          </button>
        </div>
      ) : null}
    </CardShell>
  );
}

/* ------------------------------ Top user agents ------------------------------ */

export function TopUAsCard({ uas }: { uas: UAStat[] }) {
  const [limit, setLimit] = React.useState(10);
  const visible = uas.slice(0, limit);
  return (
    <CardShell title="Top User-Agent" icon={<UserRound className="size-3.5" />} count={uas.length} testId="stats-top-uas-card">
      <div className="scrollbar-thin max-h-[360px] overflow-auto" data-testid="stats-top-uas-table">
        {uas.length === 0 ? (
          <TableEmpty text="暂无 User-Agent 数据" />
        ) : (
          <ul className="divide-y divide-white/[0.04]">
            {visible.map((u, i) => (
              <li key={u.ua} className="px-3.5 py-2 hover:bg-white/[0.03]" data-testid={`stats-ua-row-${i}`} title={u.ua}>
                <div className="flex items-center gap-2">
                  <span className="mono w-4 shrink-0 text-[10px] text-slate-600">{i + 1}</span>
                  <span className="mono min-w-0 flex-1 truncate text-[11.5px] text-slate-200">{u.ua === "-" ? "（空）" : u.ua}</span>
                  <span className="mono shrink-0 text-[11px] tabular-nums text-slate-100">{fmtNumber(u.count)}</span>
                  <span className="mono w-11 shrink-0 text-right text-[10.5px] tabular-nums text-slate-400">{fmtPercent(u.share)}</span>
                </div>
                <div className="mt-1.5 pl-6">
                  <ShareBar share={u.share} color="#a78bfa" />
                </div>
              </li>
            ))}
          </ul>
        )}
      </div>
      {uas.length > visible.length ? (
        <div className="border-t border-white/[0.05] px-3.5 py-2">
          <button type="button" onClick={() => setLimit((n) => n + 10)} className="w-full rounded-lg px-2 py-1.5 text-[11px] text-cyan-300 hover:bg-cyan-400/10" data-testid="stats-show-more-uas">
            显示更多（共 {uas.length} 条）
          </button>
        </div>
      ) : null}
    </CardShell>
  );
}

/* ------------------------------ Top IPs ------------------------------ */

export function TopIPsCard({ ips }: { ips: IPStat[] }) {
  const [limit, setLimit] = React.useState(10);
  const visible = ips.slice(0, limit);
  return (
    <CardShell title="Top 客户端 IP" icon={<ShieldAlert className="size-3.5" />} count={ips.length} testId="stats-top-ips-card">
      <div className="scrollbar-thin max-h-[360px] overflow-auto" data-testid="stats-top-ips-table">
        {ips.length === 0 ? (
          <TableEmpty text="暂无客户端 IP 数据" />
        ) : (
          <table className="w-full table-fixed border-collapse text-xs">
            <thead className="sticky top-0 z-10 bg-[#0a1020]/95 backdrop-blur-sm">
              <tr className="border-b border-white/[0.06] text-[10.5px] uppercase tracking-wide text-slate-500">
                <th className="w-[46%] px-3 py-2 text-left font-medium">IP 地址</th>
                <th className="w-[20%] px-2 py-2 text-right font-medium">请求</th>
                <th className="w-[18%] px-2 py-2 text-right font-medium">流量</th>
                <th className="w-[16%] px-2.5 py-2 text-right font-medium">占比</th>
              </tr>
            </thead>
            <tbody>
              {visible.map((ip, i) => (
                <tr key={ip.ip} className="border-b border-white/[0.04] last:border-0 hover:bg-white/[0.03]" data-testid={`stats-ip-row-${i}`}>
                  <td className="px-3 py-2">
                    <div className="flex items-center gap-1.5">
                      <span className="mono truncate text-[11.5px] text-slate-200" title={ip.ip}>
                        {ip.ip}
                      </span>
                      {ip.private ? (
                        <span className="shrink-0 rounded border border-slate-500/30 bg-slate-500/10 px-1 py-px text-[9px] text-slate-400" title="私有 / 本地地址">
                          私有
                        </span>
                      ) : null}
                    </div>
                  </td>
                  <td className="mono px-2 py-2 text-right tabular-nums text-slate-100">{fmtNumber(ip.count)}</td>
                  <td className="mono px-2 py-2 text-right text-[11px] tabular-nums text-slate-300">{formatBytes(ip.bytes)}</td>
                  <td className="mono px-2.5 py-2 text-right text-[10.5px] tabular-nums text-slate-400">{fmtPercent(ip.share)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
      {ips.length > visible.length ? (
        <div className="border-t border-white/[0.05] px-3.5 py-2">
          <button type="button" onClick={() => setLimit((n) => n + 10)} className="w-full rounded-lg px-2 py-1.5 text-[11px] text-cyan-300 hover:bg-cyan-400/10" data-testid="stats-show-more-ips">
            显示更多（共 {ips.length} 条）
          </button>
        </div>
      ) : null}
    </CardShell>
  );
}
