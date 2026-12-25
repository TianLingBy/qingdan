// 内部交易 N 单到货确认商品映射真实浏览器回归（静态 dist + 路由拦截合成数据）。
// 覆盖：接收公司商品必须以逐源显式选择提交（同名同编号不自动合并）、未选/重复目标被拦截、
// 服务端报错保留映射可重试、显式新建接收公司商品后映射并到货、无 product.read 时禁止到货。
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
const FROM = '01900000-0000-7000-8000-000000000001';
const TO = '01900000-0000-7000-8000-000000000002';
const SRC1 = '01900000-0000-7000-8000-000000000101';
const SRC2 = '01900000-0000-7000-8000-000000000102';
const TGT1 = '01900000-0000-7000-8000-000000000201';
const TGT2 = '01900000-0000-7000-8000-000000000202';
const TGT3 = '01900000-0000-7000-8000-000000000203';
const NEW_TGT = '01900000-0000-7000-8000-000000000204';
const BATCH_ID = '01900000-0000-7000-8000-000000000401';

const product = (id, companyId, name, productNo, unit = '箱', specification = '') => ({
  id,
  tenantId: 't1',
  companyId,
  productNo,
  name,
  aliases: [],
  specification,
  unit,
  defaultSalePrice: null,
  version: 1,
  createdAt: '2026-11-08T00:00:00.000Z',
  updatedAt: '2026-11-08T00:00:00.000Z',
});
const SOURCE_PRODUCTS = [
  product(SRC1, FROM, '不锈钢合页', 'P-1', '箱', '50/箱'),
  product(SRC2, FROM, '铝合金拉手', 'P-2', '个', '10/包'),
];
const TARGET_PRODUCTS = [
  product(TGT1, TO, '不锈钢合页', 'P-1', '箱', '50/箱'),
  product(TGT2, TO, '不锈钢合页', 'P-1', '箱', '20/箱'),
  product(TGT3, TO, '铝合金拉手', 'P-2', '个', '10/包'),
];
const deferred = () => {
  let resolve;
  const promise = new Promise((done) => {
    resolve = done;
  });
  return { promise, resolve };
};
const BATCH = {
  id: BATCH_ID,
  tenantId: 't1',
  companyId: FROM,
  productId: SRC1,
  productName: '不锈钢合页',
  batchNo: 'BATCH-001',
  lockedUnitCost: '8',
  inboundQty: '100',
  referencedQty: '0',
  availableQty: '60',
  inTransitQty: '40',
  pendingExecutionQty: '0',
  custodianId: 'e1',
  createdAt: '2026-11-08T00:00:00.000Z',
  splitFromBatchId: null,
  splitOrderId: null,
  heldByProcessorId: null,
};
const ORDER = {
  id: 'n1',
  tenantId: 't1',
  fromCompanyId: FROM,
  fromCompanyName: '发出公司',
  toCompanyId: TO,
  toCompanyName: '接收公司',
  orderNo: 'N-0001-20261108-0001',
  status: '在途',
  handlerId: 'e1',
  lines: [
    { productId: SRC1, batchIds: [BATCH_ID], qty: '10', unitPrice: '12.5', amount: '125' },
    { productId: SRC2, batchIds: [BATCH_ID], qty: '5', unitPrice: '4', amount: '20' },
  ],
  internalPrice: '145',
  inTransitQty: '15',
  version: 2,
  createdAt: '2026-11-08T02:00:00.000Z',
  updatedAt: '2026-11-08T03:00:00.000Z',
  cancelable: { allowed: false, reason: 'has_downstream' },
};
const ORDER_SINGLE = {
  ...ORDER,
  id: 'n2',
  orderNo: 'N-0001-20261108-0002',
  lines: [{ productId: SRC1, batchIds: [BATCH_ID], qty: '10', unitPrice: '12.5', amount: '125' }],
  internalPrice: '125',
  inTransitQty: '10',
  version: 2,
};
const ORDER_OTHER = {
  ...ORDER_SINGLE,
  id: 'n3',
  orderNo: 'N-0001-20261108-0003',
  lines: [{ productId: SRC1, batchIds: [BATCH_ID], qty: '10', unitPrice: '12.5', amount: '125' }],
};
const ME_FULL = {
  employeeId: 'e1',
  tenantId: 't1',
  displayName: '张明',
  companyIds: [FROM, TO],
  isOwner: false,
  scope: [
    { domain: 'internal_trade', actions: ['read', 'create', 'update', 'delete', 'ship', 'approve'] },
    { domain: 'product', actions: ['read', 'create'] },
    { domain: 'inventory_qty', actions: ['read'] },
  ],
  entries: [],
};
const ME_NO_PRODUCT_READ = {
  ...ME_FULL,
  scope: [
    { domain: 'internal_trade', actions: ['read', 'approve'] },
    { domain: 'inventory_qty', actions: ['read'] },
  ],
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

async function makeScenario({ me, orders, targets, sources = SOURCE_PRODUCTS, receiveMode = 'success' }) {
  const context = await browser.newContext({ viewport: { width: 1400, height: 1000 } });
  const pageErrors = [];
  const receiveCalls = [];
  const createProductCalls = [];
  const productQueries = [];
  const productDetailQueries = [];
  const state = {
    orders: structuredClone(orders),
    targets: structuredClone(targets),
    sources: structuredClone(sources),
    receiveMode,
    createMode: 'success',
    createGate: null,
    receiveGate: null,
  };
  const productPage = (all, searchParams) => {
    const companyId = searchParams.get('companyId');
    const keyword = (searchParams.get('keyword') ?? '').trim();
    const limit = Number(searchParams.get('limit') ?? 50);
    const offset = Number(searchParams.get('cursor') ?? 0);
    const filtered = keyword
      ? all.filter(
          (item) => item.name.includes(keyword) || item.aliases.some((alias) => alias.includes(keyword)),
        )
      : all;
    const items = filtered.slice(offset, offset + limit);
    const nextCursor = offset + limit < filtered.length ? String(offset + limit) : null;
    return { items, nextCursor, companyId };
  };
  await context.route('**/api/**', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const method = request.method();
    const json = (status, payload) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(payload) });
    if (url.pathname === '/api/v1/auth/me') return json(200, me);
    if (url.pathname === '/api/v1/todos') return json(200, { items: [] });
    if (url.pathname === '/api/v1/companies') {
      return json(200, {
        items: [
          { id: FROM, name: '发出公司', code: '0001' },
          { id: TO, name: '接收公司', code: '0002' },
        ],
        nextCursor: null,
      });
    }
    if (url.pathname === '/api/v1/products' && method === 'GET') {
      const companyId = url.searchParams.get('companyId');
      productQueries.push(companyId ?? '');
      const all = companyId === TO ? state.targets : state.sources;
      const page = productPage(all, url.searchParams);
      return json(200, { items: page.items, nextCursor: page.nextCursor });
    }
    if (/^\/api\/v1\/products\/[^/]+$/.test(url.pathname) && method === 'GET') {
      const id = url.pathname.split('/').pop();
      productDetailQueries.push(id);
      const found = [...state.sources, ...state.targets].find((item) => item.id === id);
      return found
        ? json(200, found)
        : json(404, { code: 'NOT_FOUND', message: '商品不存在' });
    }
    if (url.pathname === '/api/v1/products' && method === 'POST') {
      const body = request.postDataJSON();
      createProductCalls.push(body);
      const gate = state.createGate;
      if (gate) await gate.promise;
      if (state.createMode === 'fail') {
        return json(422, { code: 'VALIDATION_FAILED', message: '模拟新建失败：商品编号重复', details: {} });
      }
      const created = product(NEW_TGT, body.companyId, body.name, body.productNo ?? null, body.unit);
      state.targets = [...state.targets, created];
      return json(201, created);
    }
    if (url.pathname === '/api/v1/internal-trade-orders' && method === 'GET') {
      return json(200, { items: state.orders, nextCursor: null });
    }
    if (url.pathname === '/api/v1/inventory/batches' && method === 'GET') {
      return json(200, { items: [BATCH], nextCursor: null });
    }
    if (/^\/api\/v1\/internal-trade-orders\/[^/]+$/.test(url.pathname) && method === 'GET') {
      const id = url.pathname.split('/').pop();
      const found = state.orders.find((order) => order.id === id);
      return found ? json(200, found) : json(404, { code: 'NOT_FOUND', message: '内部交易单不存在' });
    }
    if (/^\/api\/v1\/internal-trade-orders\/[^/]+\/receive$/.test(url.pathname) && method === 'POST') {
      const id = url.pathname.split('/').slice(-2)[0];
      const body = request.postDataJSON();
      const ifMatch = request.headers()['if-match'] ?? null;
      receiveCalls.push({ id, ifMatch, body });
      const gate = state.receiveGate;
      if (gate) await gate.promise;
      if (state.receiveMode === 'fail-once') {
        state.receiveMode = 'success';
        return json(422, { code: 'VALIDATION_FAILED', message: '模拟接收失败：目标商品不属于接收公司', details: {} });
      }
      const index = state.orders.findIndex((order) => order.id === id);
      if (index < 0) return json(404, { code: 'NOT_FOUND', message: '内部交易单不存在' });
      const updated = { ...state.orders[index], status: '已完成', version: state.orders[index].version + 1 };
      state.orders = state.orders.map((order) => (order.id === id ? updated : order));
      return json(200, updated);
    }
    if (method === 'GET') return json(200, { items: [], nextCursor: null });
    return json(200, { ok: true });
  });
  const page = await context.newPage();
  page.on('pageerror', (error) => pageErrors.push(String(error)));
  return { context, page, state, pageErrors, receiveCalls, createProductCalls, productQueries, productDetailQueries };
}

