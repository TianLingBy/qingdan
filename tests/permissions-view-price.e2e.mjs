// 岗位模板看价只读回归：保留既有 view_price（只读展示、不改不删）、空模板不凭空加看价、
// 保存其它动作成功且读回保留；删到无任何可写动作时提交前明确提示、不发 PATCH。
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const DIST = join(ROOT, 'apps/web/dist');
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml' };
const COMPANY_ID = '00000000-0000-4000-8000-000000000001';
const P_VIEW = '00000000-0000-4000-8000-000000000201';
const P_EMPTY = '00000000-0000-4000-8000-000000000202';
const ME = {
  employeeId: '00000000-0000-4000-8000-000000000011',
  tenantId: '00000000-0000-4000-8000-000000000010',
  displayName: '合成老板',
  companyIds: [COMPANY_ID],
  isOwner: true,
  scope: [
    { domain: 'permission', actions: ['read', 'update'] },
    { domain: 'employee', actions: ['read'] },
  ],
  entries: [],
};
let positions = [
  {
    id: P_VIEW,
    tenantId: '00000000-0000-4000-8000-000000000010',
    name: '含看价岗',
    presetKey: null,
    actions: [{ domain: 'inventory_qty', actions: ['read', 'view_price'] }],
    status: '启用',
    version: 1,
    createdAt: '2026-11-09T00:00:00.000Z',
    updatedAt: '2026-11-09T00:00:00.000Z',
  },
  {
    id: P_EMPTY,
    tenantId: '00000000-0000-4000-8000-000000000010',
    name: '空权限岗',
    presetKey: null,
    actions: [],
    status: '启用',
    version: 1,
    createdAt: '2026-11-09T00:00:00.000Z',
    updatedAt: '2026-11-09T00:00:00.000Z',
  },
];
const patches = [];

