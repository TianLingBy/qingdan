// 开发者运维密码登录真实浏览器交互（静态 dist + 路由拦截合成数据，不启动后端/不连服务器）。
// 覆盖：默认关闭隐藏表单、开启后密码登录错误、首登强制改密只发 newPassword、
// 首次绑定（本地二维码/手动密钥、含前导零动态码、10 个恢复码一次展示、明确确认后 ack）→ 目录；
// 无短信/员工端点、无自动重发、无外站请求、独立 HttpOnly Cookie。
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
const TEMP_PASSWORD = 'temp-pass-9';
const FINAL_PASSWORD = 'final-pass-9';
const IDENTITY = {
  id: '11111111-1111-4111-8111-111111111111',
  name: '合成开发甲',
  scopes: ['api_integration.read', 'developer_customer_accounts.read'],
};
const TENANT_ID = '22222222-2222-4222-8222-222222222222';
const SETUP = {
  secret: 'JBSWY3DPEHPK3PXP',
  otpauthUri: 'otpauth://totp/Qingdan:dev?secret=JBSWY3DPEHPK3PXP&issuer=Qingdan',
};
const RECOVERY_CODES = Array.from({ length: 10 }, (_, index) => `ABCD-EFGH-${String(index).padStart(4, '0')}`);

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
let loginFailures = 0;
let setupCalls = 0;
let ackCalls = 0;
const seen = [];
const bad = [];

