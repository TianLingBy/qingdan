// 员工管理页「新增员工」浏览器回归（静态 dist + 路由拦截合成数据，不启动后端/不连服务器）。
// 覆盖：无 employee.create 不提供入口；候选分页/过滤/授权范围；候选失败与空候选禁用提交；
// 非法输入不写入；取消不写入且清稿；请求中防重复点击/回车/误关；手机号冲突保留草稿并可纠正；
// 成功只发契约四字段、显示工号、刷新员工列表且保留筛选、不回显完整手机号或误报密码已设置。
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

const C1 = '00000000-0000-4000-8000-000000000101';
const C2 = '00000000-0000-4000-8000-000000000102';
const C3 = '00000000-0000-4000-8000-000000000103';
const P1 = '00000000-0000-4000-8000-000000000201';
const P2 = '00000000-0000-4000-8000-000000000202';
const P0 = '00000000-0000-4000-8000-000000000203';
const P3 = '00000000-0000-4000-8000-000000000204';
const OWNER_ID = '00000000-0000-4000-8000-000000000011';
const EMP_A_ID = '00000000-0000-4000-8000-000000000012';
const NEW_ID = '00000000-0000-4000-8000-000000000013';
const TENANT_ID = '00000000-0000-4000-8000-000000000010';

const OWNER = {
  id: OWNER_ID,
  employeeNo: '100001',
  name: '合成老板',
  status: '在职',
  isOwner: true,
  phoneMasked: '100****0001',
  companies: [{ companyId: C1, companyName: '华南分公司', positionId: P1, positionName: '销售' }],
};
const EMP_A = {
  id: EMP_A_ID,
  employeeNo: '100002',
  name: '合成员工甲',
  status: '在职',
  isOwner: false,
  phoneMasked: '100****0002',
  companies: [{ companyId: C1, companyName: '华南分公司', positionId: P1, positionName: '销售' }],
};
const BASE_SCOPE = [
  { domain: 'employee', actions: ['read', 'create'] },
  { domain: 'permission', actions: ['read', 'update'] },
  { domain: 'company', actions: ['read'] },
];
const ME_CREATE = {
  employeeId: OWNER_ID,
  tenantId: TENANT_ID,
  displayName: '合成老板',
  companyIds: [C1, C2],
  isOwner: true,
  scope: BASE_SCOPE,
};
const ME_NO_CREATE = {
  ...ME_CREATE,
  scope: [
    { domain: 'employee', actions: ['read'] },
    { domain: 'permission', actions: ['read', 'update'] },
    { domain: 'company', actions: ['read'] },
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
  [
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/usr/bin/google-chrome',
  ].find((p) => existsSync(p));
const browser = browserPath
  ? await chromium.launch({ executablePath: browserPath, headless: true })
  : await chromium.launch({ channel: 'msedge', headless: true });

const failures = [];
const check = (name, condition, detail = '') => {
  if (!condition) failures.push({ name, detail });
};

async function scenarioNoCreatePermission() {
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  let postCalls = 0;
  await context.route('**/api/**', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const method = request.method();
    const json = (status, payload) =>
      route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(payload) });
    if (url.pathname === '/api/v1/auth/me') return json(200, ME_NO_CREATE);
    if (url.pathname === '/api/v1/employees' && method === 'GET') {
      return json(200, { items: [OWNER], nextCursor: null });
    }
    if (url.pathname === '/api/v1/positions' && method === 'GET') {
      return json(200, { items: [], nextCursor: null });
    }
    if (url.pathname === '/api/v1/companies' && method === 'GET') {
      return json(200, { items: [{ id: C1, name: '华南分公司', code: '0001' }], nextCursor: null });
    }
    if (url.pathname === '/api/v1/employees' && method === 'POST') postCalls += 1;
    return json(200, { ok: true });
  });
  const page = await context.newPage();
  try {
    await page.goto(`${base}/employees`, { waitUntil: 'networkidle' });
    await page.getByText('合成老板').first().waitFor({ timeout: 10000 });
    check(
      'no-create-button-when-unauthorized',
      (await page.getByRole('button', { name: '新增员工', exact: true }).count()) === 0,
    );
    check(
      'existing-employee-list-kept-without-create',
      (await page.getByRole('row', { name: /合成老板/ }).count()) >= 1,
    );
    check('no-post-without-create', postCalls === 0, String(postCalls));
  } finally {
    await context.close();
  }
}

