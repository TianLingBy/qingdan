// 开发者内测密码登录真实浏览器交互（静态 dist + 路由拦截合成数据，不启动后端/不连服务器）。
// 覆盖：默认关闭隐藏入口、开启后密码登录、首登强制改密、独立 Cookie 头部、无员工端点/无外站请求。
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
const PHONE = '18900000001';
// 落点按实际授权选择：保留目录读 scope 时，密码登录成功仍进入客户目录（目录优先于仅名册入口）。
const IDENTITY = {
  id: '11111111-1111-4111-8111-111111111111',
  name: '合成开发甲',
  scopes: ['api_integration.read', 'developer_customer_accounts.read'],
};
const TENANT_ID = '22222222-2222-4222-8222-222222222222';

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
const browser = browserPath
  ? await chromium.launch({ executablePath: browserPath, headless: true })
  : await chromium.launch({ channel: 'msedge', headless: true });
const context = await browser.newContext();

let passwordEnabled = false;
let loggedIn = false;
let failOnce = false;
const seen = [];
const bad = [];

await context.route('**/api/**', async (route) => {
  const request = route.request();
  const url = new URL(request.url());
  const body = request.postData();
  seen.push({ path: url.pathname, method: request.method(), body });
  if (url.pathname.startsWith('/api/v1/auth/')) bad.push(`员工端点被调用: ${url.pathname}`);
  const json = (status, payload, extra = {}) =>
    route.fulfill({
      status,
      contentType: 'application/json',
      headers: extra.headers ?? {},
      body: JSON.stringify(payload),
    });
  if (url.pathname === '/api/v1/developer/auth/login-options' && request.method() === 'GET') {
    return json(200, { passwordLoginEnabled: passwordEnabled });
  }
  if (url.pathname === '/api/v1/developer/auth/password/login' && request.method() === 'POST') {
    const parsed = JSON.parse(body ?? '{}');
    assert.deepEqual(parsed, { phone: PHONE, password: failOnce ? 'wrong-password' : 'temp-pass-9' });
    if (failOnce) return json(401, { code: 'UNAUTHENTICATED', message: '手机号或密码不正确' });
    return json(200, { status: 'password_change_required' });
  }
  if (url.pathname === '/api/v1/developer/auth/password/change' && request.method() === 'POST') {
    assert.deepEqual(JSON.parse(body ?? '{}'), {
      phone: PHONE,
      currentPassword: 'temp-pass-9',
      newPassword: 'final-pass-9',
    });
    loggedIn = true;
    return json(200, IDENTITY, {
      headers: { 'set-cookie': `qingdan_admin_session=${'a'.repeat(64)}; Path=/api/v1; HttpOnly; SameSite=Lax` },
    });
  }
  if (url.pathname === '/api/v1/developer/auth/me') {
    return loggedIn ? json(200, IDENTITY) : json(401, { code: 'UNAUTHENTICATED', message: 'no session' });
  }
  if (url.pathname === '/api/v1/developer/customers' && request.method() === 'GET') {
    if (!loggedIn) return json(401, { code: 'UNAUTHENTICATED', message: 'no session' });
    return json(200, {
      items: [{ tenantId: TENANT_ID, name: '合成客户甲', status: '启用', version: 1, owners: [] }],
      nextCursor: null,
    });
  }
  bad.push(`未预期 API: ${request.method()} ${url.pathname}`);
  return json(500, { code: 'INTERNAL_ERROR', message: 'unexpected' });
});

const page = await context.newPage();
const external = [];
page.on('request', (r) => {
  if (!r.url().startsWith(base) && !r.url().startsWith('data:') && !r.url().startsWith('blob:')) external.push(r.url());
});

try {
  // 1) 开关关闭：入口隐藏。
  await page.goto(`${base}/developer/login`);
  await page.getByRole('heading', { name: '开发者登录' }).waitFor();
  await page.waitForTimeout(200);
  assert.equal(await page.getByRole('button', { name: '使用内测密码登录' }).count(), 0);

  // 2) 开启后密码登录；错误提示不暴露账号；临时密码登录进入强制改密（无验证码字段）。
  passwordEnabled = true;
  await page.reload();
  await page.getByRole('button', { name: '使用内测密码登录' }).waitFor();
  await page.getByRole('button', { name: '使用内测密码登录' }).click();
  assert.equal(await page.getByLabel('验证码').count(), 0);
  failOnce = true;
  await page.locator('input[name="phone"]').fill(PHONE);
  await page.locator('input[name="password"]').fill('wrong-password');
  await page.locator('form.dev-cust__section button[type="submit"]').click();
  await page.getByText('手机号或密码不正确').waitFor();
  failOnce = false;
  await page.locator('input[name="password"]').fill('temp-pass-9');
  await page.locator('form.dev-cust__section button[type="submit"]').click();
  await page.getByRole('heading', { name: '设置新密码' }).waitFor();

  // 3) 改密校验：两次不一致在客户端拦截；成功后进入客户目录。
  await page.locator('input[name="newPassword"]').fill('final-pass-9');
  await page.locator('input[name="confirmPassword"]').fill('final-pass-8');
  await page.locator('form.dev-cust__section button[type="submit"]').click();
  await page.getByText('两次输入的新密码不一致').waitFor();
  await page.locator('input[name="confirmPassword"]').fill('final-pass-9');
  await page.locator('form.dev-cust__section button[type="submit"]').click();
  await page.waitForURL('**/developer/customers');
  await page.getByText('合成客户甲').waitFor();
  assert.ok((await context.cookies()).some((c) => c.name === 'qingdan_admin_session'));

  assert.deepEqual(bad, [], `越界请求: ${bad.join('; ')}`);
  assert.deepEqual(external, [], `发生外站请求: ${external.join('; ')}`);
  assert.ok(seen.some((r) => r.path === '/api/v1/developer/auth/login-options'));
  assert.ok(seen.some((r) => r.path === '/api/v1/developer/auth/password/login'));
  assert.ok(seen.some((r) => r.path === '/api/v1/developer/auth/password/change'));
  assert.ok(!seen.some((r) => r.path === '/api/v1/developer/auth/code'));
  console.log('developer-password e2e passed: flag off hidden → password login error → forced change → customer directory, isolated developer session');
} finally {
  await context.close();
  await browser.close();
  server.close();
}