await context.route('**/api/**', async (route) => {
  const request = route.request();
  const url = new URL(request.url());
  const body = request.postData();
  seen.push({ path: url.pathname, method: request.method(), body });
  if (url.pathname.startsWith('/api/v1/auth/')) bad.push(`员工端点被调用: ${url.pathname}`);
  if (url.pathname === '/api/v1/developer/auth/code' || url.pathname === '/api/v1/developer/auth/login') {
    bad.push(`旧短信入口被调用: ${url.pathname}`);
  }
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
    assert.deepEqual(parsed, { phone: PHONE, password: failOnce ? 'wrong-password' : TEMP_PASSWORD });
    if (failOnce) {
      loginFailures += 1;
      return json(401, { code: 'UNAUTHENTICATED', message: '手机号或密码不正确' });
    }
    return json(200, { status: 'password_change_required' });
  }
  if (url.pathname === '/api/v1/developer/auth/password/change' && request.method() === 'POST') {
    assert.deepEqual(JSON.parse(body ?? '{}'), { newPassword: FINAL_PASSWORD });
    return json(200, { status: 'enrollment_required' });
  }
  if (url.pathname === '/api/v1/developer/auth/mfa/setup' && request.method() === 'POST') {
    setupCalls += 1;
    assert.deepEqual(JSON.parse(body ?? '{}'), {});
    return json(200, SETUP);
  }
  if (url.pathname === '/api/v1/developer/auth/mfa/verify' && request.method() === 'POST') {
    assert.deepEqual(JSON.parse(body ?? '{}'), { code: '000123' });
    return json(200, { status: 'enrollment_ack_required', recoveryCodes: RECOVERY_CODES });
  }
  if (url.pathname === '/api/v1/developer/auth/mfa/ack' && request.method() === 'POST') {
    ackCalls += 1;
    assert.deepEqual(JSON.parse(body ?? '{}'), { confirmed: true });
    loggedIn = true;
    return json(
      200,
      { status: 'ok', ...IDENTITY },
      {
        headers: {
          'set-cookie': `qingdan_admin_session=${'a'.repeat(64)}; Path=/api/v1; HttpOnly; SameSite=Strict`,
        },
      },
    );
  }
  if (url.pathname === '/api/v1/developer/auth/me') {
    return loggedIn
      ? json(200, IDENTITY)
      : json(401, { code: 'UNAUTHENTICATED', message: 'no session' });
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
const consoleMessages = [];
page.on('request', (r) => {
  if (!r.url().startsWith(base) && !r.url().startsWith('data:') && !r.url().startsWith('blob:')) external.push(r.url());
});
page.on('console', (msg) => consoleMessages.push(msg.text()));

try {
  // 1) 开关关闭：不显示密码表单，也不提供短信/员工降级入口。
  await page.goto(`${base}/developer/login`);
  await page.getByRole('heading', { name: '开发者登录' }).waitFor();
  await page.getByText('运维密码登录未开启').waitFor();
  assert.equal(await page.locator('input[name="phone"]').count(), 0);
  assert.equal(await page.locator('input[name="password"]').count(), 0);
  assert.equal(await page.getByRole('button', { name: '发送验证码' }).count(), 0);
  assert.equal(await page.getByText('员工登录').count(), 0);

  // 2) 开启后密码登录；错误不暴露账号，且不自动重发。
  passwordEnabled = true;
  await page.reload();
  await page.locator('input[name="phone"]').waitFor();
  assert.equal(await page.locator('input[name="code"]').count(), 0, '密码登录阶段不得出现短信验证码字段');
  failOnce = true;
  await page.locator('input[name="phone"]').fill(PHONE);
  await page.locator('input[name="password"]').fill('wrong-password');
  await page.getByRole('button', { name: '下一步' }).click();
  await page.getByText('手机号或密码不正确').waitFor();
  assert.equal(await page.getByText('不存在').count(), 0);
  assert.equal(loginFailures, 1, '401 后不得自动重发登录请求');
  failOnce = false;
  await page.locator('input[name="password"]').fill(TEMP_PASSWORD);
  await page.getByRole('button', { name: '下一步' }).click();
  await page.getByRole('heading', { name: '设置新密码' }).waitFor();

  // 3) 强制改密：本地校验两次不一致；成功请求 body 只有 newPassword。
  await page.locator('input[name="newPassword"]').fill(FINAL_PASSWORD);
  await page.locator('input[name="confirmPassword"]').fill('final-pass-8');
  await page.getByRole('button', { name: '确认修改' }).click();
  await page.getByText('两次输入的新密码不一致').waitFor();
  await page.locator('input[name="confirmPassword"]').fill(FINAL_PASSWORD);
  await page.getByRole('button', { name: '确认修改' }).click();

  // 4) 自动 setup 一次：本地二维码 + 手动录入密钥 + 含前导零 6 位动态码。
  await page.getByRole('heading', { name: '绑定身份验证器' }).waitFor();
  await page.locator('[data-testid="mfa-setup-qr"] svg').waitFor();
  assert.equal(await page.locator('[data-testid="mfa-setup-secret"]').innerText(), SETUP.secret);
  assert.equal(setupCalls, 1, '进入绑定步骤只自动获取一次，不自动重发');
  await page.locator('input[name="code"]').fill('000123');
  await page.getByRole('button', { name: '验证并继续' }).click();

  // 5) 新绑定成功：10 个恢复码只显示一次；未勾选离线保存前 ack 不可点击。
  await page.getByRole('heading', { name: '保存恢复码' }).waitFor();
  const codeItems = page.locator('[data-testid="mfa-recovery-codes"] code');
  assert.equal(await codeItems.count(), 10);
  for (let index = 0; index < 10; index += 1) {
    assert.equal(await codeItems.nth(index).innerText(), RECOVERY_CODES[index]);
  }
  const ackButton = page.getByRole('button', { name: '确认已保存并进入后台' });
  assert.equal(await ackButton.isDisabled(), true, '未确认离线保存前不得 ack');
  assert.equal(ackCalls, 0);
  await page.getByLabel('我已离线保存全部 10 个恢复码').check();
  assert.equal(await ackButton.isDisabled(), false);
  await ackButton.click();

  // 6) ack 成功才进入后台并签发独立 HttpOnly Cookie。
  await page.waitForURL('**/developer/customers');
  await page.getByText('合成客户甲').waitFor();
  assert.equal(ackCalls, 1);
  assert.ok((await context.cookies()).some((c) => c.name === 'qingdan_admin_session'));
  const cookieVisible = await page.evaluate(() => document.cookie);
  assert.ok(!cookieVisible.includes('qingdan_admin_session'), 'HttpOnly 会话 Cookie 不得被脚本读取');

  // 7) 无敏感材料进入 URL/存储/剪贴板/日志。
  const state = await page.evaluate(() => ({
    href: location.href,
    localStorage: JSON.stringify(localStorage),
    sessionStorage: JSON.stringify(sessionStorage),
    cookie: document.cookie,
  }));
  for (const marker of [SETUP.secret, SETUP.otpauthUri, RECOVERY_CODES[0], '000123', TEMP_PASSWORD, FINAL_PASSWORD]) {
    assert.ok(!state.href.includes(marker), 'URL 不得包含敏感材料');
    assert.ok(!state.localStorage.includes(marker), 'localStorage 不得包含敏感材料');
    assert.ok(!state.sessionStorage.includes(marker), 'sessionStorage 不得包含敏感材料');
    assert.ok(!state.cookie.includes(marker), 'Cookie 不得包含敏感材料');
    assert.ok(!consoleMessages.join('\n').includes(marker), '控制台不得输出敏感材料');
  }

  assert.deepEqual(bad, [], `越界请求: ${bad.join('; ')}`);
  assert.deepEqual(external, [], `发生外站请求: ${external.join('; ')}`);
  assert.ok(seen.some((r) => r.path === '/api/v1/developer/auth/login-options'));
  assert.ok(seen.some((r) => r.path === '/api/v1/developer/auth/password/login'));
  assert.ok(seen.some((r) => r.path === '/api/v1/developer/auth/password/change'));
  assert.ok(seen.some((r) => r.path === '/api/v1/developer/auth/mfa/setup'));
  assert.ok(seen.some((r) => r.path === '/api/v1/developer/auth/mfa/verify'));
  assert.ok(seen.some((r) => r.path === '/api/v1/developer/auth/mfa/ack'));
  console.log('developer-password e2e passed: flag off hidden → password error → forced change ({newPassword} only) → setup QR/manual secret → leading-zero TOTP → 10 recovery codes once → explicit ack → customer directory; isolated HttpOnly session, no SMS/employee endpoints');
} finally {
  await context.close();
  await browser.close();
  server.close();
}
