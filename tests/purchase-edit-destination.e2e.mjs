// 采购单编辑保留逐行直发加工厂去向真实浏览器回归（静态 dist + 路由拦截合成数据）。
// 覆盖：只改数量回传逐行 transitTo/processorId、详情回读仍甲厂、发货弹层默认仍甲厂、
// 混行增删不串行、只回传允许字段、If-Match、版本冲突保留草稿再基于新版本保存。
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
const PRODUCT_2_ID = '01900000-0000-7000-8000-000000000102';
const SUPPLIER_ID = '01900000-0000-7000-8000-000000000201';
const PROCESSOR_ID = '01900000-0000-7000-8000-000000000301';
const PRODUCTS = [
  {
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
  },
  {
    id: PRODUCT_2_ID,
    tenantId: 't1',
    companyId: COMPANY_ID,
    productNo: 'P-1002',
    name: '铝合金拉手',
    aliases: [],
    specification: '',
    unit: '个',
    defaultSalePrice: '4',
    version: 1,
    createdAt: '2026-11-08T00:00:00.000Z',
    updatedAt: '2026-11-08T00:00:00.000Z',
  },
];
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
  name: '甲厂',
  contactName: '陈厂长',
  version: 1,
  createdAt: '2026-11-08T00:00:00.000Z',
  updatedAt: '2026-11-08T00:00:00.000Z',
};
const ME = {
  employeeId: 'e1',
  tenantId: 't1',
  displayName: '张明',
  companyIds: [COMPANY_ID],
  isOwner: false,
  scope: [
    { domain: 'purchase', actions: ['read', 'create', 'update', 'delete', 'ship', 'view_price'] },
    { domain: 'product', actions: ['read'] },
    { domain: 'supplier', actions: ['read'] },
    { domain: 'processor', actions: ['read'] },
    { domain: 'inventory_qty', actions: ['read'] },
  ],
  entries: [],
};
const INITIAL_ORDER = {
  id: 'p1',
  tenantId: 't1',
  companyId: COMPANY_ID,
  orderNo: 'A-BJ01-20261108-0001',
  supplierId: SUPPLIER_ID,
  supplierName: SUPPLIER.name,
  status: '进行中',
  handlerId: 'e1',
  lines: [
    {
      lineNo: 1,
      productId: PRODUCT_ID,
      qty: '2',
      unitPrice: '12.5',
      amount: '25',
      transitTo: 'processor',
      processorId: PROCESSOR_ID,
    },
    {
      lineNo: 2,
      productId: PRODUCT_2_ID,
      qty: '1',
      unitPrice: '4',
      amount: '4',
      transitTo: 'warehouse',
    },
  ],
  fees: [],
  goodsAmount: '29',
  feeAmount: '0',
  totalAmount: '29',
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

const context = await browser.newContext({ viewport: { width: 1400, height: 1000 } });
const pageErrors = [];
const updateCalls = [];
let serverOrder = structuredClone(INITIAL_ORDER);
await context.route('**/api/**', async (route) => {
  const request = route.request();
  const url = new URL(request.url());
  const method = request.method();
  const json = (status, payload) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(payload) });
  if (url.pathname === '/api/v1/auth/me') return json(200, ME);
  if (url.pathname === '/api/v1/todos') return json(200, { items: [] });
  if (url.pathname === '/api/v1/companies') return json(200, { items: [{ id: COMPANY_ID, name: '合成公司', code: '0001' }], nextCursor: null });
  if (url.pathname === '/api/v1/products') return json(200, { items: PRODUCTS, nextCursor: null });
  if (url.pathname === '/api/v1/suppliers') return json(200, { items: [SUPPLIER], nextCursor: null });
  if (url.pathname === '/api/v1/processors') return json(200, { items: [PROCESSOR], nextCursor: null });
  if (url.pathname === '/api/v1/purchase-orders' && method === 'GET') {
    return json(200, { items: [serverOrder], total: 1, page: 1, pageSize: 20, nextCursor: null });
  }
  if (url.pathname === `/api/v1/purchase-orders/${serverOrder.id}` && method === 'GET') return json(200, serverOrder);
  if (url.pathname === `/api/v1/purchase-orders/${serverOrder.id}` && method === 'PATCH') {
    const body = request.postDataJSON();
    const ifMatch = request.headers()['if-match'] ?? null;
    updateCalls.push({ ifMatch, body });
    if (ifMatch !== `"${serverOrder.version}"`) {
      return json(409, {
        code: 'VERSION_CONFLICT',
        message: '采购单版本与 If-Match 不一致，请重新读取后重试',
        details: { expected: serverOrder.version },
      });
    }
    const lines = body.lines.map((line, index) => ({
      ...line,
      lineNo: index + 1,
    }));
    serverOrder = {
      ...serverOrder,
      ...body,
      lines,
      goodsAmount: lines.reduce((sum, line) => sum + Number(line.amount ?? 0), 0).toFixed(2),
      version: serverOrder.version + 1,
      updatedAt: '2026-11-08T04:00:00.000Z',
    };
    return json(200, serverOrder);
  }
  if (url.pathname === `/api/v1/purchase-orders/${serverOrder.id}/ship` && method === 'GET') {
    return json(200, serverOrder);
  }
  if (url.pathname.includes('/suggest/')) return json(200, { candidates: [] });
  if (method === 'GET') return json(200, { items: [], nextCursor: null });
  return json(200, { ok: true });
});
const page = await context.newPage();
page.on('pageerror', (error) => pageErrors.push(String(error)));
const dialog = () => page.getByRole('dialog');
const lineCards = () => dialog().locator('.line-card');
const qtyInput = (index) => lineCards().nth(index).locator('input').nth(0);
const openDetail = async () => {
  await page.getByText(serverOrder.orderNo).first().click();
  await page.getByRole('button', { name: '编辑', exact: true }).waitFor({ timeout: 5000 });
};
const openEdit = async () => {
  await page.getByRole('button', { name: '编辑', exact: true }).click();
  await dialog().waitFor({ timeout: 5000 });
};
const sortedKeys = (value) => Object.keys(value).sort();

