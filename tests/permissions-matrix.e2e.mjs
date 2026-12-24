// 权限设置矩阵：编辑草稿与切换岗位目标隔离（静态 dist + 合成接口）。
// 验证：编辑 A 后切 B 不把 A 草稿显示/保存到 B；保存/返回时只写目标岗位；A 保存进行中切 B 编辑也不把 B 草稿写到 A。
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright-core';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const DIST = join(ROOT, 'apps/web/dist');
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml' };
const COMPANY_ID = '00000000-0000-4000-8000-000000000001';
const POS_1 = '00000000-0000-4000-8000-000000000101';
const POS_2 = '00000000-0000-4000-8000-000000000102';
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
    id: POS_1,
    tenantId: '00000000-0000-4000-8000-000000000010',
    name: '岗位甲',
    presetKey: null,
    actions: [{ domain: 'inventory_qty', actions: ['read'] }],
    status: '启用',
    version: 1,
    createdAt: '2026-11-09T00:00:00.000Z',
    updatedAt: '2026-11-09T00:00:00.000Z',
  },
  {
    id: POS_2,
    tenantId: '00000000-0000-4000-8000-000000000010',
    name: '岗位乙',
    presetKey: null,
    actions: [{ domain: 'sales', actions: ['read'] }],
    status: '启用',
    version: 2,
    createdAt: '2026-11-09T00:00:00.000Z',
    updatedAt: '2026-11-09T00:00:00.000Z',
  },
];
const patches = [];
let holdPromise = null;
let releaseHold = null;
let patchArrivedResolve = null;
let dropAfterSave = null;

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
  const posMatch = url.pathname.match(/^\/api\/v1\/positions\/([^/]+)$/);
  if (posMatch && method === 'PATCH') {
    const id = decodeURIComponent(posMatch[1]);
    if (holdPromise) {
      const pending = holdPromise;
      patchArrivedResolve?.();
      await pending;
      holdPromise = null;
      releaseHold = null;
      patchArrivedResolve = null;
    }
    const body = request.postDataJSON();
    const current = positions.find((position) => position.id === id);
    assert.ok(current, `PATCH 目标岗位存在：${id}`);
    patches.push({
      id,
      ifMatch: request.headers()['if-match'] ?? null,
      actions: body?.actions ?? [],
      name: body?.name,
    });
    const updated = {
      ...current,
      name: body?.name ?? current.name,
      actions: body?.actions ?? current.actions,
      version: current.version + 1,
      updatedAt: '2026-12-24T00:00:00.000Z',
    };
    positions = positions.map((position) => (position.id === id ? updated : position));
    if (dropAfterSave === id) {
      dropAfterSave = null;
      positions = positions.filter((position) => position.id !== id);
    }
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
const rowsWith = (patch) => patch.actions.map((entry) => `${entry.domain}:${[...entry.actions].sort().join(',')}`).sort();
async function waitForPatches(count) {
  const deadline = Date.now() + 8000;
  while (patches.length < count && Date.now() < deadline) await delay(50);
  if (patches.length < count) throw new Error(`等待 PATCH 超时：期望 ${count} 实际 ${patches.length}`);
}
try {
  await page.goto(`${base}/permissions`, { waitUntil: 'networkidle' });
  await page.getByText('岗位甲').first().waitFor({ timeout: 10000 });
  const posTab = (name) => page.locator('.seg button').filter({ hasText: name });
  const cell = (domain, action) => page.locator(`[data-cell="${domain}|${action}"]`);
  const saveButton = () => page.getByRole('button', { name: '保存', exact: true });

  // 1) 进入页面不点标签，直接编辑默认首行岗位甲，再切换到岗位乙：草稿必须丢弃，不显示也不写到乙。
  check('default-first-selected', (await posTab('岗位甲').getAttribute('class'))?.includes('on') === true);
  await cell('sales', 'read').click();
  await saveButton().waitFor({ timeout: 5000 });
  check('draft-dirty-on-a', (await cell('sales', 'read').getAttribute('class'))?.includes('yes') === true);
  await posTab('岗位乙').click();
  await page.waitForFunction(
    () => document.querySelector('[data-cell="sales|read"]')?.className.includes('yes') &&
      !document.querySelector('[data-cell="inventory_qty|read"]')?.className.includes('yes'),
  );
  check('switch-clears-draft-button', (await saveButton().count()) === 0);
  check('switch-shows-b-original', (await cell('sales', 'read').getAttribute('class'))?.includes('yes') === true);
  await posTab('岗位甲').click();
  await page.waitForFunction(() => document.querySelector('[data-cell="inventory_qty|read"]')?.className.includes('yes'));
  check('a-draft-not-persisted-after-switch', (await cell('sales', 'read').getAttribute('class'))?.includes('yes') !== true);
  check('no-patch-on-target-switch', patches.length === 0);

  // 2) 编辑并保存岗位乙：PATCH 只发岗位乙，body 只含乙的动作。
  await posTab('岗位乙').click();
  await page.waitForFunction(() => document.querySelector('[data-cell="sales|read"]')?.className.includes('yes'));
  await cell('customer', 'read').click();
  await saveButton().click();
  await waitForPatches(1);
  await page.getByText('岗位模板已保存').waitFor({ timeout: 8000 });
  check('save-b-target-correct', patches[0].id === POS_2 && patches[0].ifMatch === '"2"', JSON.stringify(patches[0]));
  check(
    'save-b-actions-only-b',
    JSON.stringify(rowsWith(patches[0])) === JSON.stringify(['customer:read', 'sales:read']),
    JSON.stringify(rowsWith(patches[0])),
  );
  check('save-b-not-write-a', patches.every((patch) => patch.id !== POS_1));

  // 3) 保存岗位甲进行中切到岗位乙编辑：PATCH 仍只写岗位甲，不得把乙草稿写入甲/把甲草稿写乙。
  await posTab('岗位甲').click();
  await page.waitForFunction(() => document.querySelector('[data-cell="inventory_qty|read"]')?.className.includes('yes'));
  await cell('audit', 'read').click();
  holdPromise = new Promise((resolve) => {
    releaseHold = resolve;
  });
  const arrived = new Promise((resolve) => {
    patchArrivedResolve = resolve;
  });
  await saveButton().click();
  await arrived;
  // 保存甲期间切到乙并勾选 product.read（乙草稿）。
  await posTab('岗位乙').click();
  await page.waitForFunction(() => document.querySelector('[data-cell="sales|read"]')?.className.includes('yes'));
  await cell('product', 'read').click();
  assert.ok(releaseHold, '释放 PATCH 门闩');
  // 释放 A 的慢 PATCH，并等待 A 的 onSuccess 触发的岗位列表刷新真正完成（不靠 delay(100)）。
  const refreshAfterRelease = page.waitForResponse(
    (response) => new URL(response.url()).pathname === '/api/v1/positions' && response.request().method() === 'GET',
  );
  releaseHold();
  const refreshedAfterRelease = await refreshAfterRelease;
  check('inflight-refresh-after-release', refreshedAfterRelease.status() === 200);
  await waitForPatches(2);
  const p1 = patches[1];
  check('inflight-save-target-still-a', p1.id === POS_1 && p1.ifMatch === '"1"', JSON.stringify(p1));
  check(
    'inflight-save-body-a-only',
    JSON.stringify(rowsWith(p1)) === JSON.stringify(['audit:read', 'inventory_qty:read']),
    JSON.stringify(rowsWith(p1)),
  );
  check('inflight-no-b-draft-written', !rowsWith(p1).some((row) => row.startsWith('product:')));
  check('inflight-only-two-patches', patches.length === 2);
  // A 慢响应完成并刷新后，不能清掉 B 新草稿；B 的 product.read 仍在且可正确保存到岗位乙。
  await page.waitForFunction(() => document.querySelector('[data-cell="product|read"]')?.className.includes('yes'));
  check('inflight-b-draft-kept', (await cell('product', 'read').getAttribute('class'))?.includes('yes') === true);
  check('inflight-b-target-kept', (await posTab('岗位乙').getAttribute('class'))?.includes('on') === true);
  const refreshAfterBSave = page.waitForResponse(
    (response) => new URL(response.url()).pathname === '/api/v1/positions' && response.request().method() === 'GET',
  );
  await saveButton().click();
  const refreshedAfterBSave = await refreshAfterBSave;
  check('inflight-b-save-refreshed', refreshedAfterBSave.status() === 200);
  await waitForPatches(3);
  const p2 = patches[2];
  check('inflight-b-draft-save-target', p2.id === POS_2 && p2.ifMatch === '"3"', JSON.stringify(p2));
  check(
    'inflight-b-draft-save-body',
    JSON.stringify(rowsWith(p2)) === JSON.stringify(['customer:read', 'product:read', 'sales:read']),
    JSON.stringify(rowsWith(p2)),
  );
  check(
    'inflight-b-draft-persisted',
    (positions.find((position) => position.id === POS_2)?.actions ?? []).some(
      (entry) => entry.domain === 'product' && entry.actions.includes('read'),
    ),
  );
  await saveButton().waitFor({ state: 'detached', timeout: 8000 });

  // 4) 刷新岗位列表后当前选中岗位缺失：不得悄悄落到第一个岗位。
  await page.reload({ waitUntil: 'networkidle' });
  await page.getByText('岗位甲').first().waitFor({ timeout: 10000 });
  await posTab('岗位乙').click();
  await page.waitForFunction(() => document.querySelector('[data-cell="sales|read"]')?.className.includes('yes'));
  await cell('customer', 'update').click();
  dropAfterSave = POS_2;
  await saveButton().click();
  await waitForPatches(4);
  await page.getByText('所选岗位不存在').waitFor({ timeout: 8000 });
  check('missing-selected-not-fallback-first', (await page.locator('[data-cell]').count()) === 0);
  check('missing-selected-no-active-tab', (await page.locator('.seg button.on').count()) === 0);
  check('missing-selected-no-write', patches.length === 4 && patches[3].id === POS_2 && patches[3].ifMatch === '"4"', JSON.stringify(patches[3]));
} catch (error) {
  failures.push({ name: 'exception', detail: error instanceof Error ? error.stack ?? error.message : String(error) });
}
await browser.close();
server.close();
if (failures.length > 0) {
  console.error(JSON.stringify({ failures, patches, positions }, null, 2));
  process.exitCode = 1;
} else {
  console.log(JSON.stringify({ ok: true, patches }));
}
