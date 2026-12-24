// #619 库存批次拆批来源真实浏览器验收（静态 dist + 路由拦截合成数据，不连后端/真实库/服务器）。
// 覆盖：从 /inventory 点击批次进入、可读 N 单直达详情、未拆批、无权限不请求、跨公司不借权、
// 读取失败保留另一项、列表 200 条不兜底、快速切批不串旧响应、详情 GET 不带 If-Match。
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const DIST = join(ROOT, 'apps/web/dist');
const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript',
  '.css': 'text/css',
  '.svg': 'image/svg+xml',
};

const TENANT_ID = '00000000-0000-4000-8000-000000000010';
const EMPLOYEE_ID = '00000000-0000-4000-8000-000000000011';
const RECEIVING = '00000000-0000-4000-8000-000000000101';
const SOURCE = '00000000-0000-4000-8000-000000000102';
const PRODUCT_ID = '00000000-0000-4000-8000-000000000103';
const B1 = '00000000-0000-4000-8000-000000000201';
const B2 = '00000000-0000-4000-8000-000000000202';
const B3 = '00000000-0000-4000-8000-000000000203';
const B4 = '00000000-0000-4000-8000-000000000204';
const B5 = '00000000-0000-4000-8000-000000000205';
const B6 = '00000000-0000-4000-8000-000000000206';
const B7 = '00000000-0000-4000-8000-000000000207';
const A1 = '00000000-0000-4000-8000-000000000301';
const A4 = '00000000-0000-4000-8000-000000000304';
const A5 = '00000000-0000-4000-8000-000000000305';
const A6 = '00000000-0000-4000-8000-000000000306';
const O1 = '00000000-0000-4000-8000-000000000401';
const O3 = '00000000-0000-4000-8000-000000000403';
const O4 = '00000000-0000-4000-8000-000000000404';
const O5 = '00000000-0000-4000-8000-000000000405';
const O6 = '00000000-0000-4000-8000-000000000406';

const SCOPE_ALL = [
  { domain: 'inventory_qty', actions: ['read'] },
  { domain: 'inventory_flow', actions: ['read'] },
  { domain: 'internal_trade', actions: ['read'] },
];

function meWith(scope, companyIds) {
  return {
    employeeId: EMPLOYEE_ID,
    tenantId: TENANT_ID,
    displayName: '合成仓管',
    companyIds,
    isOwner: false,
    entries: [],
    scope,
  };
}

function batch(id, companyId, batchNo, overrides = {}) {
  return {
    id,
    tenantId: TENANT_ID,
    companyId,
    productId: PRODUCT_ID,
    batchNo,
    lockedUnitCost: '18.75',
    inboundQty: '100',
    referencedQty: '10',
    remainingQty: '90',
    inTransitQty: '5',
    pendingExecutionQty: '3',
    availableQty: '82',
    custodianId: EMPLOYEE_ID,
    version: 1,
    createdAt: '2026-11-10T00:00:00.000Z',
    updatedAt: '2026-11-10T00:00:00.000Z',
    ...overrides,
  };
}

function batchDetail(id, companyId, batchNo, splitFromBatchId, splitOrderId) {
  return {
    ...batch(id, companyId, batchNo),
    productName: '合成坚果礼盒',
    productNo: null,
    pendingOccupancies: [],
    splitFromBatchId,
    splitOrderId,
  };
}

function order(id, orderNo, fromCompanyId, toCompanyId) {
  return {
    id,
    tenantId: TENANT_ID,
    fromCompanyId,
    fromCompanyName: '发出公司',
    toCompanyId,
    toCompanyName: '接收公司',
    orderNo,
    status: '已完成',
    handlerId: EMPLOYEE_ID,
    lines: [],
    internalPrice: '0',
    inTransitQty: '0',
    version: 1,
    createdAt: '2026-12-10T00:00:00.000Z',
    updatedAt: '2026-12-10T00:00:00.000Z',
    cancelable: { allowed: false, reason: null },
  };
}

function flow(batchId, companyId) {
  return {
    id: `00000000-0000-4000-8000-0000000009${batchId.slice(-2)}`,
    tenantId: TENANT_ID,
    companyId,
    batchId,
    delta: '-3',
    sourceDocType: 'E',
    sourceDocId: 'SALE-0007',
    handledBy: EMPLOYEE_ID,
    occurredAt: '2026-11-10T09:30:00.000Z',
  };
}

