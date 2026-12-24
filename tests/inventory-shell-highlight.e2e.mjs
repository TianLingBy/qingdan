// 库存三页 V30 外壳侧栏高亮浏览器回归（静态 dist + 路由拦截合成数据，不启动后端/不连服务器）。
// 覆盖：展开库存后快速切换库存数量/流水/盘点、悬停旁项、上方组开合、折叠重开、刷新与滚动；
// 动画稳定后量取 .hl 选中框中心与 a.on 链接中心，要求偏差 <= 1 CSS px；隐藏分组不得留悬空高亮。
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { DOMAIN_KEYS, ACTION_KEYS } from '../packages/contracts/dist/index.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const DIST = join(ROOT, 'apps/web/dist');
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml' };
const COMPANY_ID = '00000000-0000-4000-8000-000000000001';
const SCOPE = DOMAIN_KEYS.map((domain) => ({ domain, actions: [...ACTION_KEYS] }));
const ME = {
  employeeId: '00000000-0000-4000-8000-000000000011',
  tenantId: '00000000-0000-4000-8000-000000000010',
  displayName: '合成老板',
  companyIds: [COMPANY_ID],
  isOwner: true,
  scope: SCOPE,
  entries: [],
};

const server = createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', 'http://127.0.0.1');
  let path = decodeURIComponent(url.pathname);
  if (path === '/') path = '/index.html';
  const file = normalize(join(DIST, path));
  try {
    const body = await readFile(file);
    res.writeHead(200, { 'content-type': TYPES[extname(file)] ?? 'application/octet-stream' });
    res.end(body);
  } catch {
    res.writeHead(200, { 'content-type': TYPES['.html'] });
    res.end(await readFile(join(DIST, 'index.html')));
  }
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const base = `http://127.0.0.1:${server.address().port}`;

const browserPath =
  process.env.CHROMIUM_PATH ||
  ['/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/google-chrome'].find((p) => existsSync(p));
const browser = browserPath
  ? await chromium.launch({ executablePath: browserPath, headless: true })
  : await chromium.launch({ channel: 'msedge', headless: true });
const context = await browser.newContext({ viewport: { width: 1280, height: 720 } });

await context.route('**/api/**', async (route) => {
  const request = route.request();
  const url = new URL(request.url());
  const json = (status, payload) =>
    route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(payload) });
  if (url.pathname === '/api/v1/auth/me') return json(200, ME);
  if (url.pathname === '/api/v1/todos') return json(200, { items: [] });
  if (url.pathname === '/api/v1/companies') return json(200, { items: [], nextCursor: null });
  if (request.method() === 'GET') return json(200, { items: [], nextCursor: null });
  return json(200, { ok: true });
});

const page = await context.newPage();
const failures = [];
const rows = [];

async function settleNav() {
  await page.evaluate(async () => {
    const nav = document.querySelector('nav.nav');
    const deadline = performance.now() + 5000;
    while (performance.now() < deadline) {
      const running = nav
        .getAnimations({ subtree: true })
        .filter((a) => a.playState === 'running' || a.playState === 'pending');
      if (running.length > 0) {
        await Promise.race([
          Promise.all(running.map((a) => a.finished.catch(() => undefined))),
          new Promise((r) => setTimeout(r, 80)),
        ]);
        continue;
      }
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(r))));
      const again = nav
        .getAnimations({ subtree: true })
        .filter((a) => a.playState === 'running' || a.playState === 'pending');
      if (again.length === 0) return;
    }
    throw new Error('nav animations did not settle');
  });
}

