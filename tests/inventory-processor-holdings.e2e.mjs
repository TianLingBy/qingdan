// #645 库存数量页加工厂持仓明细真实浏览器验收
// （静态 apps/web/dist + 路由拦截合成数据，不连后端/真实库/服务器）。
// 覆盖：同批次多个加工厂持仓按名称与数量展示；兼容只有旧 heldByProcessorId、无明细/数量的历史批次，
// 不假造数量；无持仓批次不显示该行；不泄露裸加工厂 UUID；只读页面不携带 If-Match。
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
const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript',
  '.css': 'text/css',
  '.svg': 'image/svg+xml',
};

const TENANT_ID = '00000000-0000-4000-8000-000000000010';
const COMPANY_ID = '00000000-0000-4000-8000-000000000101';
const EMPLOYEE_ID = '00000000-0000-4000-8000-000000000011';
const PRODUCT_ID = '00000000-0000-4000-8000-000000000103';
const BATCH_HOLDINGS_ID = '00000000-0000-4000-8000-000000000201';
const BATCH_LEGACY_ID = '00000000-0000-4000-8000-000000000202';
const BATCH_PLAIN_ID = '00000000-0000-4000-8000-000000000203';
const PROCESSOR_A_ID = '00000000-0000-4000-8000-000000000301';
const PROCESSOR_B_ID = '00000000-0000-4000-8000-000000000302';
const LEGACY_PROCESSOR_ID = '00000000-0000-4000-8000-000000000303';

const SCOPE = DOMAIN_KEYS.map((domain) => ({
  domain,
  actions: [...ACTION_KEYS],
}));
const ME = {
  employeeId: EMPLOYEE_ID,
  tenantId: TENANT_ID,
  displayName: '合成仓管',
  companyIds: [COMPANY_ID],
  isOwner: true,
  scope: SCOPE,
  entries: [],
};
const PRODUCT = {
  id: PRODUCT_ID,
  tenantId: TENANT_ID,
  companyId: COMPANY_ID,
  productNo: 'P-0103',
  name: '合成坚果礼盒',
  aliases: [],
  unit: '件',
};

function batch(id, batchNo, overrides = {}) {
  return {
    id,
    tenantId: TENANT_ID,
    companyId: COMPANY_ID,
    productId: PRODUCT_ID,
    batchNo,
    lockedUnitCost: '18.75',
    inboundQty: '300',
    referencedQty: '0',
    remainingQty: '300',
    inTransitQty: '200',
    pendingExecutionQty: '0',
    availableQty: '100',
    custodianId: EMPLOYEE_ID,
    version: 1,
    createdAt: '2026-12-24T10:00:00.000Z',
    updatedAt: '2026-12-24T10:00:00.000Z',
    ...overrides,
  };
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
  browserPath
    ? { executablePath: browserPath, headless: true }
    : { channel: 'msedge', headless: true },
);

const failures = [];
async function runScenario(name, batches, body) {
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const requests = [];
  const pageErrors = [];
  await context.route('**/api/**', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const path = decodeURIComponent(url.pathname);
    const method = request.method();
    requests.push({
      method,
      path,
      ifMatch: request.headers()['if-match'],
      search: Object.fromEntries(url.searchParams),
    });
    const json = (status, payload) =>
      route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(payload) });
    if (method === 'GET' && path === '/api/v1/auth/me') return json(200, ME);
    if (method === 'GET' && path === '/api/v1/todos') return json(200, { items: [] });
    if (method === 'GET' && path === '/api/v1/companies') {
      return json(200, { items: [], nextCursor: null });
    }
    if (method === 'GET' && path === '/api/v1/products') {
      return json(200, { items: [PRODUCT], nextCursor: null });
    }
    if (method === 'GET' && path === '/api/v1/employees') {
      return json(200, { items: [], nextCursor: null });
    }
    if (method === 'GET' && path === '/api/v1/inventory/alerts') {
      return json(200, { items: [] });
    }
    if (method === 'GET' && path === '/api/v1/inventory/stocktakes') {
      return json(200, { items: [], nextCursor: null });
    }
    if (method === 'GET' && path === '/api/v1/inventory/batches') {
      if (url.searchParams.has('page')) {
        return json(200, {
          items: batches,
          total: batches.length,
          page: 1,
          pageSize: 10,
          nextCursor: null,
        });
      }
      return json(200, { items: [], total: 0, page: null, pageSize: null, nextCursor: null });
    }
    if (method === 'GET') return json(200, { items: [], nextCursor: null });
    return json(200, { ok: true });
  });
  const page = await context.newPage();
  page.on('pageerror', (error) => pageErrors.push(String(error)));
  try {
    await page.goto(`${base}/inventory`, { waitUntil: 'domcontentloaded' });
    await page.locator('tr.r-row[data-id]').first().waitFor({ timeout: 10000 });
    await body({ page, requests });
    assert.deepEqual(pageErrors, [], `${name}: uncaught page errors`);
    for (const request of requests) {
      assert.equal(request.ifMatch, undefined, `${name}: GET ${request.path} 不应携带 If-Match`);
    }
    console.log(`PASS ${name}`);
  } catch (error) {
    failures.push({ name, error: String(error?.stack ?? error) });
    console.error(`FAIL ${name}: ${error?.message ?? error}`);
  } finally {
    await context.close();
  }
}

