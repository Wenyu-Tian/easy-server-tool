"use client";

import * as React from "react";
import { cn, formatBytes } from "@/lib/utils";
import {
  fmtBucketLabel,
  fmtFullTime,
  fmtNumber,
  fmtPercent,
  type CodeCount,
  type MethodCount,
  type StatsRange,
  type TrendBucket,
} from "./types";

/* ------------------------------ helpers ------------------------------ */

function niceMax(v: number): number {
  if (v <= 0) return 1;
  const exp = Math.floor(Math.log10(v));
  const base = Math.pow(10, exp);
  const frac = v / base;
  let nice: number;
  if (frac <= 1) nice = 1;
  else if (frac <= 2) nice = 2;
  else if (frac <= 5) nice = 5;
  else nice = 10;
  return nice * base;
}

function fmtAxis(v: number): string {
  if (v >= 1000000) return `${(v / 1000000).toFixed(v % 1000000 === 0 ? 0 : 1)}M`;
  if (v >= 1000) return `${(v / 1000).toFixed(v % 1000 === 0 ? 0 : 1)}k`;
  if (Number.isInteger(v)) return String(v);
  return v.toFixed(1);
}

function fmtAxisBytes(v: number): string {
  return formatBytes(v, 0);
}

/* ------------------------------ Trend chart ------------------------------ */

export interface TrendChartProps {
  data: TrendBucket[];
  range: StatsRange;
  bucketSeconds: number;
  height?: number;
  onHoverChange?: (b: TrendBucket | null) => void;
}

/**
 * Lightweight pure-SVG trend chart: requests area/line + errors area + bytes
 * secondary line, with grid, axis ticks, hover crosshair + custom tooltip.
 */