function mergePreservingViewPrice(current, bodyActions) {
  // 模拟后端：写接口不接受 view_price，但保留既有 view_price 行。
  const merged = new Map();
  for (const entry of current.actions) {
    if (entry.actions.includes('view_price')) {
      merged.set(entry.domain, new Set(['view_price']));
    }
  }
  for (const entry of bodyActions ?? []) {
    const set = merged.get(entry.domain) ?? new Set();
    for (const action of entry.actions) set.add(action);
    merged.set(entry.domain, set);
  }
  return [...merged.entries()]
    .map(([domain, actions]) => ({ domain, actions: [...actions].sort() }))
    .sort((a, b) => a.domain.localeCompare(b.domain));
}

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
  ['C:/Program Files/Google/Chrome/Application/chrome.exe', 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', '/usr/bin/chromium', '/usr/bin/google-chrome'].find((p) => existsSync(p));
const browser = await chromium.launch(browserPath ? { executablePath: browserPath, headless: true } : { channel: 'msedge', headless: true });
const context = await browser.newContext({ viewport: { width: 1400, height: 900 } });
await context.route('**/api/**', async (route) => {
  const request = route.request();
  const url = new URL(request.url());
  const method = request.method();
  const json = (status, payload, headers = {}) =>
    route.fulfill({ status, contentType: 'application/json', headers, body: JSON.stringify(payload) });
  if (url.pathname === '/api/v1/auth/me') return json(200, ME);
  if (url.pathname === '/api/v1/positions' && method === 'GET') return json(200, { items: positions, nextCursor: null });
  const match = url.pathname.match(/^\/api\/v1\/positions\/([^/]+)$/);
  if (match && method === 'PATCH') {
    const id = decodeURIComponent(match[1]);
    const current = positions.find((position) => position.id === id);
    assert.ok(current, `PATCH 目标岗位存在：${id}`);
    const body = request.postDataJSON();
    patches.push({
      id,
      ifMatch: request.headers()['if-match'] ?? null,
      actions: body?.actions ?? [],
    });
    if (!Array.isArray(body?.actions) || body.actions.length === 0) {
      return json(422, { code: 'VALIDATION_FAILED', message: '岗位模板不能为空' });
    }
    if (body.actions.some((entry) => entry.actions?.includes('view_price'))) {
      return json(422, { code: 'VALIDATION_FAILED', message: 'view_price 不能写入岗位模板' });
    }
    const updated = {
      ...current,
      actions: mergePreservingViewPrice(current, body.actions),
      version: current.version + 1,
      updatedAt: '2026-12-24T00:00:00.000Z',
    };
    positions = positions.map((position) => (position.id === id ? updated : position));
    return json(200, updated, { ETag: `"${updated.version}"` });
  }
  if (url.pathname === '/api/v1/companies' && method === 'GET') {
    return json(200, { items: [{ id: COMPANY_ID, name: '合成公司', code: '0001' }], nextCursor: null });
  }
  if (method === 'GET') return json(200, { items: [], nextCursor: null });
  return json(200, { ok: true });
});

const page = await context.newPage();
const failures = [];
const check = (name, condition, detail = '') => {
  if (!condition) failures.push({ name, detail });
};
try {
  await page.goto(`${base}/permissions`, { waitUntil: 'networkidle' });
  await page.getByText('含看价岗').first().waitFor({ timeout: 10000 });
  const posTab = (name) => page.locator('.seg button').filter({ hasText: name });
  const cell = (domain, action) => page.locator(`[data-cell="${domain}|${action}"]`);
  const saveButton = () => page.getByRole('button', { name: '保存', exact: true });
  const cellClass = async (domain, action) => (await cell(domain, action).getAttribute('class')) ?? '';

  // 1) 既有看价只读展示；改其它动作保存成功，请求不含 view_price，读回仍保留 view_price。
  await posTab('含看价岗').click();
  await page.waitForFunction(() => document.querySelector('[data-cell="inventory_qty|view_price"]')?.className.includes('yes'));
  check('view-price-visible-readonly', (await cell('inventory_qty', 'view_price').isDisabled()) && (await cell('inventory_qty', 'view_price').getAttribute('title'))?.includes('看价只读'));
  check('hint-visible', (await page.getByText(/看价（view_price）为只读/).count()) >= 1);
  await cell('inventory_qty', 'create').click();
  await saveButton().click();
  await page.getByText('岗位模板已保存').waitFor({ timeout: 8000 });
  await page.waitForFunction(() => document.querySelector('[data-cell="inventory_qty|create"]')?.className.includes('yes'));
  check('save-with-viewprice-target', patches.length === 1 && patches[0].id === P_VIEW && patches[0].ifMatch === '"1"', JSON.stringify(patches));
  check(
    'save-with-viewprice-body-no-viewprice',
    !patches[0].actions.some((entry) => entry.actions.includes('view_price')) &&
      JSON.stringify(patches[0].actions.find((entry) => entry.domain === 'inventory_qty')?.actions) === JSON.stringify(['create', 'read']),
    JSON.stringify(patches[0].actions),
  );
  const serverView = positions.find((position) => position.id === P_VIEW);
  check(
    'save-preserves-viewprice-server',
    serverView.actions.find((entry) => entry.domain === 'inventory_qty')?.actions.includes('view_price') === true &&
      serverView.actions.find((entry) => entry.domain === 'inventory_qty')?.actions.includes('create') === true,
    JSON.stringify(serverView),
  );
  await page.waitForFunction(() => document.querySelector('[data-cell="inventory_qty|view_price"]')?.className.includes('yes'));
  check('view-price-still-readonly-after-save', (await cell('inventory_qty', 'view_price').isDisabled()) && (await cellClass('inventory_qty', 'view_price')).includes('yes'));
  await page.reload({ waitUntil: 'networkidle' });
  await page.getByText('含看价岗').first().waitFor({ timeout: 10000 });
  await posTab('含看价岗').click();
  await page.waitForFunction(() => document.querySelector('[data-cell="inventory_qty|view_price"]')?.className.includes('yes'));
  check('view-price-persists-after-refresh', (await cellClass('inventory_qty', 'view_price')).includes('yes') && (await cellClass('inventory_qty', 'create')).includes('yes'));

  // 2) 空模板不凭空出现看价；加一个合法动作可保存且读回仍无看价。
  await posTab('空权限岗').click();
  await page.waitForFunction(() => document.querySelector('[data-cell="sales|read"]')?.className.includes('no'));
  check('empty-template-no-viewprice', !(await cellClass('sales', 'view_price')).includes('yes') && (await page.locator('.cell.yes').count()) === 0);
  await cell('sales', 'read').click();
  await saveButton().click();
  await page.getByText('岗位模板已保存').waitFor({ timeout: 8000 });
  await page.waitForFunction(() => document.querySelector('[data-cell="sales|read"]')?.className.includes('yes'));
  check('empty-template-save-target', patches.length === 2 && patches[1].id === P_EMPTY && patches[1].ifMatch === '"1"', JSON.stringify(patches[1]));
  check(
    'empty-template-body-no-viewprice',
    JSON.stringify(patches[1].actions) === JSON.stringify([{ domain: 'sales', actions: ['read'] }]),
    JSON.stringify(patches[1].actions),
  );
  check('empty-template-no-viewprice-after', !(await cellClass('sales', 'view_price')).includes('yes'));

  // 3) 含看价岗位把可写动作删光（只剩只读 view_price）→ 提交前明确提示、保存禁用、不发 PATCH。
  await posTab('含看价岗').click();
  await page.waitForFunction(() => document.querySelector('[data-cell="inventory_qty|create"]')?.className.includes('yes'));
  await cell('inventory_qty', 'create').click();
  await cell('inventory_qty', 'read').click();
  await page.getByText(/岗位模板至少保留一项可写动作/).waitFor({ timeout: 5000 });
  check('last-writable-warning', (await page.getByText(/岗位模板至少保留一项可写动作/).count()) >= 1);
  check('last-writable-save-disabled', await saveButton().isDisabled());
  check('view-price-cell-still-yes-disabled', (await cellClass('inventory_qty', 'view_price')).includes('yes') && (await cell('inventory_qty', 'view_price').isDisabled()));
  await saveButton().click({ force: true }).catch(() => undefined);
  await page.waitForTimeout(200);
  check('last-writable-no-patch', patches.length === 2, JSON.stringify(patches));

  // 4) 空模板把唯一可写动作删光 → 同样提示且不发 PATCH。
  await posTab('空权限岗').click();
  await page.waitForFunction(() => document.querySelector('[data-cell="sales|read"]')?.className.includes('yes'));
  await cell('sales', 'read').click();
  await page.getByText(/岗位模板至少保留一项可写动作/).waitFor({ timeout: 5000 });
  check('empty-last-writable-disabled', await saveButton().isDisabled());
  await saveButton().click({ force: true }).catch(() => undefined);
  await page.waitForTimeout(200);
  check('empty-last-writable-no-patch', patches.length === 2);
} catch (error) {
  failures.push({ name: 'exception', detail: error instanceof Error ? error.stack ?? error.message : String(error) });
}
await browser.close();
server.close();
if (failures.length > 0) {
  console.error(JSON.stringify({ failures, patches, positions }, null, 2));
  process.exitCode = 1;
} else {
  console.log(JSON.stringify({ ok: true, patches, viewPriceKept: positions.find((p) => p.id === P_VIEW)?.actions }));
}
