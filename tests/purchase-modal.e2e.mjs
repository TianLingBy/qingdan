// 采购单新建/编辑弹窗真实浏览器回归（静态 dist + 路由拦截合成数据）。
// 覆盖：脱离文档流不挤表格、模糊遮罩、Esc/点外关闭、点内不关、忙时防误关、滚动恢复、
// 提交失败保留输入、提交成功、新建供应商草档、编辑提交 If-Match、权限与看价遮罩。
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
const SUPPLIER = { id: SUPPLIER_ID, tenantId: 't1', name: '宁波塑料厂' };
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
const ORDER = {
  id: 'o1',
  tenantId: 't1',
  companyId: COMPANY_ID,
  orderNo: 'A-BJ01-20261108-0001',
  supplierId: SUPPLIER_ID,
  supplierName: '宁波塑料厂',
  status: '进行中',
  handlerId: 'e1',
  lines: [{ lineNo: 1, productId: PRODUCT_ID, qty: '500', unitPrice: '8.6', amount: '4300' }],
  fees: [{ feeName: '运费', qty: '1', unitPrice: '100', amount: '100', remark: null }],
  goodsAmount: '4300',
  feeAmount: '100',
  totalAmount: '4400',
  version: 3,
  createdAt: '2026-11-08T02:00:00.000Z',
  updatedAt: '2026-11-08T03:00:00.000Z',
};
const DETAIL = { ...ORDER, cancelable: { allowed: true, reason: null } };
const ME = {
  employeeId: 'e1',
  tenantId: 't1',
  displayName: '张明',
  companyIds: [COMPANY_ID],
  isOwner: false,
  scope: [{ domain: 'purchase', actions: ['read', 'create', 'update', 'delete', 'view_price'] }],
  entries: [],
};
const maskedOrder = {
  ...ORDER,
  lines: [{ lineNo: 1, productId: PRODUCT_ID, qty: '500', unitPrice: null, amount: null }],
  fees: [{ feeName: '运费', qty: '1', unitPrice: null, amount: null, remark: null }],
  goodsAmount: null,
  feeAmount: null,
  totalAmount: null,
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

/* ---------------- 主场景：有看价/新建/更新权限 ---------------- */
const context = await browser.newContext({ viewport: { width: 1360, height: 900 } });
let createMode = 'success';
let createCalls = [];
let updateCalls = [];
let createGate = Promise.resolve();
let resolveCreateGate = () => {};
let createArrivedResolve = () => {};
let createArrived = Promise.resolve();
await context.route('**/api/**', async (route) => {
  const request = route.request();
  const url = new URL(request.url());
  const method = request.method();
  const json = (status, payload) =>
    route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(payload) });
  if (url.pathname === '/api/v1/auth/me') return json(200, ME);
  if (url.pathname === '/api/v1/companies' && method === 'GET') {
    return json(200, { items: [{ id: COMPANY_ID, name: '合成公司', code: '0001' }], nextCursor: null });
  }
  if (url.pathname === '/api/v1/products' && method === 'GET') return json(200, { items: [PRODUCT], nextCursor: null });
  if (url.pathname === '/api/v1/suppliers' && method === 'GET') return json(200, { items: [SUPPLIER], nextCursor: null });
  if (url.pathname === '/api/v1/processors' && method === 'GET') return json(200, { items: [], nextCursor: null });
  if (url.pathname === '/api/v1/purchase-orders' && method === 'GET') {
    return json(200, { items: [ORDER], total: 1, page: 1, pageSize: 20, nextCursor: null });
  }
  if (url.pathname === '/api/v1/purchase-orders' && method === 'POST') {
    const body = request.postDataJSON();
    createCalls.push(body);
    if (createMode === 'fail') {
      return json(422, { code: 'VALIDATION_FAILED', message: '模拟保存失败', details: {} });
    }
    if (createMode === 'hold') {
      createArrivedResolve();
      await createGate;
    }
    return json(201, { ...ORDER, id: 'created-1', orderNo: 'A-BJ01-20261108-0002', version: 1 });
  }
  if (url.pathname === `/api/v1/purchase-orders/${ORDER.id}` && method === 'GET') return json(200, DETAIL);
  if (url.pathname === `/api/v1/purchase-orders/${ORDER.id}` && method === 'PATCH') {
    const body = request.postDataJSON();
    updateCalls.push({ ifMatch: request.headers()['if-match'] ?? null, body });
    return json(200, { ...DETAIL, ...body, version: 4 });
  }
  if (url.pathname.includes('/suggest/')) return json(200, { candidates: [] });
  if (method === 'GET') return json(200, { items: [], nextCursor: null });
  return json(200, { ok: true });
});