async function openReceivePanel(page, order) {
  await page.goto(`${base}/internal-trades`, { waitUntil: 'networkidle' });
  await page.getByText(order.orderNo).first().waitFor({ timeout: 10000 });
  await page.getByText(order.orderNo).first().click();
  await page.getByRole('button', { name: '到货确认', exact: true }).waitFor({ timeout: 5000 });
  await page.getByRole('button', { name: '到货确认', exact: true }).click();
  const panel = page.locator('section[aria-label="到货商品对应"]');
  await panel.waitFor({ timeout: 5000 });
  return panel;
}

let context;
let scenario;
try {
  // 场景 A：两个源商品、接收公司有同名同编号重复商品；必须显式逐源选择且目标不能重复。
  scenario = await makeScenario({
    me: ME_FULL,
    orders: [ORDER],
    targets: TARGET_PRODUCTS,
    receiveMode: 'fail-once',
  });
  let { page, pageErrors, receiveCalls } = scenario;
  let panel = await openReceivePanel(page, ORDER);
  const selects = panel.locator('select');
  check('receive-panel-two-source-selects', (await selects.count()) === 2, String(await selects.count()));
  check(
    'receive-panel-explicit-empty-initial',
    (await selects.nth(0).inputValue()) === '' && (await selects.nth(1).inputValue()) === '',
  );
  const firstOptions = await selects.nth(0).locator('option').allTextContents();
  const sameNameOptions = firstOptions.filter(
    (text) => text.includes('不锈钢合页') && text.includes('P-1'),
  );
  check(
    'receive-target-shows-duplicate-same-name-options-distinguishable',
    sameNameOptions.length === 2 &&
      sameNameOptions[0] !== sameNameOptions[1] &&
      sameNameOptions.every((text) => text.includes('规格') && text.includes('ID')) &&
      sameNameOptions.some((text) => text.includes('50/箱')) &&
      sameNameOptions.some((text) => text.includes('20/箱')),
    JSON.stringify(firstOptions),
  );
  check('receive-no-auto-merge-not-auto-selected', (await selects.nth(0).inputValue()) === '');

  // 未选择就提交：本地拦截、不发请求、错误说清。
  await panel.getByRole('button', { name: '确认到货并转入接收公司', exact: true }).click();
  await panel.getByRole('alert').filter({ hasText: '请为本单每个发出方商品都选择接收公司的对应商品' }).waitFor({ timeout: 5000 });
  check('receive-missing-mapping-no-request', receiveCalls.length === 0, JSON.stringify(receiveCalls));
  check('receive-missing-mapping-keeps-select-empty', (await selects.nth(0).inputValue()) === '');

  // 只选一个源：仍拦截。
  await selects.nth(0).selectOption(TGT2);
  await panel.getByRole('button', { name: '确认到货并转入接收公司', exact: true }).click();
  check('receive-partial-mapping-no-request', receiveCalls.length === 0, JSON.stringify(receiveCalls));

  // 两个源都选同一个目标：重复目标被拦截。
  await selects.nth(1).selectOption(TGT2);
  await panel.getByRole('button', { name: '确认到货并转入接收公司', exact: true }).click();
  await panel.getByRole('alert').filter({ hasText: '同一个接收公司商品不能同时对应多个发出方商品' }).waitFor({ timeout: 5000 });
  check('receive-duplicate-target-no-request', receiveCalls.length === 0, JSON.stringify(receiveCalls));

  // 改为显式不同目标；首个请求模拟服务端失败，错误显示且映射保留，重试成功后提交正确映射体。
  await selects.nth(1).selectOption(TGT3);
  await panel.getByRole('button', { name: '确认到货并转入接收公司', exact: true }).click();
  await panel.getByRole('alert').filter({ hasText: '模拟接收失败' }).waitFor({ timeout: 5000 });
  check('receive-server-error-first-attempt', receiveCalls.length === 1, JSON.stringify(receiveCalls));
  check(
    'receive-request-body-if-match',
    receiveCalls[0]?.ifMatch === '"2"' &&
      receiveCalls[0]?.body?.confirm === true &&
      JSON.stringify(receiveCalls[0]?.body?.productMappings) ===
        JSON.stringify([
          { sourceProductId: SRC1, targetProductId: TGT2 },
          { sourceProductId: SRC2, targetProductId: TGT3 },
        ]),
    JSON.stringify(receiveCalls[0]),
  );
  check('receive-server-error-keeps-mapping', (await selects.nth(0).inputValue()) === TGT2 && (await selects.nth(1).inputValue()) === TGT3);
  await panel.getByRole('button', { name: '确认到货并转入接收公司', exact: true }).click();
  await panel.waitFor({ state: 'detached', timeout: 8000 });
  check('receive-retry-success-second-attempt', receiveCalls.length === 2, JSON.stringify(receiveCalls));
  check('receive-success-status-updated', scenario.state.orders[0]?.status === '已完成');
  check('receive-only-source-products-name-queried', (await page.locator('body').textContent())?.includes('已完成') === true);
  check('scenario-a-no-pageerrors', pageErrors.length === 0, JSON.stringify(pageErrors));
  await scenario.context.close();

  // 场景 B：显式新建接收公司商品后映射再下单——不会点按钮就自动建，也不会自动合并同名商品。
  scenario = await makeScenario({
    me: ME_FULL,
    orders: [ORDER_SINGLE],
    targets: TARGET_PRODUCTS,
  });
  ({ page, pageErrors, receiveCalls } = scenario);
  panel = await openReceivePanel(page, ORDER_SINGLE);
  const selectSingle = panel.locator('select').first();
  check('create-flow-select-initially-empty', (await selectSingle.inputValue()) === '');
  const createProductCalls = scenario.createProductCalls;
  check('create-flow-no-autocreate', createProductCalls.length === 0);
  await panel.getByRole('button', { name: '新建接收公司商品', exact: true }).click();
  check('create-flow-prefill-name-unit',
    (await panel.locator('label').filter({ hasText: '商品名称' }).locator('input').inputValue()) === '不锈钢合页' &&
      (await panel.locator('label').filter({ hasText: '单位' }).locator('input').inputValue()) === '箱',
  );
  check('create-flow-no-post-before-confirm', createProductCalls.length === 0, JSON.stringify(createProductCalls));
  // 未填编号点确认也可；这里填新编号并改名称，确保 POST 体明确带回接收公司。
  await panel.locator('label').filter({ hasText: '商品名称' }).locator('input').fill('接收专用合页');
  await panel.locator('label').filter({ hasText: '商品编号（可空）' }).locator('input').fill('NEW-1');
  await panel.getByRole('button', { name: '确认新建并映射', exact: true }).click();
  await panel.locator('select').first().waitFor({ state: 'visible' });
  await page.waitForFunction(
    (id) => document.querySelector('section[aria-label="到货商品对应"] select')?.value === id,
    NEW_TGT,
    { timeout: 5000 },
  );
  check('create-flow-product-post-body', createProductCalls.length === 1 &&
    createProductCalls[0]?.companyId === TO &&
    createProductCalls[0]?.name === '接收专用合页' &&
    createProductCalls[0]?.unit === '箱' &&
    createProductCalls[0]?.productNo === 'NEW-1',
    JSON.stringify(createProductCalls),
  );
  check('create-flow-mapping-selects-new-product', (await panel.locator('select').first().inputValue()) === NEW_TGT);
  await panel.getByRole('button', { name: '确认到货并转入接收公司', exact: true }).click();
  await panel.waitFor({ state: 'detached', timeout: 8000 });
  check(
    'create-flow-receive-uses-new-product',
    receiveCalls.length === 1 &&
      receiveCalls[0]?.ifMatch === '"2"' &&
      JSON.stringify(receiveCalls[0]?.body?.productMappings) ===
        JSON.stringify([{ sourceProductId: SRC1, targetProductId: NEW_TGT }]),
    JSON.stringify(receiveCalls[0]),
  );
  check('scenario-b-no-pageerrors', pageErrors.length === 0, JSON.stringify(pageErrors));
  await scenario.context.close();

  // 场景 C：没有 product.read 时不能读接收公司商品，到货按钮禁用并说明，不提交。
  scenario = await makeScenario({
    me: ME_NO_PRODUCT_READ,
    orders: [ORDER_SINGLE],
    targets: TARGET_PRODUCTS,
  });
  ({ page, pageErrors, receiveCalls } = scenario);
  panel = await openReceivePanel(page, ORDER_SINGLE);
  await panel.getByText('当前身份没有 product.read 权限，无法读取接收公司商品；请先让有权限的人配置接收公司商品。').waitFor({ timeout: 5000 });
  check('no-product-read-no-select', (await panel.locator('select').count()) === 0);
  const submitNoRead = panel.getByRole('button', { name: '确认到货并转入接收公司', exact: true });
  check('no-product-read-submit-disabled', await submitNoRead.isDisabled());
  check('no-product-read-no-request', receiveCalls.length === 0, JSON.stringify(receiveCalls));
  check('no-product-read-no-target-query', !scenario.productQueries.includes(TO), JSON.stringify(scenario.productQueries));
  check('scenario-c-no-pageerrors', pageErrors.length === 0, JSON.stringify(pageErrors));
  await scenario.context.close();

  // 场景 D：目标公司 260 个同名同编号商品；第 201 条必须可通过分页选中，标签能区分，且来源商品缺失时精确回填。
  const LATE_TARGET_201 = '01900000-0000-7000-8000-000000009201';
  const LATE_SOURCE = '01900000-0000-7000-8000-000000009401';
  const lateTargets = Array.from({ length: 260 }, (_, index) =>
    product(
      `01900000-0000-7000-8000-${String(9001 + index).padStart(12, '0')}`,
      TO,
      '同名合页',
      'SAME-NO',
      index % 2 === 0 ? '箱' : '包',
      `规格-${index + 1}`,
    ),
  );
  const LATE_ORDER = {
    ...ORDER_SINGLE,
    id: 'n-late',
    orderNo: 'N-0001-20261108-0004',
    lines: [
      { productId: LATE_SOURCE, batchIds: [BATCH_ID], qty: '3', unitPrice: '12.5', amount: '37.5' },
    ],
  };
  scenario = await makeScenario({
    me: ME_FULL,
    orders: [LATE_ORDER],
    targets: lateTargets,
    sources: [
      ...Array.from({ length: 55 }, (_, index) =>
        product(
          `01900000-0000-7000-8000-${String(9301 + index).padStart(12, '0')}`,
          FROM,
          `填充源商品${index + 1}`,
          `FILL-${index + 1}`,
        ),
      ),
      product(LATE_SOURCE, FROM, '后页源商品', 'SRC-LATE', '箱', '60/箱'),
    ],
  });
  ({ page, pageErrors, receiveCalls } = scenario);
  panel = await openReceivePanel(page, LATE_ORDER);
  for (let pageNo = 1; pageNo <= 4; pageNo += 1) {
    await panel.getByRole('button', { name: '下一页', exact: true }).click();
    await panel.getByText(`第 ${pageNo + 1} 页`, { exact: false }).waitFor({ timeout: 5000 });
  }
  const lateSelect = panel.locator('select').first();
  const lateOption = lateSelect.locator(`option[value="${LATE_TARGET_201}"]`);
  const lateOptionText = await lateOption.textContent();
  check(
    'late-product-201-label-distinguishable',
    lateOptionText !== null &&
      lateOptionText.includes('同名合页') &&
      lateOptionText.includes('SAME-NO') &&
      lateOptionText.includes('规格-201') &&
      lateOptionText.includes(LATE_TARGET_201),
    String(lateOptionText),
  );
  check(
    'late-source-product-backfilled-by-detail',
    scenario.productDetailQueries.includes(LATE_SOURCE) &&
      (await panel.textContent()).includes('后页源商品'),
    `${JSON.stringify(scenario.productDetailQueries)} / ${await panel.textContent()}`,
  );
  await lateSelect.selectOption(LATE_TARGET_201);
  await panel.getByRole('button', { name: '确认到货并转入接收公司', exact: true }).click();
  await panel.waitFor({ state: 'detached', timeout: 8000 });
  check(
    'late-product-selected-correct-id-no-create',
    receiveCalls.length === 1 &&
      JSON.stringify(receiveCalls[0]?.body?.productMappings) ===
        JSON.stringify([{ sourceProductId: LATE_SOURCE, targetProductId: LATE_TARGET_201 }]) &&
      scenario.createProductCalls.length === 0,
    JSON.stringify({ receiveCalls, createProductCalls: scenario.createProductCalls }),
  );
  check('scenario-d-no-pageerrors', pageErrors.length === 0, JSON.stringify(pageErrors));
  await scenario.context.close();

  // 场景 E：新建商品请求未结束时关闭再重开，旧成功回调不得替换新映射 / 清空新草稿 / 误报。
  scenario = await makeScenario({ me: ME_FULL, orders: [ORDER_SINGLE], targets: TARGET_PRODUCTS });
  ({ page, pageErrors, receiveCalls } = scenario);
  panel = await openReceivePanel(page, ORDER_SINGLE);
  await panel.locator('select').first().selectOption(TGT1);
  await panel.getByRole('button', { name: '新建接收公司商品', exact: true }).click();
  await panel.locator('label').filter({ hasText: '商品名称' }).locator('input').fill('旧草稿新建商品');
  const closeReopenGate = deferred();
  scenario.state.createGate = closeReopenGate;
  await panel.getByRole('button', { name: '确认新建并映射', exact: true }).click();
  await panel.getByRole('button', { name: '新建中…', exact: true }).waitFor({ timeout: 5000 });
  check(
    'create-pending-blocks-duplicate-and-receive',
    scenario.createProductCalls.length === 1 &&
      (await panel.getByRole('button', { name: '新建中…', exact: true }).isDisabled()) &&
      (await panel.getByRole('button', { name: '确认到货并转入接收公司', exact: true }).isDisabled()),
    JSON.stringify({
      calls: scenario.createProductCalls.length,
      createDisabled: await panel.getByRole('button', { name: '新建中…', exact: true }).isDisabled(),
      receiveDisabled: await panel.getByRole('button', { name: '确认到货并转入接收公司', exact: true }).isDisabled(),
    }),
  );
  await panel.getByRole('button', { name: '取消到货确认', exact: true }).click();
  await panel.waitFor({ state: 'detached', timeout: 5000 });
  await page.getByRole('button', { name: '到货确认', exact: true }).click();
  panel = page.locator('section[aria-label="到货商品对应"]');
  await panel.waitFor({ timeout: 5000 });
  await panel.locator('select').first().selectOption(TGT2);
  await panel.getByRole('button', { name: '新建接收公司商品', exact: true }).click();
  const keptNameInput = panel.locator('label').filter({ hasText: '商品名称' }).locator('input');
  await keptNameInput.fill('重开后保留的新草稿');
  const closeReopenResponse = page.waitForResponse(
    (response) =>
      response.url().endsWith('/api/v1/products') &&
      response.request().method() === 'POST',
  );
  closeReopenGate.resolve();
  scenario.state.createGate = null;
  await closeReopenResponse;
  await page.waitForTimeout(150);
  check(
    'stale-create-success-keeps-reopened-draft',
    (await panel.locator('select').first().inputValue()) === TGT2 &&
      (await keptNameInput.inputValue()) === '重开后保留的新草稿' &&
      (await panel.getByRole('alert').count()) === 0 &&
      scenario.createProductCalls.length === 1,
    JSON.stringify({
      mapping: await panel.locator('select').first().inputValue(),
      name: await keptNameInput.inputValue(),
      alerts: await panel.getByRole('alert').allTextContents(),
    }),
  );
  check('scenario-e-no-pageerrors', pageErrors.length === 0, JSON.stringify(pageErrors));
  await scenario.context.close();

  // 场景 F：同源商品切到另一单后，旧新建失败回调不得误报到新单或清掉新草稿。
  scenario = await makeScenario({
    me: ME_FULL,
    orders: [ORDER_SINGLE, ORDER_OTHER],
    targets: TARGET_PRODUCTS,
  });
  ({ page, pageErrors, receiveCalls } = scenario);
  panel = await openReceivePanel(page, ORDER_SINGLE);
  await panel.locator('select').first().selectOption(TGT1);
  await panel.getByRole('button', { name: '新建接收公司商品', exact: true }).click();
  await panel.locator('label').filter({ hasText: '商品名称' }).locator('input').fill('第一单待建');
  scenario.state.createMode = 'fail';
  const switchCreateGate = deferred();
  scenario.state.createGate = switchCreateGate;
  await panel.getByRole('button', { name: '确认新建并映射', exact: true }).click();
  await panel.getByRole('button', { name: '新建中…', exact: true }).waitFor({ timeout: 5000 });
  await page.getByText(ORDER_OTHER.orderNo).first().click();
  await page.locator('section.card.detail').filter({ hasText: ORDER_OTHER.orderNo }).waitFor({ timeout: 5000 });
  await page.getByRole('button', { name: '到货确认', exact: true }).click();
  panel = page.locator('section[aria-label="到货商品对应"]');
  await panel.waitFor({ timeout: 5000 });
  await panel.locator('select').first().selectOption(TGT2);
  await panel.getByRole('button', { name: '新建接收公司商品', exact: true }).click();
  const otherNameInput = panel.locator('label').filter({ hasText: '商品名称' }).locator('input');
  await otherNameInput.fill('第二单保留草稿');
  const switchCreateResponse = page.waitForResponse(
    (response) =>
      response.url().endsWith('/api/v1/products') &&
      response.request().method() === 'POST',
  );
  switchCreateGate.resolve();
  scenario.state.createGate = null;
  await switchCreateResponse;
  await page.waitForTimeout(150);
  check(
    'stale-create-error-does-not-touch-switched-order-draft',
    (await panel.locator('select').first().inputValue()) === TGT2 &&
      (await otherNameInput.inputValue()) === '第二单保留草稿' &&
      (await panel.getByRole('alert').count()) === 0 &&
      scenario.createProductCalls.length === 1 &&
      receiveCalls.length === 0,
    JSON.stringify({
      mapping: await panel.locator('select').first().inputValue(),
      name: await otherNameInput.inputValue(),
      alerts: await panel.getByRole('alert').allTextContents(),
      createCalls: scenario.createProductCalls.length,
    }),
  );
  check('scenario-f-no-pageerrors', pageErrors.length === 0, JSON.stringify(pageErrors));
  await scenario.context.close();

  // 场景 G：同一单里切换源商品的新建草稿后，旧新建成功回调不得回写或清空新草稿。
  scenario = await makeScenario({ me: ME_FULL, orders: [ORDER], targets: TARGET_PRODUCTS });
  ({ page, pageErrors, receiveCalls } = scenario);
  panel = await openReceivePanel(page, ORDER);
  const twoSelects = panel.locator('select');
  await twoSelects.nth(0).selectOption(TGT1);
  await twoSelects.nth(1).selectOption(TGT3);
  await panel.getByRole('button', { name: '新建接收公司商品', exact: true }).nth(0).click();
  await panel.locator('label').filter({ hasText: '商品名称' }).locator('input').fill('源一旧草稿');
  const switchProductGate = deferred();
  scenario.state.createGate = switchProductGate;
  await panel.getByRole('button', { name: '确认新建并映射', exact: true }).click();
  await panel.getByRole('button', { name: '新建中…', exact: true }).waitFor({ timeout: 5000 });
  await panel.getByRole('button', { name: '新建接收公司商品', exact: true }).nth(1).click();
  const sourceTwoInput = panel.locator('label').filter({ hasText: '商品名称' }).locator('input');
  await sourceTwoInput.fill('源二新草稿');
  const switchProductResponse = page.waitForResponse(
    (response) =>
      response.url().endsWith('/api/v1/products') &&
      response.request().method() === 'POST',
  );
  switchProductGate.resolve();
  scenario.state.createGate = null;
  await switchProductResponse;
  await page.waitForTimeout(150);
  check(
    'stale-create-success-does-not-clear-other-source-draft',
    (await twoSelects.nth(0).inputValue()) === TGT1 &&
      (await twoSelects.nth(1).inputValue()) === TGT3 &&
      (await sourceTwoInput.inputValue()) === '源二新草稿' &&
      (await panel.getByRole('alert').count()) === 0 &&
      scenario.createProductCalls.length === 1,
    JSON.stringify({
      mapping0: await twoSelects.nth(0).inputValue(),
      mapping1: await twoSelects.nth(1).inputValue(),
      name: await sourceTwoInput.inputValue(),
      alerts: await panel.getByRole('alert').allTextContents(),
    }),
  );
  check('scenario-g-no-pageerrors', pageErrors.length === 0, JSON.stringify(pageErrors));
  await scenario.context.close();

  // 场景 H：到货确认在途时切到同源商品另一单，旧成功回调不得清掉新单的映射或隐藏面板。
  scenario = await makeScenario({
    me: ME_FULL,
    orders: [ORDER_SINGLE, ORDER_OTHER],
    targets: TARGET_PRODUCTS,
  });
  ({ page, pageErrors, receiveCalls } = scenario);
  panel = await openReceivePanel(page, ORDER_SINGLE);
  await panel.locator('select').first().selectOption(TGT1);
  const receiveGate = deferred();
  scenario.state.receiveGate = receiveGate;
  await panel.getByRole('button', { name: '确认到货并转入接收公司', exact: true }).click();
  await panel.getByRole('button', { name: '到货确认中…', exact: true }).waitFor({ timeout: 5000 });
  await page.getByText(ORDER_OTHER.orderNo).first().click();
  await page.locator('section.card.detail').filter({ hasText: ORDER_OTHER.orderNo }).waitFor({ timeout: 5000 });
  await page.getByRole('button', { name: '到货确认', exact: true }).click();
  panel = page.locator('section[aria-label="到货商品对应"]');
  await panel.waitFor({ timeout: 5000 });
  await panel.locator('select').first().selectOption(TGT2);
  const receiveResponse = page.waitForResponse(
    (response) =>
      /\/api\/v1\/internal-trade-orders\/[^/]+\/receive$/.test(response.url()) &&
      response.request().method() === 'POST',
  );
  receiveGate.resolve();
  scenario.state.receiveGate = null;
  await receiveResponse;
  await page.waitForTimeout(150);
  check(
    'stale-receive-success-keeps-switched-order-mapping',
    (await panel.count()) === 1 &&
      (await panel.locator('select').first().inputValue()) === TGT2 &&
      (await panel.getByRole('alert').count()) === 0 &&
      receiveCalls.length === 1,
    JSON.stringify({
      panelCount: await panel.count(),
      mapping: await panel.locator('select').first().inputValue(),
      alerts: await panel.getByRole('alert').allTextContents(),
      receiveCalls,
    }),
  );
  check('scenario-h-no-pageerrors', pageErrors.length === 0, JSON.stringify(pageErrors));
  await scenario.context.close();

  // 场景 I：到货确认失败回调在切单后到达，不得把旧错误显示到新单。
  scenario = await makeScenario({
    me: ME_FULL,
    orders: [ORDER_SINGLE, ORDER_OTHER],
    targets: TARGET_PRODUCTS,
    receiveMode: 'fail-once',
  });
  ({ page, pageErrors, receiveCalls } = scenario);
  panel = await openReceivePanel(page, ORDER_SINGLE);
  await panel.locator('select').first().selectOption(TGT1);
  const failedReceiveGate = deferred();
  scenario.state.receiveGate = failedReceiveGate;
  await panel.getByRole('button', { name: '确认到货并转入接收公司', exact: true }).click();
  await panel.getByRole('button', { name: '到货确认中…', exact: true }).waitFor({ timeout: 5000 });
  await page.getByText(ORDER_OTHER.orderNo).first().click();
  await page.locator('section.card.detail').filter({ hasText: ORDER_OTHER.orderNo }).waitFor({ timeout: 5000 });
  await page.getByRole('button', { name: '到货确认', exact: true }).click();
  panel = page.locator('section[aria-label="到货商品对应"]');
  await panel.waitFor({ timeout: 5000 });
  await panel.locator('select').first().selectOption(TGT2);
  const failedReceiveResponse = page.waitForResponse(
    (response) =>
      /\/api\/v1\/internal-trade-orders\/[^/]+\/receive$/.test(response.url()) &&
      response.request().method() === 'POST',
  );
  failedReceiveGate.resolve();
  scenario.state.receiveGate = null;
  await failedReceiveResponse;
  await page.waitForTimeout(150);
  check(
    'stale-receive-error-not-shown-on-switched-order',
    (await panel.count()) === 1 &&
      (await panel.locator('select').first().inputValue()) === TGT2 &&
      (await panel.getByRole('alert').count()) === 0,
    JSON.stringify({
      mapping: await panel.locator('select').first().inputValue(),
      alerts: await panel.getByRole('alert').allTextContents(),
    }),
  );
  check('scenario-i-no-pageerrors', pageErrors.length === 0, JSON.stringify(pageErrors));
  await scenario.context.close();
} catch (error) {
  failures.push({ name: 'script-error', detail: String(error?.stack ?? error) });
  if (scenario?.context) await scenario.context.close().catch(() => {});
} finally {
  await browser.close();
  server.close();
}

if (failures.length > 0) {
  console.error(JSON.stringify(failures, null, 2));
  process.exit(1);
}
assert.equal(failures.length, 0);
console.log('PASS internal trade receive mapping e2e');