try {
  await runScenario(
    'multiple-processor-holdings',
    [
      batch(BATCH_HOLDINGS_ID, 'PB-0001-20261224-0001', {
        processorHoldings: [
          { processorId: PROCESSOR_A_ID, processorName: '甲加工厂', qty: '100' },
          { processorId: PROCESSOR_B_ID, processorName: '乙加工厂', qty: '100' },
        ],
      }),
    ],
    async ({ page }) => {
      const row = page.locator(`tr.r-row[data-id="${BATCH_HOLDINGS_ID}"]`);
      await row.getByText('加工厂持仓：甲加工厂 100 / 乙加工厂 100', { exact: true }).waitFor({
        timeout: 10000,
      });
      const visible = await page.locator('body').innerText();
      assert.ok(!visible.includes(PROCESSOR_A_ID), '不应显示加工厂裸 UUID');
      assert.ok(!visible.includes(PROCESSOR_B_ID), '不应显示加工厂裸 UUID');
    },
  );

  await runScenario(
    'legacy-holder-without-detail-or-fabricated-qty',
    [
      batch(BATCH_LEGACY_ID, 'PB-0001-20261224-0002', {
        heldByProcessorId: LEGACY_PROCESSOR_ID,
      }),
    ],
    async ({ page }) => {
      const row = page.locator(`tr.r-row[data-id="${BATCH_LEGACY_ID}"]`);
      await row.getByText('加工厂持仓：历史持有（无明细）', { exact: true }).waitFor({
        timeout: 10000,
      });
      const smalls = await row.locator('small').allInnerTexts();
      const holdingLines = smalls.filter((text) => text.startsWith('加工厂持仓：'));
      assert.equal(holdingLines.length, 1);
      assert.equal(holdingLines[0], '加工厂持仓：历史持有（无明细）');
      assert.ok(!holdingLines[0].includes(LEGACY_PROCESSOR_ID), '历史持有不得显示加工厂裸 UUID');
      assert.ok(!holdingLines[0].includes(' / '), '历史无明细不得假造多厂或数量');
      assert.ok(!/\d/.test(holdingLines[0]), '历史无数量不得假造数量');
    },
  );

  await runScenario(
    'no-holdings-no-line',
    [batch(BATCH_PLAIN_ID, 'PB-0001-20261224-0003')],
    async ({ page }) => {
      const row = page.locator(`tr.r-row[data-id="${BATCH_PLAIN_ID}"]`);
      await row.waitFor({ timeout: 10000 });
      const smalls = await row.locator('small').allInnerTexts();
      assert.ok(
        smalls.every((text) => !text.startsWith('加工厂持仓：')),
        '无持仓明细也不应显示加工厂持仓行',
      );
    },
  );

  if (failures.length > 0) {
    console.error(JSON.stringify({ ok: false, failures }, null, 2));
    process.exitCode = 1;
  } else {
    console.log(
      JSON.stringify({
        ok: true,
        checks: [
          'multiple-processor-holdings-with-names-and-qty',
          'legacy-holder-compatible-without-fabricated-qty',
          'no-holdings-no-line',
          'no-raw-processor-uuid-in-detail-mode',
          'readonly-no-if-match',
        ],
      }),
    );
    console.log('INVENTORY_PROCESSOR_HOLDINGS_E2E_PASS');
  }
} finally {
  await browser.close();
  await new Promise((resolve) => server.close(resolve));
}
