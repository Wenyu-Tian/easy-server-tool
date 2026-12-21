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
 * 判断导航入口是否存在/可见（快捷项 / Hub 卡片 / 「更多」下拉菜单项）。
 * 不会改变当前视图；若需要会短暂展开「更多」下拉后按 Escape 关闭。
 */
export async function hasNavEntry(page, testId, { openMore = true } = {}) {
  const direct = page.locator(`[data-testid="${testId}"]`).first();
  if (await isVisible(direct)) return true;
  const card = page.locator(`[data-nav-testid="${testId}"]`).first();
  if (await isVisible(card)) return true;
  if (!openMore) return false;
  const more = page.locator('[data-testid="nav-more"]').first();
  if (!(await isVisible(more))) return false;
  await more.click();
  await page.waitForTimeout(200);
  let found = false;
  try {
    const item = page.locator(`[data-testid="${testId}"]`).first();
    found = await isVisible(item);
  } catch {
    found = false;
  }
  await page.keyboard.press("Escape").catch(() => {});
  await page.waitForTimeout(150);
  return found;
}
