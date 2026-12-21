/**
 * 前端调度表达式辅助：Cron → 人类可读 / OnCalendar 预览。
 * 仅用于输入时的实时提示；最终以后端目标主机 systemd-analyze 校验为准。
 */

const MONTH_NAMES: Record<string, number> = { JAN: 1, FEB: 2, MAR: 3, APR: 4, MAY: 5, JUN: 6, JUL: 7, AUG: 8, SEP: 9, OCT: 10, NOV: 11, DEC: 12 };
const DOW_NAMES: Record<string, number> = { SUN: 0, MON: 1, TUE: 2, WED: 3, THU: 4, FRI: 5, SAT: 6 };

interface FieldSpec {
  name: string;
  min: number;
  max: number;
  bound: number;
  countAll: number;
  names?: Record<string, number>;
  weekday?: boolean;
}

const F_MIN: FieldSpec = { name: "分钟", min: 0, max: 59, bound: 59, countAll: 60 };
const F_HOUR: FieldSpec = { name: "小时", min: 0, max: 23, bound: 23, countAll: 24 };
const F_DOM: FieldSpec = { name: "日", min: 1, max: 31, bound: 31, countAll: 31 };
const F_MON: FieldSpec = { name: "月", min: 1, max: 12, bound: 12, countAll: 12, names: MONTH_NAMES };
const F_DOW: FieldSpec = { name: "星期", min: 0, max: 6, bound: 7, countAll: 7, names: DOW_NAMES, weekday: true };

function tokenToNum(tok: string, spec: FieldSpec): number | null {
  const t = tok.trim();
  if (!t) return null;
  if (/^\d+$/.test(t)) return Number(t);
  if (spec.names) {
    const v = spec.names[t.toUpperCase()];
    if (v !== undefined) return v;
  }
  return null;
}

export interface ParsedField {
  values: number[];
  all: boolean;
}

export function parseCronField(raw: string, spec: FieldSpec): ParsedField {
  const s = raw.trim();
  if (!s) throw new Error(`${spec.name}字段为空`);
  if (s.includes("?")) throw new Error(`${spec.name}字段不支持 ? 通配符`);
  const set = new Set<number>();
  for (const part of s.split(",")) {
    if (!part) throw new Error(`${spec.name}字段存在空的列表项`);
    let base = part;
    let step = 1;
    if (part.includes("/")) {
      const segs = part.split("/");
      if (segs.length !== 2 || !segs[0] || !segs[1]) throw new Error(`${spec.name}字段步长写法不合法：${part}`);
      base = segs[0];
      if (!/^\d+$/.test(segs[1]) || Number(segs[1]) <= 0) throw new Error(`${spec.name}字段步长必须为正整数：${part}`);
      step = Math.min(Number(segs[1]), spec.bound);
    }
    let start: number;
    let end: number;
    if (base === "*") {
      start = spec.min;
      end = spec.max;
    } else if (base.includes("-")) {
      const segs = base.split("-");
      if (segs.length !== 2 || !segs[0] || !segs[1]) throw new Error(`${spec.name}字段范围写法不合法：${base}`);
      const a = tokenToNum(segs[0], spec);
      let b = tokenToNum(segs[1], spec);
      if (a === null || b === null) throw new Error(`${spec.name}字段包含无法识别的值`);
      if (spec.weekday && a > b && b === 0) b = 7;
      if (a < spec.min || a > spec.bound || b < spec.min || b > spec.bound) throw new Error(`${spec.name}字段超出取值范围 ${spec.min}-${spec.max}：${base}`);
      if (a > b) throw new Error(`${spec.name}字段范围起点大于终点：${base}`);
      start = a;
      end = b;
    } else {
      const v = tokenToNum(base, spec);
      if (v === null) throw new Error(`${spec.name}字段包含无法识别的值：${base}`);
      if (v < spec.min || v > spec.bound) throw new Error(`${spec.name}字段超出取值范围 ${spec.min}-${spec.max}：${base}`);
      if (part.includes("/")) {
        start = v;
        end = spec.max;
      } else {
        start = v;
        end = v;
      }
    }
    for (let v = start; v <= end; v += step) {
      let val = v;
      if (spec.weekday && val === 7) val = 0;
      if (val < spec.min || val > spec.bound) throw new Error(`${spec.name}字段超出取值范围：${part}`);
      set.add(val);
    }
  }
  if (set.size === 0) throw new Error(`${spec.name}字段没有任何有效取值`);
  const values = [...set].sort((a, b) => a - b);
  return { values, all: values.length === spec.countAll };
}

