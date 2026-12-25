// 采购 / 加工手工费用金额真实浏览器回归（静态 dist + 路由拦截合成数据）。
// 覆盖：逐字符 1 → 1. → 1.5、删除清空自动算、粘贴非法字符不抛错且保留原输入、
// 提交被拦截且不发请求、恢复合法值 / 留空自动算可成功保存、采购表头不再写「可负」。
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
const COMPANY_ID = '01900000-0000-7000-8000-000000000001';
const PRODUCT_ID = '01900000-0000-7000-8000-000000000101';
const SUPPLIER_ID = '01900000-0000-7000-8000-000000000201';
const PROCESSOR_ID = '01900000-0000-7000-8000-000000000301';
const BATCH_ID = '01900000-0000-7000-8000-000000000401';
const PRODUCT = {
  id: PRODUCT_ID,
  tenantId: 't1',
  companyId: COMPANY_ID,
  productNo: 'P-1001',
  name: '不锈钢合页 4寸',
  aliases: [],
  specification: '50/箱',
  unit: '箱',
  defaultSalePrice: '15.5',
  version: 1,
  createdAt: '2026-11-08T00:00:00.000Z',
  updatedAt: '2026-11-08T00:00:00.000Z',
};
const SUPPLIER = {
  id: SUPPLIER_ID,
  tenantId: 't1',
  companyId: COMPANY_ID,
  supplierNo: 'GYS-001',
  name: '宁波塑料厂',
  contactName: '王经理',
  version: 1,
  createdAt: '2026-11-08T00:00:00.000Z',
  updatedAt: '2026-11-08T00:00:00.000Z',
};
const PROCESSOR = {
  id: PROCESSOR_ID,
  tenantId: 't1',
  companyId: COMPANY_ID,
  processorNo: 'JG-001',
  name: '宁波精工加工厂',
  contactName: '陈厂长',
  version: 1,
  createdAt: '2026-11-08T00:00:00.000Z',
  updatedAt: '2026-11-08T00:00:00.000Z',
};
const BATCH = {
  id: BATCH_ID,
  tenantId: 't1',
  companyId: COMPANY_ID,
  productId: PRODUCT_ID,
  productName: PRODUCT.name,
  batchNo: 'BATCH-001',
  lockedUnitCost: '8.6',
  inboundQty: '500',
  referencedQty: '0',
  availableQty: '500',
  inTransitQty: '0',
  pendingExecutionQty: '0',
  custodianId: 'e1',
  createdAt: '2026-11-08T00:00:00.000Z',
  splitFromBatchId: null,
  splitOrderId: null,
  heldByProcessorId: null,
};
const ME = {
  employeeId: 'e1',
  tenantId: 't1',
  displayName: '张明',
  companyIds: [COMPANY_ID],
  isOwner: false,
  scope: [
    { domain: 'purchase', actions: ['read', 'create', 'update', 'view_price'] },
    { domain: 'processing', actions: ['read', 'create', 'update', 'view_price'] },
    { domain: 'product', actions: ['read'] },
    { domain: 'supplier', actions: ['read'] },
    { domain: 'processor', actions: ['read'] },
    { domain: 'inventory_qty', actions: ['read'] },
  ],
  entries: [],
};
const PURCHASE_DETAIL = {
  id: 'p1',
  tenantId: 't1',
  companyId: COMPANY_ID,
  orderNo: 'A-BJ01-20261108-0001',
  supplierId: SUPPLIER_ID,
  supplierName: SUPPLIER.name,
  status: '进行中',
  handlerId: 'e1',
  lines: [{ lineNo: 1, productId: PRODUCT_ID, qty: '10', unitPrice: '8.6', amount: '86' }],
  fees: [{ feeName: '运费', qty: '1', unitPrice: '100', amount: '100', remark: null }],
  goodsAmount: '86',
  feeAmount: '100',
  totalAmount: '186',
  version: 1,
  createdAt: '2026-11-08T02:00:00.000Z',
  updatedAt: '2026-11-08T03:00:00.000Z',
  cancelable: { allowed: true, reason: null },
};
const PROCESSING_DETAIL = {
  id: 'b1',
  tenantId: 't1',
  companyId: COMPANY_ID,
  orderNo: 'B-0001-20261108-0001',
  processorId: PROCESSOR_ID,
  processorName: PROCESSOR.name,
  outputProductId: PRODUCT_ID,
  status: '进行中',
  handlerId: 'e1',
  materialBatchIds: [{ batchId: BATCH_ID, qty: '10' }],
  auxMaterials: null,
  fees: [{ feeName: '加工费', qty: '1', unitPrice: '100', amount: '100', remark: null }],
  inputQty: '10',
  lossQty: null,
  sellableQty: null,
  attributionDoc: null,
  version: 1,
  createdAt: '2026-11-08T02:00:00.000Z',
  updatedAt: '2026-11-08T03:00:00.000Z',
  cancelable: { allowed: true, reason: null },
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
  ['C:/Program Files/Google/Chrome/Application/chrome.exe', 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', '/usr/bin/chromium', '/usr/bin/google-chrome'].find((p) => existsSync(p));
const browser = await chromium.launch(browserPath ? { executablePath: browserPath, headless: true } : { channel: 'msedge', headless: true });
const failures = [];
const check = (name, condition, detail = '') => {
  if (!condition) failures.push({ name, detail });
};

async function newPage() {
  const context = await browser.newContext({ viewport: { width: 1360, height: 960 } });
  const pageErrors = [];
  const purchaseCalls = [];
  const processingCalls = [];
  const requests = [];
  await context.route('**/api/**', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const method = request.method();
    const json = (status, payload) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(payload) });
    requests.push({ method, path: url.pathname });
    if (url.pathname === '/api/v1/auth/me') return json(200, ME);
    if (url.pathname === '/api/v1/todos') return json(200, { items: [] });
    if (url.pathname === '/api/v1/companies') return json(200, { items: [{ id: COMPANY_ID, name: '合成公司', code: '0001' }], nextCursor: null });
    if (url.pathname === '/api/v1/products') return json(200, { items: [PRODUCT], nextCursor: null });
    if (url.pathname === '/api/v1/suppliers') return json(200, { items: [SUPPLIER], nextCursor: null });
    if (url.pathname === '/api/v1/processors') return json(200, { items: [PROCESSOR], nextCursor: null });
    if (url.pathname === '/api/v1/inventory/batches') return json(200, { items: [BATCH], total: 1, page: 1, pageSize: 100, nextCursor: null });
    if (url.pathname === '/api/v1/purchase-orders' && method === 'GET') return json(200, { items: [PURCHASE_DETAIL], total: 1, page: 1, pageSize: 20, nextCursor: null });
    if (url.pathname === '/api/v1/purchase-orders' && method === 'POST') {
      const body = request.postDataJSON();
      purchaseCalls.push(body);
      return json(201, { ...PURCHASE_DETAIL, ...body, id: 'p-created', orderNo: 'A-BJ01-20261108-0002', lines: body.lines.map((line, index) => ({ ...line, lineNo: index + 1 })), fees: body.fees ?? [], version: 1 });
    }
    if (/^\/api\/v1\/purchase-orders\/[^/]+$/.test(url.pathname) && method === 'GET') return json(200, PURCHASE_DETAIL);
    if (url.pathname === '/api/v1/processing-orders' && method === 'GET') return json(200, { items: [PROCESSING_DETAIL], total: 1, page: 1, pageSize: 20, nextCursor: null });
    if (url.pathname === '/api/v1/processing-orders' && method === 'POST') {
      const body = request.postDataJSON();
      processingCalls.push(body);
      return json(201, { ...PROCESSING_DETAIL, ...body, id: 'b-created', orderNo: 'B-0001-20261108-0002', processorName: PROCESSOR.name, version: 1 });
    }
    if (/^\/api\/v1\/processing-orders\/[^/]+$/.test(url.pathname) && method === 'GET') return json(200, PROCESSING_DETAIL);
    if (url.pathname.includes('/suggest/')) return json(200, { candidates: [] });
    if (method === 'GET') return json(200, { items: [], nextCursor: null });
    return json(200, { ok: true });
  });
  const page = await context.newPage();
  page.on('pageerror', (error) => pageErrors.push(String(error)));
  return { context, page, pageErrors, purchaseCalls, processingCalls, requests };
}