export function TrendChart({ data, range, bucketSeconds, height = 260 }: TrendChartProps) {
  const [hover, setHover] = React.useState<number | null>(null);
  const [width, setWidth] = React.useState(760);
  const wrapRef = React.useRef<HTMLDivElement | null>(null);

  React.useEffect(() => {
    const el = wrapRef.current;
    if (!el) return;
    const ro = new ResizeObserver((entries) => {
      for (const e of entries) {
        const w = Math.max(320, Math.floor(e.contentRect.width));
        setWidth((prev) => (Math.abs(prev - w) > 2 ? w : prev));
      }
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const padL = 46;
  const padR = 52;
  const padT = 16;
  const padB = 30;
  const plotW = Math.max(10, width - padL - padR);
  const plotH = Math.max(10, height - padT - padB);
  const n = data.length;

  const { maxReq, maxBytes } = React.useMemo(() => {
    let mr = 0;
    let mb = 0;
    for (const b of data) {
      mr = Math.max(mr, b.requests);
      mb = Math.max(mb, b.bytes);
    }
    return { maxReq: niceMax(mr || 1), maxBytes: niceMax(mb || 1) };
  }, [data]);

  const x = (i: number) => (n <= 1 ? padL + plotW / 2 : padL + (i / (n - 1)) * plotW);
  const yReq = (v: number) => padT + plotH - (v / maxReq) * plotH;
  const yBytes = (v: number) => padT + plotH - (v / maxBytes) * plotH;

  const reqPath = React.useMemo(() => {
    if (n === 0) return "";
    return data.map((b, i) => `${i === 0 ? "M" : "L"}${x(i).toFixed(1)},${yReq(b.requests).toFixed(1)}`).join(" ");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data, width, height, maxReq]);

  const reqArea = React.useMemo(() => {
    if (n === 0) return "";
    const base = padT + plotH;
    return `${reqPath} L${x(n - 1).toFixed(1)},${base} L${x(0).toFixed(1)},${base} Z`;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [reqPath, n, width, height]);

  const errPath = React.useMemo(() => {
    if (n === 0) return "";
    return data.map((b, i) => `${i === 0 ? "M" : "L"}${x(i).toFixed(1)},${yReq(b.errors).toFixed(1)}`).join(" ");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data, width, height, maxReq]);

  const errArea = React.useMemo(() => {
    if (n === 0) return "";
    const base = padT + plotH;
    return `${errPath} L${x(n - 1).toFixed(1)},${base} L${x(0).toFixed(1)},${base} Z`;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [errPath, n, width, height]);

  const bytesPath = React.useMemo(() => {
    if (n === 0) return "";
    return data.map((b, i) => `${i === 0 ? "M" : "L"}${x(i).toFixed(1)},${yBytes(b.bytes).toFixed(1)}`).join(" ");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data, width, height, maxBytes]);

  // Downsample dense series for path smoothness? SVG handles ≤ 2000 points.
  const yTicks = 4;
  const xTickIdx = React.useMemo(() => {
    if (n === 0) return [];
    if (n <= 8) return data.map((_, i) => i);
    const count = Math.min(7, Math.max(2, Math.floor(plotW / 90)));
    const idxs: number[] = [];
    for (let k = 0; k < count; k++) idxs.push(Math.round((k / (count - 1)) * (n - 1)));
    return Array.from(new Set(idxs));
  }, [data, n, plotW]);

  const onMove = (clientX: number) => {
    const el = wrapRef.current;
    if (!el || n === 0) return;
    const rect = el.getBoundingClientRect();
    const px = clientX - rect.left;
    const ratio = Math.max(0, Math.min(1, (px - padL) / plotW));
    const idx = Math.round(ratio * (n - 1));
    setHover((prev) => (prev === idx ? prev : idx));
  };
  const onLeave = () => setHover(null);

  const hoverBucket = hover != null && hover >= 0 && hover < n ? data[hover] : null;
  const tooltipLeft = hover != null ? Math.min(Math.max(x(hover) + 12, 8), Math.max(8, width - 190)) : 0;
  const tooltipTop = 12;

  return (
    <div
      ref={wrapRef}
      className="relative w-full select-none"
      style={{ height }}
      data-testid="stats-trend-chart"
      onMouseMove={(e) => onMove(e.clientX)}
      onMouseLeave={onLeave}
      onTouchMove={(e) => {
        if (e.touches[0]) onMove(e.touches[0].clientX);
      }}
      onTouchEnd={onLeave}
      role="img"
      aria-label="请求与流量趋势图"
    >
      <svg width={width} height={height} className="block overflow-visible">
        <defs>
          <linearGradient id="ngs-req-grad" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor="#22d3ee" stopOpacity="0.42" />
            <stop offset="60%" stopColor="#22d3ee" stopOpacity="0.10" />
            <stop offset="100%" stopColor="#22d3ee" stopOpacity="0" />
          </linearGradient>
          <linearGradient id="ngs-err-grad" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor="#fb7185" stopOpacity="0.42" />
            <stop offset="100%" stopColor="#fb7185" stopOpacity="0.02" />
          </linearGradient>
          <linearGradient id="ngs-bytes-grad" x1="0" y1="0" x2="1" y2="0">
            <stop offset="0%" stopColor="#a78bfa" />
            <stop offset="100%" stopColor="#f472b6" />
          </linearGradient>
          <filter id="ngs-glow" x="-20%" y="-20%" width="140%" height="140%">
            <feGaussianBlur stdDeviation="2.2" result="blur" />
            <feMerge>
              <feMergeNode in="blur" />
              <feMergeNode in="SourceGraphic" />
            </feMerge>
          </filter>
        </defs>

        {/* Grid + Y ticks (requests) */}
        {Array.from({ length: yTicks + 1 }, (_, k) => {
          const v = (maxReq / yTicks) * k;
          const y = yReq(v);
          return (
            <g key={`yt-${k}`}>
              <line x1={padL} x2={padL + plotW} y1={y} y2={y} stroke="rgba(148,178,255,0.10)" strokeDasharray={k === 0 ? undefined : "3 4"} />
              <text x={padL - 8} y={y + 3.5} textAnchor="end" fontSize="10" fill="rgba(148,163,184,0.85)" className="tabular-nums">
                {fmtAxis(v)}
              </text>
              <text x={padL + plotW + 8} y={y + 3.5} textAnchor="start" fontSize="10" fill="rgba(167,139,250,0.8)" className="tabular-nums">
                {k === 0 ? "0" : fmtAxisBytes((maxBytes / yTicks) * k)}
              </text>
            </g>
          );
        })}

        {/* X ticks */}
        {xTickIdx.map((i) => (
          <g key={`xt-${i}`}>
            <line x1={x(i)} x2={x(i)} y1={padT} y2={padT + plotH} stroke="rgba(148,178,255,0.05)" />
            <text
              x={x(i)}
              y={height - 8}
              textAnchor={i === 0 ? "start" : i === n - 1 ? "end" : "middle"}
              fontSize="10"
              fill="rgba(148,163,184,0.8)"
              className="tabular-nums"
            >
              {fmtBucketLabel(data[i].bucket, range, bucketSeconds)}
            </text>
          </g>
        ))}

        {/* Zero baseline */}
        <line x1={padL} x2={padL + plotW} y1={padT + plotH} y2={padT + plotH} stroke="rgba(148,178,255,0.25)" />

        {/* Areas & lines */}
        {n > 0 ? (
          <>
            <path d={reqArea} fill="url(#ngs-req-grad)" />
            <path d={errArea} fill="url(#ngs-err-grad)" />
            <path d={reqPath} fill="none" stroke="#22d3ee" strokeWidth="1.8" strokeLinejoin="round" strokeLinecap="round" filter="url(#ngs-glow)" data-testid="stats-trend-req-line" />
            <path d={errPath} fill="none" stroke="#fb7185" strokeWidth="1.5" strokeLinejoin="round" strokeLinecap="round" />
            <path d={bytesPath} fill="none" stroke="url(#ngs-bytes-grad)" strokeWidth="1.3" strokeDasharray="5 3" strokeLinejoin="round" strokeLinecap="round" opacity="0.9" />
          </>
        ) : (
          <text x={padL + plotW / 2} y={padT + plotH / 2} textAnchor="middle" fontSize="12" fill="rgba(148,163,184,0.7)">
            暂无趋势数据
          </text>
        )}

        {/* Hover crosshair + marker */}
        {hover != null && hoverBucket ? (
          <g pointerEvents="none">
            <line x1={x(hover)} x2={x(hover)} y1={padT} y2={padT + plotH} stroke="rgba(34,211,238,0.55)" strokeDasharray="3 3" />
            <circle cx={x(hover)} cy={yReq(hoverBucket.requests)} r="4" fill="#22d3ee" stroke="#03131a" strokeWidth="1.5" />
            {hoverBucket.errors > 0 ? <circle cx={x(hover)} cy={yReq(hoverBucket.errors)} r="3.2" fill="#fb7185" stroke="#03131a" strokeWidth="1.2" /> : null}
          </g>
        ) : null}
      </svg>

      {/* Custom tooltip */}
      {hover != null && hoverBucket ? (
        <div
          className="pointer-events-none absolute z-20 w-[178px] rounded-xl border border-cyan-400/25 bg-[#0a1224]/95 px-3 py-2 text-[11px] shadow-2xl backdrop-blur-sm"
          style={{ left: tooltipLeft, top: tooltipTop }}
          data-testid="stats-trend-tooltip"
        >
          <div className="mono mb-1 text-[10.5px] text-slate-400">{fmtFullTime(hoverBucket.bucket)}</div>
          <div className="flex items-center justify-between gap-2 text-slate-200">
            <span className="flex items-center gap-1.5">
              <span className="inline-block size-2 rounded-full bg-cyan-300" />
              请求
            </span>
            <span className="mono tabular-nums font-semibold text-cyan-200">{fmtNumber(hoverBucket.requests)}</span>
          </div>
          <div className="flex items-center justify-between gap-2 text-slate-200">
            <span className="flex items-center gap-1.5">
              <span className="inline-block size-2 rounded-full bg-rose-400" />
              错误
            </span>
            <span className="mono tabular-nums font-semibold text-rose-300">{fmtNumber(hoverBucket.errors)}</span>
          </div>
          <div className="flex items-center justify-between gap-2 text-slate-200">
            <span className="flex items-center gap-1.5">
              <span className="inline-block size-2 rounded-full bg-violet-400" />
              流量
            </span>
            <span className="mono tabular-nums font-semibold text-violet-200">{formatBytes(hoverBucket.bytes)}</span>
          </div>
          <div className="flex items-center justify-between gap-2 text-slate-200">
            <span className="flex items-center gap-1.5">
              <span className="inline-block size-2 rounded-full bg-emerald-400" />
              独立访客
            </span>
            <span className="mono tabular-nums font-semibold text-emerald-200">{fmtNumber(hoverBucket.uniqueVisitors)}</span>
          </div>
        </div>
      ) : null}
    </div>
  );
}

/* ------------------------------ Status distribution ------------------------------ */

export const STATUS_COLORS: Record<string, string> = {
  "2xx": "#34d399",
  "3xx": "#60a5fa",
  "4xx": "#fbbf24",
  "5xx": "#fb7185",
  other: "#94a3b8",
};

export const STATUS_LABELS: Record<string, string> = {
  "2xx": "成功 2xx",
  "3xx": "重定向 3xx",
  "4xx": "客户端错误 4xx",
  "5xx": "服务端错误 5xx",
  other: "其他",
};

export function StatusChart({
  classes,
  codes,
  total,
  onSelectClass,
}: {
  classes: Record<string, number>;
  codes: CodeCount[];
  total: number;
  onSelectClass?: (cls: string | null) => void;
}) {
  const [active, setActive] = React.useState<string | null>(null);
  const keys = ["2xx", "3xx", "4xx", "5xx"];
  const sum = keys.reduce((a, k) => a + (classes[k] || 0), 0) || 1;
  const size = 168;
  const r = 64;
  const stroke = 18;
  const C = 2 * Math.PI * r;
  let offset = 0;
  const segs = keys.map((k) => {
    const v = classes[k] || 0;
    const frac = v / sum;
    const len = frac * C;
    const seg = { key: k, v, frac, len, offset };
    offset += len;
    return seg;
  });

  return (
    <div className="flex flex-col items-center gap-4 sm:flex-row sm:items-center" data-testid="stats-status-chart">
      <div className="relative shrink-0" style={{ width: size, height: size }}>
        <svg width={size} height={size} viewBox={`0 0 ${size} ${size}`} role="img" aria-label="状态码分布环形图">
          <circle cx={size / 2} cy={size / 2} r={r} fill="none" stroke="rgba(148,178,255,0.10)" strokeWidth={stroke} />
          <g transform={`rotate(-90 ${size / 2} ${size / 2})`}>
            {segs.map((s) => {
              if (s.v <= 0) return null;
              const dim = active && active !== s.key;
              return (
                <circle
                  key={s.key}
                  cx={size / 2}
                  cy={size / 2}
                  r={r}
                  fill="none"
                  stroke={STATUS_COLORS[s.key] || STATUS_COLORS.other}
                  strokeWidth={active === s.key ? stroke + 4 : stroke}
                  strokeDasharray={`${Math.max(0, s.len - 1.5)} ${C - Math.max(0, s.len - 1.5)}`}
                  strokeDashoffset={-s.offset}
                  strokeLinecap="butt"
                  opacity={dim ? 0.28 : 1}
                  className="cursor-pointer transition-all duration-200"
                  onMouseEnter={() => {
                    setActive(s.key);
                    onSelectClass?.(s.key);
                  }}
                  onMouseLeave={() => {
                    setActive(null);
                    onSelectClass?.(null);
                  }}
                >
                  <title>{`${STATUS_LABELS[s.key]}：${fmtNumber(s.v)}（${fmtPercent(s.v / (total || sum))}）`}</title>
                </circle>
              );
            })}
          </g>
        </svg>
        <div className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center">
          <span className="mono text-xl font-semibold tabular-nums text-slate-50">{fmtNumber(total)}</span>
          <span className="text-[10px] text-slate-500">总请求</span>
        </div>
      </div>
      <div className="flex w-full min-w-0 flex-1 flex-col gap-1.5">
        {segs.map((s) => {
          const v = classes[s.key] || 0;
          const pct = total > 0 ? v / total : 0;
          return (
            <button
              key={s.key}
              type="button"
              className={cn(
                "group flex items-center gap-2 rounded-lg px-2 py-1.5 text-left transition-colors",
                active === s.key ? "bg-white/[0.07]" : "hover:bg-white/[0.04]",
              )}
              onMouseEnter={() => setActive(s.key)}
              onMouseLeave={() => setActive(null)}
              data-testid={`stats-status-legend-${s.key}`}
            >
              <span className="size-2.5 shrink-0 rounded-full" style={{ backgroundColor: STATUS_COLORS[s.key] || STATUS_COLORS.other, boxShadow: `0 0 10px ${STATUS_COLORS[s.key] || STATUS_COLORS.other}` }} />
              <span className="min-w-0 flex-1 truncate text-xs text-slate-300">{STATUS_LABELS[s.key]}</span>
              <span className="mono text-xs tabular-nums text-slate-100">{fmtNumber(v)}</span>
              <span className="mono w-12 text-right text-[11px] tabular-nums text-slate-400">{fmtPercent(pct)}</span>
            </button>
          );
        })}
      </div>
      {codes.length > 0 ? (
        <div className="flex w-full flex-wrap gap-1.5 sm:w-auto sm:max-w-[210px]" data-testid="stats-status-codes">
          {codes.slice(0, 12).map((c) => {
            const color = STATUS_COLORS[`${Math.floor(c.code / 100)}xx`] || STATUS_COLORS.other;
            return (
              <span
                key={c.code}
                className="mono inline-flex items-center gap-1 rounded-md border px-1.5 py-0.5 text-[10.5px] tabular-nums"
                style={{ borderColor: `${color}44`, backgroundColor: `${color}14`, color }}
                title={`状态码 ${c.code}：${fmtNumber(c.count)} 次`}
              >
                {c.code}
                <span className="text-slate-400">×</span>
                {fmtNumber(c.count)}
              </span>
            );
          })}
        </div>
      ) : null}
    </div>
  );
}

/* ------------------------------ Method distribution ------------------------------ */

export function MethodBars({ methods, total }: { methods: MethodCount[]; total: number }) {
  const max = methods.reduce((m, x) => Math.max(m, x.count), 1);
  const colors: Record<string, string> = { GET: "#22d3ee", POST: "#a78bfa", HEAD: "#34d399", PUT: "#fbbf24", DELETE: "#fb7185", PATCH: "#f472b6", OPTIONS: "#60a5fa" };
  return (
    <div className="flex flex-col gap-2" data-testid="stats-method-dist">
      {methods.length === 0 ? (
        <div className="py-4 text-center text-xs text-slate-500">暂无方法数据</div>
      ) : (
        methods.slice(0, 8).map((m) => {
          const color = colors[m.method] || "#94a3b8";
          const pct = total > 0 ? m.count / total : 0;
          return (
            <div key={m.method} className="flex items-center gap-2" title={`${m.method}：${fmtNumber(m.count)} 次（${fmtPercent(pct)}）`}>
              <span className="mono w-14 shrink-0 truncate text-[11px] font-medium text-slate-300">{m.method}</span>
              <div className="relative h-2 min-w-0 flex-1 overflow-hidden rounded-full bg-[rgba(148,178,255,0.10)]">
                <div
                  className="h-full rounded-full transition-[width] duration-500"
                  style={{ width: `${Math.max(2, (m.count / max) * 100)}%`, background: `linear-gradient(90deg, ${color}, ${color}aa)`, boxShadow: `0 0 12px ${color}66` }}
                />
              </div>
              <span className="mono w-14 shrink-0 text-right text-[11px] tabular-nums text-slate-200">{fmtNumber(m.count)}</span>
              <span className="mono w-11 shrink-0 text-right text-[10.5px] tabular-nums text-slate-500">{fmtPercent(pct)}</span>
            </div>
          );
        })
      )}
    </div>
  );
}

/* ------------------------------ Sparkline ------------------------------ */

export function Sparkline({ values, color = "#22d3ee", height = 30, className }: { values: number[]; color?: string; height?: number; className?: string }) {
  const width = 120;
  const n = values.length;
  const max = Math.max(1, ...values);
  const pts = values.map((v, i) => {
    const x = n <= 1 ? width / 2 : (i / (n - 1)) * (width - 2) + 1;
    const y = height - 3 - (v / max) * (height - 6);
    return `${x.toFixed(1)},${y.toFixed(1)}`;
  });
  const line = pts.length ? `M${pts.join(" L")}` : "";
  const area = pts.length ? `${line} L${width - 1},${height} L1,${height} Z` : "";
  const gid = React.useId().replace(/:/g, "");
  return (
    <svg viewBox={`0 0 ${width} ${height}`} preserveAspectRatio="none" style={{ height }} className={cn("block w-full overflow-visible", className)} aria-hidden="true">
      <defs>
        <linearGradient id={`sp-${gid}`} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor={color} stopOpacity="0.35" />
          <stop offset="100%" stopColor={color} stopOpacity="0" />
        </linearGradient>
      </defs>
      {area ? <path d={area} fill={`url(#sp-${gid})`} /> : null}
      {line ? <path d={line} fill="none" stroke={color} strokeWidth="1.6" vectorEffect="non-scaling-stroke" strokeLinejoin="round" strokeLinecap="round" /> : null}
    </svg>
  );
}
