#!/usr/bin/env node
/**
 * 打包 examples/plugins/<id>/ 为 examples/plugins/dist/<id>.zip（可提交的小文件，便于上传/URL 安装演示与测试）。
 *
 * 用法：
 *   node scripts/build-sample-plugins.mjs
 *   node scripts/build-sample-plugins.mjs --check   # 仅校验 dist zip 与源目录一致（不写入）
 *
 * 实现：纯 Node.js（zlib.deflateRawSync），兼容 macOS/Linux/Windows，不依赖系统 zip 命令。
 */
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const EXAMPLES = path.join(ROOT, "examples", "plugins");
const DIST = path.join(EXAMPLES, "dist");
const CHECK = process.argv.includes("--check");

const crcTable = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function dosDateTime(d) {
  const year = Math.max(1980, d.getFullYear());
  const date = ((year - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate();
  const time = (d.getHours() << 11) | (d.getMinutes() << 5) | Math.floor(d.getSeconds() / 2);
  return { date, time };
}

/** 创建 zip 缓冲：entry { name, data, mode } -> Buffer */
function makeZip(entries, mtime = new Date()) {
  const { date, time } = dosDateTime(mtime);
  const chunks = [];
  const central = [];
  let offset = 0;
  for (const e of entries) {
    const nameBuf = Buffer.from(e.name, "utf8");
    const raw = e.data;
    const deflated = zlib.deflateRawSync(raw, { level: 9 });
    const useDeflate = deflated.length < raw.length;
    const body = useDeflate ? deflated : raw;
    const method = useDeflate ? 8 : 0;
    const crc = crc32(raw);
    const isExec = (e.mode & 0o111) !== 0;
    const extAttr = ((isExec ? 0o100755 : 0o100644) << 16) >>> 0;

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6); // UTF-8 names
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(time, 10);
    local.writeUInt16LE(date, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    chunks.push(local, nameBuf, body);

    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE((3 << 8) | 20, 4); // made by unix
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(0x0800, 8);
    cd.writeUInt16LE(method, 10);
    cd.writeUInt16LE(time, 12);
    cd.writeUInt16LE(date, 14);
    cd.writeUInt32LE(crc, 16);
    cd.writeUInt32LE(body.length, 20);
    cd.writeUInt32LE(raw.length, 24);
    cd.writeUInt16LE(nameBuf.length, 28);
    cd.writeUInt16LE(0, 30);
    cd.writeUInt16LE(0, 32);
    cd.writeUInt16LE(0, 34);
    cd.writeUInt16LE(0, 36);
    cd.writeUInt32LE(extAttr, 38);
    cd.writeUInt32LE(offset, 42);
    central.push(cd, nameBuf);
    offset += local.length + nameBuf.length + body.length;
  }
  const centralBuf = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(0, 4);
  end.writeUInt16LE(0, 6);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralBuf.length, 12);
  end.writeUInt32LE(offset, 16);
  end.writeUInt16LE(0, 20);
  return Buffer.concat([...chunks, centralBuf, end]);
}

/** 读取 zip 的条目列表与解压内容（用于 --check 比较，纯 JS 最小读取器） */
function readZip(buf) {
  const out = [];
  let i = 0;
  while (i + 30 <= buf.length && buf.readUInt32LE(i) === 0x04034b50) {
    const method = buf.readUInt16LE(i + 8);
    const crc = buf.readUInt32LE(i + 14);
    const compSize = buf.readUInt32LE(i + 18);
    const nameLen = buf.readUInt16LE(i + 26);
    const extraLen = buf.readUInt16LE(i + 28);
    const name = buf.subarray(i + 30, i + 30 + nameLen).toString("utf8");
    const dataStart = i + 30 + nameLen + extraLen;
    const body = buf.subarray(dataStart, dataStart + compSize);
    const data = method === 8 ? zlib.inflateRawSync(body) : Buffer.from(body);
    out.push({ name, crc: crc32(data), data });
    i = dataStart + compSize;
  }
  return out;
}

function collectFiles(dir, base = dir, acc = []) {
  for (const ent of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (ent.name.startsWith(".")) continue;
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) collectFiles(full, base, acc);
    else if (ent.isFile()) {
      const rel = path.relative(base, full).split(path.sep).join("/");
      const data = fs.readFileSync(full);
      const mode = fs.statSync(full).mode & 0o777;
      acc.push({ name: rel, data, mode });
    }
  }
  return acc;
}

function zipTimestamp() {
  // 固定时间戳（2026-01-01 00:00:00 UTC 的本地表示近似值）使打包结果可复现。
  const epoch = Number(process.env.SOURCE_DATE_EPOCH || 1767225600);
  return new Date(epoch * 1000);
}

function main() {
  if (!fs.existsSync(EXAMPLES)) {
    console.error(`未找到示例插件目录：${EXAMPLES}`);
    process.exit(1);
  }
  fs.mkdirSync(DIST, { recursive: true });
  let count = 0;
  const problems = [];
  for (const ent of fs.readdirSync(EXAMPLES, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (!ent.isDirectory() || ent.name.startsWith(".") || ent.name === "dist") continue;
    const dir = path.join(EXAMPLES, ent.name);
    const manifestPath = path.join(dir, "plugin.json");
    if (!fs.existsSync(manifestPath)) continue;
    const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
    if (manifest.id !== ent.name) {
      problems.push(`${ent.name}: plugin.json 的 id (${manifest.id}) 与目录名不一致`);
      continue;
    }
    const entries = collectFiles(dir);
    const zip = makeZip(entries, zipTimestamp());
    const outPath = path.join(DIST, `${ent.name}.zip`);
    if (CHECK) {
      if (!fs.existsSync(outPath)) {
        problems.push(`${ent.name}: 缺少 ${path.relative(ROOT, outPath)}`);
        continue;
      }
      const existing = fs.readFileSync(outPath);
      const got = readZip(existing);
      const want = new Map(entries.map((e) => [e.name, crc32(e.data)]));
      const gotMap = new Map(got.map((e) => [e.name, e.crc]));
      let same = got.length === entries.length;
      for (const [n, c] of want) if (gotMap.get(n) !== c) same = false;
      for (const n of gotMap.keys()) if (!want.has(n)) same = false;
      if (!same) problems.push(`${ent.name}: ${path.relative(ROOT, outPath)} 与源目录不一致，请运行 node scripts/build-sample-plugins.mjs`);
      else console.log(`  ✓ ${path.relative(ROOT, outPath)} (${existing.length} bytes, ${got.length} files)`);
    } else {
      fs.writeFileSync(outPath, zip);
      console.log(`  ✓ ${path.relative(ROOT, outPath)} (${zip.length} bytes, ${entries.length} files, v${manifest.version})`);
    }
    count += 1;
  }
  if (problems.length) {
    for (const p of problems) console.error(`  ✗ ${p}`);
    process.exit(1);
  }
  console.log(`[build-sample-plugins] ${CHECK ? "校验" : "打包"}完成：${count} 个示例插件`);
}

main();
