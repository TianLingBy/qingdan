// 采购开单：商品行内新增并选用（#653）真实浏览器回归。
// 静态 dist + 路由拦截合成数据；不连接真实后端、不写真实业务数据、不改权限。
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

const COMPANY_A = '01900000-0000-7000-8000-000000000001';
const COMPANY_B = '01900000-0000-7000-8000-000000000002';
const SUPPLIER_ID = '01900000-0000-7000-8000-000000000201';
const HISTORICAL_PRODUCT_ID = '01900000-0000-7000-8000-000000000999';
const SUPPLIER = { id: SUPPLIER_ID, tenantId: 't1', name: '合成供应商' };

function productIdFor(companyId, index) {
  const suffix = String(index).padStart(12, '0');
  return companyId.endsWith('0001')
    ? `01900000-0000-7000-8000-${suffix}`
    : `01900000-0000-7001-8000-${suffix}`;
}

function productFor(companyId, index, name, specification, productNo = null) {
  return {
    id: productIdFor(companyId, index),
    tenantId: 't1',
    companyId,
    productNo,
    name,
    aliases: [],
    specification,
    unit: '箱',
    defaultSalePrice: '15.5',
    version: 1,
    createdAt: '2026-11-08T00:00:00.000Z',
    updatedAt: '2026-11-08T00:00:00.000Z',
  };
}

const PRODUCTS_A = Array.from({ length: 205 }, (_, offset) => {
  const n = offset + 1;
  if (n === 1) return productFor(COMPANY_A, 1, '同名商品', '规格甲', 'N-1');
  if (n === 2) return productFor(COMPANY_A, 2, '同名商品', '规格乙', 'N-2');
  return productFor(COMPANY_A, n, `合成商品 ${String(n).padStart(3, '0')}`, n === 201 ? '第 201 条规格' : '标准规格');
});
const PRODUCT_201_ID = productFor(COMPANY_A, 201, '', '').id;
const PRODUCTS_B = [
  productFor(COMPANY_B, 1, '乙公司商品一', '乙规格一', 'B-1'),
  productFor(COMPANY_B, 2, '乙公司商品二', '乙规格二', 'B-2'),
];

const initialOrder = {
  id: 'o-main',
  tenantId: 't1',
  companyId: COMPANY_A,
  orderNo: 'A-BJ01-20261108-0001',
  supplierId: SUPPLIER_ID,
  supplierName: '合成供应商',
  status: '进行中',
  handlerId: 'e1',
  lines: [{ lineNo: 1, productId: HISTORICAL_PRODUCT_ID, qty: '5', unitPrice: '8.6', amount: '43' }],
  fees: [],
  goodsAmount: '43',
  feeAmount: '0',
  totalAmount: '43',
  version: 3,
  createdAt: '2026-11-08T02:00:00.000Z',
  updatedAt: '2026-11-08T03:00:00.000Z',
};

function meWith(scope, companyIds = [COMPANY_A]) {
  return {
    employeeId: 'e1',
    tenantId: 't1',
    displayName: '张明',
    companyIds,
    isOwner: false,
    scope,
    entries: [],
  };
}

const PURCHASE_SCOPE = {
  domain: 'purchase',
  actions: ['read', 'create', 'update', 'delete', 'view_price'],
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
const browser = await chromium.launch(
  browserPath
    ? { executablePath: browserPath, headless: true }
    : { channel: 'msedge', headless: true },
);

const failures = [];
const check = (name, condition, detail = '') => {
  if (!condition) failures.push({ name, detail });
};

async function createEnv({ me, products = [...PRODUCTS_A], listMode = 'success', companies = [COMPANY_A] } = {}) {
  const context = await browser.newContext({ viewport: { width: 1400, height: 1000 } });
  const state = {
    me,
    products,
    listMode,
    productGets: [],
    productPosts: [],
    productDeletes: [],
    purchasePosts: [],
    patchCalls: [],
    productCreateFailRemaining: 0,
    purchaseFailRemaining: 0,
    productCreateHold: false,
    productCreateArrivedResolve: null,
    productCreateArrived: null,
    productCreateGate: Promise.resolve(),
    resolveProductCreateGate: null,
    nextCreatedProductSeq: 0,
    orders: new Map([['o-main', structuredClone(initialOrder)]]),
  };
  state.productCreateArrived = new Promise((resolve) => {
    state.productCreateArrivedResolve = resolve;
  });
  state.productCreateGate = new Promise((resolve) => {
    state.resolveProductCreateGate = resolve;
  });
  await context.route('**/api/**', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const method = request.method();
    const json = (status, payload) =>
      route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(payload) });

    if (url.pathname === '/api/v1/auth/me') return json(200, state.me);
    if (url.pathname === '/api/v1/todos') return json(200, { items: [] });
    if (url.pathname === '/api/v1/companies' && method === 'GET') {
      return json(200, {
        items: companies.map((id, index) => ({ id, name: index === 0 ? '合成公司甲' : '合成公司乙', code: `000${index + 1}` })),
        nextCursor: null,
      });
    }
    if (url.pathname === '/api/v1/products' && method === 'GET') {
      const query = Object.fromEntries(url.searchParams.entries());
      state.productGets.push(query);
      if (state.listMode === 'error') {
        return json(500, {
          code: 'INTERNAL_ERROR',
          message: '数据库错误 01900000-0000-7000-8000-000000000777',
        });
      }
      if (state.listMode === 'empty') return json(200, { items: [], nextCursor: null });
      if (state.listMode === 'hold') {
        state.productCreateArrivedResolve?.();
        await state.productCreateGate;
      }
      const companyId = query.companyId ?? '';
      const keyword = (query.keyword ?? '').trim().toLowerCase();
      const limit = Number(query.limit ?? 50);
      const offset = Number(query.cursor ?? 0) || 0;
      const inCompany = state.products.filter((item) => item.companyId === companyId);
      const inKeyword = keyword
        ? inCompany.filter((item) => `${item.name} ${item.specification ?? ''} ${item.productNo ?? ''}`.toLowerCase().includes(keyword))
        : inCompany;
      const page = inKeyword.slice(offset, offset + limit);
      const nextCursor = offset + limit < inKeyword.length ? String(offset + limit) : null;
      return json(200, { items: page, nextCursor });
    }
    if (url.pathname === '/api/v1/products' && method === 'POST') {
      const body = request.postDataJSON();
      state.productPosts.push({
        body,
        ifMatch: request.headers()['if-match'] ?? null,
      });
      if (state.productCreateFailRemaining > 0) {
        state.productCreateFailRemaining -= 1;
        return json(500, {
          code: 'INTERNAL_ERROR',
          message: '数据库异常 01900000-0000-7000-8000-000000000778 stack trace',
        });
      }
      if (state.productCreateHold) {
        state.productCreateArrivedResolve?.();
        await state.productCreateGate;
      }
      state.nextCreatedProductSeq += 1;
      const saved = {
        id: productIdFor(body.companyId, 1000 + state.nextCreatedProductSeq),
        tenantId: 't1',
        companyId: body.companyId,
        productNo: null,
        name: body.name,
        aliases: [],
        specification: body.specification ?? null,
        unit: body.unit,
        defaultSalePrice: null,
        version: 1,
        createdAt: '2026-12-25T00:00:00.000Z',
        updatedAt: '2026-12-25T00:00:00.000Z',
      };
      state.products.push(saved);
      return json(201, saved);
    }
    if (/^\/api\/v1\/products\/[^/]+$/.test(url.pathname) && method === 'DELETE') {
      state.productDeletes.push(url.pathname);
      return json(200, { ok: true });
    }
    if (url.pathname === '/api/v1/suppliers' && method === 'GET') {
      return json(200, { items: [SUPPLIER], nextCursor: null });
    }
    if (url.pathname === '/api/v1/processors' && method === 'GET') {
      return json(200, { items: [], nextCursor: null });
    }
    if (url.pathname === '/api/v1/purchase-orders' && method === 'GET') {
      const items = [...state.orders.values()].map((order) => ({
        ...order,
        lines: order.lines.map((line) => ({ ...line })),
      }));
      return json(200, { items, total: items.length, page: 1, pageSize: 20, nextCursor: null });
    }
    if (url.pathname === '/api/v1/purchase-orders' && method === 'POST') {
      const body = request.postDataJSON();
      state.purchasePosts.push({
        body,
        ifMatch: request.headers()['if-match'] ?? null,
      });
      if (state.purchaseFailRemaining > 0) {
        state.purchaseFailRemaining -= 1;
        return json(422, { code: 'VALIDATION_FAILED', message: '模拟采购保存失败', details: {} });
      }
      const created = {
        ...initialOrder,
        id: 'o-created-653',
        orderNo: 'A-BJ01-20261108-0002',
        companyId: body.companyId,
        supplierId: body.supplierId,
        supplierName: SUPPLIER.name,
        handlerId: body.handlerId,
        lines: body.lines.map((line, index) => ({ ...line, lineNo: index + 1 })),
        fees: (body.fees ?? []).map((fee, index) => ({ ...fee, lineNo: index + 1 })),
        goodsAmount: body.lines.reduce((sum, line) => sum + Number(line.amount ?? 0), 0).toFixed(2),
        feeAmount: '0',
        totalAmount: body.lines.reduce((sum, line) => sum + Number(line.amount ?? 0), 0).toFixed(2),
        version: 1,
        createdAt: '2026-12-25T00:00:00.000Z',
        updatedAt: '2026-12-25T00:00:00.000Z',
      };
      state.orders.set(created.id, created);
      return json(201, created);
    }
    if (/^\/api\/v1\/purchase-orders\/[^/]+$/.test(url.pathname) && method === 'GET') {
      const id = decodeURIComponent(url.pathname.split('/').pop() ?? '');
      const order = state.orders.get(id);
      if (!order) return json(404, { code: 'NOT_FOUND', message: '不存在' });
      return json(200, { ...order, cancelable: { allowed: order.status === '进行中', reason: null } });
    }
    if (/^\/api\/v1\/purchase-orders\/[^/]+$/.test(url.pathname) && method === 'PATCH') {
      const id = decodeURIComponent(url.pathname.split('/').pop() ?? '');
      const body = request.postDataJSON();
      const ifMatch = request.headers()['if-match'] ?? null;
      state.patchCalls.push({ id, ifMatch, body });
      const current = state.orders.get(id);
      if (!current) return json(404, { code: 'NOT_FOUND', message: '不存在' });
      if (ifMatch !== `"${current.version}"`) {
        return json(409, {
          code: 'VERSION_CONFLICT',
          message: '采购单版本与 If-Match 不一致',
          details: { expected: current.version },
        });
      }
      const lines = body.lines.map((line, index) => ({ ...line, lineNo: index + 1 }));
      const updated = {
        ...current,
        ...body,
        lines,
        fees: body.fees ?? current.fees,
        goodsAmount: lines.reduce((sum, line) => sum + Number(line.amount ?? 0), 0).toFixed(2),
        feeAmount: '0',
        totalAmount: lines.reduce((sum, line) => sum + Number(line.amount ?? 0), 0).toFixed(2),
        version: current.version + 1,
        updatedAt: '2026-12-25T00:05:00.000Z',
      };
      state.orders.set(id, updated);
      return json(200, { ...updated, cancelable: { allowed: true, reason: null } });
    }
    if (method === 'GET') return json(200, { items: [], nextCursor: null });
    return json(200, { ok: true });
  });
  const page = await context.newPage();
  const pageErrors = [];
  page.on('pageerror', (error) => pageErrors.push(String(error)));
  return { context, page, state, pageErrors };
}

