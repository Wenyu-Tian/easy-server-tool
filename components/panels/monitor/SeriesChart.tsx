"use client";

import * as React from "react";
import { cn } from "@/lib/utils";
import { formatTs, type SeriesPoint } from "./types";

export interface ChartLine {
  key: "cpu" | "mem" | "disk" | "load1";
  label: string;
  color: string;
  get: (p: SeriesPoint) => number;
}

export const CHART_LINES: ChartLine[] = [
  { key: "cpu", label: "CPU %", color: "#f43f5e", get: (p) => p.cpu },
  { key: "mem", label: "内存 %", color: "#22d3ee", get: (p) => p.mem },
  { key: "disk", label: "磁盘 %", color: "#a78bfa", get: (p) => p.disk },
];

/** 纯 SVG 折线图（带网格、坐标轴、hover tooltip 与图例开关）。 */
export function SeriesChart({
  points,
  lines,
  height = 220,
  showLegend = true,
  testId = "mon-series-chart",
  emptyText = "暂无趋势数据，点击「立即采集」生成采样点",
}: {
  points: SeriesPoint[];
  lines: ChartLine[];
  height?: number;
  showLegend?: boolean;
  testId?: string;
  emptyText?: string;
}) {
  const [active, setActive] = React.useState<Record<string, boolean>>(() =>
    Object.fromEntries(lines.map((l) => [l.key, true])),
  );
  const [hoverIdx, setHoverIdx] = React.useState<number | null>(null);
  const wrapRef = React.useRef<HTMLDivElement | null>(null);
  const [width, setWidth] = React.useState(720);

  React.useEffect(() => {
    const el = wrapRef.current;
    if (!el) return;
    const update = () => setWidth(Math.max(240, el.clientWidth || 720));
    update();
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const enabled = lines.filter((l) => active[l.key] !== false);
  const padL = 40;
  const padR = 14;
  const padT = 12;
  const padB = 24;
  const innerW = Math.max(10, width - padL - padR);
  const innerH = height - padT - padB;

  const hasData = points.length > 0;
  const t0 = hasData ? points[0].ts : 0;
  const t1 = hasData ? points[points.length - 1].ts : 1;
  const span = Math.max(1, t1 - t0);
  const isPct = (l: ChartLine) => l.key !== "load1";
  // Y scale: percentage lines share 0-100; if load1 is shown, scale to max(100, maxLoad*1.2)
  const maxLoad = Math.max(
    1,
    ...points.map((p) => {
      let m = 0;
      for (const l of enabled) {
        if (!isPct(l)) m = Math.max(m, l.get(p));
      }
      return m;
    }),
  );
  const maxY = enabled.some((l) => !isPct(l)) && enabled.every((l) => !isPct(l)) ? Math.ceil(maxLoad * 1.2) : enabled.some((l) => !isPct(l)) ? Math.max(100, Math.ceil(maxLoad * 1.2)) : 100;

  const xOf = (ts: number) => padL + ((ts - t0) / span) * innerW;
  const yOf = (v: number) => padT + innerH - (Math.max(0, Math.min(maxY, v)) / maxY) * innerH;

  const yTicks = [0, 0.25, 0.5, 0.75, 1].map((f) => Math.round(maxY * f));
  const xTickCount = Math.min(5, Math.max(2, Math.floor(innerW / 120)));
  const xTicks: number[] = [];
  if (hasData) {
    for (let i = 0; i < xTickCount; i++) {
      xTicks.push(t0 + (span * i) / (xTickCount - 1));
    }
  } else {
    for (let i = 0; i < xTickCount; i++) xTicks.push(0);
  }

  const handleMove = (e: React.PointerEvent<SVGSVGElement> | React.MouseEvent<SVGSVGElement>) => {
    if (!hasData) return;
    const rect = e.currentTarget.getBoundingClientRect();
    const x = e.clientX - rect.left;
    const ratio = (x - padL) / innerW;
    let idx = Math.round(ratio * (points.length - 1));
    idx = Math.max(0, Math.min(points.length - 1, idx));
    setHoverIdx(idx);
  };

  const hoverPoint = hoverIdx !== null && hoverIdx < points.length ? points[hoverIdx] : null;
  const tooltipLeft = hoverPoint ? Math.min(Math.max(8, xOf(hoverPoint.ts) - 80), Math.max(8, width - 176)) : 0;

  return (
    <div ref={wrapRef} className="relative w-full" data-testid={testId}>
      {showLegend ? (
        <div className="mb-2 flex flex-wrap items-center gap-2" data-testid={`${testId}-legend`}>
          {lines.map((l) => {
            const on = active[l.key] !== false;
            return (
              <button
                key={l.key}
                type="button"
                data-testid={`${testId}-legend-${l.key}`}
                aria-pressed={on}
                onClick={() => setActive((prev) => ({ ...prev, [l.key]: !on }))}
                className={cn(
                  "inline-flex items-center gap-1.5 rounded-lg border px-2 py-1 text-[11px] transition-all",
                  on ? "border-white/[0.12] bg-white/[0.05] text-slate-200" : "border-white/[0.06] bg-transparent text-slate-500 line-through",
                )}
              >
                <span className="size-2 rounded-full" style={{ backgroundColor: l.color, opacity: on ? 1 : 0.35 }} />
                {l.label}
              </button>
            );
          })}
          <span className="mono ml-auto text-[10px] text-slate-500">{points.length} 点</span>
        </div>
      ) : null}
      <div className="relative overflow-hidden rounded-xl border border-white/[0.07] bg-[#050a16]/80">
        {hasData ? (
          <svg
            width={width}
            height={height}
            viewBox={`0 0 ${width} ${height}`}
            role="img"
            aria-label="主机指标趋势图"
            data-testid={`${testId}-svg`}
            onMouseMove={handleMove}
            onMouseLeave={() => setHoverIdx(null)}
            className="block touch-none select-none"
          >
            <defs>
              {enabled.map((l) => (
                <linearGradient key={l.key} id={`grad-${testId}-${l.key}`} x1="0" y1="0" x2="0" y2="1">
                  <stop offset="0%" stopColor={l.color} stopOpacity="0.28" />
                  <stop offset="100%" stopColor={l.color} stopOpacity="0" />
                </linearGradient>
              ))}
            </defs>
            {/* grid */}
            {yTicks.map((v, i) => (
              <g key={i}>
                <line x1={padL} x2={width - padR} y1={yOf(v)} y2={yOf(v)} stroke="rgba(148,178,255,0.10)" strokeDasharray="3 4" />
                <text x={padL - 6} y={yOf(v) + 3} textAnchor="end" className="mono" fontSize="9.5" fill="#64748b">
                  {v}
                </text>
              </g>
            ))}
            {xTicks.map((ts, i) => (
              <text key={i} x={xOf(ts)} y={height - 6} textAnchor={i === 0 ? "start" : i === xTicks.length - 1 ? "end" : "middle"} className="mono" fontSize="9.5" fill="#64748b">
                {formatTs(ts)}
              </text>
            ))}
            {/* series */}
            {enabled.map((l) => {
              const pts = points.map((p) => [xOf(p.ts), yOf(l.get(p))] as const);
              const linePath = pts.map(([x, y], i) => `${i === 0 ? "M" : "L"}${x.toFixed(1)},${y.toFixed(1)}`).join(" ");
              const areaPath = `${linePath} L${pts[pts.length - 1][0].toFixed(1)},${(padT + innerH).toFixed(1)} L${pts[0][0].toFixed(1)},${(padT + innerH).toFixed(1)} Z`;
              return (
                <g key={l.key} data-testid={`${testId}-line-${l.key}`}>
                  {points.length > 1 ? <path d={areaPath} fill={`url(#grad-${testId}-${l.key})`} /> : null}
                  {points.length > 1 ? (
                    <path d={linePath} fill="none" stroke={l.color} strokeWidth="2" strokeLinejoin="round" strokeLinecap="round" />
                  ) : null}
                  {points.map((p, i) => (
                    <circle key={i} cx={xOf(p.ts)} cy={yOf(l.get(p))} r={points.length > 30 ? 1.2 : 2.4} fill={l.color} opacity={0.9} />
                  ))}
                </g>
              );
            })}
            {/* hover line */}
            {hoverPoint ? (
              <line x1={xOf(hoverPoint.ts)} x2={xOf(hoverPoint.ts)} y1={padT} y2={padT + innerH} stroke="rgba(226,232,240,0.35)" strokeDasharray="3 3" />
            ) : null}
          </svg>
        ) : (
          <div className="flex items-center justify-center px-4 text-center text-xs text-slate-500" style={{ height }} data-testid={`${testId}-empty`}>
            {emptyText}
          </div>
        )}
        {hoverPoint ? (
          <div
            className="glass-strong pointer-events-none absolute top-2 z-10 min-w-[164px] rounded-lg px-2.5 py-2 text-[11px] shadow-xl"
            style={{ left: tooltipLeft }}
            data-testid={`${testId}-tooltip`}
          >
            <div className="mono mb-1 text-[10px] text-slate-400">{formatTs(hoverPoint.ts, true)}</div>
            {enabled.map((l) => (
              <div key={l.key} className="flex items-center justify-between gap-3">
                <span className="flex items-center gap-1.5 text-slate-300">
                  <span className="size-1.5 rounded-full" style={{ backgroundColor: l.color }} />
                  {l.label}
                </span>
                <span className="mono font-medium text-slate-100">{l.get(hoverPoint).toFixed(l.key === "load1" ? 2 : 1)}</span>
              </div>
            ))}
          </div>
        ) : null}
      </div>
    </div>
  );
}

/** 迷你进度条（CPU/内存/磁盘等）。 */
export function MetricBar({
  value,
  color = "#22d3ee",
  testId,
  className,
}: {
  value: number;
  color?: string;
  testId?: string;
  className?: string;
}) {
  const pct = Math.max(0, Math.min(100, value));
  return (
    <div className={cn("h-1.5 w-full overflow-hidden rounded-full bg-white/[0.07]", className)} data-testid={testId} data-value={Math.round(pct * 10) / 10}>
      <div
        className="h-full rounded-full transition-all duration-500"
        style={{ width: `${pct}%`, background: `linear-gradient(90deg, ${color}99, ${color})`, boxShadow: `0 0 10px -2px ${color}` }}
      />
    </div>
  );
}
