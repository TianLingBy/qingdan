// #605 / #612 开发者主账号业务只读真实浏览器 e2e（最小闭环）。
// 复用 developer-login.e2e.mjs 的前半段：本机 Edge/Chromium + 临时静态服务。
// 边界：只放行开发者登录必要的 me 与 business 的 tenants/companies/tenant/company/sales/purchase/batches 列表+详情；
// 其他 API 一律记为越界请求，不启动后端、不连真实库、不发短信。含一条在途采购响应竞态。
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

const TENANT_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1';
const TENANT_B = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2';
const COMPANY_A1 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1';
const COMPANY_A2 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2';
const COMPANY_B1 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb3';
const SALE_ID = 'cccccccc-cccc-4ccc-8ccc-ccccccccccc1';
const SALE_B_ID = 'cccccccc-cccc-4ccc-8ccc-ccccccccccb1';
const PURCHASE_ID = 'dddddddd-dddd-4ddd-8ddd-ddddddddddd1';

/** 服务端每次成功选客户 / 选公司都轮换 selectionId；旧标识不再被当作当前选择。 */
let selectionSeq = 0;
function rotateSelectionId() {
  selectionSeq += 1;
  return `eeeeeeee-eeee-4eee-8eee-${String(selectionSeq).padStart(12, '0')}`;
}

const TENANTS = [
  { id: TENANT_A, name: '合成客户甲' },
  { id: TENANT_B, name: '合成客户乙' },
];
const COMPANY_OPTIONS = {
  [TENANT_A]: [
    { id: COMPANY_A1, name: '合成公司甲一' },
    { id: COMPANY_A2, name: '合成公司甲二' },
  ],
  [TENANT_B]: [{ id: COMPANY_B1, name: '合成公司乙一' }],
};
const SALE_NUMBER = 'XS-SYNTH-0001';
/** 客户 B 独有的销售单号：切到 B 公司后只应看到它。 */
const SALE_B_NUMBER = 'XS-SYNTH-B-0001';
const PURCHASE_NUMBER = 'CG-SYNTH-0001';
/** 迟到响应专用哨兵：只有被挂起的那次列表返回它，泄漏到别的范围就能被抓到。 */
const RACE_SALE_NUMBER = 'XS-SYNTH-RACE-0002';
const RACE_PURCHASE_NUMBER = 'CG-SYNTH-RACE-0002';
const BATCH_ID = 'ffffffff-ffff-4fff-8fff-fffffffffff1';
const BATCH_NUMBER = 'PC-SYNTH-0001';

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
  ['/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/google-chrome'].find((p) => existsSync(p));
let browser;
if (browserPath) {
  browser = await chromium.launch({ executablePath: browserPath, headless: true });
} else {
  try {
    browser = await chromium.launch({ channel: 'msedge', headless: true });
  } catch {
    browser = await chromium.launch({ headless: true });
  }
}
const context = await browser.newContext();
const page = await context.newPage();
const external = [];
page.on('request', (r) => {
  if (!r.url().startsWith(base) && !r.url().startsWith('data:') && !r.url().startsWith('blob:')) external.push(r.url());
});

const seen = [];
const businessGets = [];
const bad = [];
let selected = { tenantId: null, companyId: null, selectionId: null };