async function openPurchaseForm(page) {
  await page.goto(`${base}/purchase-orders`, { waitUntil: 'networkidle' });
  await page.getByText(initialOrder.orderNo).first().waitFor({ timeout: 10000 });
  await page.getByRole('button', { name: '新建采购单' }).first().click();
  const dialog = page.getByRole('dialog');
  await dialog.waitFor({ timeout: 5000 });
  return dialog;
}

const productSelect = (row, rowNumber) => row.locator(`select[aria-label="第 ${rowNumber} 行商品"]`);
const fillBasicLine = async (row, rowNumber, productId, qty, price) => {
  await productSelect(row, rowNumber).selectOption(productId);
  const inputs = row.locator('.fm.lines input');
  await inputs.nth(0).fill(qty);
  await inputs.nth(1).fill(price);
};
const waitForOption = (page, text) =>
  page.waitForFunction(
    (needle) =>
      [...document.querySelectorAll('select[aria-label="第 1 行商品"] option')].some((option) =>
        (option.textContent ?? '').includes(needle),
      ),
    text,
    { timeout: 5000 },
  );
const waitForDialogGone = async (dialog) => {
  await dialog.waitFor({ state: 'detached', timeout: 8000 });
};
/** 只统计真实商品选项，不含占位项「请选择商品」；同时返回文本与值便于断言。 */
const productOptions = (row, rowNumber) =>
  productSelect(row, rowNumber)
    .locator('option')
    .evaluateAll((options) =>
      options
        .filter((option) => option.value !== '')
        .map((option) => ({ value: option.value, text: option.textContent ?? '' })),
    );
const waitForEnabled = (page, name) =>
  page.waitForFunction(
    (needle) => {
      const button = [...document.querySelectorAll('button')].find(
        (candidate) => candidate.textContent?.trim() === needle,
      );
      return Boolean(button && !button.disabled);
    },
    name,
    { timeout: 5000 },
  );

