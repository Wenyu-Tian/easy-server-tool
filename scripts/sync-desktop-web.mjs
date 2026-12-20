#!/usr/bin/env node
/**
 * 将前端构建产物同步到 cmd/nebula-desktop/webui_dist/（供桌面入口 go:embed all:webui_dist）。
 * 来源优先级：dist/web（若含 index.html）→ cmd/nebula/webui_dist（若含 index.html）。
 * 保留 placeholder.txt，其余旧产物清空后复制。
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const DEST = path.join(ROOT, "cmd", "nebula-desktop", "webui_dist");
const KEEP = new Set(["placeholder.txt"]);
const SOURCES = [
  path.join(ROOT, "dist", "web"),
  path.join(ROOT, "cmd", "nebula", "webui_dist"),
];

const src = SOURCES.find((s) => fs.existsSync(path.join(s, "index.html")));
if (!src) {
  console.warn("[sync-desktop-web] 未找到含 index.html 的前端产物（dist/web 或 cmd/nebula/webui_dist），保留 placeholder.txt；桌面二进制将回退到运行期查找 dist/web。");
  process.exit(0);
}

fs.mkdirSync(DEST, { recursive: true });
for (const entry of fs.readdirSync(DEST)) {
  if (KEEP.has(entry)) continue;
  fs.rmSync(path.join(DEST, entry), { recursive: true, force: true });
}

let count = 0;
let bytes = 0;
function copyDir(from, to) {
  for (const entry of fs.readdirSync(from, { withFileTypes: true })) {
    if (KEEP.has(entry.name) && from === src) continue;
    const s = path.join(from, entry.name);
    const d = path.join(to, entry.name);
    if (entry.isDirectory()) {
      fs.mkdirSync(d, { recursive: true });
      copyDir(s, d);
    } else if (entry.isFile()) {
      fs.copyFileSync(s, d);
      count++;
      bytes += fs.statSync(s).size;
    }
  }
}
copyDir(src, DEST);
console.log(`[sync-desktop-web] 已从 ${path.relative(ROOT, src)} 同步 ${count} 个文件 (${bytes} 字节) → ${path.relative(ROOT, DEST)}`);