async function scenarioCreateFlow() {
  const context = await browser.newContext({ viewport: { width: 1360, height: 900 } });
  const employeeGetQueries = [];
  const companyGetQueries = [];
  const positionGetQueries = [];
  const postCalls = [];
  let serverEmployees = [OWNER, EMP_A];

  let releaseFirstPost = () => {};
  const firstPostGate = new Promise((resolve) => {
    releaseFirstPost = resolve;
  });
  let firstPostArrivedResolve = () => {};
  const firstPostArrived = new Promise((resolve) => {
    firstPostArrivedResolve = resolve;
  });

  await context.route('**/api/**', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const method = request.method();
    const json = (status, payload) =>
      route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(payload) });

    if (url.pathname === '/api/v1/auth/me') return json(200, ME_CREATE);
    if (url.pathname === '/api/v1/companies' && method === 'GET') {
      companyGetQueries.push({
        limit: url.searchParams.get('limit'),
        cursor: url.searchParams.get('cursor'),
      });
      if (url.searchParams.get('cursor') === 'co-2') {
        return json(200, {
          items: [
            { id: C2, name: '华东分公司', code: '0002', status: '启用' },
            { id: C3, name: '越权公司', code: '0003', status: '启用' },
          ],
          nextCursor: null,
        });
      }
      return json(200, {
        items: [{ id: C1, name: '华南分公司', code: '0001', status: '启用' }],
        nextCursor: 'co-2',
      });
    }
    if (url.pathname === '/api/v1/positions' && method === 'GET') {
      positionGetQueries.push({
        limit: url.searchParams.get('limit'),
        cursor: url.searchParams.get('cursor'),
      });
      if (url.searchParams.get('cursor') === 'po-2') {
        return json(200, {
          items: [
            { id: P2, name: '合成岗位乙', status: '启用' },
            { id: P3, name: '停用岗位丁', status: '停用' },
          ],
          nextCursor: null,
        });
      }
      return json(200, {
        items: [
          { id: P0, name: '停用岗位甲', status: '停用' },
          { id: P1, name: '合成岗位甲', status: '启用' },
        ],
        nextCursor: 'po-2',
      });
    }
    if (url.pathname === '/api/v1/employees' && method === 'GET') {
      const params = {
        keyword: url.searchParams.get('keyword') ?? '',
        status: url.searchParams.get('status') ?? '',
        companyId: url.searchParams.get('companyId') ?? '',
        positionId: url.searchParams.get('positionId') ?? '',
      };
      employeeGetQueries.push(params);
      let rows = serverEmployees;
      if (params.keyword) rows = rows.filter((e) => e.name.includes(params.keyword));
      if (params.status) rows = rows.filter((e) => e.status === params.status);
      if (params.companyId) rows = rows.filter((e) => e.companies.some((c) => c.companyId === params.companyId));
      if (params.positionId) rows = rows.filter((e) => e.companies.some((c) => c.positionId === params.positionId));
      return json(200, { items: rows, nextCursor: null });
    }
    if (url.pathname === '/api/v1/employees' && method === 'POST') {
      const body = request.postDataJSON();
      postCalls.push({ body, headers: request.headers() });
      if (postCalls.length === 1) {
        firstPostArrivedResolve();
        await firstPostGate;
        return json(422, {
          code: 'VALIDATION_FAILED',
          message: '该手机号在本企业已被占用',
          details: { field: 'phone', reason: 'PHONE_TAKEN' },
        });
      }
      const created = {
        id: NEW_ID,
        employeeNo: '100009',
        name: body.name,
        status: '在职',
        isOwner: false,
        phoneMasked: '100****0003',
        companies: [
          {
            companyId: body.companyIds[0],
            companyName: body.companyIds[0] === C2 ? '华东分公司' : '华南分公司',
            positionId: body.positionIds[0],
            positionName: body.positionIds[0] === P2 ? '合成岗位乙' : '合成岗位甲',
          },
        ],
        version: 1,
      };
      serverEmployees = [created, ...serverEmployees];
      return json(201, created);
    }
    return json(200, { items: [], nextCursor: null });
  });

  const page = await context.newPage();
  const waitUntil = async (fn, label, timeout = 6000) => {
    const start = Date.now();
    while (Date.now() - start < timeout) {
      if (await fn()) return;
      await page.waitForTimeout(25);
    }
    throw new Error(`waitUntil timeout: ${label}`);
  };
  const dialog = () => page.getByRole('dialog', { name: '新增员工' });

  try {
    await page.goto(`${base}/employees`, { waitUntil: 'networkidle' });
    await page.getByText('合成员工甲').first().waitFor({ timeout: 10000 });
    check(
      'existing-permission-panel-kept',
      (await page.getByRole('row', { name: /合成员工甲/ }).getByRole('button', { name: '权限' }).count()) === 1,
    );

    // 保留筛选：关键词 + 状态，稍后成功刷新必须沿用同一组条件。
    const search = page.getByPlaceholder('搜索姓名 / 工号…');
    await search.fill('合成');
    await page.getByRole('button', { name: '在职', exact: true }).click();
    await waitUntil(
      () => employeeGetQueries.some((q) => q.keyword === '合成' && q.status === '在职'),
      'initial filter query',
    );

    await page.getByRole('button', { name: '新增员工', exact: true }).click();
    await dialog().waitFor({ timeout: 5000 });

    // 候选来自后端分页全量：公司第 2 页可见、越权公司不可见；岗位第 2 页启用可见、停用不可见。
    await dialog().getByLabel('公司').locator('option').filter({ hasText: '华东分公司' }).waitFor({
      state: 'attached',
      timeout: 5000,
    });
    await dialog().getByLabel('岗位').locator('option').filter({ hasText: '合成岗位乙' }).waitFor({
      state: 'attached',
      timeout: 5000,
    });
    const companyOptions = await dialog().getByLabel('公司').locator('option').allTextContents();
    const positionOptions = await dialog().getByLabel('岗位').locator('option').allTextContents();
    check(
      'company-candidate-page2-included',
      companyOptions.some((text) => text.includes('华东分公司')),
      JSON.stringify(companyOptions),
    );
    check(
      'company-candidate-unauthorized-excluded',
      !companyOptions.some((text) => text.includes('越权公司')),
      JSON.stringify(companyOptions),
    );
    check(
      'position-candidate-page2-included',
      positionOptions.some((text) => text.includes('合成岗位乙')),
      JSON.stringify(positionOptions),
    );
    check(
      'position-candidate-disabled-excluded',
      !positionOptions.some((text) => text.includes('停用岗位')),
      JSON.stringify(positionOptions),
    );
    check(
      'company-candidates-fetched-all-pages',
      companyGetQueries.some((q) => q.limit === '100' && q.cursor === 'co-2'),
      JSON.stringify(companyGetQueries),
    );
    check(
      'position-candidates-fetched-all-pages',
      positionGetQueries.some((q) => q.limit === '100' && q.cursor === 'po-2'),
      JSON.stringify(positionGetQueries),
    );

    // 非法输入：不发送 POST，错误提示在表单内，草稿保留。
    await dialog().getByLabel(/手机号/).fill('12345');
    await dialog().getByRole('button', { name: '确认提交' }).click();
    await dialog().getByText('请填写员工姓名').waitFor({ timeout: 5000 });
    await dialog().getByText('手机号必须是 11 位数字、以 1 开头').waitFor({ timeout: 5000 });
    const validationErrors = await dialog().locator('small').allTextContents();
    check(
      'invalid-input-field-errors',
      validationErrors.includes('请选择公司') && validationErrors.includes('请选择岗位'),
      JSON.stringify(validationErrors),
    );
    check('invalid-input-no-post', postCalls.length === 0, JSON.stringify(postCalls));
    check(
      'invalid-input-preserves-phone-draft',
      (await dialog().getByLabel(/手机号/).inputValue()) === '12345',
    );

    // 取消：不写入；重新打开后不保留上次草稿。
    await dialog().getByLabel(/姓名/).fill('取消草稿');
    await dialog().getByRole('button', { name: '取消' }).click();
    await dialog().waitFor({ state: 'detached', timeout: 5000 });
    check('cancel-writes-nothing', postCalls.length === 0, JSON.stringify(postCalls));
    await page.getByRole('button', { name: '新增员工', exact: true }).click();
    await dialog().waitFor({ timeout: 5000 });
    check(
      'reopen-clears-cancelled-draft',
      (await dialog().getByLabel(/姓名/).inputValue()) === '' &&
        (await dialog().getByLabel(/手机号/).inputValue()) === '',
    );

    // 填写合法草稿，提交到第一次请求：请求被挂起时验证防重复点击/回车/误关与冲突留稿。
    await dialog().getByLabel(/姓名/).fill('合成新人');
    await dialog().getByLabel(/手机号/).fill('10000000001');
    await dialog().getByLabel('公司').selectOption(C2);
    await dialog().getByLabel('岗位').selectOption(P2);
    await dialog().getByRole('button', { name: '确认提交' }).click();
    await Promise.race([
      firstPostArrived,
      page.waitForTimeout(5000).then(() => {
        throw new Error('first POST did not arrive');
      }),
    ]);
    const submittingButton = dialog().getByRole('button', { name: '提交中…' });
    await submittingButton.waitFor({ timeout: 3000 });
    check('pending-submit-disabled', await submittingButton.isDisabled());
    check(
      'pending-cancel-disabled',
      await dialog().getByRole('button', { name: '取消' }).isDisabled(),
    );
    check('pending-close-button-hidden', (await dialog().getByRole('button', { name: '关闭' }).count()) === 0);

    // 连续派发 submit 事件 + 输入框回车 + 尝试取消/Esc，都只能保留一个在途请求且弹窗不关闭。
    await dialog().locator('form').evaluate((form) => {
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    await dialog().getByLabel(/手机号/).press('Enter');
    await dialog().getByRole('button', { name: '取消' }).click({ force: true }).catch(() => {});
    await page.keyboard.press('Escape');
    await page.waitForTimeout(150);
    check('duplicate-submit-blocked', postCalls.length === 1, JSON.stringify(postCalls));
    check('pending-dialog-stays-open', await dialog().isVisible());

    releaseFirstPost();
    await dialog().getByText(/该手机号在本企业已被占用/).first().waitFor({ timeout: 5000 });
    await dialog().getByRole('button', { name: '确认提交' }).waitFor({ timeout: 5000 });
    check(
      'conflict-preserves-draft',
      (await dialog().getByLabel(/姓名/).inputValue()) === '合成新人' &&
        (await dialog().getByLabel(/手机号/).inputValue()) === '10000000001' &&
        (await dialog().getByLabel('公司').inputValue()) === C2 &&
        (await dialog().getByLabel('岗位').inputValue()) === P2,
    );
    check('conflict-did-not-write', postCalls.length === 1, JSON.stringify(postCalls));

    // 纠正手机号后重试：保留其余草稿，第二次 POST 成功。
    await dialog().getByLabel(/手机号/).fill('10000000002');
    const employeeGetsBeforeRetry = employeeGetQueries.length;
    await dialog().getByRole('button', { name: '确认提交' }).click();
    await dialog().waitFor({ state: 'detached', timeout: 5000 });
    await page.getByText(/工号 100009/).waitFor({ timeout: 5000 });
    await page.getByRole('row', { name: /合成新人/ }).waitFor({ timeout: 5000 });

    check('conflict-retry-post-count', postCalls.length === 2, JSON.stringify(postCalls));
    const firstBody = postCalls[0]?.body;
    const secondBody = postCalls[1]?.body;
    check(
      'first-post-body-contract-four-fields',
      JSON.stringify(Object.keys(firstBody ?? {}).sort()) ===
        JSON.stringify(['companyIds', 'name', 'phone', 'positionIds']) &&
        JSON.stringify(firstBody) ===
          JSON.stringify({
            name: '合成新人',
            phone: '10000000001',
            companyIds: [C2],
            positionIds: [P2],
          }),
      JSON.stringify(firstBody),
    );
    check(
      'retry-post-body-corrected-phone',
      JSON.stringify(Object.keys(secondBody ?? {}).sort()) ===
        JSON.stringify(['companyIds', 'name', 'phone', 'positionIds']) &&
        JSON.stringify(secondBody) ===
          JSON.stringify({
            name: '合成新人',
            phone: '10000000002',
            companyIds: [C2],
            positionIds: [P2],
          }),
      JSON.stringify(secondBody),
    );
    check(
      'post-has-no-if-match',
      postCalls.every((call) => !Object.keys(call.headers).some((key) => key.toLowerCase() === 'if-match')),
      JSON.stringify(postCalls.map((call) => call.headers)),
    );
    check(
      'success-refreshes-employees-with-filters-preserved',
      employeeGetQueries
        .slice(employeeGetsBeforeRetry)
        .some((q) => q.keyword === '合成' && q.status === '在职'),
      JSON.stringify(employeeGetQueries),
    );
    check(
      'filters-still-shown-in-ui',
      (await search.inputValue()) === '合成' &&
        (await page.getByRole('button', { name: '在职', exact: true }).getAttribute('aria-pressed')) === 'true',
    );
    const bodyText = await page.locator('body').innerText();
    check(
      'success-no-full-phone-visible',
      !bodyText.includes('10000000001') && !bodyText.includes('10000000002'),
    );
    check(
      'success-no-false-password-claim',
      !/密码已设置|已设置.{0,6}密码/.test(bodyText),
      bodyText.slice(0, 500),
    );

    // 成功后再次打开表单：草稿为空；取消不产生额外写入。
    await page.getByRole('button', { name: '新增员工', exact: true }).click();
    await dialog().waitFor({ timeout: 5000 });
    check(
      'success-clears-draft',
      (await dialog().getByLabel(/姓名/).inputValue()) === '' &&
        (await dialog().getByLabel(/手机号/).inputValue()) === '' &&
        (await dialog().getByLabel('公司').inputValue()) === '' &&
        (await dialog().getByLabel('岗位').inputValue()) === '',
    );
    await dialog().getByRole('button', { name: '取消' }).click();
    await dialog().waitFor({ state: 'detached', timeout: 5000 });
    check('cancel-after-success-no-extra-post', postCalls.length === 2, JSON.stringify(postCalls));
  } finally {
    releaseFirstPost();
    await context.close();
  }
}

async function scenarioCandidateFailureAndEmpty() {
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const companyGetQueries = [];
  let postCalls = 0;
  await context.route('**/api/**', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const method = request.method();
    const json = (status, payload) =>
      route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(payload) });
    if (url.pathname === '/api/v1/auth/me') return json(200, ME_CREATE);
    if (url.pathname === '/api/v1/employees' && method === 'GET') {
      return json(200, { items: [OWNER], nextCursor: null });
    }
    if (url.pathname === '/api/v1/companies' && method === 'GET') {
      companyGetQueries.push(url.searchParams.get('cursor'));
      if (url.searchParams.get('cursor') === 'co-fail') {
        return json(500, { code: 'INTERNAL_ERROR', message: '服务暂不可用' });
      }
      return json(200, {
        items: [{ id: C1, name: '华南分公司', code: '0001', status: '启用' }],
        nextCursor: 'co-fail',
      });
    }
    if (url.pathname === '/api/v1/positions' && method === 'GET') {
      return json(200, { items: [], nextCursor: null });
    }
    if (url.pathname === '/api/v1/employees' && method === 'POST') postCalls += 1;
    return json(200, { ok: true });
  });
  const page = await context.newPage();
  try {
    await page.goto(`${base}/employees`, { waitUntil: 'networkidle' });
    await page.getByText('合成老板').first().waitFor({ timeout: 10000 });
    await page.getByRole('button', { name: '新增员工', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: '新增员工' });
    await dialog.waitFor({ timeout: 5000 });
    await dialog.getByText(/公司候选读取失败/).first().waitFor({ timeout: 5000 });
    await dialog.getByText(/没有可选的启用岗位/).first().waitFor({ timeout: 5000 });
    check(
      'candidate-failure-explicitly-explained',
      (await dialog.getByText(/暂时不能提交/).count()) >= 1,
    );
    check(
      'candidate-pagination-failure-requested',
      companyGetQueries.includes('co-fail'),
      JSON.stringify(companyGetQueries),
    );
    check(
      'candidate-partial-data-not-selectable',
      !(await dialog.getByLabel('公司').locator('option').allTextContents()).some((text) =>
        text.includes('华南分公司'),
      ),
    );
    check(
      'submit-disabled-when-candidates-unavailable',
      await dialog.getByRole('button', { name: '确认提交' }).isDisabled(),
    );
    check('no-post-when-candidates-unavailable', postCalls === 0, String(postCalls));
  } finally {
    await context.close();
  }
}

