/** 软件中心版本选择辅助函数（与服务端 internal/installer/version.go 保持一致） */
import type { ToolPublicInfo } from "@/lib/panels/installer-catalog";

const VERSION_RE = new RegExp("^[A-Za-z0-9._+^~@/:-]{1,64}$");

/** 校验用户输入 / 选择的版本号是否合法（lts/* 特例允许） */
export function isValidVersionInput(v: string): boolean {
  const t = v.trim();
  if (!t) return true;
  if (t === "lts/*") return true;
  if (t.length > 64) return false;
  return VERSION_RE.test(t);
}

/** 是否为"默认/最新"选择（空、latest(npm)、lts/*(nvm)） */
export function isDefaultSelection(tool: Pick<ToolPublicInfo, "method" | "defaultVersion">, value: string | undefined): boolean {
  const v = (value || "").trim();
  if (!v) return true;
  const def = tool.defaultVersion || (tool.method === "npm" ? "latest" : tool.method === "nvm" ? "lts/*" : "");
  return def !== "" && v === def;
}

/** 归一化：默认值统一存为 "" */
export function normalizeSelection(tool: Pick<ToolPublicInfo, "method" | "defaultVersion">, value: string | undefined): string {
  const v = (value || "").trim();
  if (isDefaultSelection(tool, v)) return "";
  return v;
}

/** 默认选项文案 */
export function defaultOptionLabel(tool: Pick<ToolPublicInfo, "method">): string {
  if (tool.method === "npm") return "最新版";
  if (tool.method === "nvm") return "LTS 最新";
  return "仓库最新";
}

/** 版本展示：纯数字开头补 v 前缀（如 9.15.0 → v9.15.0），别名保持原样 */
export function formatVersion(v: string): string {
  const t = (v || "").trim();
  if (!t) return "";
  return /^\d/.test(t) ? `v${t}` : t;
}

/** 是否为具体版本号（非 lts/* / node / next 这类别名），用于安装后版本比对提示 */
export function isConcreteVersion(v: string): boolean {
  return /^[vV]?\d/.test((v || "").trim());
}

/** 已安装版本是否与目标版本匹配（宽松语义：去前导 v、完全相等或边界前缀） */
export function versionMatches(installed: string | undefined, target: string): boolean {
  if (!installed) return false;
  let inst = installed.trim().split(/[\s·,，]/)[0] || "";
  inst = inst.replace(/^[vV]/, "");
  const tgt = target.trim().replace(/^[vV]/, "");
  if (!inst || !tgt) return false;
  if (inst === tgt) return true;
  if (inst.startsWith(tgt)) {
    const next = inst[tgt.length];
    return next === "." || next === "-" || next === "+" || next === "~";
  }
  return false;
}