function errorBody(code, message) {
  return { code, message };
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
  [
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    '/usr/bin/chromium',
    '/usr/bin/google-chrome',
  ].find((p) => existsSync(p));
const browser = await chromium.launch(
  browserPath ? { executablePath: browserPath, headless: true } : { channel: 'msedge', headless: true },
);

const failures = [];
function compact(text) {
  return text.replace(/\s+/g, '');
}
async function waitUntil(predicate, timeout = 6000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error('waitUntil timeout');
}

async function runScenario(name, scenario, body) {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const requests = [];
  const pageErrors = [];
  let page;
  await context.route('**/api/**', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const method = request.method();
    const headers = request.headers();
    const path = decodeURIComponent(url.pathname);
    requests.push({
      method,
      path,
      search: Object.fromEntries(url.searchParams),
      ifMatch: headers['if-match'],
    });
    const json = (status, payload) =>
      route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(payload) });

    if (method === 'GET' && path === '/api/v1/auth/me') return json(200, scenario.me);
    if (method === 'GET' && path === '/api/v1/todos') return json(200, { items: [] });
    if (method === 'GET' && path === '/api/v1/companies') return json(200, { items: [], nextCursor: null });
    if (method === 'GET' && path === '/api/v1/inventory/alerts') return json(200, { items: [] });
    if (method === 'GET' && path === '/api/v1/products') return json(200, { items: [], nextCursor: null });
    if (method === 'GET' && path === '/api/v1/employees') return json(200, { items: [], nextCursor: null });
    if (method === 'GET' && path === '/api/v1/inventory/stocktakes') {
      return json(200, { items: [], nextCursor: null });
    }
    if (method === 'GET' && path === '/api/v1/inventory/flows') {
      const batchId = url.searchParams.get('batchId');
      const item = scenario.flows?.get(batchId);
      return json(200, { items: item ? [item] : [], nextCursor: null });
    }
    if (method === 'GET' && path === '/api/v1/inventory/batches') {
      if (url.searchParams.has('page')) {
        const items = scenario.inventoryBatches ?? [];
        return json(200, {
          items,
          total: items.length,
          page: 1,
          pageSize: 10,
          nextCursor: null,
        });
      }
      return json(200, {
        items: scenario.batchDirectoryItems ?? [],
        total: (scenario.batchDirectoryItems ?? []).length,
        page: null,
        pageSize: null,
        nextCursor: null,
      });
    }
    const batchMatch = /^\/api\/v1\/inventory\/batches\/([^/]+)$/.exec(path);
    if (method === 'GET' && batchMatch && batchMatch[1] !== 'export') {
      const id = batchMatch[1];
      const entry = scenario.batchDetails?.get(id);
      if (!entry) return json(404, errorBody('NOT_FOUND', '批次不存在'));
      if (entry.gate) await entry.gate.promise;
      return json(entry.status ?? 200, entry.body ?? errorBody('INTERNAL_ERROR', '读取失败'));
    }
    if (method === 'GET' && path === '/api/v1/internal-trade-orders') {
      return json(200, { items: [], nextCursor: null });
    }
    const orderMatch = /^\/api\/v1\/internal-trade-orders\/([^/]+)$/.exec(path);
    if (method === 'GET' && orderMatch) {
      const id = orderMatch[1];
      const entry = scenario.orderDetails?.get(id);
      if (!entry) return json(404, errorBody('NOT_FOUND', '单据不存在'));
      if (entry.gate) await entry.gate.promise;
      return json(entry.status ?? 200, entry.body ?? errorBody('INTERNAL_ERROR', '读取失败'));
    }
    if (method === 'GET') return json(200, { items: [], nextCursor: null });
    return json(200, { ok: true });
  });
  page = await context.newPage();
  page.on('pageerror', (error) => pageErrors.push(String(error)));
  try {
    await body({ page, requests });
    assert.deepEqual(pageErrors, [], `${name}: uncaught page errors`);
    for (const request of requests) {
      if (
        request.method === 'GET' &&
        (/^\/api\/v1\/inventory\/batches\/[^/]+$/.test(request.path) &&
          request.path !== '/api/v1/inventory/batches/export' ||
          /^\/api\/v1\/internal-trade-orders\/[^/]+$/.test(request.path))
      ) {
        assert.equal(
          request.ifMatch,
          undefined,
          `${name}: GET ${request.path} 不应携带 If-Match`,
        );
      }
    }
    console.log(`PASS ${name}`);
  } catch (error) {
    failures.push({ name, error: String(error?.stack ?? error) });
    console.error(`FAIL ${name}: ${error?.message ?? error}`);
  } finally {
    await context.close();
  }
}