try {
  await page.goto(`${base}/purchase-orders`, { waitUntil: 'networkidle' });
  await page.getByText(INITIAL_ORDER.orderNo).first().waitFor({ timeout: 10000 });
  await openDetail();

  // 1) 仅改第 1 行数量：逐行回填去向、保存只回传允许字段且甲厂不丢。
  await openEdit();
  check('edit-has-two-line-cards', (await lineCards().count()) === 2, String(await lineCards().count()));
  await qtyInput(0).fill('5');
  await dialog().getByRole('button', { name: '保存修改', exact: true }).click();
  await dialog().waitFor({ state: 'detached', timeout: 8000 });
  check('qty-edit-one-patch', updateCalls.length === 1, JSON.stringify(updateCalls));
  check('qty-edit-if-match-1', updateCalls[0]?.ifMatch === '"1"', JSON.stringify(updateCalls[0]?.ifMatch));
  const qtyLines = updateCalls[0]?.body?.lines ?? [];
  check('qty-edit-two-lines', qtyLines.length === 2, JSON.stringify(qtyLines));
  check(
    'qty-edit-line1-processor-preserved',
    qtyLines[0]?.qty === '5' &&
      qtyLines[0]?.transitTo === 'processor' &&
      qtyLines[0]?.processorId === PROCESSOR_ID,
    JSON.stringify(qtyLines[0]),
  );
  check(
    'qty-edit-line2-warehouse-preserved',
    qtyLines[1]?.qty === '1' &&
      qtyLines[1]?.transitTo === 'warehouse' &&
      qtyLines[1]?.processorId === undefined,
    JSON.stringify(qtyLines[1]),
  );
  check(
    'qty-edit-only-allowed-fields-line1',
    JSON.stringify(sortedKeys(qtyLines[0])) ===
      JSON.stringify(['amount', 'processorId', 'productId', 'qty', 'transitTo', 'unitPrice']),
    JSON.stringify(sortedKeys(qtyLines[0])),
  );
  check(
    'qty-edit-only-allowed-fields-line2',
    JSON.stringify(sortedKeys(qtyLines[1])) ===
      JSON.stringify(['amount', 'productId', 'qty', 'transitTo', 'unitPrice']),
    JSON.stringify(sortedKeys(qtyLines[1])),
  );
  check('qty-edit-no-lineNo-in-payload', qtyLines.every((line) => !('lineNo' in line)), JSON.stringify(qtyLines));

  // 详情回读仍指向甲厂，且重新打开发货弹层默认逐行去向仍是甲厂 / 仓库。
  await page.getByRole('button', { name: '发货', exact: true }).click();
  await dialog().waitFor({ timeout: 5000 });
  const shipLabel = await dialog().getAttribute('aria-label');
  check('ship-dialog-opens-after-edit', (shipLabel ?? '').startsWith('采购发货'), shipLabel ?? '');
  const dir1 = dialog().locator('select[aria-label="第 1 行去向"]');
  const proc1 = dialog().locator('select[aria-label="第 1 行加工厂"]');
  const dir2 = dialog().locator('select[aria-label="第 2 行去向"]');
  check('ship-default-line1-processor', (await dir1.inputValue()) === 'processor', await dir1.inputValue());
  check('ship-default-line1-processor-jia', (await proc1.inputValue()) === PROCESSOR_ID, await proc1.inputValue());
  check('ship-default-line2-warehouse', (await dir2.inputValue()) === 'warehouse', await dir2.inputValue());
  await dialog().getByRole('button', { name: '关闭', exact: true }).click();
  await dialog().waitFor({ state: 'detached', timeout: 5000 });

  // 2) 混行增删：删掉仓施行，保留甲厂行改数量，再加一行新仓施行，不把甲厂串给新行。
  await openEdit();
  await lineCards().nth(1).getByRole('button', { name: '删除', exact: true }).click();
  check('edit-after-delete-one-card', (await lineCards().count()) === 1, String(await lineCards().count()));
  await qtyInput(0).fill('6');
  await dialog().getByRole('button', { name: '+ 加一行商品', exact: true }).click();
  await lineCards().nth(1).locator('select').selectOption(PRODUCT_2_ID);
  await lineCards().nth(1).locator('input').nth(0).fill('7');
  await lineCards().nth(1).locator('input').nth(1).fill('4');
  await dialog().getByRole('button', { name: '保存修改', exact: true }).click();
  await dialog().waitFor({ state: 'detached', timeout: 8000 });
  check('mixed-edit-two-patches', updateCalls.length === 2, JSON.stringify(updateCalls));
  check('mixed-edit-if-match-2', updateCalls[1]?.ifMatch === '"2"', JSON.stringify(updateCalls[1]?.ifMatch));
  const mixedLines = updateCalls[1]?.body?.lines ?? [];
  check(
    'mixed-edit-line1-still-processor',
    mixedLines[0]?.qty === '6' &&
      mixedLines[0]?.productId === PRODUCT_ID &&
      mixedLines[0]?.transitTo === 'processor' &&
      mixedLines[0]?.processorId === PROCESSOR_ID,
    JSON.stringify(mixedLines[0]),
  );
  check(
    'mixed-edit-new-line2-no-destination',
    mixedLines[1]?.productId === PRODUCT_2_ID &&
      mixedLines[1]?.qty === '7' &&
      mixedLines[1]?.transitTo === undefined &&
      mixedLines[1]?.processorId === undefined &&
      JSON.stringify(sortedKeys(mixedLines[1])) === JSON.stringify(['amount', 'productId', 'qty', 'unitPrice']),
    JSON.stringify(mixedLines[1]),
  );
  check(
    'mixed-edit-no-lineNo',
    mixedLines.every((line) => !('lineNo' in line)),
    JSON.stringify(mixedLines),
  );

  // 3) 版本冲突：保留我的草稿（含甲厂去向与数量），显式基于最新版本再保存。
  await openEdit();
  await qtyInput(0).fill('9');
  // 模拟别人先改了：服务端最新版本 v4、数量 8、去向往甲厂；页面手里还是 v3。
  serverOrder = {
    ...serverOrder,
    version: 4,
    lines: [
      { ...serverOrder.lines[0], qty: '8', amount: '100' },
      { ...serverOrder.lines[1] },
    ],
  };
  await dialog().getByRole('button', { name: '保存修改', exact: true }).click();
  await page.getByRole('button', { name: '保留我的草稿，基于最新版本 v4 继续', exact: true }).waitFor({ timeout: 8000 });
  check('conflict-draft-keeps-qty', (await qtyInput(0).inputValue()) === '9');
  check('conflict-no-blind-retry', updateCalls.length === 3 && updateCalls[2]?.ifMatch === '"3"', JSON.stringify(updateCalls[2]?.ifMatch));
  await page.getByRole('button', { name: '保留我的草稿，基于最新版本 v4 继续', exact: true }).click();
  check('conflict-merge-keeps-line-cards', (await lineCards().count()) === 2);
  check('conflict-merge-keeps-draft-qty', (await qtyInput(0).inputValue()) === '9');
  await dialog().getByRole('button', { name: '保存修改', exact: true }).click();
  await dialog().waitFor({ state: 'detached', timeout: 8000 });
  check('conflict-resave-if-match-4', updateCalls.length === 4 && updateCalls[3]?.ifMatch === '"4"', JSON.stringify(updateCalls[3]?.ifMatch));
  const conflictLines = updateCalls[3]?.body?.lines ?? [];
  check(
    'conflict-resave-preserves-processor',
    conflictLines[0]?.qty === '9' &&
      conflictLines[0]?.transitTo === 'processor' &&
      conflictLines[0]?.processorId === PROCESSOR_ID,
    JSON.stringify(conflictLines[0]),
  );

  // 回读详情和再次打开发货弹层：保存后的甲厂去向仍在。
  await page.getByRole('button', { name: '发货', exact: true }).click();
  await dialog().waitFor({ timeout: 5000 });
  check(
    'ship-after-conflict-default-processor',
    (await dialog().locator('select[aria-label="第 1 行去向"]').inputValue()) === 'processor' &&
      (await dialog().locator('select[aria-label="第 1 行加工厂"]').inputValue()) === PROCESSOR_ID,
  );
  check('no-pageerrors', pageErrors.length === 0, JSON.stringify(pageErrors));
} catch (error) {
  failures.push({ name: 'script-error', detail: String(error?.stack ?? error) });
} finally {
  await context.close();
  await browser.close();
  server.close();
}

if (failures.length > 0) {
  console.error(JSON.stringify(failures, null, 2));
  process.exit(1);
}
assert.equal(failures.length, 0);
console.log('PASS purchase edit destination e2e');