/* ---------------- A. 主场景：读+建、分页、多行、防重、失败重试、编辑 ---------------- */
try {
  const env = await createEnv({
    me: meWith([PURCHASE_SCOPE, { domain: 'product', actions: ['read', 'create'] }]),
  });
  const { page, state } = env;
  const dialog = await openPurchaseForm(page);

  // 权限：有读+建时搜索/翻页/新增商品都在。
  check('main-has-search', (await dialog.getByLabel('搜索商品').count()) === 1);
  check('main-has-create-button', (await dialog.getByRole('button', { name: '新增商品', exact: true }).count()) === 1);

  // 同名商品选项可区分，且选项不含完整 UUID。
  const rowOptionTexts = await productSelect(dialog.locator('.line-card').first(), 1)
    .locator('option')
    .allTextContents();
  const sameNameLabels = rowOptionTexts.filter((text) => text.includes('同名商品'));
  check('same-name-options-distinct', new Set(sameNameLabels).size === 2 && sameNameLabels.every((text) => !text.includes(PRODUCT_201_ID)), JSON.stringify(sameNameLabels));

  // 游标翻页到第 5 页，第 201 条不丢。
  for (const pageStart of [51, 101, 151, 201]) {
    await dialog.getByRole('button', { name: '下一页商品', exact: true }).click();
    await waitForOption(page, `合成商品 ${String(pageStart).padStart(3, '0')}`);
  }
  await waitForOption(page, '合成商品 201');
  const row1 = dialog.locator('.line-card').nth(0);
  await productSelect(row1, 1).selectOption(PRODUCT_201_ID);
  check('page-201-selectable', (await productSelect(row1, 1).inputValue()) === PRODUCT_201_ID);
  check(
    'product-gets-company-cursor-limit',
    state.productGets.length >= 5 &&
      state.productGets.every(
        (query) => query.companyId === COMPANY_A && query.limit === '50',
      ) &&
      state.productGets.some((query) => query.cursor === '50') &&
      state.productGets.some((query) => query.cursor === '200'),
    JSON.stringify(state.productGets),
  );

  // 第 1 行选已有商品 + 供应商 + 费用；第 2 行行内新增。
  await dialog.locator('label').filter({ hasText: '供应商' }).locator('select').selectOption(SUPPLIER_ID);
  const line1Inputs = row1.locator('.fm.lines input');
  await line1Inputs.nth(0).fill('5');
  await line1Inputs.nth(1).fill('8.6');
  await dialog.getByRole('button', { name: '+ 加一行', exact: true }).click();
  const feeInputs = dialog.locator('table input');
  await feeInputs.nth(0).fill('运费');
  await feeInputs.nth(2).fill('100');

  await dialog.getByRole('button', { name: '+ 加一行商品', exact: true }).click();
  const row2 = dialog.locator('.line-card').nth(1);
  await row2.getByRole('button', { name: '新增商品', exact: true }).click();
  const nameInput = row2.getByLabel('新增商品名称');
  await nameInput.fill('现场新增螺丝');
  await row2.getByLabel('新增商品单位').fill('个');
  await row2.getByLabel('新增商品规格').fill('M4');
  const panelText = (await row2.textContent()) ?? '';
  check('inline-explains-persist', panelText.includes('立即写入当前公司商品资料') && panelText.includes('取消采购单不会删除已建商品'));

  // 回车不得误提交采购单，也不得偷偷建档。
  await nameInput.press('Enter');
  await page.waitForTimeout(150);
  check('inline-enter-no-submit', state.productPosts.length === 0 && state.purchasePosts.length === 0 && (await dialog.count()) === 1);
  check('inline-enter-keeps-panel', (await row2.getByLabel('新增商品名称').inputValue()) === '现场新增螺丝');

  // Esc 只关新增面板，不误关整个开单弹窗；重开仍保留草稿。
  await nameInput.press('Escape');
  await page.waitForTimeout(100);
  check('inline-esc-keeps-dialog', (await dialog.count()) === 1);
  check('inline-esc-closes-panel', (await row2.getByLabel('新增商品名称').count()) === 0);
  await row2.getByRole('button', { name: '新增商品', exact: true }).click();
  check('inline-draft-retained', (await row2.getByLabel('新增商品名称').inputValue()) === '现场新增螺丝');

  // 忙时防重复提交 + 防误关。
  state.productCreateHold = true;
  state.productCreateArrived = new Promise((resolve) => {
    state.productCreateArrivedResolve = resolve;
  });
  state.productCreateGate = new Promise((resolve) => {
    state.resolveProductCreateGate = resolve;
  });
  await row2.getByRole('button', { name: '保存并选用', exact: true }).evaluate((button) => {
    button.click();
    button.click();
  });
  await state.productCreateArrived;
  check('create-double-click-one-post', state.productPosts.length === 1, JSON.stringify(state.productPosts));
  check(
    'create-busy-disables-actions',
    (await row2.getByRole('button', { name: '保存中…', exact: true }).isDisabled()) &&
      (await dialog.getByRole('button', { name: '关闭', exact: true }).isDisabled()) &&
      (await dialog.getByRole('button', { name: '取消', exact: true }).isDisabled()) &&
      (await dialog.locator('label').filter({ hasText: '所属公司' }).locator('select').isDisabled()),
  );
  await page.keyboard.press('Escape');
  await page.mouse.click(5, 5);
  await page.waitForTimeout(120);
  check('create-busy-blocks-close', (await dialog.count()) === 1);
  check('create-busy-keeps-draft', (await row2.getByLabel('新增商品名称').inputValue()) === '现场新增螺丝');
  state.resolveProductCreateGate();
  await page.waitForFunction(
    (needle) => {
      const select = document.querySelectorAll('.line-card')[1]?.querySelector('select[aria-label="第 2 行商品"]');
      return select && select.value !== '' && select.value !== needle;
    },
    HISTORICAL_PRODUCT_ID,
    { timeout: 8000 },
  );
  const createdA = state.products[state.products.length - 1];
  check('create-post-body', state.productPosts.length === 1 && state.productPosts[0].ifMatch === null && JSON.stringify(state.productPosts[0].body) === JSON.stringify({ companyId: COMPANY_A, name: '现场新增螺丝', unit: '个', specification: 'M4' }), JSON.stringify(state.productPosts[0]));
  check('row2-backfilled-real-id', (await productSelect(row2, 2).inputValue()) === createdA.id);
  const row2SelectedLabel = await productSelect(row2, 2).locator('option:checked').textContent();
  check('row2-shows-returned-name', (row2SelectedLabel ?? '').includes('现场新增螺丝'));
  check(
    'other-fields-preserved',
    (await dialog.locator('label').filter({ hasText: '供应商' }).locator('select').inputValue()) === SUPPLIER_ID &&
      (await productSelect(row1, 1).inputValue()) === PRODUCT_201_ID &&
      (await line1Inputs.nth(0).inputValue()) === '5' &&
      (await line1Inputs.nth(1).inputValue()) === '8.6' &&
      (await dialog.locator('table input').nth(0).inputValue()) === '运费',
  );
  check('create-does-not-submit-order', state.purchasePosts.length === 0);

  // 已建商品可在本单其它行复用。
  await dialog.getByRole('button', { name: '+ 加一行商品', exact: true }).click();
  const row3 = dialog.locator('.line-card').nth(2);
  await productSelect(row3, 3).selectOption(createdA.id);
  check('created-product-reusable', (await productSelect(row3, 3).inputValue()) === createdA.id);
  await row3.getByRole('button', { name: '删除', exact: true }).click();

  // 建档失败可重试；错误不暴露 UUID/技术错误。
  await dialog.getByRole('button', { name: '+ 加一行商品', exact: true }).click();
  const row3b = dialog.locator('.line-card').nth(2);
  await row3b.getByRole('button', { name: '新增商品', exact: true }).click();
  await row3b.getByLabel('新增商品名称').fill('重试商品');
  await row3b.getByLabel('新增商品单位').fill('件');
  state.productCreateFailRemaining = 1;
  await row3b.getByRole('button', { name: '保存并选用', exact: true }).click();
  const createErrorText = (await row3b.getByRole('alert').textContent()) ?? '';
  check('create-failure-safe-error', createErrorText.includes('新增商品失败') && !createErrorText.includes('01900000-0000-7000-8000-000000000778') && !createErrorText.includes('INTERNAL_ERROR'), createErrorText);
  check('create-failure-keeps-draft', (await row3b.getByLabel('新增商品名称').inputValue()) === '重试商品');
  check('create-failure-no-select', (await productSelect(row3b, 3).inputValue()) === '');
  await row3b.getByRole('button', { name: '保存并选用', exact: true }).click();
  await page.waitForFunction(
    (expectedName) => {
      const select = document.querySelectorAll('.line-card')[2]?.querySelector('select[aria-label="第 3 行商品"]');
      return Boolean(select && select.value && select.selectedOptions[0]?.textContent?.includes(expectedName));
    },
    '重试商品',
    { timeout: 8000 },
  );
  const createdRetry = state.products[state.products.length - 1];
  check('create-retry-succeeds', (await productSelect(row3b, 3).inputValue()) === createdRetry.id);
  check('create-posts-three', state.productPosts.length === 3, JSON.stringify(state.productPosts.map((call) => call.body)));

  // 填完第 2、3 行；采购单提交失败重试不得重建商品。
  const row2Inputs = row2.locator('.fm.lines input');
  await row2Inputs.nth(0).fill('2');
  await row2Inputs.nth(1).fill('10');
  const row3bInputs = row3b.locator('.fm.lines input');
  await row3bInputs.nth(0).fill('3');
  await row3bInputs.nth(1).fill('7');
  state.purchaseFailRemaining = 1;
  await dialog.getByRole('button', { name: '开单', exact: true }).click();
  await dialog.getByText('模拟采购保存失败').first().waitFor({ timeout: 8000 });
  check(
    'purchase-fail-keeps-products-and-inputs',
    state.purchasePosts.length === 1 &&
      (await productSelect(row1, 1).inputValue()) === PRODUCT_201_ID &&
      (await productSelect(row2, 2).inputValue()) === createdA.id &&
      (await productSelect(row3b, 3).inputValue()) === createdRetry.id &&
      (await row2Inputs.nth(0).inputValue()) === '2',
  );
  await dialog.getByRole('button', { name: '开单', exact: true }).click();
  await waitForDialogGone(dialog);
  check('purchase-retry-no-product-recreate', state.productPosts.length === 3, JSON.stringify(state.productPosts.length));
  const purchasePayload = state.purchasePosts[1]?.body;
  check(
    'purchase-payload-real-ids',
    state.purchasePosts.length === 2 &&
      purchasePayload?.lines?.[0]?.productId === PRODUCT_201_ID &&
      purchasePayload?.lines?.[1]?.productId === createdA.id &&
      purchasePayload?.lines?.[2]?.productId === createdRetry.id &&
      purchasePayload?.supplierId === SUPPLIER_ID &&
      purchasePayload?.fees?.[0]?.feeName === '运费',
    JSON.stringify(purchasePayload),
  );

  // 编辑历史商品：保留真实商品 id、合法提交路径、If-Match。
  await page.reload({ waitUntil: 'networkidle' });
  await page.getByText(initialOrder.orderNo).first().waitFor({ timeout: 10000 });
  await page.locator('tr.r-row').first().click();
  await page.getByRole('button', { name: '编辑', exact: true }).click();
  const editDialog = page.getByRole('dialog');
  await editDialog.waitFor({ timeout: 5000 });
  const editRow = editDialog.locator('.line-card').first();
  check(
    'edit-preserves-historical-product',
    (await productSelect(editRow, 1).inputValue()) === HISTORICAL_PRODUCT_ID &&
      (await editRow.locator('.fm.lines input').nth(0).inputValue()) === '5',
  );
  await editRow.locator('.fm.lines input').nth(0).fill('9');
  await editDialog.getByRole('button', { name: '保存修改', exact: true }).click();
  await waitForDialogGone(editDialog);
  check(
    'edit-patch-if-match-and-product',
    state.patchCalls.length === 1 &&
      state.patchCalls[0].ifMatch === '"3"' &&
      state.patchCalls[0].body?.lines?.[0]?.productId === HISTORICAL_PRODUCT_ID &&
      state.patchCalls[0].body?.lines?.[0]?.qty === '9' &&
      state.productPosts.length === 3,
    JSON.stringify(state.patchCalls),
  );
  check('main-no-page-errors', env.pageErrors.length === 0, JSON.stringify(env.pageErrors));
  await env.context.close();
} catch (error) {
  failures.push({ name: 'main-exception', detail: String(error?.stack ?? error) });
}