function pad(n: number): string {
  return String(n).padStart(2, "0");
}

function compactField(vals: number[], lo: number, hi: number): string {
  if (vals.length === hi - lo + 1) return "*";
  if (vals.length === 1) return pad(vals[0]);
  let contiguous = true;
  for (let i = 1; i < vals.length; i++) {
    if (vals[i] !== vals[i - 1] + 1) {
      contiguous = false;
      break;
    }
  }
  if (contiguous) return `${pad(vals[0])}..${pad(vals[vals.length - 1])}`;
  const step = vals[1] - vals[0];
  if (step > 1 && vals.length >= 3) {
    let ap = true;
    for (let i = 2; i < vals.length; i++) {
      if (vals[i] - vals[i - 1] !== step) {
        ap = false;
        break;
      }
    }
    if (ap) {
      if (vals[vals.length - 1] + step > hi) return `${pad(vals[0])}/${step}`;
      return `${pad(vals[0])}..${pad(vals[vals.length - 1])}/${step}`;
    }
  }
  return vals.map(pad).join(",");
}

const EN_DOW = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

function compactWeekday(vals: number[]): string {
  if (vals.length === 7) return "";
  const ordered = vals.map((v) => (v + 6) % 7).sort((a, b) => a - b);
  const nameOf = (idx: number) => (idx === 6 ? "Sun" : EN_DOW[idx + 1]);
  let contiguous = true;
  for (let i = 1; i < ordered.length; i++) {
    if (ordered[i] !== ordered[i - 1] + 1) {
      contiguous = false;
      break;
    }
  }
  if (contiguous) {
    if (ordered.length === 1) return nameOf(ordered[0]);
    return `${nameOf(ordered[0])}..${nameOf(ordered[ordered.length - 1])}`;
  }
  return ordered.map(nameOf).join(",");
}

export interface CronPreview {
  ok: boolean;
  onCalendar?: string;
  human?: string;
  error?: string;
}

/** 将 5 段 cron 表达式转换为 OnCalendar 并生成中文描述（与后端一致）。 */
export function previewCron(expr: string): CronPreview {
  const fields = expr.trim().split(/\s+/).filter(Boolean);
  if (fields.length !== 5) {
    return { ok: false, error: fields.length === 0 ? "请填写 Cron 表达式（5 段：分 时 日 月 周）" : `Cron 表达式必须为 5 段（分 时 日 月 周），当前 ${fields.length} 段` };
  }
  try {
    const min = parseCronField(fields[0], F_MIN);
    const hour = parseCronField(fields[1], F_HOUR);
    const dom = parseCronField(fields[2], F_DOM);
    const mon = parseCronField(fields[3], F_MON);
    const dow = parseCronField(fields[4], F_DOW);
    if (!dom.all && !dow.all) {
      return { ok: false, error: "复杂表达式请直接填写 systemd OnCalendar（同时指定日与星期时 cron 为“或”语义，systemd 无法用单条 OnCalendar 表达）" };
    }
    const monPart = mon.all ? "*" : compactField(mon.values, 1, 12);
    const domPart = dom.all ? "*" : compactField(dom.values, 1, 31);
    const dowPrefix = dow.all ? "" : compactWeekday(dow.values) ? `${compactWeekday(dow.values)} ` : "";
    const hourPart = hour.all ? "*" : compactField(hour.values, 0, 23);
    const minPart = min.all ? "*" : compactField(min.values, 0, 59);
    const onCalendar = `${dowPrefix}*-${monPart}-${domPart} ${hourPart}:${minPart}:00`;
    return { ok: true, onCalendar, human: describeCronFields(min, hour, dom, mon, dow) };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}

/* ------------------------------ 人类可读 ------------------------------ */

const CN_DOW = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];