async function scenarioCandidateRefreshInvalidSelection() {
  const context = await browser.newContext({ viewport: { width: 1360, height: 900 } });
  let mode = 'initial';
  const postCalls = [];
  let serverEmployees = [OWNER];
  let releaseRefreshGate = () => {};
  const refreshGate = new Promise((resolve) => {
    releaseRefreshGate = resolve;
  });
  let refreshRequests = 0;
  let refreshArrivedResolve = () => {};
  const refreshArrived = new Promise((resolve) => {
    refreshArrivedResolve = resolve;
  });

  await context.route('**/api/**', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const method = request.method();
    const json = (status, payload) =>
      route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(payload) });

    if (url.pathname === '/api/v1/auth/me') return json(200, ME_CREATE);
    if (url.pathname === '/api/v1/companies' && method === 'GET') {
      if (mode === 'initial') return json(200, { items: [], nextCursor: null });
      if (mode === 'refreshing') {
        refreshRequests += 1;
        if (refreshRequests >= 2) refreshArrivedResolve();
        await refreshGate;
      }
      return json(200, {
        items: [{ id: C1, name: '华南分公司', code: '0001', status: '启用' }],
        nextCursor: null,
      });
    }
    if (url.pathname === '/api/v1/positions' && method === 'GET') {
      if (mode === 'initial') {
        return json(200, {
          items: [
            { id: P1, name: '合成岗位甲', status: '启用' },
            { id: P2, name: '合成岗位乙', status: '启用' },
          ],
          nextCursor: null,
        });
      }
      if (mode === 'refreshing') {
        refreshRequests += 1;
        if (refreshRequests >= 2) refreshArrivedResolve();
        await refreshGate;
      }
      return json(200, {
        items: [
          { id: P1, name: '合成岗位甲', status: '停用' },
          { id: P2, name: '合成岗位乙', status: '启用' },
        ],
        nextCursor: null,
      });
    }
    if (url.pathname === '/api/v1/employees' && method === 'GET') {
      return json(200, { items: serverEmployees, nextCursor: null });
    }
    if (url.pathname === '/api/v1/employees' && method === 'POST') {
      const body = request.postDataJSON();
      postCalls.push({ body });
      const created = {
        id: NEW_ID,
        employeeNo: '100010',
        name: body.name,
        status: '在职',
        isOwner: false,
        phoneMasked: '100****0004',
        companies: [
          {
            companyId: body.companyIds[0],
            companyName: '华南分公司',
            positionId: body.positionIds[0],
            positionName: body.positionIds[0] === P2 ? '合成岗位乙' : '合成岗位甲',
          },
        ],
        version: 1,
      };
      serverEmployees = [created, ...serverEmployees];
      return json(201, created);
    }
    return json(200, { items: [], nextCursor: null });
  });

  const page = await context.newPage();
  const dialog = () => page.getByRole('dialog', { name: '新增员工' });
  const waitUntil = async (fn, label, timeout = 5000) => {
    const start = Date.now();
    while (Date.now() - start < timeout) {
      if (await fn()) return true;
      await page.waitForTimeout(25);
    }
    return false;
  };
  try {
    await page.goto(`${base}/employees`, { waitUntil: 'networkidle' });
    await page.getByText('合成老板').first().waitFor({ timeout: 10000 });
    await page.getByRole('button', { name: '新增员工', exact: true }).click();
    await dialog().waitFor({ timeout: 5000 });
    await dialog().getByRole('button', { name: '重试读取候选' }).waitFor({ timeout: 5000 });
    await dialog().getByLabel('岗位').locator('option').filter({ hasText: '合成岗位甲' }).waitFor({
      state: 'attached',
      timeout: 5000,
    });

    // 首次打开：公司空、岗位 P1 P2 启用；填姓名电话并选 P1。
    await dialog().getByLabel(/姓名/).fill('刷新后新人');
    await dialog().getByLabel(/手机号/).fill('10000000003');
    await dialog().getByLabel('岗位').selectOption(P1);

    // 点击重试：第二次返回公司 C1、岗位 P1 已停用只剩 P2；刷新请求挂起期间不得提交。
    mode = 'refreshing';
    await dialog().getByRole('button', { name: '重试读取候选' }).click();
    const arrived = await Promise.race([
      refreshArrived.then(() => true),
      page.waitForTimeout(4000).then(() => false),
    ]);
    check('refresh-requests-arrived', arrived);
    if (!arrived) throw new Error('candidate refresh requests did not arrive');
    check(
      'refresh-in-progress-submit-disabled',
      await dialog().getByRole('button', { name: '确认提交' }).isDisabled(),
    );
    await dialog()
      .locator('form')
      .evaluate((form) => {
        form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      })
      .catch(() => {});
    await page.waitForTimeout(100);
    check('refresh-in-progress-no-post', postCalls.length === 0, JSON.stringify(postCalls));

    mode = 'refreshed';
    releaseRefreshGate();
    await dialog().getByLabel('公司').locator('option').filter({ hasText: '华南分公司' }).waitFor({
      state: 'attached',
      timeout: 5000,
    });
    await dialog().getByLabel('岗位').locator('option').filter({ hasText: '合成岗位乙' }).waitFor({
      state: 'attached',
      timeout: 5000,
    });
    const refreshedPositionOptions = await dialog().getByLabel('岗位').locator('option').allTextContents();
    check(
      'refresh-disabled-position-removed-from-options',
      !refreshedPositionOptions.some((text) => text.includes('合成岗位甲')),
      JSON.stringify(refreshedPositionOptions),
    );
    const promptShown = await waitUntil(
      async () =>
        (await dialog().getByText(/请重新选择/).count()) > 0,
      'reselect prompt',
      2000,
    );
    check('refresh-invalid-position-prompts-reselect', promptShown);
    check(
      'refresh-clears-invalid-position-selection',
      (await dialog().getByLabel('岗位').inputValue()) === '',
    );
    check(
      'refresh-preserves-other-valid-fields',
      (await dialog().getByLabel(/姓名/).inputValue()) === '刷新后新人' &&
        (await dialog().getByLabel(/手机号/).inputValue()) === '10000000003',
    );

    // 只重选公司、不重选岗位就点确认：旧 P1 不得被提交（零 POST）。
    await dialog().getByLabel('公司').selectOption(C1);
    await dialog().getByRole('button', { name: '确认提交' }).click();
    await page.waitForTimeout(250);
    check('refresh-invalid-position-zero-post', postCalls.length === 0, JSON.stringify(postCalls));
    if (postCalls.length > 0) {
      throw new Error(`stale inactive position was submitted: ${JSON.stringify(postCalls[0]?.body)}`);
    }
    await waitUntil(
      async () => (await dialog().locator('small').allTextContents()).includes('请选择岗位'),
      'position must be reselected',
      3000,
    );

    // 重新选择有效 P2 后才允许提交，且请求体准确、只发一次。
    await dialog().getByLabel('岗位').selectOption(P2);
    await dialog().getByRole('button', { name: '确认提交' }).click();
    await dialog().waitFor({ state: 'detached', timeout: 5000 });
    await page.getByText(/工号 100010/).waitFor({ timeout: 5000 });
    check('refresh-valid-reselect-post-count', postCalls.length === 1, JSON.stringify(postCalls));
    check(
      'refresh-valid-reselect-post-body',
      JSON.stringify(Object.keys(postCalls[0]?.body ?? {}).sort()) ===
        JSON.stringify(['companyIds', 'name', 'phone', 'positionIds']) &&
        JSON.stringify(postCalls[0]?.body) ===
          JSON.stringify({
            name: '刷新后新人',
            phone: '10000000003',
            companyIds: [C1],
            positionIds: [P2],
          }),
      JSON.stringify(postCalls[0]?.body),
    );
  } finally {
    releaseRefreshGate();
    await context.close();
  }
}