/* ---------------- B. 状态区分：加载 / 失败可重试 / 空 / 搜索无结果 ---------------- */
try {
  const env = await createEnv({
    me: meWith([PURCHASE_SCOPE, { domain: 'product', actions: ['read', 'create'] }]),
    products: [],
    listMode: 'hold',
  });
  const { page, state } = env;
  await page.goto(`${base}/purchase-orders`, { waitUntil: 'domcontentloaded' });
  await page.getByText(initialOrder.orderNo).first().waitFor({ timeout: 10000 });
  await page.getByRole('button', { name: '新建采购单' }).first().click();
  const dialog = page.getByRole('dialog');
  await dialog.waitFor({ timeout: 5000 });
  await dialog.getByText('正在加载当前公司商品').first().waitFor({ timeout: 5000 });
  const loadingText = (await dialog.textContent()) ?? '';
  check('state-loading-distinct', loadingText.includes('正在加载当前公司商品') && !loadingText.includes('当前公司暂无商品') && !loadingText.includes('商品列表加载失败'));
  state.resolveProductCreateGate();
  await dialog.getByText('当前公司暂无商品').first().waitFor({ timeout: 5000 });
  check('state-empty-message', ((await dialog.textContent()) ?? '').includes('当前公司暂无商品'));
  await env.context.close();

  const errorEnv = await createEnv({
    me: meWith([PURCHASE_SCOPE, { domain: 'product', actions: ['read', 'create'] }]),
    products: [],
    listMode: 'error',
  });
  const errorDialog = await openPurchaseForm(errorEnv.page);
  await errorDialog.getByText('商品列表加载失败').first().waitFor({ timeout: 5000 });
  check('state-error-retry-button', (await errorDialog.getByRole('button', { name: '重试', exact: true }).count()) === 1);
  const errorText = (await errorDialog.textContent()) ?? '';
  check('state-error-safe-text', !errorText.includes('01900000-0000-7000-8000-000000000777') && !errorText.includes('INTERNAL_ERROR'));
  errorEnv.state.listMode = 'empty';
  await errorDialog.getByRole('button', { name: '重试', exact: true }).click();
  await errorDialog.getByText('当前公司暂无商品').first().waitFor({ timeout: 5000 });
  await errorDialog.getByLabel('搜索商品').fill('无此商品');
  await errorDialog.getByText('没有匹配的商品').first().waitFor({ timeout: 5000 });
  check('state-no-result-message', ((await errorDialog.textContent()) ?? '').includes('没有匹配的商品'));
  await errorEnv.context.close();
} catch (error) {
  failures.push({ name: 'states-exception', detail: String(error?.stack ?? error) });
}