async function measure() {
  return page.evaluate(() => {
    const nav = document.querySelector('nav.nav');
    const hl = nav.querySelector('.hl');
    const links = [...nav.querySelectorAll('a.on')];
    const active = links[0];
    if (!active) throw new Error('no active link');
    const linkRect = active.getBoundingClientRect();
    const hlRect = hl.getBoundingClientRect();
    const activeStyle = getComputedStyle(active);
    const subIn = active.closest('.sub-in');
    const subStyle = subIn ? getComputedStyle(subIn) : null;
    const activeVisible =
      activeStyle.visibility !== 'hidden' &&
      (!subStyle || subStyle.visibility !== 'hidden') &&
      linkRect.height > 0;
    const inventoryGroup = [...nav.querySelectorAll('.grp')].find(
      (g) => g.querySelector('.gh span')?.textContent === '库存',
    );
    return {
      activePath: new URL(active.href).pathname,
      activeCount: links.length,
      activeVisible,
      inventoryExpanded: inventoryGroup?.classList.contains('open') ?? false,
      hlOpacity: Number(getComputedStyle(hl).opacity),
      hlCenterX: hlRect.left + hlRect.width / 2,
      hlCenterY: hlRect.top + hlRect.height / 2,
      linkCenterX: linkRect.left + linkRect.width / 2,
      linkCenterY: linkRect.top + linkRect.height / 2,
      deltaX: hlRect.left + hlRect.width / 2 - (linkRect.left + linkRect.width / 2),
      deltaY: hlRect.top + hlRect.height / 2 - (linkRect.top + linkRect.height / 2),
      navScrollTop: nav.scrollTop,
      navScrollHeight: nav.scrollHeight,
      navClientHeight: nav.clientHeight,
      activeTransform: activeStyle.transform,
      activeLabel: active.textContent?.replace(/\s+/g, ' ').trim() ?? '',
    };
  });
}

async function step(name, expectedPath, check = {}) {
  await settleNav();
  const m = await measure();
  rows.push({ name, ...m });
  const bad = [];
  if (m.activePath !== expectedPath) bad.push(`activePath=${m.activePath} expected=${expectedPath}`);
  if (m.activeCount !== 1) bad.push(`activeCount=${m.activeCount}`);
  if (check.inventoryOpen !== undefined && m.inventoryExpanded !== check.inventoryOpen) {
    bad.push(`inventoryExpanded=${m.inventoryExpanded} expected=${String(check.inventoryOpen)}`);
  }
  if (check.hidden) {
    if (m.inventoryExpanded !== false) bad.push('inventory group should stay collapsed');
    if (m.hlOpacity !== 0) bad.push(`hidden highlight opacity=${m.hlOpacity} expected=0`);
  } else {
    if (!m.activeVisible) bad.push('active link not visible');
    if (m.inventoryExpanded !== true) bad.push('inventory group not open');
    if (m.hlOpacity !== 1) bad.push(`hl opacity=${m.hlOpacity} expected=1`);
    if (Math.abs(m.deltaY) > 1) bad.push(`centerDeltaY=${m.deltaY.toFixed(2)}px`);
    if (Math.abs(m.deltaX) > 1) bad.push(`centerDeltaX=${m.deltaX.toFixed(2)}px`);
  }
  if (check.scrollable && m.navScrollHeight <= m.navClientHeight) bad.push('nav not scrollable');
  if (bad.length) failures.push({ name, problems: bad, measured: { deltaX: m.deltaX, deltaY: m.deltaY, hlOpacity: m.hlOpacity } });
}

const groupButton = (label) => page.getByRole('button', { name: label, exact: true });
const subLink = (path) => page.locator(`nav.nav .sub a[href="${path}"]`);

