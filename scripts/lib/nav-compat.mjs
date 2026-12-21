/**
 * Hub 导航瘦身后的旧 UI 脚本导航兼容 helper（仅用于测试脚本）。
 *
 * 旧脚本通过 `[data-testid="nav-<key>"]` / `[data-testid="nav-plugin-<panelId>"]` 进入视图；
 * 新布局默认首页为「功能大全」Hub，顶栏只保留 5 个快捷项（nav-hub / nav-dashboard / nav-terminal /
 * nav-files / nav-software），其余内置视图与插件面板收进「更多」下拉（nav-more），
 * 同时 Hub 卡片带 `data-nav-testid="nav-<key>"`（`data-testid="hub-card-<key>"`）。
 *
 * clickNavTestId(page, "nav-storage") 查找顺序：
 *   1) 顶栏中可见的 `[data-testid="nav-<key>"]`（快捷项 / 「更多」展开后的菜单项）
 *   2) 当前可见的 Hub 卡片 `[data-nav-testid="nav-<key>"]`
 *   3) 点击 nav-hub 回到 Hub → 再点 Hub 卡片
 *   4) 展开 nav-more 下拉 → 点击菜单项 `[data-testid="nav-<key>"]`
 */

async function isVisible(loc) {
  if ((await loc.count()) === 0) return false;
  return loc.first().isVisible().catch(() => false);
}

export async function clickNavTestId(page, testId) {
  const direct = page.locator(`[data-testid="${testId}"]`).first();
  if (await isVisible(direct)) {
    await direct.scrollIntoViewIfNeeded().catch(() => {});
    await direct.click({ timeout: 6000 });
    return "nav";
  }

  // 当前可见的 Hub 卡片（data-nav-testid 与旧导航 testid 一致）
  const card = page.locator(`[data-nav-testid="${testId}"]`).first();
  if (await isVisible(card)) {
    await card.scrollIntoViewIfNeeded().catch(() => {});
    await card.click({ timeout: 6000 });
    return "hub-card";
  }

  // 回到 Hub 再点卡片
  const navHub = page.locator('[data-testid="nav-hub"]').first();
  if (await isVisible(navHub)) {
    await navHub.click();
    await page.locator('[data-testid="hub-root"]').first().waitFor({ state: "visible", timeout: 8000 }).catch(() => {});
    await page.waitForTimeout(300);
    // 若卡片被用户隐藏/搜索过滤，先清空搜索
    const card2 = page.locator(`[data-nav-testid="${testId}"]`).first();
    if (await isVisible(card2)) {
      await card2.scrollIntoViewIfNeeded().catch(() => {});
      await card2.click({ timeout: 6000 });
      return "hub-card";
    }
  }

  // 展开「更多」下拉菜单
  const more = page.locator('[data-testid="nav-more"]').first();
  if (await isVisible(more)) {
    await more.click();
    await page.waitForTimeout(250);
    const item = page.locator(`[data-testid="${testId}"]`).first();
    await item.waitFor({ state: "visible", timeout: 6000 });
    await item.click({ timeout: 6000 });
    return "nav-more";
  }

  throw new Error(`无法点击导航 ${testId}：快捷项 / Hub 卡片 / 更多菜单均不可用`);
}

/**
 * 判断导航入口是否存在（不改变当前视图）。
 * 检查：1) 可见的 `[data-testid="<id>"]`（快捷项 / 占位 chip / 打开的下拉菜单）
 *      2) Hub 卡片 `[data-nav-testid="<id>"]`
 *      3) 插件面板：GET /api/plugins/contributions 的 panels 是否存在 `nav-plugin-<panelId>`
 *      4) 其余内置导航 key 恒存在（收在「更多」下拉）
 */
const ALWAYS_NAV_KEYS = new Set(["nav-hub", "nav-dashboard", "nav-terminal", "nav-files", "nav-software", "nav-storage", "nav-forwards", "nav-batch", "nav-snippets", "nav-audit", "nav-plugins"]);

export async function hasNavEntry(page, testId) {
  const direct = page.locator(`[data-testid="${testId}"]`).first();
  if (await isVisible(direct)) return true;
  const card = page.locator(`[data-nav-testid="${testId}"]`).first();
  if (await isVisible(card)) return true;
  if (ALWAYS_NAV_KEYS.has(testId)) return true;
  if (testId.startsWith("nav-plugin-")) {
    const panelId = testId.slice("nav-plugin-".length);
    try {
      const res = await page.evaluate(async () => {
        const r = await fetch("/api/plugins/contributions", { headers: { "X-Requested-With": "XMLHttpRequest" }, cache: "no-store" });
        return r.ok ? await r.json() : null;
      });
      const panels = Array.isArray(res?.panels) ? res.panels : [];
      return panels.some((p) => p && p.id === panelId);
    } catch {
      return false;
    }
  }
  return false;
}