function hm(h: number, m: number): string {
  return `${pad(h)}:${pad(m)}`;
}

function weekdayCN(vals: number[]): string {
  if (vals.length === 5 && vals[0] === 1 && vals[4] === 5) return "周一至周五";
  if (vals.length === 2 && vals[0] === 0 && vals[1] === 6) return "周六、周日";
  return vals.map((v) => CN_DOW[v]).join("、");
}

function fullAP(vals: number[], lo: number, hi: number): number | null {
  if (vals.length < 2) return null;
  const step = vals[1] - vals[0];
  if (step <= 0 || vals[0] !== lo) return null;
  let idx = 0;
  for (let v = lo; v <= hi; v += step) {
    if (idx >= vals.length || vals[idx] !== v) return null;
    idx++;
  }
  return idx === vals.length ? step : null;
}

function describeCronFields(min: ParsedField, hour: ParsedField, dom: ParsedField, mon: ParsedField, dow: ParsedField): string {
  if (!dom.all) {
    const days = dom.values.join("、");
    if (mon.all && hour.values.length === 1 && !hour.all && min.values.length === 1 && !min.all) return `每月 ${days} 日 ${hm(hour.values[0], min.values[0])}`;
    if (mon.all && min.all && hour.all) return `每月 ${days} 日每分钟`;
    if (mon.all && hour.values.length === 1 && !hour.all && min.all) return `每月 ${days} 日 ${pad(hour.values[0])} 点每分钟`;
    if (!mon.all && hour.values.length === 1 && !hour.all && min.values.length === 1 && !min.all) return `每年 ${mon.values.join("、")} 月 ${days} 日 ${hm(hour.values[0], min.values[0])}`;
    return "";
  }
  if (!dow.all) {
    const wd = weekdayCN(dow.values);
    if (hour.values.length === 1 && !hour.all && min.values.length === 1 && !min.all && mon.all) return `每${wd} ${hm(hour.values[0], min.values[0])}`;
    if (hour.all && min.all && mon.all) return `每${wd}每分钟`;
    return "";
  }
  if (mon.all) {
    if (hour.all && min.all) return "每分钟";
    if (hour.all && min.values.length === 1) return min.values[0] === 0 ? "每小时整点" : `每小时第 ${min.values[0]} 分钟`;
    if (hour.all && min.values.length > 1) {
      const step = fullAP(min.values, 0, 59);
      if (step !== null) return step === 1 ? "每分钟" : `每 ${step} 分钟`;
      if (min.values.length <= 8) return `每小时第 ${min.values.join("、")} 分钟`;
      return "";
    }
    if (hour.values.length === 1 && min.all) return `每天 ${pad(hour.values[0])} 点每分钟`;
    if (hour.values.length === 1 && min.values.length > 1) {
      const step = fullAP(min.values, 0, 59);
      if (step !== null) return step === 1 ? `每天 ${pad(hour.values[0])} 点每分钟` : `每天 ${pad(hour.values[0])} 点内每 ${step} 分钟`;
      if (min.values.length <= 6) return `每天 ${min.values.map((m) => hm(hour.values[0], m)).join("、")}`;
      return "";
    }
    if (min.values.length === 1) {
      if (hour.values.length <= 6) return `每天 ${hour.values.map((h) => hm(h, min.values[0])).join("、")}`;
      return "";
    }
    return "";
  }
  if (hour.values.length === 1 && min.values.length === 1) return `每年 ${mon.values.join("、")} 月每天 ${hm(hour.values[0], min.values[0])}`;
  return "";
}