function batchDetailRequests(requests, id) {
  return requests.filter(
    (request) => request.method === 'GET' && request.path === `/api/v1/inventory/batches/${id}`,
  );
}
function orderDetailRequests(requests, id) {
  return requests.filter(
    (request) => request.method === 'GET' && request.path === `/api/v1/internal-trade-orders/${id}`,
  );
}

async function openInventory(page) {
  await page.goto(`${base}/inventory`, { waitUntil: 'domcontentloaded' });
  await page.locator('tr.r-row[data-id]').first().waitFor({ timeout: 10000 });
}

async function openBatchFromInventory(page, batchId) {
  await page.locator(`tr.r-row[data-id="${batchId}"]`).click();
  await page.waitForURL(
    (url) =>
      url.pathname === '/inventory-flows' && url.searchParams.get('batchId') === batchId,
    { timeout: 8000 },
  );
  await page.locator('table tbody tr').filter({ hasText: '−3' }).first().waitFor({ timeout: 8000 });
}

async function assertNoRawUuid(page, ids) {
  const visible = await page.locator('body').innerText();
  for (const id of ids) {
    assert.ok(!visible.includes(id), `可见文本不应包含裸 UUID ${id}`);
  }
}

const traceLocator = (page) => page.locator('p.detail-meta').filter({ hasText: '拆批来源' });

