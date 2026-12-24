// ⑩ 候选不截断 200 的真实浏览器验收：R/S/I 的原单、商品、批次候选都走服务端游标分页，
// 实测可翻到第 201 条、可选中、搜索无结果有明确提示，且请求始终带公司/状态/商品/limit 限制。
// 静态 dist + 路由拦截合成数据，不连后端/真实库/服务器。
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
const ME = {
  employeeId: '00000000-0000-4000-8000-000000000011',
  tenantId: '00000000-0000-4000-8000-000000000010',
  displayName: '候选验收账号',
  companyIds: [COMPANY_ID],
  isOwner: false,
  entries: [],
  scope: DOMAIN_KEYS.map((domain) => ({ domain, actions: [...ACTION_KEYS] })),
};

const TOTAL = 201;
const PAGE = 50;
const requests = { sales: [], purchase: [], products: [], batches: [] };

function pageData(kind, prefix, url) {
  const keyword = url.searchParams.get('keyword') ?? '';
  if (keyword) return { items: [], nextCursor: null };
  const limit = Number(url.searchParams.get('limit') ?? PAGE);
  const cursor = url.searchParams.get('cursor');
  const offset = cursor ? Number(cursor.split('-').pop()) : 0;
  const count = Math.max(0, Math.min(limit, TOTAL - offset));
  const items = Array.from({ length: count }, (_, i) => {
    const n = offset + i + 1;
    const id = `${prefix}-${n}`;
    if (kind === 'sales') {
      return { id, orderNo: `SO-CAND-${String(n).padStart(3, '0')}`, customerName: `合成客户${n}`, status: '已完成' };
    }
    if (kind === 'purchase') {
      return { id, orderNo: `PO-CAND-${String(n).padStart(3, '0')}`, supplierName: `合成供应商${n}`, status: '已完成' };
    }
    if (kind === 'product') {
      return { id, name: `合成商品${String(n).padStart(3, '0')}` };
    }
    return {
      id,
      batchNo: `BATCH-CAND-${String(n).padStart(3, '0')}`,
      availableQty: String(n),
      productId: url.searchParams.get('productId') || 'product-x',
    };
  });
  const nextCursor = offset + count < TOTAL ? `${prefix}-${offset + count}` : null;
  return { items, nextCursor };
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
const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
const failures = [];
function check(name, condition, detail = '') {
  if (!condition) failures.push({ name, detail });
}

await context.route('**/api/**', async (route) => {
  const request = route.request();
  const url = new URL(request.url());
  const method = request.method();
  const json = (status, payload, headers = {}) =>
    route.fulfill({ status, contentType: 'application/json', headers, body: JSON.stringify(payload) });
  if (url.pathname === '/api/v1/auth/me') return json(200, ME);
  if (method === 'GET' && url.pathname === '/api/v1/sales-orders') {
    requests.sales.push(Object.fromEntries(url.searchParams));
    return json(200, pageData('sales', 'so', url));
  }
  if (method === 'GET' && url.pathname === '/api/v1/purchase-orders') {
    requests.purchase.push(Object.fromEntries(url.searchParams));
    return json(200, pageData('purchase', 'po', url));
  }
  if (method === 'GET' && url.pathname === '/api/v1/products') {
    requests.products.push(Object.fromEntries(url.searchParams));
    return json(200, pageData('product', 'pr', url));
  }
  if (method === 'GET' && url.pathname === '/api/v1/inventory/batches') {
    requests.batches.push(Object.fromEntries(url.searchParams));
    return json(200, pageData('batch', 'ba', url));
  }
  if (method === 'GET') return json(200, { items: [], nextCursor: null });
  return json(200, { ok: true });
});

const page = await context.newPage();
const candidateBox = (label) =>
  page.locator('.candidate-tools').filter({ has: page.getByLabel(label) });

async function nextPage(label, targetPage) {
  const box = candidateBox(label);
  await box.getByRole('button', { name: '下一页' }).click();
  await box.getByText(`第 ${targetPage} 页`).waitFor({ timeout: 8000 });
}

async function walkTo201(label, value) {
  const box = candidateBox(label);
  await box.getByText('第 1 页').waitFor({ timeout: 8000 });
  for (let target = 2; target <= 5; target += 1) {
    const option = page.locator(`option[value="${value}"]`);
    if (target < 5) {
      check(`201-not-before-page5:${label}:${target - 1}`, (await option.count()) === 0);
    }
    await nextPage(label, target);
  }
  const option = page.locator(`option[value="${value}"]`);
  await option.waitFor({ state: 'attached', timeout: 8000 });
  return page.locator(`option[value="${value}"]`).locator('xpath=ancestor::select');
}

async function assertNoResult(label, text, endpoint, keyword, name) {
  const box = candidateBox(label);
  await box.getByRole('textbox').fill(keyword);
  await page.getByText(text).first().waitFor({ timeout: 8000 });
  const last = requests[endpoint][requests[endpoint].length - 1];
  check(name, last?.keyword === keyword && !last?.cursor && last?.limit === String(PAGE), JSON.stringify(last));
}

try {
  await page.goto(`${base}/reversals`, { waitUntil: 'networkidle' });
  await page.getByRole('heading', { name: '冲正单据' }).waitFor({ timeout: 10000 });

  // ---------- R 客户退货 ----------
  await page.getByRole('button', { name: '登记客户退货' }).click();
  await page.getByRole('heading', { name: '登记客户退货' }).waitFor({ timeout: 8000 });
  const orderSelect = await walkTo201('搜索候选原销售单', 'so-201');
  await orderSelect.selectOption('so-201');
  check('R-order-201-selected', (await orderSelect.inputValue()) === 'so-201');
  check('R-order-201-label', (await orderSelect.locator('option[value="so-201"]').textContent())?.includes('SO-CAND-201') === true);
  check(
    'R-order-restrictions-and-cursors',
    requests.sales.some((r) => r.cursor === 'so-200') &&
      requests.sales.some((r) => r.cursor === 'so-50') &&
      requests.sales.every((r) => r.companyId === COMPANY_ID && r.status === '已完成' && r.limit === String(PAGE)) &&
      requests.sales.filter((r) => !r.cursor).length >= 1,
    JSON.stringify(requests.sales),
  );
  await assertNoResult('搜索候选原销售单', '无结果：没有匹配的已完成销售单', 'sales', '不存在的单号', 'R-order-no-result');
  check('R-order-selected-survives-no-result', (await orderSelect.inputValue()) === 'so-201');

  // 商品候选（清掉搜索条件后翻到第 201 条）
  await page.getByLabel('搜索候选原销售单').fill('');
  const productSelect = await walkTo201('搜索候选商品', 'pr-201');
  await productSelect.selectOption('pr-201');
  check('R-product-201-selected', (await productSelect.inputValue()) === 'pr-201');
  check('R-product-201-label', (await productSelect.locator('option[value="pr-201"]').textContent())?.includes('合成商品201') === true);
  check(
    'R-product-cursors-company',
    requests.products.some((r) => r.cursor === 'pr-200') &&
      requests.products.every((r) => r.companyId === COMPANY_ID && r.limit === String(PAGE)),
    JSON.stringify(requests.products.slice(-5)),
  );
  await assertNoResult('搜索候选商品', '无结果：没有匹配的商品', 'products', '不存在的商品', 'R-product-no-result');
  await page.getByLabel('搜索候选商品').fill('');

  // 批次候选：随所选商品按公司+商品分页，第 201 条可选
  await page.getByLabel('搜索候选批次').waitFor({ timeout: 8000 });
  for (let target = 2; target <= 5; target += 1) {
    await nextPage('搜索候选批次', target);
  }
  const batchChip = page.getByRole('button', { name: /BATCH-CAND-201/ });
  await batchChip.waitFor({ timeout: 8000 });
  await batchChip.click();
  check('R-batch-201-selected', (await batchChip.getAttribute('class'))?.includes('on') === true);
  check(
    'R-batch-cursors-product-company',
    requests.batches.some((r) => r.productId === 'pr-201' && r.cursor === 'ba-200') &&
      requests.batches.some((r) => r.productId === 'pr-201') &&
      requests.batches.every((r) => r.companyId === COMPANY_ID && r.limit === String(PAGE)),
    JSON.stringify(requests.batches.filter((r) => r.productId === 'pr-201').slice(-5)),
  );
  await assertNoResult('搜索候选批次', '无结果：没有匹配的批次', 'batches', '不存在的批次', 'R-batch-no-result');
  check('R-batch-selected-survives-no-result', (await page.getByRole('button', { name: /BATCH-CAND-201/ }).getAttribute('class'))?.includes('on') === true);

  // ---------- S 供应商退货 ----------
  await page.getByRole('tab', { name: 'S 供应商退货' }).click();
  await page.getByRole('button', { name: '登记供应商退货' }).click();
  await page.getByRole('heading', { name: '登记供应商退货' }).waitFor({ timeout: 8000 });
  const purchaseSelect = await walkTo201('搜索候选原采购单', 'po-201');
  await purchaseSelect.selectOption('po-201');
  check('S-order-201-selected', (await purchaseSelect.inputValue()) === 'po-201');
  check(
    'S-order-restrictions-and-cursors',
    requests.purchase.some((r) => r.cursor === 'po-200') &&
      requests.purchase.every((r) => r.companyId === COMPANY_ID && r.status === '已完成' && r.limit === String(PAGE)),
    JSON.stringify(requests.purchase.slice(-5)),
  );
  await assertNoResult('搜索候选原采购单', '无结果：没有匹配的已完成采购单', 'purchase', '不存在的采购单', 'S-order-no-result');
  await page.getByLabel('搜索候选原采购单').fill('');

  const supplierProductSelect = await walkTo201('搜索候选商品', 'pr-201');
  await supplierProductSelect.selectOption('pr-201');
  check('S-product-201-selected', (await supplierProductSelect.inputValue()) === 'pr-201');
  await assertNoResult('搜索候选商品', '无结果：没有匹配的商品', 'products', '不存在的商品', 'S-product-no-result');
  await page.getByLabel('搜索候选商品').fill('');

  await page.getByLabel('搜索候选批次').waitFor({ timeout: 8000 });
  for (let target = 2; target <= 5; target += 1) {
    await nextPage('搜索候选批次', target);
  }
  const supplierBatchChip = page.getByRole('button', { name: /BATCH-CAND-201/ });
  await supplierBatchChip.waitFor({ timeout: 8000 });
  await supplierBatchChip.click();
  check('S-batch-201-selected', (await supplierBatchChip.getAttribute('class'))?.includes('on') === true);
  check(
    'S-batch-cursors-product-company',
    requests.batches.some((r) => r.productId === 'pr-201' && r.cursor === 'ba-200') &&
      requests.batches.every((r) => r.companyId === COMPANY_ID && r.limit === String(PAGE)),
    JSON.stringify(requests.batches.filter((r) => r.productId === 'pr-201').slice(-5)),
  );
  await assertNoResult('搜索候选批次', '无结果：没有匹配的批次', 'batches', '不存在的批次', 'S-batch-no-result');

  // ---------- I 盘点盈亏 ----------
  await page.getByRole('tab', { name: 'I 盘点盈亏' }).click();
  await page.getByRole('button', { name: '发起盘点单' }).click();
  await page.getByRole('heading', { name: '发起盘点单' }).waitFor({ timeout: 8000 });
  const stocktakeProductSelect = await walkTo201('搜索候选商品', 'pr-201');
  await stocktakeProductSelect.selectOption('pr-201');
  check('I-product-201-selected', (await stocktakeProductSelect.inputValue()) === 'pr-201');
  await assertNoResult('搜索候选商品', '无结果：没有匹配的商品', 'products', '不存在的商品', 'I-product-no-result');
  await page.getByLabel('搜索候选商品').fill('');

  await page.getByLabel('搜索候选批次').waitFor({ timeout: 8000 });
  const batchSelect = page.locator('select').filter({ has: page.locator('option[value="ba-201"]') });
  for (let target = 2; target <= 5; target += 1) {
    const box = candidateBox('搜索候选批次');
    await box.getByRole('button', { name: '下一页' }).click();
    await box.getByText(`第 ${target} 页`).waitFor({ timeout: 8000 });
  }
  await page.locator('option[value="ba-201"]').waitFor({ state: 'attached', timeout: 8000 });
  const resolvedBatchSelect = batchSelect.first();
  await resolvedBatchSelect.selectOption('ba-201');
  check('I-batch-201-selected', (await resolvedBatchSelect.inputValue()) === 'ba-201');
  check('I-batch-201-label', (await resolvedBatchSelect.locator('option[value="ba-201"]').textContent())?.includes('BATCH-CAND-201') === true);
  check(
    'I-batch-cursors-product-company',
    requests.batches.some((r) => r.cursor === 'ba-200' && r.productId === 'pr-201') &&
      requests.batches.every((r) => r.companyId === COMPANY_ID && r.limit === String(PAGE)),
    JSON.stringify(requests.batches.filter((r) => r.productId === 'pr-201').slice(-5)),
  );
  await assertNoResult('搜索候选批次', '无结果：没有匹配的批次', 'batches', '不存在的批次', 'I-batch-no-result');

  assert.equal(failures.length, 0, JSON.stringify(failures, null, 2));
  console.log(JSON.stringify({ ok: true, checks: '201st+no-result across R/S/I orders/products/batches', requests: {
    salesPages: requests.sales.length,
    purchasePages: requests.purchase.length,
    productPages: requests.products.length,
    batchPages: requests.batches.length,
  } }));
} catch (error) {
  failures.push({ name: 'exception', detail: error instanceof Error ? error.stack ?? error.message : String(error) });
  console.error(JSON.stringify({ ok: false, failures }, null, 2));
  process.exitCode = 1;
} finally {
  await context.close().catch(() => undefined);
  await browser.close().catch(() => undefined);
  await new Promise((resolve) => server.close(resolve));
}