const page = await context.newPage();
const dialog = () => page.getByRole('dialog');
const openCreate = async () => {
  await page.getByRole('button', { name: '新建采购单' }).first().click();
  await dialog().waitFor({ timeout: 5000 });
};
const fillLine = async (qty, price, productId = PRODUCT_ID) => {
  const line = dialog().locator('.line-card').first();
  await line.locator('select').selectOption(productId);
  await line.locator('input').nth(0).fill(qty);
  await line.locator('input').nth(1).fill(price);
};
try {
  await page.goto(`${base}/purchase-orders`, { waitUntil: 'networkidle' });
  await page.getByText(ORDER.orderNo).first().waitFor({ timeout: 10000 });
  const pageText = (await page.locator('body').textContent()) ?? '';
  check('with-price-shows-amounts', pageText.includes('¥'));
  const beforeRect = await page.locator('.list-card').boundingBox();
  check('list-card-visible-before', beforeRect !== null && beforeRect.width > 300);
  const overflowBefore = await page.evaluate(() => document.body.style.overflow);

  // 1) 打开：portal 到 body、固定模糊遮罩、不挤表格、锁 body 滚动。
  await openCreate();
  const modalState = await page.evaluate(() => {
    const mask = document.querySelector('.mask-scroll.mask-blur');
    const sheet = mask?.querySelector('.sheet.sheet-wide');
    const style = mask ? getComputedStyle(mask) : null;
    return {
      parentIsBody: mask?.parentElement === document.body,
      hasSheet: Boolean(sheet),
      position: style?.position,
      backdrop: style?.backdropFilter || style?.['webkitBackdropFilter'] || '',
      role: sheet?.querySelector('[role="dialog"]') ? true : Boolean(document.querySelector('[role="dialog"]')),
      ariaModal: document.querySelector('[role="dialog"]')?.getAttribute('aria-modal'),
      ariaLabel: document.querySelector('[role="dialog"]')?.getAttribute('aria-label'),
      overflow: document.body.style.overflow,
    };
  });
  check('modal-portal-to-body', modalState.parentIsBody && modalState.hasSheet, JSON.stringify(modalState));
  check('modal-fixed-blur-mask', modalState.position === 'fixed' && modalState.backdrop.includes('blur'), JSON.stringify(modalState));
  check('modal-dialog-a11y', modalState.role && modalState.ariaModal === 'true' && modalState.ariaLabel === '新建采购单');
  check('modal-body-overflow-hidden', modalState.overflow === 'hidden');
  const afterRect = await page.locator('.list-card').boundingBox();
  check(
    'modal-does-not-squeeze-table',
    beforeRect !== null && afterRect !== null && afterRect.width >= beforeRect.width - 1,
    JSON.stringify({ beforeRect, afterRect }),
  );

  // 2) Esc 关闭并恢复滚动。
  await page.keyboard.press('Escape');
  await dialog().waitFor({ state: 'detached', timeout: 5000 });
  check('esc-closes-and-restores-overflow', (await page.evaluate(() => document.body.style.overflow)) === overflowBefore);

  // 3) 点外关闭 + 滚动恢复（body overflow 恢复原值）。
  await page.evaluate(() => {
    document.body.style.minHeight = '2200px';
    window.scrollTo(0, 240);
  });
  await openCreate();
  check('modal-locks-body-scroll', (await page.evaluate(() => document.body.style.overflow)) === 'hidden');
  await page.mouse.click(5, 5);
  await dialog().waitFor({ state: 'detached', timeout: 5000 });
  check(
    'outside-click-closes-and-scroll-restored',
    (await page.evaluate(() => document.body.style.overflow)) === overflowBefore,
  );
  await page.evaluate(() => {
    document.body.style.minHeight = '';
    window.scrollTo(0, 0);
  });

  // 4) 点内不关闭；关闭按钮可关闭。
  await openCreate();
  await dialog().locator('h2').click();
  await page.waitForTimeout(100);
  check('inside-click-keeps-open', (await dialog().count()) === 1);
  await dialog().getByRole('button', { name: '关闭', exact: true }).click();
  await dialog().waitFor({ state: 'detached', timeout: 5000 });
  check('close-button-closes', (await dialog().count()) === 0);

  // 5) 提交失败：保留输入与弹窗，可修正后成功提交。
  await openCreate();
  await dialog().locator('label').filter({ hasText: '供应商' }).locator('select').selectOption(SUPPLIER_ID);
  await fillLine('5', '8.6');
  createMode = 'fail';
  await dialog().getByRole('button', { name: '开单', exact: true }).click();
  await page.locator('.alert-bad').filter({ hasText: /模拟保存失败|保存失败/ }).first().waitFor({ timeout: 8000 });
  check('submit-fail-keeps-dialog', (await dialog().count()) === 1);
  const retained = {
    supplier: await dialog().locator('label').filter({ hasText: '供应商' }).locator('select').inputValue(),
    qty: await dialog().locator('.line-card').first().locator('input').nth(0).inputValue(),
    price: await dialog().locator('.line-card').first().locator('input').nth(1).inputValue(),
  };
  check(
    'submit-fail-keeps-inputs',
    retained.supplier === SUPPLIER_ID && retained.qty === '5' && retained.price === '8.6',
    JSON.stringify(retained),
  );
  check('submit-fail-one-request', createCalls.length === 1, JSON.stringify(createCalls));
  createMode = 'success';
  await dialog().getByRole('button', { name: '开单', exact: true }).click();
  await dialog().waitFor({ state: 'detached', timeout: 8000 });
  check(
    'submit-success-request-body',
    createCalls.length === 2 &&
      createCalls[1].supplierId === SUPPLIER_ID &&
      createCalls[1].lines[0].productId === PRODUCT_ID &&
      createCalls[1].lines[0].qty === '5' &&
      createCalls[1].lines[0].unitPrice === '8.6',
    JSON.stringify(createCalls),
  );
  // 成功后会打开新单详情；重新载入列表再测新建供应商与忙时防误关。
  await page.reload({ waitUntil: 'networkidle' });
  await page.getByText(ORDER.orderNo).first().waitFor({ timeout: 10000 });

  // 6) 新建供应商 + 忙时防误关（Esc/点外/关闭按钮都无效，释放后成功关闭并恢复滚动）。
  await openCreate();
  await dialog().getByRole('button', { name: /新建供应商/ }).click();
  await dialog().getByLabel('新建供应商名称').fill('合成新供应商');
  await fillLine('2', '10');
  createMode = 'hold';
  createArrived = new Promise((resolve) => {
    createArrivedResolve = resolve;
  });
  createGate = new Promise((resolve) => {
    resolveCreateGate = resolve;
  });
  await dialog().getByRole('button', { name: '开单', exact: true }).click();
  await createArrived;
  await dialog().getByRole('button', { name: '提交中…', exact: true }).waitFor({ timeout: 5000 });
  check(
    'busy-buttons-disabled',
    (await dialog().getByRole('button', { name: '关闭', exact: true }).isDisabled()) &&
      (await dialog().getByRole('button', { name: '取消', exact: true }).isDisabled()) &&
      (await dialog().getByRole('button', { name: '提交中…', exact: true }).isDisabled()),
  );
  await page.keyboard.press('Escape');
  await page.mouse.click(5, 5);
  await page.waitForTimeout(150);
  check('busy-blocks-esc-and-outside', (await dialog().count()) === 1);
  resolveCreateGate();
  await dialog().waitFor({ state: 'detached', timeout: 8000 });
  check('busy-release-closes-and-restores', (await page.evaluate(() => document.body.style.overflow)) === overflowBefore);
  check(
    'new-supplier-draft-submitted',
    createCalls.length === 3 &&
      createCalls[2].supplierDraft?.name === '合成新供应商' &&
      createCalls[2].supplierId === undefined,
    JSON.stringify(createCalls[2]),
  );

  // 7) 编辑数据：保留原供应商/商品/数量/单价，弹窗提交 PATCH 带 If-Match。
  await page.reload({ waitUntil: 'networkidle' });
  await page.getByText(ORDER.orderNo).first().waitFor({ timeout: 10000 });
  await page.locator('tr.r-row').first().click();
  await page.getByRole('button', { name: '编辑', exact: true }).click();
  await dialog().waitFor({ timeout: 5000 });
  const editState = await page.evaluate(() => {
    const mask = document.querySelector('.mask-scroll.mask-blur');
    const dialogEl = document.querySelector('[role="dialog"]');
    return {
      parentIsBody: mask?.parentElement === document.body,
      ariaLabel: dialogEl?.getAttribute('aria-label'),
      overflow: document.body.style.overflow,
    };
  });
  check(
    'edit-modal-bound-and-titled',
    editState.parentIsBody && editState.ariaLabel === `编辑采购单 ${ORDER.orderNo}` && editState.overflow === 'hidden',
    JSON.stringify(editState),
  );
  const editLine = dialog().locator('.line-card').first();
  check(
    'edit-prefills-data',
    (await dialog().locator('label').filter({ hasText: '供应商' }).locator('select').inputValue()) === SUPPLIER_ID &&
      (await editLine.locator('select').inputValue()) === PRODUCT_ID &&
      (await editLine.locator('input').nth(0).inputValue()) === '500' &&
      (await editLine.locator('input').nth(1).inputValue()) === '8.6',
  );
  await editLine.locator('input').nth(0).fill('6');
  await dialog().getByRole('button', { name: '保存修改', exact: true }).click();
  await dialog().waitFor({ state: 'detached', timeout: 8000 });
  check(
    'edit-submit-if-match-and-body',
    updateCalls.length === 1 &&
      updateCalls[0].ifMatch === '"3"' &&
      updateCalls[0].body.lines[0].qty === '6' &&
      updateCalls[0].body.supplierId === SUPPLIER_ID,
    JSON.stringify(updateCalls),
  );
} catch (error) {
  failures.push({ name: 'main-exception', detail: error instanceof Error ? error.stack ?? error.message : String(error) });
}
await context.close();