/** 对 OnCalendar 常见形式生成中文预览。 */
export function describeOnCalendar(expr: string): string {
  const low = expr.trim().toLowerCase();
  const alias: Record<string, string> = {
    minutely: "每分钟",
    hourly: "每小时",
    daily: "每天 00:00",
    midnight: "每天 00:00",
    weekly: "每周一 00:00",
    monthly: "每月 1 日 00:00",
    yearly: "每年 1 月 1 日 00:00",
    annually: "每年 1 月 1 日 00:00",
  };
  if (alias[low]) return alias[low];
  const fields = expr.trim().split(/\s+/).filter(Boolean);
  let wdSpec = "";
  let dateTok = "";
  let timeTok = "";
  if (fields.length === 2) [dateTok, timeTok] = fields;
  else if (fields.length === 3) [wdSpec, dateTok, timeTok] = fields;
  else return "";
  const m = /^\*-([^-]+)-(.+)$/.exec(dateTok);
  if (!m) return "";
  const monPart = m[1];
  const domPart = m[2];
  const tp = timeTok.split(":");
  if (tp.length < 2 || tp.length > 3) return "";
  if (tp.length === 3 && tp[2] !== "00") return "";
  const [hp, mp] = tp;
  const isHM = /^\d+$/.test(hp) && /^\d+$/.test(mp);
  let timeDesc = "";
  if (hp === "*" && mp === "*") timeDesc = "minutely";
  else if (hp === "*" && mp.startsWith("00/")) timeDesc = `每 ${Number(mp.slice(3))} 分钟`;
  else if (hp === "*" && /^\d+$/.test(mp)) timeDesc = Number(mp) === 0 ? "每小时整点" : `每小时第 ${Number(mp)} 分钟`;
  else if (isHM) timeDesc = `${pad(Number(hp))}:${pad(Number(mp))}`;
  else return "";
  const cnWdPart = (spec: string): string => {
    return spec
      .split(",")
      .map((p) => p.trim())
      .map((p) => {
        if (p.includes("..")) {
          const [a, b] = p.split("..");
          const map: Record<string, string> = { Mon: "周一", Tue: "周二", Wed: "周三", Thu: "周四", Fri: "周五", Sat: "周六", Sun: "周日" };
          if (!map[a] || !map[b]) return "";
          return a === b ? map[a] : `${map[a]}至${map[b]}`;
        }
        const map: Record<string, string> = { Mon: "周一", Tue: "周二", Wed: "周三", Thu: "周四", Fri: "周五", Sat: "周六", Sun: "周日" };
        return map[p] ?? "";
      })
      .join("、");
  };
  if (wdSpec) {
    const wd = cnWdPart(wdSpec);
    if (!wd) return "";
    if (timeDesc === "minutely") return `每${wd}每分钟`;
    if (isHM) return `每${wd} ${timeDesc}`;
    return "";
  }
  if (monPart === "*" && domPart !== "*") {
    if (isHM) return `每月 ${domPart.split(",").map((x) => String(Number(x))).join("、")} 日 ${timeDesc}`;
    if (timeDesc === "minutely") return `每月 ${domPart.split(",").map((x) => String(Number(x))).join("、")} 日每分钟`;
    return "";
  }
  if (monPart !== "*" && domPart !== "*") {
    if (isHM) return `每年 ${monPart.split(",").map((x) => String(Number(x))).join("、")} 月 ${String(Number(domPart))} 日 ${timeDesc}`;
    return "";
  }
  if (monPart !== "*" && domPart === "*") {
    if (isHM) return `每年 ${monPart.split(",").map((x) => String(Number(x))).join("、")} 月每天 ${timeDesc}`;
    return "";
  }
  if (timeDesc === "minutely") return "每分钟";
  if (timeDesc.startsWith("每 ") || timeDesc.startsWith("每小时")) return timeDesc;
  return `每天 ${timeDesc}`;
}

export interface SchedulePreset {
  id: string;
  label: string;
  cron: string;
}

export const SCHEDULE_PRESETS: SchedulePreset[] = [
  { id: "every-minute", label: "每分钟", cron: "* * * * *" },
  { id: "every-5min", label: "每 5 分钟", cron: "*/5 * * * *" },
  { id: "every-15min", label: "每 15 分钟", cron: "*/15 * * * *" },
  { id: "hourly", label: "每小时", cron: "0 * * * *" },
  { id: "daily-0330", label: "每天 03:30", cron: "30 3 * * *" },
  { id: "weekly-mon-0400", label: "每周一 04:00", cron: "0 4 * * 1" },
  { id: "monthly-1-0200", label: "每月 1 日 02:00", cron: "0 2 1 * *" },
  { id: "custom", label: "自定义", cron: "" },
];
