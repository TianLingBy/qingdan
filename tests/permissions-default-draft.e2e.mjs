// 岗位矩阵默认首行与后台刷新绑定回归：
// 1) 不点标签直接编辑默认首行并保存：成功清草稿且只写一次；
// 2) 编辑期间后台刷新重排/更新版本：草稿仍绑定开始编辑时的目标与版本，不能写到新首行，
//    不拿刷新后的新 version 搭旧草稿覆盖；冲突明确提示并重读最新后重编/重试成功；
// 3) 两窗口同版：A 保存后 B 首次保存 409 不覆盖，B 重读最新后重试成功，A 刷新看到双方结果。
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
const POS_A = '00000000-0000-4000-8000-000000000301';
const POS_B = '00000000-0000-4000-8000-000000000302';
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
const position = (id, name, actions, version = 1) => ({
  id,
  tenantId: ME.tenantId,
  name,
  presetKey: null,
  actions,
  status: '启用',
  version,
  createdAt: '2026-11-09T00:00:00.000Z',
  updatedAt: '2026-11-09T00:00:00.000Z',
});
let positions = [
  position(POS_A, '岗位甲', [{ domain: 'inventory_qty', actions: ['read'] }]),
  position(POS_B, '岗位乙', [{ domain: 'customer', actions: ['read'] }]),
];
const patches = [];
let holdNextPatch = false;
let holdGate = null;
let patchArrivedResolve = null;
let reorderAfterNextPatch = false;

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
  if (url.pathname === '/api/v1/positions' && method === 'GET') {
    return json(200, { items: positions, nextCursor: null });
  }
  const match = url.pathname.match(/^\/api\/v1\/positions\/([^/]+)$/);
  if (match && method === 'PATCH') {
    const id = decodeURIComponent(match[1]);
    const body = request.postDataJSON();
    const patch = { id, ifMatch: request.headers()['if-match'] ?? null, body };
    patches.push(patch);
    if (holdNextPatch) {
      holdNextPatch = false;
      patchArrivedResolve?.();
      await holdGate;
    }
    const current = positions.find((item) => item.id === id);
    if (!current) return json(404, { code: 'NOT_FOUND', message: '岗位不存在' });
    if (patch.ifMatch !== `"${current.version}"`) {
      return json(409, { code: 'VERSION_CONFLICT', message: '岗位版本与 If-Match 不一致' });
    }
    const updated = {
      ...current,
      actions: body.actions ?? [],
      version: current.version + 1,
      updatedAt: '2026-12-24T00:00:00.000Z',
    };
    positions = positions.map((item) => (item.id === id ? updated : item));
    if (reorderAfterNextPatch) {
      reorderAfterNextPatch = false;
      // 后台刷新把岗位乙排到新首行；原草稿必须仍绑定岗位甲，不得写到新首行/换新版本。
      positions = [...positions].sort((a, b) => (a.id === POS_B ? -1 : b.id === POS_B ? 1 : 0));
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
const rowsWith = (patch) => (patch.body.actions ?? []).map((entry) => `${entry.domain}:${[...entry.actions].sort().join(',')}`).sort();
const posTab = (p, name) => p.locator('.seg button').filter({ hasText: name });
const cell = (p, domain, action) => p.locator(`[data-cell="${domain}|${action}"]`);
const saveButton = (p) => p.getByRole('button', { name: '保存', exact: true });
const waitPositionsGet = (p) =>
  p.waitForResponse((response) => new URL(response.url()).pathname === '/api/v1/positions' && response.request().method() === 'GET');

try {
  // 1) 不点标签，直接编辑默认首行岗位甲；保存成功清草稿且只写一次。
  await page.goto(`${base}/permissions`, { waitUntil: 'networkidle' });
  await page.getByText('岗位甲').first().waitFor({ timeout: 10000 });
  check('default-a-selected-at-entry', (await posTab(page, '岗位甲').getAttribute('class'))?.includes('on') === true);
  await cell(page, 'audit', 'read').click();
  await saveButton(page).click();
  await page.getByText('岗位模板已保存', { timeout: 8000 }).waitFor();
  await saveButton(page).waitFor({ state: 'detached', timeout: 8000 });
  await page.waitForTimeout(150);
  check(
    'default-save-once-target-version-body',
    patches.length === 1 &&
      patches[0].id === POS_A &&
      patches[0].ifMatch === '"1"' &&
      JSON.stringify(rowsWith(patches[0])) === JSON.stringify(['audit:read', 'inventory_qty:read']),
    JSON.stringify(patches),
  );
  check('default-save-draft-cleared', (await saveButton(page).count()) === 0 && (await cell(page, 'audit', 'read').getAttribute('class'))?.includes('yes') === true);
  await page.reload({ waitUntil: 'networkidle' });
  await page.getByText('岗位甲').first().waitFor({ timeout: 10000 });
  check('default-save-persisted', (await cell(page, 'audit', 'read').getAttribute('class'))?.includes('yes') === true);

  // 2) 编辑期间后台刷新重排并推进版本：旧草稿绑定开始编辑时的目标/版本，不用刷新后的新版本覆盖。
  //    先让岗位甲的一次保存挂起；期间在默认首行上继续编辑新草稿；释放保存触发刷新重排为 [乙, 甲]。
  holdNextPatch = true;
  let arriveResolve;
  const patchArrived = new Promise((resolve) => {
    arriveResolve = resolve;
  });
  patchArrivedResolve = arriveResolve;
  let releaseHold;
  holdGate = new Promise((resolve) => {
    releaseHold = resolve;
  });
  reorderAfterNextPatch = true;
  await cell(page, 'customer', 'read').click();
  await saveButton(page).click();
  await patchArrived;
  // 保存挂起时继续编辑同一默认岗位（product.read）形成新草稿；不切换标签。
  await cell(page, 'product', 'read').click();
  check('refresh-new-draft-on-a', (await cell(page, 'product', 'read').getAttribute('class'))?.includes('yes') === true);
  const refreshPromise = waitPositionsGet(page);
  releaseHold();
  await refreshPromise;
  // 刷新后列表首行是岗位乙，但选中与草稿必须仍是岗位甲。
  // 响应到达时 React 可能还未提交新排序；等待首行真正切换，再核对草稿归属。
  await page.locator('.seg button').first().filter({ hasText: '岗位乙' }).waitFor({ timeout: 8000 });
  check('refresh-order-reordered-to-b', (await page.locator('.seg button').first().textContent())?.includes('岗位乙') === true);
  check('refresh-selected-remains-a', (await posTab(page, '岗位甲').getAttribute('class'))?.includes('on') === true && (await posTab(page, '岗位乙').getAttribute('class'))?.includes('on') !== true);
  await page.waitForFunction(() => document.querySelector('[data-cell="product|read"]')?.className.includes('yes'));
  check('refresh-new-draft-kept-on-a', (await cell(page, 'product', 'read').getAttribute('class'))?.includes('yes') === true);
  // 首次挂起保存已把岗位甲推进到 version 3；新草稿仍须用开始编辑时的 version 2 保存 → 409，不得静默覆盖。
  const refreshAfterConflict = waitPositionsGet(page);
  await saveButton(page).click();
  await refreshAfterConflict;
  await page.getByText(/版本冲突/).waitFor({ timeout: 8000 });
  await page.getByText(/重新读取最新模板/).waitFor({ timeout: 8000 });
  const p2 = patches[2];
  check(
    'refresh-old-version-bound-not-new',
    p2.id === POS_A && p2.ifMatch === '"2"',
    JSON.stringify(patches),
  );
  check(
    'refresh-no-silent-overwrite',
    positions.find((item) => item.id === POS_A)?.version === 3 &&
      !(positions.find((item) => item.id === POS_A)?.actions ?? []).some((entry) => entry.domain === 'product'),
    JSON.stringify(positions),
  );
  check('refresh-conflict-cleared-draft', (await saveButton(page).count()) === 0 && (await cell(page, 'product', 'read').getAttribute('class'))?.includes('no') === true);
  check('refresh-conflict-not-write-new-first-b', !patches.some((patch) => patch.id === POS_B), JSON.stringify(patches));
  // 明确重读最新后重编并重试：岗位甲 version 3 → 保存成功 version 4。
  await cell(page, 'product', 'read').click();
  const refreshAfterRetry = waitPositionsGet(page);
  await saveButton(page).click();
  await refreshAfterRetry;
  await saveButton(page).waitFor({ state: 'detached', timeout: 8000 });
  const p3 = patches[3];
  check(
    'refresh-retry-uses-latest-version',
    p3.id === POS_A && p3.ifMatch === '"3"' && rowsWith(p3).includes('product:read') && positions.find((item) => item.id === POS_A)?.version === 4,
    JSON.stringify({ p3, positions }),
  );

  // 3) 两窗口同版冲突：当前列表首行是岗位乙；两页都读同版后 A 保存，B 首次保存 409 不覆盖，
  //    B 明确重读最新后重编重试成功，A 刷新看到双方改动。
  const pageA = await context.newPage();
  const pageB = await context.newPage();
  for (const p of [pageA, pageB]) {
    await p.goto(`${base}/permissions`, { waitUntil: 'networkidle' });
    await p.getByText('岗位乙').first().waitFor({ timeout: 10000 });
    check('two-window-default-b', (await posTab(p, '岗位乙').getAttribute('class'))?.includes('on') === true);
  }
  await cell(pageA, 'sales', 'read').click();
  await saveButton(pageA).click();
  await pageA.getByText('岗位模板已保存').waitFor({ timeout: 8000 });
  await saveButton(pageA).waitFor({ state: 'detached', timeout: 8000 });
  const patchCountAfterA = patches.length;
  check('two-window-a-saved-b', patches.at(-1)?.id === POS_B && patches.at(-1)?.ifMatch === '"1"' && positions.find((item) => item.id === POS_B)?.version === 2);
  // B 仍按初读 version 1 保存 → 409，不得覆盖 A。
  await cell(pageB, 'inventory_qty', 'read').click();
  const refreshBConflict = waitPositionsGet(pageB);
  await saveButton(pageB).click();
  await refreshBConflict;
  await pageB.getByText(/版本冲突/).waitFor({ timeout: 8000 });
  await pageB.getByText(/重新读取最新模板/).waitFor({ timeout: 8000 });
  const bConflict = patches.at(-1);
  check(
    'two-window-b-conflict-no-overwrite',
    patches.length === patchCountAfterA + 1 &&
      bConflict?.id === POS_B &&
      bConflict?.ifMatch === '"1"' &&
      positions.find((item) => item.id === POS_B)?.version === 2 &&
      !(positions.find((item) => item.id === POS_B)?.actions ?? []).some((entry) => entry.domain === 'inventory_qty'),
    JSON.stringify({ bConflict, positions }),
  );
  check('two-window-b-draft-cleared-after-conflict', (await saveButton(pageB).count()) === 0 && (await cell(pageB, 'inventory_qty', 'read').getAttribute('class'))?.includes('no') === true);
  // B 明确重读最新（可见 A 的 sales.read）后重新编辑 inventory_qty.read 并保存 → version 3，双方改动合并。
  await pageB.waitForFunction(() => document.querySelector('[data-cell="sales|read"]')?.className.includes('yes'));
  check('two-window-b-sees-latest', (await cell(pageB, 'sales', 'read').getAttribute('class'))?.includes('yes') === true);
  await cell(pageB, 'inventory_qty', 'read').click();
  await saveButton(pageB).click();
  await pageB.getByText('岗位模板已保存').waitFor({ timeout: 8000 });
  await saveButton(pageB).waitFor({ state: 'detached', timeout: 8000 });
  const bRetry = patches.at(-1);
  check(
    'two-window-b-retry-merges',
    bRetry?.id === POS_B &&
      bRetry?.ifMatch === '"2"' &&
      positions.find((item) => item.id === POS_B)?.version === 3 &&
      rowsWith(bRetry).includes('sales:read') &&
      rowsWith(bRetry).includes('inventory_qty:read'),
    JSON.stringify({ bRetry, positions }),
  );
  // A 重新读取/刷新后看到双方改动。
  await pageA.reload({ waitUntil: 'networkidle' });
  await pageA.getByText('岗位乙').first().waitFor({ timeout: 10000 });
  check(
    'two-window-a-refresh-sees-both',
    (await cell(pageA, 'sales', 'read').getAttribute('class'))?.includes('yes') === true &&
      (await cell(pageA, 'inventory_qty', 'read').getAttribute('class'))?.includes('yes') === true,
  );
  check('two-window-all-patches-have-etag', patches.every((patch) => typeof patch.ifMatch === 'string' && /^"\d+"$/.test(patch.ifMatch)), JSON.stringify(patches));
  await pageA.close();
  await pageB.close();
} catch (error) {
  failures.push({ name: 'exception', detail: error instanceof Error ? error.stack ?? error.message : String(error) });
}
await browser.close();
server.close();
if (failures.length > 0) {
  console.error(JSON.stringify({ failures, patches, positions }, null, 2));
  process.exitCode = 1;
} else {
  console.log(JSON.stringify({ ok: true, patches, positions: positions.map((p) => ({ id: p.id, version: p.version, actions: p.actions })) }));
}