try {
  // 1) 从库存数量页点击批次进入；真实 N 单可直达详情；200 条列表里的假编号不兜底。
  await runScenario(
    'happy-path-from-inventory-to-n-detail',
    {
      me: meWith(SCOPE_ALL, [RECEIVING, SOURCE]),
      inventoryBatches: [batch(B1, RECEIVING, 'PB-0001-20261110-0001')],
      batchDirectoryItems: [batch(A1, SOURCE, 'PB-0099-20261110-0099')],
      batchDetails: new Map([
        [B1, { body: batchDetail(B1, RECEIVING, 'PB-0001-20261110-0001', A1, O1) }],
        [A1, { body: batchDetail(A1, SOURCE, 'PB-0009-20261110-0009', null, null) }],
      ]),
      orderDetails: new Map([
        [O1, { body: order(O1, 'N-0001-20261210-0007', SOURCE, RECEIVING) }],
      ]),
      flows: new Map([[B1, flow(B1, RECEIVING)]]),
    },
    async ({ page, requests }) => {
      await openInventory(page);
      await openBatchFromInventory(page, B1);
      const trace = traceLocator(page);
      await trace.waitFor({ timeout: 10000 });
      assert.equal(
        compact(await trace.innerText()),
        '拆批来源：N-2612-0007·P-0009',
        '应只显示详情接口给出的真实编号，不用 200 条列表里的 P-0099',
      );
      const link = trace.locator('a.link');
      assert.equal(await link.getAttribute('href'), `/internal-trades?id=${O1}`);
      assert.ok(!(await page.locator('body').innerText()).includes('P-0099'));
      await assertNoRawUuid(page, [B1, A1, O1]);

      assert.equal(batchDetailRequests(requests, B1).length, 1, '当前批次详情只读一次');
      assert.equal(batchDetailRequests(requests, A1).length, 1, '原批详情读一次');
      assert.equal(orderDetailRequests(requests, O1).length, 1, 'N 单详情读一次');
      assert.ok(
        requests.some(
          (request) =>
            request.path === '/api/v1/inventory/batches' &&
            request.search.limit === '200' &&
            !('page' in request.search),
        ),
        '流水页应调用批次目录接口，但拆批编号不能依赖它兜底',
      );

      await link.click();
      await page.waitForURL(
        (url) => url.pathname === '/internal-trades' && url.searchParams.get('id') === O1,
        { timeout: 8000 },
      );
      const detail = page.locator('section.card.detail');
      await detail.waitFor({ timeout: 10000 });
      assert.ok(
        (await detail.innerText()).includes('N-0001-20261210-0007'),
        '应直接打开对应 N 单详情',
      );
    },
  );

  // 2) 未拆批（双 null）整行不渲染，主流水正常。
  await runScenario(
    'normal-unsplit-batch',
    {
      me: meWith(SCOPE_ALL, [RECEIVING, SOURCE]),
      inventoryBatches: [batch(B2, RECEIVING, 'PB-0002-20261110-0002')],
      batchDetails: new Map([
        [B2, { body: batchDetail(B2, RECEIVING, 'PB-0002-20261110-0002', null, null) }],
      ]),
      flows: new Map([[B2, flow(B2, RECEIVING)]]),
    },
    async ({ page, requests }) => {
      await openInventory(page);
      const detailResponse = page.waitForResponse(
        (response) => new URL(response.url()).pathname === `/api/v1/inventory/batches/${B2}`,
      );
      await openBatchFromInventory(page, B2);
      await detailResponse;
      await page.waitForTimeout(150);
      assert.equal(await traceLocator(page).count(), 0, '双 null 不应渲染拆批来源');
      assert.ok((await page.locator('body').innerText()).includes('−3'));
      assert.equal(orderDetailRequests(requests, O1).length, 0);
      assert.equal(batchDetailRequests(requests, A1).length, 0);
    },
  );

  // 3) 无 inventory_qty.read：不请求批次详情、不请求 N 单、不渲染拆批来源。
  await runScenario(
    'no-inventory-qty-read-no-fetch',
    {
      me: meWith(
        [
          { domain: 'inventory_flow', actions: ['read'] },
          { domain: 'internal_trade', actions: ['read'] },
        ],
        [RECEIVING, SOURCE],
      ),
      inventoryBatches: [batch(B1, RECEIVING, 'PB-0001-20261110-0001')],
      batchDetails: new Map([
        [B1, { body: batchDetail(B1, RECEIVING, 'PB-0001-20261110-0001', A1, O1) }],
        [A1, { body: batchDetail(A1, SOURCE, 'PB-0009-20261110-0009', null, null) }],
      ]),
      orderDetails: new Map([
        [O1, { body: order(O1, 'N-0001-20261210-0007', SOURCE, RECEIVING) }],
      ]),
      flows: new Map([[B1, flow(B1, RECEIVING)]]),
    },
    async ({ page, requests }) => {
      await openInventory(page);
      await openBatchFromInventory(page, B1);
      await page.waitForLoadState('networkidle');
      await page.waitForTimeout(150);
      assert.equal(await traceLocator(page).count(), 0);
      assert.equal(batchDetailRequests(requests, B1).length, 0, '无权时不得请求批次详情');
      assert.equal(batchDetailRequests(requests, A1).length, 0, '无权时不得请求原批详情');
      assert.equal(orderDetailRequests(requests, O1).length, 0, '无权时不得请求 N 单');
      assert.ok((await page.locator('body').innerText()).includes('−3'));
    },
  );

  // 4) 无 internal_trade.read：保留可读原批，不请求也不链接 N 单。
  await runScenario(
    'no-internal-trade-scope-source-only',
    {
      me: meWith(
        [
          { domain: 'inventory_qty', actions: ['read'] },
          { domain: 'inventory_flow', actions: ['read'] },
        ],
        [RECEIVING, SOURCE],
      ),
      inventoryBatches: [batch(B1, RECEIVING, 'PB-0001-20261110-0001')],
      batchDetails: new Map([
        [B1, { body: batchDetail(B1, RECEIVING, 'PB-0001-20261110-0001', A1, O1) }],
        [A1, { body: batchDetail(A1, SOURCE, 'PB-0009-20261110-0009', null, null) }],
      ]),
      orderDetails: new Map([
        [O1, { body: order(O1, 'N-0001-20261210-0007', SOURCE, RECEIVING) }],
      ]),
      flows: new Map([[B1, flow(B1, RECEIVING)]]),
    },
    async ({ page, requests }) => {
      await openInventory(page);
      await openBatchFromInventory(page, B1);
      const trace = traceLocator(page);
      await trace.waitFor({ timeout: 10000 });
      assert.equal(compact(await trace.innerText()), '拆批来源：P-0009');
      assert.equal(await trace.locator('a').count(), 0, '无 internal_trade.read 不得提供 N 单链接');
      assert.equal(orderDetailRequests(requests, O1).length, 0, '无权限时不得请求 N 单');
      assert.equal(batchDetailRequests(requests, A1).length, 1, '原批详情按 inventory_qty.read 可读');
      await assertNoRawUuid(page, [B1, A1, O1]);
    },
  );

  // 5) 原批跨公司且不在授权公司内：不借别家权限请求原批，只如实显示可读 N 单。
  await runScenario(
    'cross-company-source-not-authorized',
    {
      me: meWith(SCOPE_ALL, [RECEIVING]),
      inventoryBatches: [batch(B1, RECEIVING, 'PB-0001-20261110-0001')],
      batchDetails: new Map([
        [B1, { body: batchDetail(B1, RECEIVING, 'PB-0001-20261110-0001', A1, O1) }],
        [A1, { body: batchDetail(A1, SOURCE, 'PB-0009-20261110-0009', null, null) }],
      ]),
      orderDetails: new Map([
        [O1, { body: order(O1, 'N-0001-20261210-0007', SOURCE, RECEIVING) }],
      ]),
      flows: new Map([[B1, flow(B1, RECEIVING)]]),
    },
    async ({ page, requests }) => {
      await openInventory(page);
      await openBatchFromInventory(page, B1);
      const trace = traceLocator(page);
      await trace.waitFor({ timeout: 10000 });
      assert.equal(compact(await trace.innerText()), '拆批来源：N-2612-0007');
      assert.equal(
        await trace.locator('a.link').getAttribute('href'),
        `/internal-trades?id=${O1}`,
      );
      assert.ok(!(await trace.innerText()).includes('P-0009'));
      assert.equal(
        batchDetailRequests(requests, A1).length,
        0,
        '原批不在授权公司内时不得请求原批详情（不能借别家权限）',
      );
      assert.equal(orderDetailRequests(requests, O1).length, 1);
      await assertNoRawUuid(page, [B1, A1, O1]);
    },
  );

  // 6) 读取失败：N 单 403 保留原批；原批 500 保留 N 单；批次详情 500 整行隐藏；主流水不受影响。
  await runScenario(
    'read-failures-keep-readable-part',
    {
      me: meWith(SCOPE_ALL, [RECEIVING, SOURCE]),
      inventoryBatches: [
        batch(B3, RECEIVING, 'PB-0003-20261110-0003'),
        batch(B4, RECEIVING, 'PB-0004-20261110-0004'),
        batch(B7, RECEIVING, 'PB-0007-20261110-0007'),
      ],
      batchDirectoryItems: [batch(A4, SOURCE, 'PB-0099-20261110-0099')],
      batchDetails: new Map([
        [B3, { body: batchDetail(B3, RECEIVING, 'PB-0003-20261110-0003', A1, O3) }],
        [A1, { body: batchDetail(A1, SOURCE, 'PB-0009-20261110-0009', null, null) }],
        [B4, { body: batchDetail(B4, RECEIVING, 'PB-0004-20261110-0004', A4, O4) }],
        [A4, { status: 500, body: errorBody('INTERNAL_ERROR', '原批读取失败') }],
        [B7, { status: 500, body: errorBody('INTERNAL_ERROR', '批次读取失败') }],
      ]),
      orderDetails: new Map([
        [O3, { status: 403, body: errorBody('FORBIDDEN', '无权查看 N 单') }],
        [O4, { body: order(O4, 'N-0004-20261210-0014', SOURCE, RECEIVING) }],
      ]),
      flows: new Map([
        [B3, flow(B3, RECEIVING)],
        [B4, flow(B4, RECEIVING)],
        [B7, flow(B7, RECEIVING)],
      ]),
    },
    async ({ page, requests }) => {
      await openInventory(page);
      await openBatchFromInventory(page, B3);
      let trace = traceLocator(page);
      await trace.waitFor({ timeout: 10000 });
      assert.equal(compact(await trace.innerText()), '拆批来源：P-0009');
      assert.equal(await trace.locator('a').count(), 0);
      assert.ok((await page.locator('body').innerText()).includes('−3'));

      await page.locator('nav.nav .sub a[href="/inventory"]').click();
      await page.waitForURL((url) => url.pathname === '/inventory', { timeout: 8000 });
      await page.locator(`tr.r-row[data-id="${B4}"]`).waitFor({ timeout: 8000 });
      await openBatchFromInventory(page, B4);
      trace = traceLocator(page);
      await trace.waitFor({ timeout: 10000 });
      assert.equal(compact(await trace.innerText()), '拆批来源：N-2612-0014');
      assert.equal(
        await trace.locator('a.link').getAttribute('href'),
        `/internal-trades?id=${O4}`,
      );
      assert.ok(!(await trace.innerText()).includes('P-0012'));
      assert.ok(!(await page.locator('body').innerText()).includes('P-0099'));
      assert.ok((await page.locator('body').innerText()).includes('−3'));

      await page.locator('nav.nav .sub a[href="/inventory"]').click();
      await page.waitForURL((url) => url.pathname === '/inventory', { timeout: 8000 });
      await page.locator(`tr.r-row[data-id="${B7}"]`).waitFor({ timeout: 8000 });
      const failResponse = page.waitForResponse(
        (response) =>
          new URL(response.url()).pathname === `/api/v1/inventory/batches/${B7}` &&
          response.status() === 500,
      );
      await openBatchFromInventory(page, B7);
      await failResponse;
      await page.waitForTimeout(150);
      assert.equal(await traceLocator(page).count(), 0, '批次详情读失败时整行隐藏');
      assert.ok((await page.locator('body').innerText()).includes('−3'));
      await assertNoRawUuid(page, [B3, B4, B7, A1, A4, O3, O4]);
    },
  );

  // 7) 快速切批：B5 详情延迟返回，切到 B6 后旧响应不得串入 B6 的拆批来源。
  let releaseB5;
  const b5Gate = {
    promise: new Promise((resolve) => {
      releaseB5 = resolve;
    }),
  };
  await runScenario(
    'rapid-batch-switch-stale-response',
    {
      me: meWith(SCOPE_ALL, [RECEIVING, SOURCE]),
      inventoryBatches: [
        batch(B5, RECEIVING, 'PB-0005-20261110-0005'),
        batch(B6, RECEIVING, 'PB-0006-20261110-0006'),
      ],
      batchDetails: new Map([
        [
          B5,
          {
            body: batchDetail(B5, RECEIVING, 'PB-0005-20261110-0005', A5, O5),
            gate: b5Gate,
          },
        ],
        [A5, { body: batchDetail(A5, SOURCE, 'PB-0055-20261110-0055', null, null) }],
        [B6, { body: batchDetail(B6, RECEIVING, 'PB-0006-20261110-0006', A6, O6) }],
        [A6, { body: batchDetail(A6, SOURCE, 'PB-0066-20261110-0066', null, null) }],
      ]),
      orderDetails: new Map([
        [O5, { body: order(O5, 'N-0005-20261210-0005', SOURCE, RECEIVING) }],
        [O6, { body: order(O6, 'N-0006-20261210-0006', SOURCE, RECEIVING) }],
      ]),
      flows: new Map([
        [B5, flow(B5, RECEIVING)],
        [B6, flow(B6, RECEIVING)],
      ]),
    },
    async ({ page, requests }) => {
      let released = false;
      const release = () => {
        if (!released) {
          released = true;
          releaseB5();
        }
      };
      try {
        await openInventory(page);
        await openBatchFromInventory(page, B5);
        await waitUntil(() => batchDetailRequests(requests, B5).length === 1, 6000);

        await page.locator('nav.nav .sub a[href="/inventory"]').click();
        await page.waitForURL((url) => url.pathname === '/inventory', { timeout: 8000 });
        await page.locator(`tr.r-row[data-id="${B6}"]`).waitFor({ timeout: 8000 });
        await openBatchFromInventory(page, B6);

        const trace = traceLocator(page);
        await trace.waitFor({ timeout: 10000 });
        assert.equal(compact(await trace.innerText()), '拆批来源：N-2612-0006·P-0066');
        assert.equal(batchDetailRequests(requests, B6).length, 1);
        assert.ok(!(await page.locator('body').innerText()).includes('N-2612-0005'));
        assert.ok(!(await page.locator('body').innerText()).includes('P-0055'));

        release();
        await page.waitForTimeout(500);
        assert.equal(
          new URL(page.url()).searchParams.get('batchId'),
          B6,
          '迟到响应不应改变当前批次',
        );
        assert.equal(compact(await trace.innerText()), '拆批来源：N-2612-0006·P-0066');
        assert.ok(
          !(await page.locator('body').innerText()).includes('N-2612-0005'),
          '迟到 B5 响应不应把 N 单号串入 B6',
        );
        assert.ok(
          !(await page.locator('body').innerText()).includes('P-0055'),
          '迟到 B5 响应不应把原批号串入 B6',
        );
        await assertNoRawUuid(page, [B5, B6, A5, A6, O5, O6]);
      } finally {
        release();
      }
    },
  );
} finally {
  await browser.close();
  server.close();
}

if (failures.length > 0) {
  console.error(JSON.stringify({ failures }, null, 2));
  console.error(`INVENTORY_SPLIT_TRACE_E2E_FAILED failures=${failures.length}`);
  process.exitCode = 1;
} else {
  console.log('INVENTORY_SPLIT_TRACE_E2E_PASS');
}
