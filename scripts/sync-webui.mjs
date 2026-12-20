#!/usr/bin/env node
/**
 * 将 Vite 构建产物 dist/web/* 同步到 cmd/nebula/webui_dist/（供 go:embed all:webui_dist 打包）。
 * 清理旧产物（保留 placeholder.txt），只复制 index.html / assets / 图标等静态文件。
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const SRC = path.join(ROOT, "dist", "web");
const DEST = path.join(ROOT, "cmd", "nebula", "webui_dist");
const KEEP = new Set(["placeholder.txt"]);

if (!fs.existsSync(path.join(SRC, "index.html"))) {
  console.error(`[sync-webui] 找不到 ${path.join(SRC, "index.html")}，请先执行 vite build`);
  process.exit(1);
}

fs.mkdirSync(DEST, { recursive: true });
for (const entry of fs.readdirSync(DEST)) {
  if (KEEP.has(entry)) continue;
  fs.rmSync(path.join(DEST, entry), { recursive: true, force: true });
}

let count = 0;
let bytes = 0;
function copyDir(src, dest) {
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    if (KEEP.has(entry.name) && src === SRC) continue;
    const s = path.join(src, entry.name);
    const d = path.join(dest, entry.name);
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
copyDir(SRC, DEST);
console.log(`[sync-webui] 已同步 ${count} 个文件（${(bytes / 1024).toFixed(1)} KB）→ ${path.relative(ROOT, DEST)}/`);