async function exercisePurchase() {
  const { context, page, pageErrors, purchaseCalls } = await newPage();
  try {
    await page.goto(`${base}/purchase-orders`, { waitUntil: 'networkidle' });
    await page.getByText(PURCHASE_DETAIL.orderNo).first().waitFor({ timeout: 10000 });
    const openCreate = async () => {
      await page.getByRole('button', { name: '新建采购单' }).first().click();
      const dialog = page.getByRole('dialog');
      await dialog.waitFor({ timeout: 5000 });
      return dialog;
    };
    const fillPurchase = async (dialog) => {
      await dialog.locator('label').filter({ hasText: '供应商' }).locator('select').selectOption(SUPPLIER_ID);
      const line = dialog.locator('.line-card').first();
      await line.locator('select').selectOption(PRODUCT_ID);
      await line.locator('input').nth(0).fill('10');
      await line.locator('input').nth(1).fill('8.6');
      await dialog.getByRole('button', { name: '+ 加一行', exact: true }).click();
      const feeRow = dialog.locator('table tbody tr').first();
      await feeRow.locator('input').nth(0).fill('运费');
      await feeRow.locator('input').nth(1).fill('1');
      await feeRow.locator('input').nth(2).fill('100');
      return feeRow;
    };

    let dialog = await openCreate();
    let feeRow = await fillPurchase(dialog);
    check('purchase-header-nonnegative-hint', ((await dialog.textContent()) ?? '').includes('金额（非负，留空自动算）'));
    check('purchase-header-no-negative-hint', !((await dialog.textContent()) ?? '').includes('金额（可负）'));
    let amount = feeRow.locator('input').nth(3);
    await amount.click();
    await page.keyboard.type('1');
    await page.keyboard.type('.');
    check('purchase-typing-trailing-dot-value', (await amount.inputValue()) === '1.', await amount.inputValue());
    check('purchase-no-pageerror-on-trailing-dot', pageErrors.length === 0, JSON.stringify(pageErrors));
    check('purchase-draft-visible-after-dot', (await page.getByRole('dialog').count()) === 1);
    await page.keyboard.type('5');
    check('purchase-typing-completed-value', (await amount.inputValue()) === '1.5', await amount.inputValue());
    check('purchase-no-pageerror-after-1.5', pageErrors.length === 0, JSON.stringify(pageErrors));

    // 粘贴非法内容：不崩溃、草稿保留、提交被本地校验拦截且不发请求。
    await amount.click();
    await page.keyboard.press('Control+A');
    await page.keyboard.insertText('abc');
    check('purchase-paste-invalid-kept-raw', (await amount.inputValue()) === 'abc', await amount.inputValue());
    check('purchase-no-pageerror-on-paste-invalid', pageErrors.length === 0, JSON.stringify(pageErrors));
    await page.getByRole('dialog').getByRole('button', { name: '开单', exact: true }).click();
    await page.locator('.alert-bad').filter({ hasText: '金额必须是非负数字' }).first().waitFor({ timeout: 5000 });
    check('purchase-invalid-blocks-request', purchaseCalls.length === 0, JSON.stringify(purchaseCalls));
    check('purchase-invalid-preserves-input', (await amount.inputValue()) === 'abc');

    // 清空金额：自动算回填 placeholder=100，保存按自动值 100 提交。
    await amount.click();
    await page.keyboard.press('Control+A');
    await page.keyboard.press('Backspace');
    check('purchase-cleared-value-empty', (await amount.inputValue()) === '');
    check('purchase-auto-placeholder-100', (await amount.getAttribute('placeholder')) === '100', await amount.getAttribute('placeholder'));
    const dialogTextAfterClear = (await page.getByRole('dialog').textContent()) ?? '';
    check('purchase-auto-total-uses-100', dialogTextAfterClear.includes('186') || dialogTextAfterClear.includes('100'), dialogTextAfterClear.slice(0, 400));
    await page.getByRole('dialog').getByRole('button', { name: '开单', exact: true }).click();
    await page.getByRole('dialog').waitFor({ state: 'detached', timeout: 8000 });
    check('purchase-auto-save-one-request', purchaseCalls.length === 1, JSON.stringify(purchaseCalls));
    const autoFee = purchaseCalls[0]?.fees?.[0];
    check(
      'purchase-auto-save-amount-100',
      autoFee?.feeName === '运费' && autoFee?.qty === '1' && autoFee?.unitPrice === '100' && autoFee?.amount === '100',
      JSON.stringify(autoFee),
    );
    await page.reload({ waitUntil: 'networkidle' });
    await page.getByText(PURCHASE_DETAIL.orderNo).first().waitFor({ timeout: 10000 });

    // 恢复合法手填小数 1.5 后可保存，原值原样提交。
    dialog = await openCreate();
    feeRow = await fillPurchase(dialog);
    amount = feeRow.locator('input').nth(3);
    await amount.fill('1.5');
    await page.getByRole('dialog').getByRole('button', { name: '开单', exact: true }).click();
    await page.getByRole('dialog').waitFor({ state: 'detached', timeout: 8000 });
    check('purchase-valid-save-one-more-request', purchaseCalls.length === 2, JSON.stringify(purchaseCalls));
    check('purchase-valid-save-amount-1.5', purchaseCalls[1]?.fees?.[0]?.amount === '1.5', JSON.stringify(purchaseCalls[1]?.fees?.[0]));
    check('purchase-no-pageerrors-final', pageErrors.length === 0, JSON.stringify(pageErrors));
  } finally {
    await context.close();
  }
}