/** 手动放行的 Promise：让 mock 响应停在“已到达但未返回”，模拟旧响应仍在途。 */
function deferred() {
  let resolve;
  const promise = new Promise((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

/** 非 null 时，采购列表请求会挂起，直到测试显式放行。 */
let purchaseGate = null;
/** 非 null 时，指定公司的销售列表请求会挂起，模拟跨客户切换前的旧公司响应仍在途。 */
let salesGate = null;
/** 非 null 时，指定公司的下一次销售列表请求返回 403，用于验证清屏。 */
let forbidSalesOnce = null;
/** 记录选客户 / 选公司实际提交的字段，显式核对上次 selectionId 与轮换规则。 */
const selectionPosts = [];

const json = (route, status, body) =>
  route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });

/** 断言业务 GET 的查询参数：三个 id 必须精确匹配，其余只允许契约字段。 */
function assertScope(url, expectedCompany, { list = false } = {}) {
  const params = new URL(url).searchParams;
  assert.equal(params.get('tenantId'), selected.tenantId, `tenantId 不精确: ${url}`);
  if (expectedCompany) assert.equal(params.get('companyId'), selected.companyId, `companyId 不精确: ${url}`);
  else assert.equal(params.get('companyId'), null, `详情/公司查询不得带 companyId: ${url}`);
  assert.equal(params.get('selectionId'), selected.selectionId, `selectionId 不精确: ${url}`);
  const allowed = expectedCompany
    ? new Set(['tenantId', 'companyId', 'selectionId', ...(list ? ['limit', 'after'] : [])])
    : new Set(['tenantId', 'selectionId']);
  const extra = [...params.keys()].filter((key) => !allowed.has(key));
  assert.deepEqual(extra, [], `出现未批准查询参数: ${extra.join(',')} @ ${url}`);
  if (list) {
    assert.equal(params.get('limit'), '20');
    assert.equal(params.get('after'), null);
  }
}

await context.route('**/api/**', async (route) => {
  const request = route.request();
  const url = new URL(request.url());
  const method = request.method();
  const interaction = request.headers()['x-developer-interaction'] ?? null;
  if (request.headers()['x-developer-totp'] !== undefined) {
    bad.push(`D111/读取请求不得携带动态码头: ${method} ${url.pathname}`);
  }
  seen.push({ method, path: url.pathname, search: url.search, interaction });
  if (url.pathname.startsWith('/api/v1/developer/business/') && method === 'GET') {
    businessGets.push({ path: url.pathname, search: url.search, interaction });
  }
  const body = () => JSON.parse(request.postData() ?? '{}');

  // 登录 e2e 同款会话；本页不主动读 me，仍显式允许。
  if (url.pathname === '/api/v1/developer/auth/me' && method === 'GET') {
    return json(route, 200, { id: '11111111-1111-4111-8111-111111111111', name: '开发甲', scopes: ['developer_business.read'] });
  }

  if (url.pathname === '/api/v1/developer/business/tenants' && method === 'GET') {
    assert.equal(url.search, '', '选客户前不得带任何查询参数');
    return json(route, 200, { items: TENANTS });
  }
  if (url.pathname === '/api/v1/developer/business/tenant' && method === 'POST') {
    const input = body();
    const keys = Object.keys(input).sort();
    const firstSelect = keys.length === 1 && keys[0] === 'tenantId';
    const switchSelect = keys.length === 2 && keys[0] === 'selectionId' && keys[1] === 'tenantId';
    assert.ok(firstSelect || switchSelect, `选客户字段不符: ${keys.join(',')}`);
    if (selected.selectionId === null) {
      assert.equal(input.selectionId, undefined, '首次选客户不得携带 selectionId');
    } else {
      // 真实规则：切换客户必须带当前选择，服务端据此作废旧公司；客户端提交 id 本身不是授权。
      assert.equal(input.selectionId, selected.selectionId, '切换客户必须携带上一次 selectionId');
    }
    assert.ok(TENANTS.some((tenant) => tenant.id === input.tenantId), '选了未授权客户');
    selectionPosts.push({ kind: 'tenant', ...input });
    selected = {
      tenantId: input.tenantId,
      companyId: null,
      selectionId: rotateSelectionId(),
    };
    return json(route, 200, { selectionId: selected.selectionId, tenantId: selected.tenantId, companyId: null });
  }
  if (url.pathname === '/api/v1/developer/business/companies' && method === 'GET') {
    assertScope(url, false);
    return json(route, 200, { items: COMPANY_OPTIONS[selected.tenantId] ?? [] });
  }
  if (url.pathname === '/api/v1/developer/business/company' && method === 'POST') {
    const input = body();
    assert.deepEqual(Object.keys(input).sort(), ['companyId', 'selectionId', 'tenantId']);
    assert.equal(input.tenantId, selected.tenantId);
    assert.equal(input.selectionId, selected.selectionId, '选公司必须携带当前 selectionId');
    assert.ok((COMPANY_OPTIONS[selected.tenantId] ?? []).some((company) => company.id === input.companyId));
    selectionPosts.push({ kind: 'company', ...input });
    selected = { ...selected, companyId: input.companyId, selectionId: rotateSelectionId() };
    return json(route, 200, { selectionId: selected.selectionId, tenantId: selected.tenantId, companyId: selected.companyId });
  }
  if (url.pathname === '/api/v1/developer/business/clear' && method === 'POST') {
    const input = body();
    assert.deepEqual(Object.keys(input), ['selectionId'], '清除选择只允许 selectionId');
    assert.equal(input.selectionId, selected.selectionId, '清除必须携带当前 selectionId');
    selectionPosts.push({ kind: 'clear', ...input });
    selected = { tenantId: null, companyId: null, selectionId: null };
    return json(route, 200, { ok: true });
  }
  if (url.pathname === '/api/v1/developer/business/sales' && method === 'GET') {
    assertScope(url, true, { list: true });
    const companyId = url.searchParams.get('companyId');
    // B 当前读取 403：页面必须清掉已显示的公司业务数据，不能保留上一家或当前范围内容。
    if (forbidSalesOnce !== null && companyId === forbidSalesOnce) {
      forbidSalesOnce = null;
      return json(route, 403, { code: 'FORBIDDEN', message: '开发者业务只读授权已失效' });
    }
    // A 公司旧列表：请求已真实到达但先挂起；切到 B 公司并显示后，才放行带 A 哨兵的迟到响应。
    const gate = salesGate;
    if (gate !== null && companyId === gate.companyId) {
      gate.arrived.resolve();
      await gate.release.promise;
      try {
        await json(route, 200, { items: [{ id: gate.id, number: gate.number, status: '已确认' }] });
      } finally {
        gate.settled.resolve();
        if (salesGate === gate) salesGate = null;
      }
      return;
    }
    const items =
      companyId === COMPANY_B1
        ? [{ id: SALE_B_ID, number: SALE_B_NUMBER, status: '已确认' }]
        : [{ id: SALE_ID, number: SALE_NUMBER, status: '已确认' }];
    return json(route, 200, { items });
  }
  if (url.pathname === `/api/v1/developer/business/sales/${SALE_ID}` && method === 'GET') {
    assertScope(url, true);
    return json(route, 200, { id: SALE_ID, number: SALE_NUMBER, status: '已确认', lines: [{ lineNo: 1, quantity: '12.5' }] });
  }
  if (url.pathname === '/api/v1/developer/business/purchase' && method === 'GET') {
    assertScope(url, true, { list: true });
    // 竞态用例：请求到达后先挂起，不返回；放行后才发出带哨兵的迟到响应。
    const gate = purchaseGate;
    if (gate !== null) {
      await gate.release.promise;
      try {
        await json(route, 200, {
          items: [{ id: PURCHASE_ID, number: RACE_PURCHASE_NUMBER, status: '已下单' }],
        });
      } finally {
        gate.settled.resolve();
        if (purchaseGate === gate) purchaseGate = null;
      }
      return;
    }
    return json(route, 200, { items: [{ id: PURCHASE_ID, number: PURCHASE_NUMBER, status: '已下单' }] });
  }
  if (url.pathname === '/api/v1/developer/business/batches' && method === 'GET') {
    assertScope(url, true, { list: true });
    return json(route, 200, {
      items: [{ id: BATCH_ID, number: BATCH_NUMBER, availableQty: '30.5' }],
    });
  }
  if (url.pathname === `/api/v1/developer/business/batches/${BATCH_ID}` && method === 'GET') {
    assertScope(url, true);
    return json(route, 200, {
      id: BATCH_ID,
      number: BATCH_NUMBER,
      availableQty: '30.5',
      remainingQty: '28',
    });
  }

  bad.push(`未批准请求: ${method} ${url.pathname}${url.search}`);
  return json(route, 500, { code: 'INTERNAL_ERROR', message: 'unexpected' });
});

try {
  await page.goto(`${base}/developer/business`);
  await page.getByRole('heading', { name: '开发者业务只读' }).waitFor();
  const tenantSelect = page.locator('select[aria-label="选择客户"]');
  await tenantSelect.waitFor();
  await tenantSelect.locator('option', { hasText: '合成客户甲' }).waitFor({ state: 'attached' });

  // CI 现场（#612）：Linux 无头浏览器里页面从后台恢复会合法地重验租户，实际出现两次 tenants GET。
  // 用页面已有的 pageshow(persisted) 原生复检路径显式触发一次可控重验，等它真正返回，
  // 证明本用例覆盖的正是 CI 那条路径；只要求“所有业务请求都是 GET tenants”，不锁次数。
  const tenantsBeforeRevalidate = seen.filter(
    (r) => r.path === '/api/v1/developer/business/tenants',
  ).length;
  const revalidateResponse = page.waitForResponse(
    (response) =>
      response.request().method() === 'GET' &&
      new URL(response.url()).pathname === '/api/v1/developer/business/tenants',
    { timeout: 10_000 },
  );
  await page.evaluate(() => {
    window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }));
  });
  await revalidateResponse;
  // 响应头到达不等于 React 已把 select 挂回；先等 select 与合成客户甲选项重新 attached，再做计数/断言。
  await tenantSelect.waitFor();
  await tenantSelect.locator('option', { hasText: '合成客户甲' }).waitFor({ state: 'attached' });
  const tenantsAfterRevalidate = seen.filter(
    (r) => r.path === '/api/v1/developer/business/tenants',
  ).length;
  assert.ok(
    tenantsAfterRevalidate >= tenantsBeforeRevalidate + 1,
    '显式触发的第二次租户重验没有真正到达服务端',
  );
  // 初始加载与 pageshow 后台复验都是自动请求：不得带手动保活头；/me 同样绝不带。
  for (const request of seen) {
    assert.equal(request.interaction, null, `自动/认证请求不得带保活头: ${request.method} ${request.path}`);
  }

  // 其他标签页广播选择变化触发本页自动重读租户：同样不带保活头。
  const tenantsBeforeBroadcast = seen.filter(
    (r) => r.method === 'GET' && r.path === '/api/v1/developer/business/tenants',
  ).length;
  await page.evaluate(() => {
    const channel = new BroadcastChannel('developer-business-read');
    channel.postMessage({ type: 'selection-changed' });
    channel.close();
  });
  for (let i = 0; i < 100; i += 1) {
    if (
      seen.filter(
        (r) => r.method === 'GET' && r.path === '/api/v1/developer/business/tenants',
      ).length >
      tenantsBeforeBroadcast
    ) {
      break;
    }
    await page.waitForTimeout(20);
  }
  const broadcastTenantReq = seen
    .filter((r) => r.method === 'GET' && r.path === '/api/v1/developer/business/tenants')
    .at(-1);
  assert.ok(tenantsBeforeBroadcast < (broadcastTenantReq ? seen.filter((r) => r.method === 'GET' && r.path === '/api/v1/developer/business/tenants').length : 0), '广播后自动重读租户已发出');
  assert.equal(broadcastTenantReq.interaction, null, '跨标签自动重读租户不得带保活头');
  await tenantSelect.waitFor();
  await tenantSelect.locator('option', { hasText: '合成客户甲' }).waitFor({ state: 'attached' });

  // 选客户前：选项仍正确，未选公司；所有已发生的业务请求只能是 GET tenants。
  assert.equal(await page.locator('select').count(), 1, '选客户前只应有一个原生 select');
  assert.equal(await tenantSelect.evaluate((el) => el.tagName), 'SELECT');
  assert.equal(await tenantSelect.inputValue(), '', '选客户前不得预选客户');
  assert.deepEqual(await tenantSelect.locator('option').evaluateAll((os) => os.map((o) => o.value)), ['', TENANT_A, TENANT_B]);
  const preSelectBusiness = seen.filter((r) => r.path.startsWith('/api/v1/developer/business/'));
  assert.ok(preSelectBusiness.length >= 1, '选客户前应至少发过一次 tenants');
  const preSelectUnexpected = preSelectBusiness
    .map((r) => `${r.method} ${r.path}`)
    .filter((entry) => entry !== 'GET /api/v1/developer/business/tenants');
  assert.deepEqual(preSelectUnexpected, [], `选客户前出现非 tenants 业务请求: ${preSelectUnexpected.join('; ')}`);
  assert.equal(selected.companyId, null, '选客户前不得有已选公司');
  assert.deepEqual(selectionPosts, [], '选客户前不得有选择写');

  await tenantSelect.selectOption(TENANT_A);
  await page.getByRole('button', { name: '选择客户' }).click();
  const companySelect = page.locator('select[aria-label="选择公司"]');
  await companySelect.waitFor();
  await companySelect.locator('option', { hasText: '合成公司甲一' }).waitFor({ state: 'attached' });
  assert.equal(
    seen.filter((r) => r.method === 'POST' && r.path === '/api/v1/developer/business/tenant').at(-1)
      .interaction,
    'manual',
    '手动选择客户必须带保活头',
  );
  assert.equal(
    seen.filter((r) => r.method === 'GET' && r.path === '/api/v1/developer/business/companies').at(-1)
      .interaction,
    'manual',
    '选择客户后用户切换详情读取公司必须带保活头',
  );

  // 两个原生 select 都取到真实 id；选公司前仍无 sales 等业务 GET。
  assert.equal(await page.locator('select').count(), 2, '选客户后应恰好两个原生 select');
  assert.equal(await companySelect.evaluate((el) => el.tagName), 'SELECT');
  assert.deepEqual(
    await companySelect.locator('option').evaluateAll((os) => os.map((o) => o.value)),
    ['', COMPANY_A1, COMPANY_A2],
  );
  assert.equal(await companySelect.inputValue(), '');
  assert.ok(!businessGets.some((r) => /\/(sales|purchase|batches)(\/|$)/.test(r.path)), '选公司前出现业务 GET');

  await companySelect.selectOption(COMPANY_A1);
  await page.getByRole('button', { name: '进入公司只读范围' }).click();
  await page.getByText(SALE_NUMBER).waitFor();
  assert.equal(
    seen.filter((r) => r.method === 'POST' && r.path === '/api/v1/developer/business/company').at(-1)
      .interaction,
    'manual',
    '手动选择公司必须带保活头',
  );

  // 选公司后每条业务 GET 都带精确的三个 id；列表只多契约允许的 limit=20。
  const salesGets = businessGets.filter((r) => r.path === '/api/v1/developer/business/sales');
  assert.equal(salesGets.length, 1, '选公司后应只发一次销售列表 GET');
  assert.equal(salesGets[0].interaction, 'manual', '选公司后手动进入范围的列表必须带保活头');
  assert.equal(new URL(salesGets[0].search, base).searchParams.get('companyId'), COMPANY_A1);
  assert.equal(await page.getByText(SALE_NUMBER).count(), 1);

  // 点行看数量：详情 GET 也必须带同一组三个 id，页面显示合成数量。
  await page.getByText(SALE_NUMBER).click();
  await page.getByText('12.5').waitFor();
  const detailGets = businessGets.filter((r) => r.path === `/api/v1/developer/business/sales/${SALE_ID}`);
  assert.equal(detailGets.length, 1, '点击行应只发一次销售详情 GET');
  assert.equal(detailGets[0].interaction, 'manual', '手动打开详情必须带保活头');
  assert.equal(new URL(detailGets[0].search, base).searchParams.get('companyId'), COMPANY_A1);
  // 页面标题说明里也含“行号”字样；只认详情表的列头，避免把说明文字算成第二处。
  assert.equal(
    await page.getByRole('columnheader', { name: '行号', exact: true }).count(),
    1,
    '销售详情应只有一个“行号”列头',
  );

  // 两类切换：销售单 → 采购单，仍带同一组三个 id。
  await page.getByRole('button', { name: '采购单' }).click();
  await page.getByText(PURCHASE_NUMBER).waitFor();
  const purchaseGets = businessGets.filter((r) => r.path === '/api/v1/developer/business/purchase');
  assert.equal(purchaseGets.length, 1, '切采购单应只发一次列表 GET');
  assert.equal(purchaseGets[0].interaction, 'manual', '手动切换标签列表必须带保活头');
  assert.equal(new URL(purchaseGets[0].search, base).searchParams.get('companyId'), COMPANY_A1);
  await page.getByRole('button', { name: '销售单' }).click();
  await page.getByText(SALE_NUMBER).waitFor();

  // 页面不出现任何金额/价格列，防止白名单字段回退。
  for (const forbidden of ['单价', '金额', '成本', '经手人']) {
    assert.equal(await page.getByText(forbidden, { exact: true }).count(), 0, `页面不应出现 ${forbidden}`);
  }

  // 核心竞态：采购列表已真实到达但被挂起不返回；切回销售并真实等到销售行后再放行旧采购。
  // 迟到响应必须被丢弃。不能以“切回后什么都没加载”冒充成功，所以先断言销售行与标签是当前态。
  const salesGetsBeforeRace = businessGets.filter(
    (r) => r.path === '/api/v1/developer/business/sales',
  ).length;
  const purchaseRelease = deferred();
  const purchaseSettled = deferred();
  purchaseGate = { release: purchaseRelease, settled: purchaseSettled };
  const latePurchaseRequest = page.waitForRequest(
    (request) =>
      request.method() === 'GET' &&
      new URL(request.url()).pathname === '/api/v1/developer/business/purchase',
    { timeout: 10_000 },
  );
  await page.getByRole('button', { name: '采购单' }).click();
  await latePurchaseRequest; // 采购 GET 已到达，mock 仍挂起
  await page.getByText(SALE_NUMBER).waitFor({ state: 'detached' }); // 旧销售行已清掉
  await page.getByRole('button', { name: '销售单' }).click();
  await page.getByText(SALE_NUMBER).waitFor(); // 先拿到新销售列表的真实行
  const salesGetsAfterRace = businessGets.filter(
    (r) => r.path === '/api/v1/developer/business/sales',
  ).length;
  assert.ok(salesGetsAfterRace > salesGetsBeforeRace, '切回销售后应有新的销售列表 GET');
  assert.equal(
    await page.getByRole('button', { name: '销售单' }).getAttribute('aria-pressed'),
    'true',
    '切回后销售标签应为当前标签',
  );

  purchaseRelease.resolve();
  await purchaseSettled.promise; // 迟到的采购响应已经结束
  await page.evaluate(
    () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
  );
  assert.equal(await page.getByText(SALE_NUMBER).count(), 1, '迟到采购响应后销售行应仍在');
  assert.equal(
    await page.getByText(RACE_PURCHASE_NUMBER).count(),
    0,
    '迟到采购响应把采购哨兵画到了销售页',
  );
  assert.equal(
    await page.getByRole('button', { name: '销售单' }).getAttribute('aria-pressed'),
    'true',
    '迟到采购响应后销售标签仍应为当前标签',
  );

  // 库存批次：同样带同一组三个 id，列表 → 详情，只显示可用 / 剩余数量。
  await page.getByRole('button', { name: '库存批次' }).click();
  await page.getByText(BATCH_NUMBER).waitFor();
  const batchListGets = businessGets.filter(
    (r) => r.path === '/api/v1/developer/business/batches',
  );
  assert.equal(batchListGets.length, 1, '切库存批次应只发一次列表 GET');
  assert.equal(batchListGets[0].interaction, 'manual', '手动切换库存批次必须带保活头');
  assert.equal(new URL(batchListGets[0].search, base).searchParams.get('companyId'), COMPANY_A1);
  assert.equal(await page.getByText('可用数量', { exact: true }).count(), 1, '批次列表应有可用数量列');

  await page.getByText(BATCH_NUMBER).click();
  await page.getByText('剩余数量：').waitFor();
  const batchDetailGets = businessGets.filter(
    (r) => r.path === `/api/v1/developer/business/batches/${BATCH_ID}`,
  );
  assert.equal(batchDetailGets.length, 1, '点击批次应只发一次详情 GET');
  assert.equal(batchDetailGets[0].interaction, 'manual', '手动打开批次详情必须带保活头');
  assert.equal(new URL(batchDetailGets[0].search, base).searchParams.get('companyId'), COMPANY_A1);
  assert.equal(await page.getByText('28', { exact: true }).count(), 1, '批次详情应显示剩余数量');

  // ===== 关键验收：切客户 / 公司后，上一家的迟到响应不能显示出来 =====
  // 此刻仍在 A 公司的批次详情上。先切到销售并让 A1 的销售列表请求真实到达后挂起，
  // 再完整切到客户 B + 公司 B，确认 B 独有单号已显示，最后才放行 A 的旧响应。
  const staleSelectionId = selected.selectionId;
  const staleArrived = deferred();
  const staleRelease = deferred();
  const staleSettled = deferred();
  salesGate = {
    companyId: COMPANY_A1,
    id: SALE_ID,
    number: RACE_SALE_NUMBER,
    arrived: staleArrived,
    release: staleRelease,
    settled: staleSettled,
  };
  const staleRequestArrived = page.waitForRequest(
    (request) => {
      if (request.method() !== 'GET') return false;
      const candidate = new URL(request.url());
      return (
        candidate.pathname === '/api/v1/developer/business/sales' &&
        candidate.searchParams.get('companyId') === COMPANY_A1
      );
    },
    { timeout: 10_000 },
  );
  await page.getByRole('button', { name: '销售单' }).click();
  const staleRequest = await staleRequestArrived; // 旧的 A 公司 GET 已到达
  await staleArrived.promise; // mock 已按旧范围校验三个 id 并停在挂起点
  const staleParams = new URL(staleRequest.url()).searchParams;
  assert.equal(staleParams.get('tenantId'), TENANT_A, '挂起请求应仍属于旧客户 A');
  assert.equal(staleParams.get('companyId'), COMPANY_A1, '挂起请求应仍属于旧公司 A1');
  assert.equal(staleParams.get('selectionId'), staleSelectionId, '挂起请求应仍带旧 selectionId');

  // 切到客户 B：前端必须把上一次 selectionId 交给服务端，服务端校验后轮换新标识。
  await tenantSelect.selectOption(TENANT_B);
  await page.getByRole('button', { name: '选择客户' }).click();
  await companySelect.locator('option', { hasText: '合成公司乙一' }).waitFor({ state: 'attached' });
  const tenantBSelectionId = selected.selectionId;
  assert.notEqual(tenantBSelectionId, staleSelectionId, '切客户后 selectionId 必须轮换');
  assert.deepEqual(
    selectionPosts.filter((post) => post.kind === 'tenant').at(-1),
    { kind: 'tenant', tenantId: TENANT_B, selectionId: staleSelectionId },
    '切客户必须携带上一次 selectionId（首次选择才省略）',
  );

  // 选公司 B：带切客户时轮换出的 selectionId；成功后再轮换一次。
  await companySelect.selectOption(COMPANY_B1);
  await page.getByRole('button', { name: '进入公司只读范围' }).click();
  await page.getByText(SALE_B_NUMBER).waitFor(); // B 独有单号必须真实显示
  assert.equal(
    seen.filter((r) => r.method === 'POST' && r.path === '/api/v1/developer/business/tenant').at(-1)
      .interaction,
    'manual',
    '切客户 POST 必须带保活头',
  );
  assert.equal(
    seen.filter((r) => r.method === 'POST' && r.path === '/api/v1/developer/business/company').at(-1)
      .interaction,
    'manual',
    '切公司 POST 必须带保活头',
  );
  assert.deepEqual(
    selectionPosts.filter((post) => post.kind === 'company').at(-1),
    {
      kind: 'company',
      tenantId: TENANT_B,
      companyId: COMPANY_B1,
      selectionId: tenantBSelectionId,
    },
    '选公司必须携带切客户后轮换的 selectionId',
  );
  assert.notEqual(selected.selectionId, tenantBSelectionId, '选公司后 selectionId 必须再次轮换');

  // B 列表的三个 id 全部精确；页面当前范围显示 B 客户 + B 公司。
  const bSalesGets = businessGets.filter(
    (r) =>
      r.path === '/api/v1/developer/business/sales' &&
      new URL(r.search, base).searchParams.get('companyId') === COMPANY_B1,
  );
  assert.equal(bSalesGets.length, 1, '切到公司 B 后应只发一次销售列表 GET');
  assert.equal(bSalesGets[0].interaction, 'manual', '切到公司 B 后列表必须带保活头');
  const bSalesParams = new URL(bSalesGets[0].search, base).searchParams;
  assert.equal(bSalesParams.get('tenantId'), TENANT_B);
  assert.equal(bSalesParams.get('companyId'), COMPANY_B1);
  assert.equal(bSalesParams.get('selectionId'), selected.selectionId);
  // 只认业务列表 CardHeader 的可见范围（唯一带「· 只读」后缀），避免与提示条 alert 同文案冲突。
  await page
    .getByText('客户「合成客户乙」· 公司「合成公司乙一」· 只读', { exact: true })
    .waitFor();

  // 放行 A 的旧响应：它带 A 哨兵，必须被丢弃；B 的独有单号仍在，标签未变。
  staleRelease.resolve();
  await staleSettled.promise;
  await page.evaluate(
    () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
  );
  assert.equal(await page.getByText(SALE_B_NUMBER).count(), 1, '迟到的 A 响应后 B 独有单号应仍可见');
  assert.equal(
    await page.getByText(RACE_SALE_NUMBER).count(),
    0,
    '迟到的 A 响应把 A 哨兵画到了 B 公司范围',
  );
  assert.equal(await page.getByText(SALE_NUMBER).count(), 0, '切到 B 后不应再显示 A 的销售单');
  assert.equal(
    await page.getByRole('button', { name: '销售单' }).getAttribute('aria-pressed'),
    'true',
    '迟到的 A 响应后销售标签仍应为当前标签',
  );

  // 后台 → 回前台自动重验当前范围：自动请求绝不带保活头。
  const autoGetsBefore = businessGets.length;
  const autoReloadRequest = page.waitForRequest(
    (request) =>
      request.method() === 'GET' &&
      new URL(request.url()).pathname === '/api/v1/developer/business/sales',
    { timeout: 10_000 },
  );
  await page.evaluate(() => {
    Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
    document.dispatchEvent(new Event('visibilitychange'));
    Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await autoReloadRequest;
  await page.getByText(SALE_B_NUMBER).waitFor();
  const autoSalesGet = businessGets
    .slice(autoGetsBefore)
    .filter((r) => r.path === '/api/v1/developer/business/sales')
    .at(-1);
  assert.ok(autoSalesGet, '后台回前台应自动重验当前范围');
  assert.equal(autoSalesGet.interaction, null, '后台/回前台自动重验不得带保活头');

  // 手动清除 D111 当前选择：POST 必须带 manual；清除后重新选择 B 供后续 403 刷新断言。
  const clearedSelectionId = selected.selectionId;
  await page.getByRole('button', { name: '清除选择', exact: true }).click();
  await page.getByText(/已清除当前客户与公司选择/).waitFor();
  const clearReq = seen
    .filter(
      (r) => r.method === 'POST' && r.path === '/api/v1/developer/business/clear',
    )
    .at(-1);
  assert.ok(clearReq, '手动清除选择应发出请求');
  assert.equal(clearReq.interaction, 'manual', 'D111 手动清除选择必须带保活头');
  assert.deepEqual(
    selectionPosts.at(-1),
    { kind: 'clear', selectionId: clearedSelectionId },
    'D111 清除只提交当前 selectionId',
  );
  await tenantSelect.selectOption(TENANT_B);
  await page.getByRole('button', { name: '选择客户' }).click();
  await companySelect.locator('option', { hasText: '合成公司乙一' }).waitFor({ state: 'attached' });
  await companySelect.selectOption(COMPANY_B1);
  await page.getByRole('button', { name: '进入公司只读范围' }).click();
  await page.getByText(SALE_B_NUMBER).waitFor();
  assert.equal(
    seen
      .filter((r) => r.method === 'POST' && r.path === '/api/v1/developer/business/tenant')
      .at(-1).interaction,
    'manual',
    '清除后重新选客户必须带保活头',
  );
  assert.equal(
    seen
      .filter((r) => r.method === 'POST' && r.path === '/api/v1/developer/business/company')
      .at(-1).interaction,
    'manual',
    '清除后重新选公司必须带保活头',
  );

  // ===== B 当前读取返回 403：清掉已显示的公司业务数据，不留上一家内容 =====
  forbidSalesOnce = COMPANY_B1;
  await page.getByRole('button', { name: '刷新列表' }).click();
  await page.getByText('无权查看业务数据').waitFor();
  assert.equal(
    businessGets.filter((r) => r.path === '/api/v1/developer/business/sales').at(-1).interaction,
    'manual',
    '手动刷新列表必须带保活头',
  );
  assert.equal(await page.getByText(SALE_B_NUMBER).count(), 0, '403 后不得保留 B 公司业务数据');
  assert.equal(await page.getByText(SALE_NUMBER).count(), 0, '403 后不得回显旧公司 A 的业务数据');
  assert.equal(await page.getByText(RACE_SALE_NUMBER).count(), 0, '403 后不得回显任何旧哨兵');
  assert.equal(await page.locator('table').count(), 0, '403 后不得残留业务表格');

  assert.deepEqual(bad, [], `越界请求: ${bad.join('; ')}`);
  assert.deepEqual(external, [], `发生外站请求: ${external.join('; ')}`);
  console.log(
    'developer-business-read e2e passed: tenants → native selects → sales list/detail exact 3 ids → purchase tab → late purchase response discarded → batches list/detail → rotate selectionId → switch customer/company A→B → late A response discarded → B read 403 clears data; no unapproved requests',
  );
} finally {
  await context.close();
  await browser.close();
  server.close();
}