/* ---------------- C. 四种权限组合 ---------------- */
try {
  // C1：有 read、无 create：可读可选，不出现新增商品。
  const readEnv = await createEnv({
    me: meWith([PURCHASE_SCOPE, { domain: 'product', actions: ['read'] }]),
  });
  const readDialog = await openPurchaseForm(readEnv.page);
  await waitForOption(readEnv.page, '同名商品');
  check('read-only-gets-products', readEnv.state.productGets.length >= 1 && readEnv.state.productGets.every((q) => q.companyId === COMPANY_A));
  check('read-only-no-create-button', (await readDialog.getByRole('button', { name: '新增商品', exact: true }).count()) === 0);
  const readRow = readDialog.locator('.line-card').first();
  await productSelect(readRow, 1).selectOption(productIdFor(COMPANY_A, 1));
  check('read-only-can-select', (await productSelect(readRow, 1).inputValue()) !== '');
  await readEnv.context.close();

  // C2：无 read、有 create：不发商品 GET；仍可新增并选用；切换公司不混选；取消采购单不删除商品。
  const createMe = meWith([PURCHASE_SCOPE, { domain: 'product', actions: ['create'] }], [COMPANY_A, COMPANY_B]);
  const createOnlyEnv = await createEnv({
    me: createMe,
    products: [...PRODUCTS_A, ...PRODUCTS_B],
    companies: [COMPANY_A, COMPANY_B],
  });
  const createDialog = await openPurchaseForm(createOnlyEnv.page);
  await createDialog.getByText('没有 product.read').first().waitFor({ timeout: 5000 });
  check('create-only-no-product-get', createOnlyEnv.state.productGets.length === 0, JSON.stringify(createOnlyEnv.state.productGets));
  check('create-only-has-button', (await createDialog.getByRole('button', { name: '新增商品', exact: true }).count()) === 1);
  const croW1 = createDialog.locator('.line-card').first();
  await croW1.getByRole('button', { name: '新增商品', exact: true }).click();
  await croW1.getByLabel('新增商品名称').fill('无读权限新商品甲');
  await croW1.getByLabel('新增商品单位').fill('个');
  await croW1.getByRole('button', { name: '保存并选用', exact: true }).click();
  await createOnlyEnv.page.waitForFunction(() => {
    const select = document.querySelector('select[aria-label="第 1 行商品"]');
    return Boolean(select && select.value);
  }, undefined, { timeout: 8000 });
  const createdOnlyAId = await productSelect(croW1, 1).inputValue();
  const createdOnlyA = createOnlyEnv.state.products.find((item) => item.id === createdOnlyAId);
  check('create-only-select-created', createdOnlyA?.name === '无读权限新商品甲' && createOnlyEnv.state.productGets.length === 0);
  check('create-only-body-company-a', createOnlyEnv.state.productPosts.length === 1 && createOnlyEnv.state.productPosts[0].body.companyId === COMPANY_A);
  const createOnlyOptionsA = await productOptions(croW1, 1);
  check(
    'create-only-options-only-created',
    createOnlyOptionsA.length === 1 && createOnlyOptionsA[0].text.includes('无读权限新商品甲'),
    JSON.stringify(createOnlyOptionsA),
  );

  // 切换公司：旧公司已选商品清空，候选不混入旧公司商品。
  const companySelect = createDialog.locator('label').filter({ hasText: '所属公司' }).locator('select');
  await companySelect.selectOption(COMPANY_B);
  check('company-switch-clears-selection', (await productSelect(croW1, 1).inputValue()) === '');
  const optionsB = await productSelect(croW1, 1).locator('option').allTextContents();
  check('company-switch-no-mix', !optionsB.some((text) => text.includes('无读权限新商品甲')));
  check('create-only-company-b-empty-options', (await productOptions(croW1, 1)).length === 0);
  await croW1.getByRole('button', { name: '新增商品', exact: true }).click();
  await croW1.getByLabel('新增商品名称').fill('无读权限新商品乙');
  await croW1.getByLabel('新增商品单位').fill('件');
  await croW1.getByRole('button', { name: '保存并选用', exact: true }).click();
  await createOnlyEnv.page.waitForFunction(() => {
    const select = document.querySelector('select[aria-label="第 1 行商品"]');
    return Boolean(select && select.value);
  }, undefined, { timeout: 8000 });
  const createdOnlyBId = await productSelect(croW1, 1).inputValue();
  const createdOnlyB = createOnlyEnv.state.products.find((item) => item.id === createdOnlyBId);
  check('create-only-company-b-body', createdOnlyB?.companyId === COMPANY_B && createOnlyEnv.state.productPosts.length === 2);
  await companySelect.selectOption(COMPANY_A);
  check('company-switch-back-clears', (await productSelect(croW1, 1).inputValue()) === '');
  const optionsBackA = await productSelect(croW1, 1).locator('option').allTextContents();
  check('company-switch-back-isolated', optionsBackA.some((text) => text.includes('无读权限新商品甲')) && !optionsBackA.some((text) => text.includes('无读权限新商品乙')));
  const createOnlyBackOptions = await productOptions(croW1, 1);
  check(
    'create-only-back-options-only-created',
    createOnlyBackOptions.length === 1 && createOnlyBackOptions[0].text.includes('无读权限新商品甲'),
    JSON.stringify(createOnlyBackOptions),
  );
  check('create-only-still-no-product-get', createOnlyEnv.state.productGets.length === 0);

  // 取消采购单不删除已建商品、不额外建商品。
  if ((await productSelect(croW1, 1).inputValue()) === '') {
    await productSelect(croW1, 1).selectOption(createdOnlyAId);
  }
  await createDialog.getByRole('button', { name: '取消', exact: true }).click();
  await waitForDialogGone(createDialog);
  check('cancel-no-product-delete', createOnlyEnv.state.productDeletes.length === 0 && createOnlyEnv.state.productPosts.length === 2);
  await createOnlyEnv.page.getByRole('button', { name: '新建采购单' }).first().click();
  const reopenDialog = createOnlyEnv.page.getByRole('dialog');
  await reopenDialog.waitFor({ timeout: 5000 });
  await productSelect(reopenDialog.locator('.line-card').first(), 1).locator('option').filter({ hasText: '无读权限新商品甲' }).waitFor({ state: 'attached', timeout: 5000 });
  const reopenOptions = await productOptions(reopenDialog.locator('.line-card').first(), 1);
  check(
    'cancel-keeps-created-product',
    reopenOptions.length === 1 && reopenOptions[0].text.includes('无读权限新商品甲'),
    JSON.stringify(reopenOptions),
  );
  await createOnlyEnv.context.close();

  // C3：无 read、无 create：不发 GET、不显示新增按钮、空选择前置拦截且无 UUID 手填口。
  const noneEnv = await createEnv({
    me: meWith([PURCHASE_SCOPE]),
  });
  const noneDialog = await openPurchaseForm(noneEnv.page);
  await noneDialog.getByText('没有 product.read').first().waitFor({ timeout: 5000 });
  check('none-no-product-get', noneEnv.state.productGets.length === 0);
  check('none-no-create-button', (await noneDialog.getByRole('button', { name: '新增商品', exact: true }).count()) === 0);
  const noneRow = noneDialog.locator('.line-card').first();
  check('none-no-uuid-input', (await noneRow.locator('input[placeholder*="商品 id"]').count()) === 0 && (await productSelect(noneRow, 1).locator('option').allTextContents()).length === 1);
  await noneDialog.locator('label').filter({ hasText: '供应商' }).locator('select').selectOption(SUPPLIER_ID);
  await noneRow.locator('.fm.lines input').nth(0).fill('2');
  await noneRow.locator('.fm.lines input').nth(1).fill('10');
  await noneDialog.getByRole('button', { name: '开单', exact: true }).click();
  await noneDialog.locator('[data-product-invalid="true"]').first().waitFor({ timeout: 5000 });
  const noneText = (await noneDialog.textContent()) ?? '';
  check(
    'none-invalid-blocks-order',
    noneEnv.state.purchasePosts.length === 0 &&
      noneEnv.state.productPosts.length === 0 &&
      noneText.includes('第 1 行商品：请选择商品') &&
      (await noneDialog.locator('[data-product-invalid="true"]').count()) === 1,
  );
  check('none-no-uuid-errors', !noneText.includes('01900000-0000-7000-8000-'));
  await noneEnv.context.close();
} catch (error) {
  failures.push({ name: 'permissions-exception', detail: String(error?.stack ?? error) });
}

