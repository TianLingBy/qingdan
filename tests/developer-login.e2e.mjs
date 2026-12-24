// 用仓库已有的 playwright-core + 本机 Edge/Chromium 做开发者登录真实交互 e2e。
// 边界：只拦截 /api/v1/developer/auth/** 与 /api/v1/developer/customers（返回合成数据）；
// 不启动后端、不触发真实短信；员工 /auth/* 或任何外站请求都会被记为失败。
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
const IDENTITY = {
  id: '11111111-1111-4111-8111-111111111111',
  name: '开发甲',
  scopes: [
    'developer_customer_accounts.read',
    'developer_customer_accounts.update',
    'developer_tenants.update',
  ],
};
const TENANT_ID = '22222222-2222-4222-8222-222222222222';
const OWNER_ID = '33333333-3333-4333-8333-333333333333';
const EMPLOYEE_ID = '44444444-4444-4444-8444-444444444444';
let customerName = '合成客户甲';
let ownerName = '合成老板';
let employeeName = '合成员工乙';
const directoryBody = () => ({
  items: [
    {
      tenantId: TENANT_ID,
      name: customerName,
      status: '启用',
      version: 1,
      owners: [{ id: OWNER_ID, name: ownerName, phoneMasked: '189****0001', status: '在职' }],
    },
  ],
  nextCursor: null,
});
const employeesBody = () => ({
  items: [
    { id: OWNER_ID, tenantId: TENANT_ID, name: ownerName, phoneMasked: '189****0001', status: '在职', isOwner: true, version: 1 },
    { id: EMPLOYEE_ID, tenantId: TENANT_ID, name: employeeName, phoneMasked: '189****0002', status: '在职', isOwner: false, version: 2 },
  ],
  nextCursor: null,
});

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
let loggedIn = false;
let force403 = false;
// 可控延迟员工响应：复现「客户名已出现但员工仍在刷新」，避免用固定 sleep 掩盖。
let employeeHold = false;
let releaseEmployee = () => {};
let employeeGate = Promise.resolve();
const seen = [];
const bad = [];

await context.route('**/api/**', async (route) => {
  const request = route.request();
  const url = new URL(request.url());
  seen.push({ path: url.pathname, method: request.method(), body: request.postData() });
  if (url.pathname.startsWith('/api/v1/auth/') || url.pathname.startsWith('/api/v1/developer/auth/me')) {
    if (!url.pathname.startsWith('/api/v1/developer/auth/')) bad.push(`员工登录端点被调用: ${url.pathname}`);
  }
  const json = (status, body) =>
    route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
  if (url.pathname === '/api/v1/developer/auth/login-options' && request.method() === 'GET') {
    return json(200, { passwordLoginEnabled: false });
  }
  if (url.pathname === '/api/v1/developer/auth/code' && request.method() === 'POST') {
    assert.deepEqual(JSON.parse(request.postData() ?? '{}'), { phone: '18900000001' });
    return json(200, { sent: true });
  }
  if (url.pathname === '/api/v1/developer/auth/login' && request.method() === 'POST') {
    assert.deepEqual(JSON.parse(request.postData() ?? '{}'), { phone: '18900000001', code: '123456' });
    loggedIn = true;
    return json(200, IDENTITY);
  }
  if (url.pathname === '/api/v1/developer/auth/logout' && request.method() === 'POST') {
    loggedIn = false;
    return json(200, { ok: true });
  }
  if (url.pathname === '/api/v1/developer/auth/me') {
    return loggedIn ? json(200, IDENTITY) : json(401, { code: 'UNAUTHENTICATED', message: 'no session' });
  }
  if (url.pathname === '/api/v1/developer/customers') {
    if (!loggedIn) return json(401, { code: 'UNAUTHENTICATED', message: 'no session' });
    if (force403) return json(403, { code: 'FORBIDDEN', message: '无查看权限' });
    return json(200, directoryBody());
  }
  if (url.pathname.endsWith('/employees') && request.method() === 'GET') {
    if (employeeHold) await employeeGate;
    return json(200, employeesBody());
  }
  if (url.pathname.endsWith('/status-summary') && request.method() === 'GET') {
    return json(200, { tenantId: TENANT_ID, version: 1, totalEmployees: 2, activeEmployees: 2, disabledEmployees: 0 });
  }
  if (url.pathname.endsWith('/name') && request.method() === 'PATCH') {
    const name = JSON.parse(request.postData() ?? '{}').name;
    const isEmployee = url.pathname.includes('/employees/');
    assert.equal(request.headers()['if-match'], isEmployee ? '"2"' : '"1"');
    assert.deepEqual(JSON.parse(request.postData() ?? '{}'), { name });
    if (isEmployee) {
      employeeName = name;
      return json(200, {
        id: EMPLOYEE_ID,
        tenantId: TENANT_ID,
        name,
        phoneMasked: '189****0002',
        status: '在职',
        isOwner: false,
        version: 3,
      });
    }
    customerName = name;
    // 与后端一致：客户改名同事务更新首位 owner 姓名，员工重读的新响应里能看到。
    ownerName = name;
    return json(200, { tenantId: TENANT_ID, name, version: 2 });
  }
  bad.push(`未预期的 API: ${request.method()} ${url.pathname}`);
  return json(500, { code: 'INTERNAL_ERROR', message: 'unexpected' });
});

const page = await context.newPage();
const external = [];
page.on('request', (r) => {
  if (!r.url().startsWith(base) && !r.url().startsWith('data:') && !r.url().startsWith('blob:')) external.push(r.url());
});