/* ---------------- 无看价 / 无新建权限场景 ---------------- */
const limitedContext = await browser.newContext({ viewport: { width: 1280, height: 800 } });
await limitedContext.route('**/api/**', async (route) => {
  const request = route.request();
  const url = new URL(request.url());
  const method = request.method();
  const json = (status, payload) =>
    route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(payload) });
  if (url.pathname === '/api/v1/auth/me') {
    return json(200, { ...ME, scope: [{ domain: 'purchase', actions: ['read'] }] });
  }
  if (url.pathname === '/api/v1/companies' && method === 'GET') {
    return json(200, { items: [{ id: COMPANY_ID, name: '合成公司', code: '0001' }], nextCursor: null });
  }
  if (url.pathname === '/api/v1/purchase-orders' && method === 'GET') {
    return json(200, { items: [maskedOrder], total: 1, page: 1, pageSize: 20, nextCursor: null });
  }
  if (url.pathname === '/api/v1/products' && method === 'GET') return json(200, { items: [PRODUCT], nextCursor: null });
  if (url.pathname === '/api/v1/suppliers' && method === 'GET') return json(200, { items: [SUPPLIER], nextCursor: null });
  if (url.pathname === '/api/v1/processors' && method === 'GET') return json(200, { items: [], nextCursor: null });
  if (url.pathname.includes('/suggest/')) return json(200, { candidates: [] });
  if (method === 'GET') return json(200, { items: [], nextCursor: null });
  return json(200, { ok: true });
});
const limitedPage = await limitedContext.newPage();
try {
  await limitedPage.goto(`${base}/purchase-orders`, { waitUntil: 'networkidle' });
  await limitedPage.getByText(ORDER.orderNo).first().waitFor({ timeout: 10000 });
  const text = (await limitedPage.locator('body').textContent()) ?? '';
  check('no-view-price-note', text.includes('当前身份无「看价」权限'));
  check('no-view-price-masked-no-yuan', !text.includes('4,400') && !text.includes('4,300'));
  const createButton = limitedPage.getByRole('button', { name: '新建采购单' }).first();
  check('no-create-button-disabled', await createButton.isDisabled());
  check('no-create-title', ((await createButton.getAttribute('title')) ?? '').includes('需要 purchase.create 权限'));
  await createButton.click({ force: true }).catch(() => undefined);
  await limitedPage.waitForTimeout(150);
  check('no-create-no-dialog', (await limitedPage.getByRole('dialog').count()) === 0);
} catch (error) {
  failures.push({ name: 'limited-exception', detail: error instanceof Error ? error.stack ?? error.message : String(error) });
}
await limitedContext.close();

await browser.close();
server.close();
if (failures.length > 0) {
  console.error(JSON.stringify({ failures, createCalls, updateCalls }, null, 2));
  process.exitCode = 1;
} else {
  console.log(JSON.stringify({ ok: true, createCalls: createCalls.length, updateCalls: updateCalls.length }));
}