/* ---------------- D. 有 read+create 时，切换公司候选按公司隔离 ---------------- */
try {
  const env = await createEnv({
    me: meWith([PURCHASE_SCOPE, { domain: 'product', actions: ['read', 'create'] }], [COMPANY_A, COMPANY_B]),
    products: [...PRODUCTS_A, ...PRODUCTS_B],
    companies: [COMPANY_A, COMPANY_B],
  });
  const dialog = await openPurchaseForm(env.page);
  await waitForOption(env.page, '同名商品');
  const row = dialog.locator('.line-card').first();
  const companySelect = dialog.locator('label').filter({ hasText: '所属公司' }).locator('select');
  await productSelect(row, 1).selectOption(productIdFor(COMPANY_A, 1));
  check('read-switch-precondition', (await productSelect(row, 1).inputValue()) !== '');
  await companySelect.selectOption(COMPANY_B);
  await env.page.waitForFunction(() => {
    const options = [...document.querySelectorAll('select[aria-label="第 1 行商品"] option')];
    return options.some((option) => (option.textContent ?? '').includes('乙公司商品一'));
  }, undefined, { timeout: 8000 });
  const optionsAfterSwitch = await productSelect(row, 1).locator('option').allTextContents();
  check(
    'read-switch-company-isolation',
    (await productSelect(row, 1).inputValue()) === '' &&
      env.state.productGets.some((query) => query.companyId === COMPANY_B) &&
      env.state.productGets.every((query) => query.limit === '50') &&
      optionsAfterSwitch.some((text) => text.includes('乙公司商品一')) &&
      !optionsAfterSwitch.some((text) => text.includes('同名商品')),
    JSON.stringify({ gets: env.state.productGets, optionsAfterSwitch }),
  );
  await env.context.close();
} catch (error) {
  failures.push({ name: 'read-company-switch-exception', detail: String(error?.stack ?? error) });
}

/* ---------------- E. 搜索/新建输入回车与中文输入确认不写外层订单；未完成新增面板阻断提交 ---------------- */
try {
  const env = await createEnv({
    me: meWith([PURCHASE_SCOPE, { domain: 'product', actions: ['read', 'create'] }]),
  });
  const { page, state } = env;
  const dialog = await openPurchaseForm(page);
  await waitForOption(page, '同名商品');
  const row = dialog.locator('.line-card').first();

  // 按钮仍保持标准键盘可达：Enter 打开新增面板、Space 关闭面板，不触发外层写入。
  await row.getByRole('button', { name: '新增商品', exact: true }).focus();
  await page.keyboard.press('Enter');
  check('button-enter-opens-inline', (await row.getByLabel('新增商品名称').count()) === 1);
  await row.getByRole('button', { name: '取消新增', exact: true }).focus();
  await page.keyboard.press('Space');
  await page.waitForTimeout(100);
  check(
    'button-space-closes-inline',
    (await row.getByLabel('新增商品名称').count()) === 0 &&
      state.productPosts.length === 0 &&
      state.purchasePosts.length === 0,
  );

  const oldProductId = productIdFor(COMPANY_A, 1);
  const rowSelect = productSelect(row, 1);
  await rowSelect.selectOption(oldProductId);
  await dialog.locator('label').filter({ hasText: '供应商' }).locator('select').selectOption(SUPPLIER_ID);
  const lineInputs = row.locator('.fm.lines input');
  await lineInputs.nth(0).fill('11');
  await lineInputs.nth(1).fill('1');

  // 完整可提交订单下，在「搜索商品」按回车不得写任何单据/商品，草稿保持。
  const search = dialog.getByLabel('搜索商品');
  await search.focus();
  await search.press('Enter');
  await page.waitForTimeout(150);
  check(
    'search-enter-no-writes',
    state.productPosts.length === 0 && state.purchasePosts.length === 0,
    JSON.stringify({ products: state.productPosts.length, purchases: state.purchasePosts.length }),
  );
  check(
    'search-enter-keeps-draft',
    (await dialog.count()) === 1 &&
      (await rowSelect.inputValue()) === oldProductId &&
      (await lineInputs.nth(0).inputValue()) === '11' &&
      (await lineInputs.nth(1).inputValue()) === '1',
  );

  // 中文输入法真实组合确认（CDP IME composition + Enter）不得触发外层写入，输入与草稿保持。
  const cdp = await env.context.newCDPSession(page);
  const imeConfirm = async (locator, text) => {
    await locator.focus();
    await cdp.send('Input.imeSetComposition', { text, selectionStart: text.length, selectionEnd: text.length });
    await cdp.send('Input.dispatchKeyEvent', {
      type: 'keyDown',
      key: 'Enter',
      code: 'Enter',
      windowsVirtualKeyCode: 229,
      nativeVirtualKeyCode: 229,
      text: '\r',
    });
    await cdp.send('Input.dispatchKeyEvent', {
      type: 'keyUp',
      key: 'Enter',
      code: 'Enter',
      windowsVirtualKeyCode: 13,
      nativeVirtualKeyCode: 13,
    });
    await page.waitForTimeout(150);
  };

  await search.fill('');
  await imeConfirm(search, '无此');
  check(
    'ime-search-confirm-no-writes',
    state.productPosts.length === 0 &&
      state.purchasePosts.length === 0 &&
      (await dialog.count()) === 1 &&
      (await search.inputValue()).includes('无此') &&
      (await rowSelect.inputValue()) === oldProductId &&
      (await lineInputs.nth(0).inputValue()) === '11',
  );
  await search.fill('');

  // 已选旧商品、打开新增面板并填了待确认名称/单位，直接点「开单」必须被拦截并提示。
  await row.getByRole('button', { name: '新增商品', exact: true }).click();
  const pendingName = row.getByLabel('新增商品名称');
  await imeConfirm(pendingName, '待确认');
  check(
    'ime-inline-confirm-no-writes',
    state.productPosts.length === 0 &&
      state.purchasePosts.length === 0 &&
      (await dialog.count()) === 1 &&
      (await pendingName.inputValue()).includes('待确认'),
  );
  await pendingName.fill('待确认新商品');
  await row.getByLabel('新增商品单位').fill('个');
  await pendingName.press('Enter');
  await page.waitForTimeout(150);
  check(
    'inline-enter-complete-order-no-writes',
    state.productPosts.length === 0 && state.purchasePosts.length === 0 && (await dialog.count()) === 1,
  );

  await dialog.getByRole('button', { name: '开单', exact: true }).click();
  await dialog.getByText(/尚未完成的新增商品/).first().waitFor({ timeout: 3000 });
  const blockText = (await dialog.textContent()) ?? '';
  check(
    'pending-panel-blocks-order-click',
    state.productPosts.length === 0 &&
      state.purchasePosts.length === 0 &&
      (await rowSelect.inputValue()) === oldProductId &&
      (await pendingName.inputValue()) === '待确认新商品' &&
      blockText.includes('保存并选用') &&
      blockText.includes('取消新增'),
    JSON.stringify({ products: state.productPosts.length, purchases: state.purchasePosts.length }),
  );

  await page.evaluate(() => document.querySelector('[role="dialog"] form')?.requestSubmit());
  await page.waitForTimeout(120);
  check(
    'pending-panel-blocks-request-submit',
    state.productPosts.length === 0 && state.purchasePosts.length === 0 && (await dialog.count()) === 1,
  );

  await lineInputs.nth(0).focus();
  await page.keyboard.press('Enter');
  await page.waitForTimeout(120);
  check(
    'pending-panel-blocks-enter',
    state.productPosts.length === 0 && state.purchasePosts.length === 0 && (await dialog.count()) === 1,
  );

  // 取消新增后保留旧商品，原样提交采购单：0 个商品 POST、1 个采购 POST（旧商品）。
  await row.getByRole('button', { name: '取消新增', exact: true }).click();
  check(
    'cancel-pending-keeps-old-product',
    (await row.getByLabel('新增商品名称').count()) === 0 && (await rowSelect.inputValue()) === oldProductId,
  );
  await dialog.getByRole('button', { name: '开单', exact: true }).click();
  await waitForDialogGone(dialog);
  check(
    'cancel-pending-submits-old-product',
    state.productPosts.length === 0 &&
      state.purchasePosts.length === 1 &&
      state.purchasePosts[0].body?.lines?.[0]?.productId === oldProductId,
    JSON.stringify(state.purchasePosts),
  );
  await env.context.close();

  // 保存并选用后只提交新商品；新建商品可匹配搜索复用，不污染无匹配搜索。
  const saveEnv = await createEnv({
    me: meWith([PURCHASE_SCOPE, { domain: 'product', actions: ['read', 'create'] }]),
  });
  const saveDialog = await openPurchaseForm(saveEnv.page);
  await waitForOption(saveEnv.page, '同名商品');
  const saveRow = saveDialog.locator('.line-card').first();
  const saveSelect = productSelect(saveRow, 1);
  await saveSelect.selectOption(oldProductId);
  await saveDialog.locator('label').filter({ hasText: '供应商' }).locator('select').selectOption(SUPPLIER_ID);
  const saveInputs = saveRow.locator('.fm.lines input');
  await saveInputs.nth(0).fill('11');
  await saveInputs.nth(1).fill('1');
  await saveRow.getByRole('button', { name: '新增商品', exact: true }).click();
  await saveRow.getByLabel('新增商品名称').fill('选用新商品');
  await saveRow.getByLabel('新增商品单位').fill('件');
  await saveRow.getByRole('button', { name: '保存并选用', exact: true }).click();
  await saveEnv.page.waitForFunction(
    (oldId) => {
      const select = document.querySelector('select[aria-label="第 1 行商品"]');
      return Boolean(select && select.value && select.value !== oldId);
    },
    oldProductId,
    { timeout: 8000 },
  );
  const savedNew = saveEnv.state.products[saveEnv.state.products.length - 1];
  check(
    'save-inline-selects-new-only',
    saveEnv.state.productPosts.length === 1 &&
      saveEnv.state.purchasePosts.length === 0 &&
      (await saveSelect.inputValue()) === savedNew.id &&
      (await saveRow.getByLabel('新增商品名称').count()) === 0,
    JSON.stringify({ savedNew, value: await saveSelect.inputValue() }),
  );
  const saveSearch = saveDialog.getByLabel('搜索商品');
  await saveSearch.fill('无此商品');
  await saveDialog.getByText('没有匹配的商品').first().waitFor({ timeout: 5000 });
  const selectedNoResultOptions = await productOptions(saveRow, 1);
  check(
    'no-result-keeps-selected-only',
    selectedNoResultOptions.length === 1 && selectedNoResultOptions[0].text.includes('选用新商品'),
    JSON.stringify(selectedNoResultOptions),
  );
  await saveSelect.selectOption('');
  check(
    'no-result-created-does-not-pollute',
    (await productOptions(saveRow, 1)).length === 0,
  );
  await saveSearch.fill('选用新商品');
  await waitForOption(saveEnv.page, '选用新商品');
  const matchedCreated = await productOptions(saveRow, 1);
  check(
    'created-product-matches-search',
    matchedCreated.length === 1 && matchedCreated[0].value === savedNew.id,
    JSON.stringify(matchedCreated),
  );
  await saveSelect.selectOption(savedNew.id);
  await saveDialog.getByRole('button', { name: '开单', exact: true }).click();
  await waitForDialogGone(saveDialog);
  check(
    'save-inline-submits-new-product',
    saveEnv.state.productPosts.length === 1 &&
      saveEnv.state.purchasePosts.length === 1 &&
      saveEnv.state.purchasePosts[0].body?.lines?.[0]?.productId === savedNew.id,
    JSON.stringify(saveEnv.state.purchasePosts),
  );
  await saveEnv.context.close();
} catch (error) {
  failures.push({ name: 'keyboard-inline-guard-exception', detail: String(error?.stack ?? error) });
}