async function exerciseProcessing() {
  const { context, page, pageErrors, processingCalls } = await newPage();
  try {
    await page.goto(`${base}/processing-orders`, { waitUntil: 'networkidle' });
    await page.getByText(PROCESSING_DETAIL.orderNo).first().waitFor({ timeout: 10000 });
    const openCreate = async () => {
      await page.getByRole('button', { name: '新建加工单' }).first().click();
      const form = page.locator('form.form-card').filter({ hasText: '新建加工单' });
      await form.waitFor({ timeout: 5000 });
      return form;
    };
    const fillProcessing = async (form) => {
      await form.locator('label').filter({ hasText: '加工厂' }).locator('select').selectOption(PROCESSOR_ID);
      await form.locator('label').filter({ hasText: '成品商品' }).locator('select').selectOption(PRODUCT_ID);
      const materialRow = form.locator('table').nth(0).locator('tbody tr').first();
      await materialRow.locator('select').selectOption(BATCH_ID);
      await materialRow.locator('input').fill('10');
      // 加工单表单初始已带一行空费用行；不要再点「加一行费用」多留一行未填的必填行。
      const feeRow = form.locator('table').nth(1).locator('tbody tr').first();
      await feeRow.locator('input').nth(0).fill('加工费');
      await feeRow.locator('input').nth(1).fill('1');
      await feeRow.locator('input').nth(2).fill('100');
      return feeRow;
    };

    let form = await openCreate();
    let feeRow = await fillProcessing(form);
    let amount = feeRow.locator('input').nth(3);
    await amount.click();
    await page.keyboard.type('1');
    await page.keyboard.type('.');
    check('processing-typing-trailing-dot-value', (await amount.inputValue()) === '1.', await amount.inputValue());
    check('processing-no-pageerror-on-trailing-dot', pageErrors.length === 0, JSON.stringify(pageErrors));
    check('processing-draft-visible-after-dot', (await page.locator('form.form-card').count()) === 1);
    await page.keyboard.type('5');
    check('processing-typing-completed-value', (await amount.inputValue()) === '1.5', await amount.inputValue());
    check('processing-no-pageerror-after-1.5', pageErrors.length === 0, JSON.stringify(pageErrors));

    await amount.click();
    await page.keyboard.press('Control+A');
    await page.keyboard.insertText('abc');
    check('processing-paste-invalid-kept-raw', (await amount.inputValue()) === 'abc', await amount.inputValue());
    check('processing-no-pageerror-on-paste-invalid', pageErrors.length === 0, JSON.stringify(pageErrors));
    await form.getByRole('button', { name: '开单', exact: true }).click();
    await page.locator('.alert-bad').filter({ hasText: '金额必须是非负数字' }).first().waitFor({ timeout: 5000 });
    check('processing-invalid-blocks-request', processingCalls.length === 0, JSON.stringify(processingCalls));
    check('processing-invalid-preserves-input', (await amount.inputValue()) === 'abc');

    await amount.click();
    await page.keyboard.press('Control+A');
    await page.keyboard.press('Backspace');
    check('processing-cleared-value-empty', (await amount.inputValue()) === '');
    check('processing-auto-placeholder-100', (await amount.getAttribute('placeholder')) === '100', await amount.getAttribute('placeholder'));
    await form.getByRole('button', { name: '开单', exact: true }).click();
    await form.waitFor({ state: 'detached', timeout: 8000 });
    check('processing-auto-save-one-request', processingCalls.length === 1, JSON.stringify(processingCalls));
    const autoFee = processingCalls[0]?.fees?.[0];
    check(
      'processing-auto-save-amount-100',
      autoFee?.feeName === '加工费' && autoFee?.qty === '1' && autoFee?.unitPrice === '100' && autoFee?.amount === '100',
      JSON.stringify(autoFee),
    );
    await page.reload({ waitUntil: 'networkidle' });
    await page.getByText(PROCESSING_DETAIL.orderNo).first().waitFor({ timeout: 10000 });

    form = await openCreate();
    feeRow = await fillProcessing(form);
    amount = feeRow.locator('input').nth(3);
    await amount.fill('1.5');
    await form.getByRole('button', { name: '开单', exact: true }).click();
    await form.waitFor({ state: 'detached', timeout: 8000 });
    check('processing-valid-save-one-more-request', processingCalls.length === 2, JSON.stringify(processingCalls));
    check('processing-valid-save-amount-1.5', processingCalls[1]?.fees?.[0]?.amount === '1.5', JSON.stringify(processingCalls[1]?.fees?.[0]));
    check('processing-no-pageerrors-final', pageErrors.length === 0, JSON.stringify(pageErrors));
  } finally {
    await context.close();
  }
}

try {
  await exercisePurchase();
  await exerciseProcessing();
} catch (error) {
  failures.push({ name: 'script-error', detail: String(error?.stack ?? error) });
} finally {
  await browser.close();
  server.close();
}

if (failures.length > 0) {
  console.error(JSON.stringify(failures, null, 2));
  process.exit(1);
}
assert.equal(failures.length, 0);
console.log('PASS purchase/processing fee input e2e');
