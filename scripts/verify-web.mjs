#!/usr/bin/env node
/**
 * NEBULA Console — Vite 静态 SPA × Go 后端 联调校验（Playwright + Chromium）
 *
 * 前置：先 `npm run build:web`，再启动 Go 服务：
 *   go build -o /tmp/nebula-w ./cmd/nebula
 *   /tmp/nebula-w -port 3193 -data-dir /tmp/nebula-w-data &
 * 然后：
 *   node scripts/verify-web.mjs [--base-url http://127.0.0.1:3193] [--headed]
 *
 * 校验：页面加载无 console error / pageerror / 404·500 资源请求；shell-root 存在；
 * 9 个导航项可见；点击每个导航后对应 view-* 容器可见且不出现“模块暂不可用”；
 * 仪表盘渲染；Ctrl+K 打开/关闭命令面板；截图保存到 docs/screenshots/W-*.png。
 * 若某些 Go API 尚未就绪返回 501，记录为「后端未就绪」警告，不判前端失败。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const SHOTS_DIR = path.join(ROOT, "docs", "screenshots");

function parseArgs(argv) {
  const opts = { baseUrl: "http://127.0.0.1:3193", headed: false };
  for (const arg of argv) {
    if (arg.startsWith("--base-url=")) opts.baseUrl = arg.slice("--base-url=".length);
    else if (arg === "--base-url") opts.baseUrl = "http://127.0.0.1:3193";
    else if (arg === "--headed") opts.headed = true;
  }
  opts.baseUrl = opts.baseUrl.replace(/\/+$/, "");
  return opts;
}
const opts = parseArgs(process.argv.slice(2));

function findChromium() {
  const home = os.homedir();
  const candidates = [
    path.join(home, ".cache/ms-playwright/chromium-1187/chrome-linux/chrome"),
    path.join(home, ".cache/ms-playwright/chromium_headless_shell-1187/chrome-linux/headless_shell"),
    path.join(home, ".cache/ms-playwright/chromium_headless_shell-1187/chrome-linux/chrome-headless-shell"),
    "/usr/bin/chromium-browser",
    "/usr/bin/chromium",
    "/usr/bin/google-chrome",
  ];
  for (const c of candidates) {
    try {
      if (fs.existsSync(c)) return c;
    } catch {
      /* ignore */
    }
  }
  return null;
}

const results = [];
const consoleErrors = [];
const pendingConsoleErrors = []; // 仅由未就绪的 501 API 引发的浏览器网络错误（不判前端失败）
const pageErrors = [];
const badResponses = []; // 404 / >=500 on resources or API
const apiNotReady = []; // 501 API responses (other Go workers pending)