/* ---------------- F. 候选选项只来自当前公司当前页 + 该行已选 + 新建，失败不保留旧目录 ---------------- */
try {
  const env = await createEnv({
    me: meWith([PURCHASE_SCOPE, { domain: 'product', actions: ['read', 'create'] }]),
  });
  const { page, state } = env;
  const dialog = await openPurchaseForm(page);
  await waitForOption(page, '同名商品');
  const row = dialog.locator('.line-card').first();
  const select = productSelect(row, 1);
  const firstPageOptions = await productOptions(row, 1);
  check('options-first-page-50', firstPageOptions.length === 50, JSON.stringify(firstPageOptions.length));

  // 已选商品跨页保留，但旧页其余商品不再作为候选。
  await select.selectOption(productIdFor(COMPANY_A, 1));
  await dialog.getByRole('button', { name: '下一页商品', exact: true }).click();
  await waitForOption(page, '合成商品 051');
  const page2Options = await productOptions(row, 1);
  check(
    'options-next-page-50-plus-selected',
    page2Options.length === 51 &&
      page2Options.some((option) => option.value === productIdFor(COMPANY_A, 1)) &&
      page2Options.some((option) => option.text.includes('合成商品 051')) &&
      !page2Options.some((option) => option.text.includes('合成商品 101')),
    JSON.stringify(page2Options.length),
  );
  check('selected-cross-page-retained', (await select.inputValue()) === productIdFor(COMPANY_A, 1));
  await select.selectOption('');
  const page2BlankOptions = await productOptions(row, 1);
  check('options-next-page-50', page2BlankOptions.length === 50, JSON.stringify(page2BlankOptions.length));

  // 无匹配：空白行不能出现旧页/已加载目录。
  const search = dialog.getByLabel('搜索商品');
  await search.fill('无此商品');
  await dialog.getByText('没有匹配的商品').first().waitFor({ timeout: 5000 });
  check('options-no-result-empty', (await productOptions(row, 1)).length === 0);

  // 搜索命中 1 条时不能混入旧页/session 已加载目录。
  await search.fill('合成商品 201');
  await waitForOption(page, '合成商品 201');
  const searchOptions = await productOptions(row, 1);
  check(
    'options-search-201-only-one',
    searchOptions.length === 1 && searchOptions[0].text.includes('合成商品 201'),
    JSON.stringify(searchOptions),
  );

  // 清空搜索回到第一页 50 条。
  await search.fill('');
  await waitForOption(page, '同名商品');
  check('options-back-first-page-50', (await productOptions(row, 1)).length === 50);

  // 刷新失败：绝不能保留可选旧目录。用未缓存关键词触发真实失败查询。
  state.listMode = 'error';
  await search.fill('无此商品二');
  await dialog.getByText('商品列表加载失败').first().waitFor({ timeout: 5000 });
  check(
    'options-error-hides-old-directory',
    (await productOptions(row, 1)).length === 0,
    JSON.stringify(await productOptions(row, 1)),
  );
  state.listMode = 'success';
  await dialog.getByRole('button', { name: '重试', exact: true }).click();
  await dialog.getByText('没有匹配的商品').first().waitFor({ timeout: 5000 });
  check('options-retry-no-result-empty', (await productOptions(row, 1)).length === 0);

  // 已选商品在刷新失败时仍保留为当前行选中项，但旧目录其余项不可选。
  await search.fill('');
  await waitForOption(page, '同名商品');
  await select.selectOption(productIdFor(COMPANY_A, 1));
  state.listMode = 'error';
  await search.fill('无此商品三');
  await dialog.getByText('商品列表加载失败').first().waitFor({ timeout: 5000 });
  const errorSelectedOptions = await productOptions(row, 1);
  check(
    'options-error-keeps-only-selected',
    errorSelectedOptions.length === 1 &&
      errorSelectedOptions[0].value === productIdFor(COMPANY_A, 1) &&
      errorSelectedOptions[0].text.includes('同名商品'),
    JSON.stringify(errorSelectedOptions),
  );
  check('options-no-page-errors', env.pageErrors.length === 0, JSON.stringify(env.pageErrors));
  await env.context.close();
} catch (error) {
  failures.push({ name: 'options-scope-exception', detail: String(error?.stack ?? error) });
}