try {
  // 1) 初始进入库存流水：动画稳定后对齐。
  await page.goto(`${base}/inventory-flows`, { waitUntil: 'networkidle' });
  await page.locator('nav.nav a.on').waitFor({ timeout: 10000 });
  await step('initial:/inventory-flows', '/inventory-flows');

  // 2) 折叠库存分组（隐藏当前项）→ 不应有悬空高亮；再展开并快速点库存数量。
  const invBtn = groupButton('库存');
  if ((await invBtn.getAttribute('aria-expanded')) === 'true') {
    await invBtn.click();
    await step('collapsed-active-hidden', '/inventory-flows', { hidden: true });
  }
  await invBtn.click();
  await page.evaluate(() => {
    const link = document.querySelector('nav.nav .sub a[href="/inventory"]');
    link?.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, view: window }));
  });
  await page.waitForURL('**/inventory');
  await step('quick-click:/inventory', '/inventory');

  // 截图中场景：选中库存数量时悬停库存流水，高亮仍应贴合库存数量。
  await page.locator('nav.nav .sub a[href="/inventory-flows"]').hover();
  await step('hover-inventory-flows-on-inventory', '/inventory');

  // 3) 快速切换流水、盘点。
  await page.evaluate(() => {
    const link = document.querySelector('nav.nav .sub a[href="/inventory-flows"]');
    link?.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, view: window }));
  });
  await page.waitForURL('**/inventory-flows');
  await step('quick-switch:/inventory-flows', '/inventory-flows');
  await page.evaluate(() => {
    const link = document.querySelector('nav.nav .sub a[href="/stocktakes"]');
    link?.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, view: window }));
  });
  await page.waitForURL('**/stocktakes');
  await step('quick-switch:/stocktakes', '/stocktakes');

  // 4) 悬停其他项：高亮仍应贴合当前项。
  await page.locator('nav.nav > a[href="/flow"]').hover();
  await step('hover-other-item', '/stocktakes');

  // 5) 上方组开合（改变库存组纵向位置）后重新对齐。
  const docsBtn = groupButton('单据与结算');
  const docsBefore = await docsBtn.getAttribute('aria-expanded');
  await docsBtn.click();
  await step('toggle-upper-group-1', '/stocktakes');
  if ((await docsBtn.getAttribute('aria-expanded')) !== docsBefore) {
    await docsBtn.click();
    await step('toggle-upper-group-2', '/stocktakes');
  }

  // 6) 折叠当前库存组留下悬空高亮检查 → 重开并重新对齐。
  await invBtn.click();
  await step('collapse-active-group', '/stocktakes', { hidden: true });
  await invBtn.click();
  await step('reopen-active-group', '/stocktakes');

  // 7) 展开上方/相邻组（布局位移），稳定后测量；再滚动并测量。
  const companiesBtn = groupButton('公司档案');
  const companiesBefore = await companiesBtn.getAttribute('aria-expanded');
  if (companiesBefore !== 'true') await companiesBtn.click();
  await step('toggle-sibling-group', '/stocktakes');
  await settleNav();
  await page.evaluate(() => {
    const nav = document.querySelector('nav.nav');
    nav.scrollTop = Math.max(0, nav.scrollHeight - nav.clientHeight);
    nav.dispatchEvent(new Event('scroll'));
  });
  await step('scrolled-bottom', '/stocktakes', { scrollable: true });

  // 8) 刷新当前页：自动展开当前组并重新测量。
  await page.reload({ waitUntil: 'networkidle' });
  await page.locator('nav.nav a.on').waitFor({ timeout: 10000 });
  await step('refresh:/stocktakes', '/stocktakes');

  // 9) 手工折叠当前组应保持折叠；真正切换路径时才自动展开。
  await invBtn.click();
  await step('manual-collapse-stays', '/stocktakes', { hidden: true });
  await settleNav();
  await step('manual-collapse-still-stays', '/stocktakes', { hidden: true });
  await page.evaluate(() => {
    const link = document.querySelector('nav.nav .sub a[href="/inventory"]');
    link?.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, view: window }));
  });
  await page.waitForURL('**/inventory');
  await step('route-change-auto-opens', '/inventory', { inventoryOpen: true });
} finally {
  console.log(JSON.stringify({ measurements: rows, failures }, null, 2));
  await context.close();
  await browser.close();
  server.close();
}

if (failures.length > 0) {
  console.error(`INVENTORY_HIGHLIGHT_E2E_FAILED failures=${failures.length}`);
  process.exitCode = 1;
} else {
  console.log('INVENTORY_HIGHLIGHT_E2E_PASS');
}