function pass(name, detail = "") {
  results.push({ name, status: "passed", detail });
  console.log(`  ✓ ${name}${detail ? ` — ${detail}` : ""}`);
}
function fail(name, detail = "") {
  results.push({ name, status: "failed", detail });
  console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ""}`);
}
function assert(cond, msg) {
  if (!cond) throw new Error(msg);
}
async function check(name, fn) {
  try {
    const detail = await fn();
    pass(name, typeof detail === "string" ? detail : "");
  } catch (err) {
    fail(name, err instanceof Error ? err.message : String(err));
  }
}

const NAVS = [
  { key: "hub", view: "view-hub" },
  { key: "dashboard", view: "view-dashboard" },
  { key: "terminal", view: "view-terminal" },
  { key: "files", view: "view-files" },
  { key: "software", view: "view-software" },
  { key: "storage", view: "view-storage" },
  { key: "forwards", view: "view-forwards" },
  { key: "batch", view: "view-batch" },
  { key: "snippets", view: "view-snippets" },
  { key: "audit", view: "view-audit" },
];

async function main() {
  // 连通性预检
  try {
    const res = await fetch(opts.baseUrl + "/", { signal: AbortSignal.timeout(4000) });
    assert(res.ok, `HTTP ${res.status}`);
  } catch (err) {
    console.error(`无法连接 ${opts.baseUrl}：${err instanceof Error ? err.message : err}`);
    console.error("请先启动 Go 服务，例如：/tmp/nebula-w -port 3193 -data-dir /tmp/nebula-w-data &");
    process.exit(2);
  }

  const executablePath = findChromium();
  if (!executablePath) {
    console.error("找不到 Chromium 可执行文件");
    process.exit(2);
  }
  fs.mkdirSync(SHOTS_DIR, { recursive: true });

  const browser = await chromium.launch({
    executablePath,
    headless: !opts.headed,
    args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu", "--font-render-hinting=none"],
  });
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1, locale: "zh-CN" });
  const page = await context.newPage();

  let phase = "load";
  page.on("console", (msg) => {
    if (msg.type() !== "error") return;
    const text = msg.text();
    if (/status of 501/.test(text)) pendingConsoleErrors.push(`[${phase}] ${text}`);
    else consoleErrors.push(`[${phase}] ${text}`);
  });
  page.on("pageerror", (err) => {
    pageErrors.push(`[${phase}] ${err?.stack || String(err)}`);
  });
  page.on("response", (res) => {
    const url = res.url();
    const status = res.status();
    if (status === 501 && url.includes("/api/")) {
      apiNotReady.push(`${res.request().method()} ${new URL(url).pathname}`);
    } else if (status === 404 || status >= 500) {
      badResponses.push(`${status} ${res.request().method()} ${url}`);
    }
  });

  try {
    /* ---------------- 1. 加载 ---------------- */
    const resp = await page.goto(opts.baseUrl + "/", { waitUntil: "domcontentloaded", timeout: 20000 });
    await check("首页返回 200", async () => {
      assert(resp && resp.status() === 200, `status=${resp && resp.status()}`);
      return `HTTP ${resp.status()}`;
    });
    await check("页面标题正确", async () => {
      const title = await page.title();
      assert(title.includes("NEBULA Console") && title.includes("星云终端管理控制台"), `title=${title}`);
      return title;
    });
    await check("html lang=zh-CN / class=dark", async () => {
      const info = await page.evaluate(() => ({ lang: document.documentElement.lang, cls: document.documentElement.className }));
      assert(info.lang === "zh-CN", `lang=${info.lang}`);
      assert(info.cls.includes("dark"), `class=${info.cls}`);
      return `lang=${info.lang}, class=${info.cls}`;
    });
    await page.locator('[data-testid="shell-root"]').waitFor({ state: "visible", timeout: 15000 });
    pass("shell-root 可见");

    // 默认首页为仪表盘；点击顶栏 nav-hub 进入「功能大全」Hub 并等待渲染
    await page.waitForSelector('[data-testid="shell-root"]', { timeout: 15000 });
    await page.locator('[data-testid="nav-hub"]').first().click();
    await page.waitForFunction(
      () => {
        const el = document.querySelector('[data-testid="view-hub"]');
        return el && el.textContent && el.textContent.length > 200;
      },
      null,
      { timeout: 15000 },
    ).catch(() => {});
    await page.waitForTimeout(900);
    await page.screenshot({ path: path.join(SHOTS_DIR, "W-01-hub.png") });

    await check("功能大全 Hub 渲染（卡片网格 / 搜索 / 分类）", async () => {
      const text = await page.locator('[data-testid="hub-root"]').innerText();
      assert(text.includes("功能大全"), "Hub 标题缺失");
      assert(text.includes("仪表盘") || text.includes("终端"), "Hub 卡片缺失");
      assert((await page.locator('[data-testid^="hub-card-"]').count()) >= 10, "Hub 卡片数量不足");
      return `view-hub 文本长度 ${text.length}`;
    });

    // 进入仪表盘等待接口数据渲染
    await page.locator('[data-testid="nav-dashboard"]').first().click();
    await page.waitForFunction(
      () => {
        const el = document.querySelector('[data-testid="view-dashboard"]');
        return el && el.textContent && el.textContent.length > 200;
      },
      null,
      { timeout: 15000 },
    ).catch(() => {});
    await page.waitForTimeout(900);
    await page.screenshot({ path: path.join(SHOTS_DIR, "W-01-dashboard.png") });

    await check("仪表盘渲染（主机/系统指标）", async () => {
      const text = await page.locator('[data-testid="view-dashboard"]').innerText();
      assert(text.includes("仪表盘") || text.includes("主机") || text.includes("CPU"), "仪表盘文本为空");
      assert(text.includes("CPU") || text.includes("内存") || text.includes("主机"), "缺少指标卡片");
      return `view-dashboard 文本长度 ${text.length}`;
    });

    /* ---------------- 2. 导航项可进入（顶栏快捷项 + Hub 卡片 + 「更多」下拉） ---------------- */
    const { clickNavTestId } = await import("./lib/nav-compat.mjs");
    await check("10 个内置视图导航入口均可达（快捷项 / Hub 卡片 / 更多菜单）", async () => {
      // 回到 Hub 检查卡片入口（其余内置 key 同时在「更多」下拉中保留 nav-*）
      await page.locator('[data-testid="nav-hub"]').first().click();
      await page.locator('[data-testid="hub-root"]').waitFor({ state: "visible", timeout: 8000 });
      await page.waitForTimeout(400);
      const missing = [];
      for (const n of NAVS) {
        if (n.key === "hub") {
          const quick = page.locator('[data-testid="nav-hub"]').first();
          if (!(await quick.isVisible().catch(() => false))) missing.push(n.key);
          continue;
        }
        const card = page.locator(`[data-nav-testid="nav-${n.key}"]`).first();
        if (!(await card.isVisible().catch(() => false))) missing.push(n.key);
      }
      assert(missing.length === 0, `不可见：${missing.join(", ")}`);
      return NAVS.map((n) => n.key).join(", ");
    });

    /* ---------------- 3. 逐个点击导航 ---------------- */
    phase = "nav";
    let shotIdx = 2;
    const viewProblems = [];
    for (const n of NAVS) {
      await clickNavTestId(page, `nav-${n.key}`);
      await page.waitForTimeout(700);
      // 等待懒加载面板落地（Suspense fallback 消失）
      await page
        .waitForFunction(
          ({ view }) => {
            const el = document.querySelector(`[data-testid="${view}"]`);
            if (!el) return false;
            const txt = el.textContent || "";
            return !txt.includes("正在加载") || txt.length > 20;
          },
          { view: n.view },
          { timeout: 6000 },
        )
        .catch(() => {});
      await page.waitForTimeout(400);
      const ok = await (async () => {
        try {
          const loc = page.locator(`[data-testid="${n.view}"]`).first();
          assert(await loc.isVisible(), `${n.view} 不可见`);
          const html = await loc.innerHTML();
          assert(!html.includes("模块暂不可用"), `${n.view} 出现“模块暂不可用”占位`);
          assert(!html.includes("正在加载"), `${n.view} 仍停留在加载态`);
          return true;
        } catch (err) {
          viewProblems.push(`${n.key}: ${err instanceof Error ? err.message : err}`);
          return false;
        }
      })();
      if (ok) pass(`导航 ${n.key} → ${n.view} 渲染正常`);
      else fail(`导航 ${n.key} → ${n.view}`, viewProblems[viewProblems.length - 1]);
      const pad = String(shotIdx++).padStart(2, "0");
      await page.screenshot({ path: path.join(SHOTS_DIR, `W-${pad}-${n.key}.png`) });
    }

    /* ---------------- 4. 命令面板 Ctrl+K ---------------- */
    phase = "palette";
    await page.locator('[data-testid="nav-dashboard"]').first().click();
    await page.waitForTimeout(400);
    await page.keyboard.press("Control+k");
    await page.locator('[data-testid="command-palette"]').waitFor({ state: "visible", timeout: 6000 });
    await page.locator('[data-testid="command-palette-input"]').waitFor({ state: "visible", timeout: 4000 });
    pass("Ctrl+K 打开命令面板");
    await page.waitForTimeout(300);
    await page.screenshot({ path: path.join(SHOTS_DIR, "W-11-command-palette.png") });
    await page.keyboard.press("Escape");
    await page.locator('[data-testid="command-palette"]').waitFor({ state: "hidden", timeout: 4000 });
    pass("Esc / Ctrl+K 关闭命令面板");
    // 再测一次 Ctrl+K 切换关闭
    await page.keyboard.press("Control+k");
    await page.locator('[data-testid="command-palette"]').waitFor({ state: "visible", timeout: 4000 });
    await page.keyboard.press("Control+k");
    await page.locator('[data-testid="command-palette"]').waitFor({ state: "hidden", timeout: 4000 });
    pass("Ctrl+K 再次切换关闭");

    /* ---------------- 5. 窄屏（可选截图） ---------------- */
    await page.setViewportSize({ width: 390, height: 844 });
    await page.waitForTimeout(500);
    await page.screenshot({ path: path.join(SHOTS_DIR, "W-12-mobile-dashboard.png") });
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.waitForTimeout(300);

    /* ---------------- 6. 无错误断言 ---------------- */
    phase = "summary";
    await check("无 console error（不含后端未就绪 501 引发的网络错误）", async () => {
      assert(consoleErrors.length === 0, `${consoleErrors.length} 条：\n${consoleErrors.slice(0, 8).join("\n")}`);
      return pendingConsoleErrors.length
        ? `0 条（另有 ${pendingConsoleErrors.length} 条 501 网络错误属后端 API 未就绪，已记录）`
        : "0 条";
    });
    await check("无 pageerror", async () => {
      assert(pageErrors.length === 0, `${pageErrors.length} 条：\n${pageErrors.slice(0, 8).join("\n")}`);
      return "0 条";
    });
    await check("无 404/500 资源或 API 请求", async () => {
      assert(badResponses.length === 0, `${badResponses.length} 条：\n${[...new Set(badResponses)].slice(0, 12).join("\n")}`);
      return "0 条";
    });
    await check("无横向溢出（1440×900）", async () => {
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
      assert(overflow <= 1, `scrollWidth 超出 ${overflow}px`);
      return "scrollWidth <= innerWidth";
    });
  } finally {
    await browser.close();
  }

  const failed = results.filter((r) => r.status === "failed");
  console.log("\n================ 验证汇总 ================");
  console.log(`通过 ${results.length - failed.length} / ${results.length}`);
  console.log(`console error: ${consoleErrors.length}（501 引发的待后端就绪错误：${pendingConsoleErrors.length}）`);
  console.log(`pageerror: ${pageErrors.length}`);
  console.log(`404/500 请求: ${badResponses.length}`);
  console.log(`后端未就绪 API (501): ${apiNotReady.length}${apiNotReady.length ? ` — ${[...new Set(apiNotReady)].join(", ")}` : ""}`);
  if (consoleErrors.length) console.log("console errors:\n" + consoleErrors.slice(0, 10).join("\n"));
  if (pageErrors.length) console.log("page errors:\n" + pageErrors.slice(0, 10).join("\n"));
  if (badResponses.length) console.log("bad responses:\n" + [...new Set(badResponses)].slice(0, 10).join("\n"));
  console.log(`截图输出：${path.relative(ROOT, SHOTS_DIR)}/W-*.png`);

  const report = {
    baseUrl: opts.baseUrl,
    ts: new Date().toISOString(),
    passed: results.length - failed.length,
    total: results.length,
    failed: failed.map((f) => ({ name: f.name, detail: f.detail })),
    consoleErrors,
    pendingConsoleErrors,
    pageErrors,
    badResponses: [...new Set(badResponses)],
    apiNotReady: [...new Set(apiNotReady)],
    results,
  };
  fs.writeFileSync(path.join(SHOTS_DIR, "W-report.json"), JSON.stringify(report, null, 2) + "\n");
  console.log(`报告：${path.relative(ROOT, SHOTS_DIR)}/W-report.json`);
  process.exit(failed.length ? 1 : 0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