try {
  // 1) 未登录进入目录 → 401 明示 + 可达入口。
  await page.goto(`${base}/developer/customers`);
  await page.getByText('需要登录开发者后台').waitFor();
  assert.equal(await page.getByText('合成客户甲').count(), 0, '401 不得露出旧租户数据');
  await page.getByRole('button', { name: '去开发者登录' }).click();
  await page.waitForURL('**/developer/login');
  await page.getByRole('heading', { name: '开发者登录' }).waitFor();
  assert.equal(await page.getByRole('button', { name: '使用内测密码登录' }).count(), 0, '默认关闭时不得出现密码入口');

  // 2) 发码 → 输码 → 登录 → 目录（不经过旧名册 mock）。
  await page.getByLabel('手机号').fill('18900000001');
  await page.getByRole('button', { name: '发送验证码' }).click();
  await page.getByText('验证码已发送').waitFor();
  await page.getByLabel('验证码').fill('123456');
  await page.getByRole('button', { name: '登录并进入客户目录' }).click();
  await page.waitForURL('**/developer/customers');
  await page.getByText('合成客户甲').waitFor();
  assert.ok(!seen.some((r) => r.path === '/api/v1/auth/me'), '不得调用员工 /auth/me');

  // 2b) 真实改名交互：客户姓名共享 tenant update；员工只有非 owner 行可改。
  await page.getByText('合成客户甲').first().click();
  // 先确认首轮员工已渲染，后面的重读门闩才不会被首轮请求误触。
  await page.getByRole('row', { name: /合成员工乙/ }).waitFor();
  await page.getByRole('button', { name: '修改客户姓名' }).click();
  await page.getByText('同时更新首位主账号的姓名，公司名称不变。').waitFor();
  await page.getByRole('textbox', { name: '客户姓名', exact: true }).fill('改名客户');
  // 改名成功会重置员工查询：先挂住员工响应，复现 CI 里「客户名已出现、员工仍在刷新」。
  employeeHold = true;
  employeeGate = new Promise((resolve) => {
    releaseEmployee = resolve;
  });
  await Promise.all([
    page.waitForRequest((r) => r.method() === 'GET' &&
      new URL(r.url()).pathname === `/api/v1/developer/customers/${TENANT_ID}/employees`, { timeout: 15000 }),
    page.getByRole('button', { name: '确认改名' }).click(),
  ]);
  await page.getByText('改名客户').first().waitFor();
  // 门闩 = 员工重读请求真的到达；响应仍被扣住时页面必须已切到加载态，旧行不得残留。
  const detail = page.locator('.dev-cust__detail');
  await page.locator('.dev-cust__detail[data-state="loading"]').waitFor();
  assert.equal(await detail.getByRole('button', { name: '改名', exact: true }).count(), 0, '员工未就绪时不得出现行内入口');

  employeeHold = false;
  releaseEmployee();
  await employeeGate;
  // 客户改名会同步首位 owner 姓名，用它作行标识，确认渲染的是重读后的员工行。
  const ownerRow = page.getByRole('row', { name: /改名客户/ });
  const employeeRow = page.getByRole('row', { name: /合成员工乙/ });
  // 等两种真实员工行都出现，再按各自行断言，不靠全页 count 或盲重试。
  await ownerRow.waitFor();
  await employeeRow.waitFor();
  assert.equal(await ownerRow.getByRole('button', { name: '改名', exact: true }).count(), 0, 'owner 行不展示个人改名入口');
  assert.equal(await employeeRow.getByRole('button', { name: '改名', exact: true }).count(), 1);
  await employeeRow.getByRole('button', { name: '改名', exact: true }).click();
  await page.getByRole('textbox', { name: '员工姓名', exact: true }).fill('改名员工');
  await page.getByRole('button', { name: '确认改名' }).click();
  await page.getByRole('cell', { name: '改名员工' }).waitFor();

  // 3) 退出 → 回登录页，目录数据消失。
  await page.getByRole('button', { name: '退出开发者登录' }).click();
  await page.waitForURL('**/developer/login');
  await page.getByRole('heading', { name: '开发者登录' }).waitFor();
  assert.equal(await page.getByText('改名客户').count(), 0);

  // 3b) 带外站 returnTo 进入登录页：成功后仍只回站内客户目录，绝不外跳。
  await page.goto(`${base}/developer/login?returnTo=https%3A%2F%2Fevil.example%2Fsteal`);
  await page.getByLabel('手机号').fill('18900000001');
  await page.getByLabel('验证码').fill('123456');
  await page.getByRole('button', { name: '登录并进入客户目录' }).click();
  await page.waitForURL('**/developer/customers');
  assert.equal(new URL(page.url()).origin, base, '登录后必须留在站内，不认 returnTo');
  await page.getByText('改名客户').waitFor();
  await page.getByRole('button', { name: '退出开发者登录' }).click();
  await page.waitForURL('**/developer/login');

  // 4) 403 与 401 区分：不显示登录入口、不露旧数据。
  loggedIn = true;
  force403 = true;
  await page.goto(`${base}/developer/customers`);
  await page.getByText('未获查看权限').waitFor();
  assert.equal(await page.getByText('改名客户').count(), 0);
  assert.equal(await page.getByRole('button', { name: '去开发者登录' }).count(), 0);

  assert.deepEqual(bad, [], `越界请求: ${bad.join('; ')}`);
  assert.deepEqual(external, [], `发生外站请求: ${external.join('; ')}`);
  // 登录成功只允许同源站内跳转，不认 returnTo 之类外站回跳参数。
  assert.ok(!seen.some((r) => r.path.includes('returnTo')));
  console.log('developer-login e2e passed: 401 entry → send code → login → customer/employee rename (strong If-Match, owner has no rename) → logout → 403 isolation, no employee auth/business login, no external redirect');
} finally {
  await context.close();
  await browser.close();
  server.close();
}