async function scenarioReopenRefreshesAndHidesStaleCandidates() {
  const context = await browser.newContext({ viewport: { width: 1360, height: 900 } });
  let phase = 'first';
  let companyGetCount = 0;
  let positionGetCount = 0;
  let postCalls = 0;
  let releaseReopenGate = () => {};
  const reopenGate = new Promise((resolve) => {
    releaseReopenGate = resolve;
  });
  let reopenRequests = 0;
  let reopenArrivedResolve = () => {};
  const reopenArrived = new Promise((resolve) => {
    reopenArrivedResolve = resolve;
  });

  await context.route('**/api/**', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const method = request.method();
    const json = (status, payload) =>
      route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(payload) });

    if (url.pathname === '/api/v1/auth/me') return json(200, ME_CREATE);
    if (url.pathname === '/api/v1/employees' && method === 'GET') {
      return json(200, { items: [OWNER], nextCursor: null });
    }
    if (url.pathname === '/api/v1/employees' && method === 'POST') {
      postCalls += 1;
      return json(500, { code: 'INTERNAL_ERROR', message: '不应提交' });
    }
    if (url.pathname === '/api/v1/companies' && method === 'GET') {
      companyGetCount += 1;
      if (phase === 'first') {
        return json(200, {
          items: [{ id: C1, name: '华南分公司', code: '0001', status: '启用' }],
          nextCursor: null,
        });
      }
      reopenRequests += 1;
      if (reopenRequests >= 2) reopenArrivedResolve();
      await reopenGate;
      return json(500, { code: 'INTERNAL_ERROR', message: '候选刷新失败' });
    }
    if (url.pathname === '/api/v1/positions' && method === 'GET') {
      positionGetCount += 1;
      if (phase === 'first') {
        return json(200, {
          items: [
            { id: P1, name: '合成岗位甲', status: '启用' },
            { id: P2, name: '合成岗位乙', status: '启用' },
          ],
          nextCursor: null,
        });
      }
      reopenRequests += 1;
      if (reopenRequests >= 2) reopenArrivedResolve();
      await reopenGate;
      return json(500, { code: 'INTERNAL_ERROR', message: '候选刷新失败' });
    }
    return json(200, { items: [], nextCursor: null });
  });

  const page = await context.newPage();
  const dialog = () => page.getByRole('dialog', { name: '新增员工' });
  try {
    await page.goto(`${base}/employees`, { waitUntil: 'networkidle' });
    await page.getByText('合成老板').first().waitFor({ timeout: 10000 });

    // 首次打开正常拿到 C1 / P1，填草稿后取消。
    await page.getByRole('button', { name: '新增员工', exact: true }).click();
    await dialog().waitFor({ timeout: 5000 });
    await dialog().getByLabel('公司').locator('option').filter({ hasText: '华南分公司' }).waitFor({
      state: 'attached',
      timeout: 5000,
    });
    await dialog().getByLabel('岗位').locator('option').filter({ hasText: '合成岗位甲' }).waitFor({
      state: 'attached',
      timeout: 5000,
    });
    await dialog().getByLabel(/姓名/).fill('重开旧草稿');
    await dialog().getByLabel('公司').selectOption(C1);
    await dialog().getByLabel('岗位').selectOption(P1);
    await dialog().getByRole('button', { name: '取消' }).click();
    await dialog().waitFor({ state: 'detached', timeout: 5000 });

    const companiesBeforeReopen = companyGetCount;
    const positionsBeforeReopen = positionGetCount;
    phase = 'reopen';
    await page.getByRole('button', { name: '新增员工', exact: true }).click();
    await dialog().waitFor({ timeout: 5000 });

    const arrived = await Promise.race([
      reopenArrived.then(() => true),
      page.waitForTimeout(2000).then(() => false),
    ]);
    check(
      'reopen-forces-candidate-refresh',
      arrived &&
        companyGetCount > companiesBeforeReopen &&
        positionGetCount > positionsBeforeReopen,
      JSON.stringify({ arrived, companiesBeforeReopen, companyGetCount, positionsBeforeReopen, positionGetCount }),
    );
    if (!arrived) {
      const staleCompanyOptions = await dialog().getByLabel('公司').locator('option').allTextContents().catch(() => []);
      const stalePositionOptions = await dialog().getByLabel('岗位').locator('option').allTextContents().catch(() => []);
      const submitDisabled = await dialog().getByRole('button', { name: '确认提交' }).isDisabled().catch(() => false);
      check('reopen-pending-submit-disabled', submitDisabled);
      check(
        'reopen-pending-hides-stale-options',
        false,
        JSON.stringify({ staleCompanyOptions, stalePositionOptions }),
      );
      throw new Error(
        `reopen reused cached candidates instead of refetching: ${JSON.stringify({ staleCompanyOptions, stalePositionOptions })}`,
      );
    }

    // 重开请求挂起期间：提交禁用、旧候选选项不可见、不可写入。
    check(
      'reopen-pending-submit-disabled',
      await dialog().getByRole('button', { name: '确认提交' }).isDisabled(),
    );
    const pendingCompanyOptions = await dialog().getByLabel('公司').locator('option').allTextContents();
    const pendingPositionOptions = await dialog().getByLabel('岗位').locator('option').allTextContents();
    check(
      'reopen-pending-hides-stale-options',
      !pendingCompanyOptions.some((text) => text.includes('华南分公司')) &&
        !pendingPositionOptions.some((text) => text.includes('合成岗位甲')),
      JSON.stringify({ pendingCompanyOptions, pendingPositionOptions }),
    );
    await dialog()
      .locator('form')
      .evaluate((form) => {
        form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      })
      .catch(() => {});
    await page.waitForTimeout(100);
    check('reopen-pending-no-post', postCalls === 0, String(postCalls));

    // 刷新失败：显示失败说明、不显示旧选项、仍不能提交。
    releaseReopenGate();
    await dialog().getByText(/候选读取失败/).first().waitFor({ timeout: 5000 });
    const failedCompanyOptions = await dialog().getByLabel('公司').locator('option').allTextContents();
    const failedPositionOptions = await dialog().getByLabel('岗位').locator('option').allTextContents();
    check(
      'reopen-failure-hides-stale-options',
      !failedCompanyOptions.some((text) => text.includes('华南分公司')) &&
        !failedPositionOptions.some((text) => text.includes('合成岗位甲')),
      JSON.stringify({ failedCompanyOptions, failedPositionOptions }),
    );
    check(
      'reopen-failure-submit-disabled',
      await dialog().getByRole('button', { name: '确认提交' }).isDisabled(),
    );
    check('reopen-failure-no-post', postCalls === 0, String(postCalls));
  } finally {
    releaseReopenGate();
    await context.close();
  }
}

try {
  await scenarioNoCreatePermission();
  await scenarioCreateFlow();
  await scenarioCandidateFailureAndEmpty();
  await scenarioCandidateRefreshInvalidSelection();
  await scenarioReopenRefreshesAndHidesStaleCandidates();
} catch (error) {
  failures.push({ name: 'exception', detail: error instanceof Error ? error.stack ?? error.message : String(error) });
} finally {
  await browser.close();
  server.close();
}

if (failures.length > 0) {
  console.error(JSON.stringify({ failures, ...failures }, null, 2));
  process.exitCode = 1;
} else {
  console.log(JSON.stringify({ ok: true, checks: 'employee-create' }));
}