/* ---------------- G. 多新增面板互不误关；建档忙时不能删行/改选/覆盖其他行草稿 ---------------- */
try {
  const env = await createEnv({
    me: meWith([PURCHASE_SCOPE, { domain: 'product', actions: ['read', 'create'] }]),
  });
  const { page, state } = env;
  const dialog = await openPurchaseForm(page);
  await waitForOption(page, '同名商品');
  const row1 = dialog.locator('.line-card').nth(0);
  const row2 = dialog.locator('.line-card').nth(1);
  const product1Id = productIdFor(COMPANY_A, 1);
  const product2Id = productIdFor(COMPANY_A, 2);
  await productSelect(row1, 1).selectOption(product1Id);
  await row1.locator('.fm.lines input').nth(0).fill('11');
  await row1.locator('.fm.lines input').nth(1).fill('1');
  await dialog.locator('label').filter({ hasText: '供应商' }).locator('select').selectOption(SUPPLIER_ID);
  await dialog.getByRole('button', { name: '+ 加一行商品', exact: true }).click();
  await productSelect(row2, 2).selectOption(product2Id);
  await row2.locator('.fm.lines input').nth(0).fill('22');
  await row2.locator('.fm.lines input').nth(1).fill('2');

  // 同时打开两行新增面板，Esc 只关当前行。
  await row1.getByRole('button', { name: '新增商品', exact: true }).click();
  await row1.getByLabel('新增商品名称').fill('行一新商品');
  await row1.getByLabel('新增商品单位').fill('个');
  await row2.getByRole('button', { name: '新增商品', exact: true }).click();
  await row2.getByLabel('新增商品名称').fill('行二新商品');
  await row2.getByLabel('新增商品单位').fill('件');
  await row1.getByLabel('新增商品名称').press('Escape');
  await page.waitForTimeout(100);
  check(
    'multi-escape-closes-only-active',
    (await row1.getByLabel('新增商品名称').count()) === 0 &&
      (await row2.getByLabel('新增商品名称').inputValue()) === '行二新商品',
  );
  await row1.getByRole('button', { name: '新增商品', exact: true }).click();
  check('multi-escape-keeps-own-draft', (await row1.getByLabel('新增商品名称').inputValue()) === '行一新商品');
  await row1.getByRole('button', { name: '取消新增', exact: true }).click();
  check(
    'multi-cancel-closes-only-active',
    (await row1.getByLabel('新增商品名称').count()) === 0 &&
      (await row2.getByLabel('新增商品名称').inputValue()) === '行二新商品',
  );
  await row1.getByRole('button', { name: '新增商品', exact: true }).click();
  await row1.getByLabel('新增商品名称').fill('行一新商品');
  await row1.getByLabel('新增商品单位').fill('个');

  // 第二行建档忙：不能删发起行、不能改选商品、不能误关/重置其它行面板。
  state.productCreateHold = true;
  state.productCreateArrived = new Promise((resolve) => {
    state.productCreateArrivedResolve = resolve;
  });
  state.productCreateGate = new Promise((resolve) => {
    state.resolveProductCreateGate = resolve;
  });
  await row2.getByRole('button', { name: '保存并选用', exact: true }).evaluate((button) => {
    button.click();
    button.click();
  });
  await state.productCreateArrived;
  const row1Delete = row1.getByRole('button', { name: '删除', exact: true });
  const row2Delete = row2.getByRole('button', { name: '删除', exact: true });
  check('multi-busy-one-product-post', state.productPosts.length === 1);
  check(
    'busy-disables-delete-select-and-other-panel-actions',
    (await row1Delete.isDisabled()) &&
      (await row2Delete.isDisabled()) &&
      (await productSelect(row1, 1).isDisabled()) &&
      (await productSelect(row2, 2).isDisabled()) &&
      (await row1.getByRole('button', { name: '取消新增', exact: true }).isDisabled()),
  );
  check(
    'busy-preserves-other-panel-draft',
    (await row1.getByLabel('新增商品名称').inputValue()) === '行一新商品' &&
      (await row2.getByLabel('新增商品名称').inputValue()) === '行二新商品',
  );
  await row2Delete.evaluate((button) => button.click());
  await page.keyboard.press('Escape');
  await page.mouse.click(5, 5);
  await page.waitForTimeout(120);
  check(
    'busy-blocks-delete-close-and-keeps-lines',
    (await dialog.count()) === 1 &&
      (await dialog.locator('.line-card').count()) === 2 &&
      (await row1.getByLabel('新增商品名称').count()) === 1 &&
      (await row2.getByLabel('新增商品名称').count()) === 1,
  );
  state.resolveProductCreateGate();
  await page.waitForFunction(
    (oldId) => {
      const select = document.querySelectorAll('.line-card')[1]?.querySelector('select[aria-label="第 2 行商品"]');
      return Boolean(select && select.value && select.value !== oldId);
    },
    product2Id,
    { timeout: 8000 },
  );
  await waitForEnabled(page, '开单');
  const createdB = state.products[state.products.length - 1];
  check(
    'multi-busy-success-backfills-only-initiating-row',
    (await productSelect(row2, 2).inputValue()) === createdB.id &&
      (await productSelect(row1, 1).inputValue()) === product1Id &&
      (await row1.getByLabel('新增商品名称').inputValue()) === '行一新商品' &&
      (await row2.getByLabel('新增商品名称').count()) === 0 &&
      (await dialog.locator('.line-card').count()) === 2,
    JSON.stringify({ row1: await productSelect(row1, 1).inputValue(), row2: await productSelect(row2, 2).inputValue() }),
  );
  await dialog.getByRole('button', { name: '开单', exact: true }).click();
  await dialog.getByText(/尚未完成的新增商品/).first().waitFor({ timeout: 3000 });
  check(
    'multi-open-panel-blocks-order',
    state.purchasePosts.length === 0 && state.productPosts.length === 1,
  );
  await row1.getByRole('button', { name: '取消新增', exact: true }).click();
  await dialog.getByRole('button', { name: '开单', exact: true }).click();
  await waitForDialogGone(dialog);
  check(
    'multi-submit-uses-old-and-new-without-extra-create',
    state.productPosts.length === 1 &&
      state.purchasePosts.length === 1 &&
      state.purchasePosts[0].body?.lines?.[0]?.productId === product1Id &&
      state.purchasePosts[0].body?.lines?.[1]?.productId === createdB.id,
    JSON.stringify(state.purchasePosts),
  );
  check('multi-no-page-errors', env.pageErrors.length === 0, JSON.stringify(env.pageErrors));
  await env.context.close();
} catch (error) {
  failures.push({ name: 'multi-panel-busy-exception', detail: String(error?.stack ?? error) });
}

await browser.close();
server.close();
if (failures.length > 0) {
  console.error(JSON.stringify({ failures }, null, 2));
  process.exitCode = 1;
} else {
  console.log(JSON.stringify({ ok: true, scenarios: 7 }));
}
