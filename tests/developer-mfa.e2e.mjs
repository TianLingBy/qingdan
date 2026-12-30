// #659 5A 运维 MFA 登录真实浏览器交互（静态 dist + 路由拦截合成数据，不启动后端/不连服务器）。
// 覆盖：已绑定动态码（含前导零、401/429/断网可恢复且不自动重发）、恢复码重新绑定与改用其他恢复码、
// 中途取消与迟到响应清理、绑定错误重试、本地二维码/手动密钥、10 个恢复码一次展示、明确确认后 ack、
// 手机宽度不溢出、无短信/员工降级、无敏感材料进入 URL/存储/剪贴板/日志/原始响应。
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
const PASSWORD = 'mfa-pass-9';
const IDENTITY = {
  id: '11111111-1111-4111-8111-111111111111',
  name: '合成 MFA 运维',
  scopes: ['api_integration.read', 'developer_customer_accounts.read'],
};
const TENANT_ID = '22222222-2222-4222-8222-222222222222';
const SETUP_1 = {
  secret: 'JBSWY3DPEHPK3PXP',
  otpauthUri: 'otpauth://totp/Qingdan:dev?secret=JBSWY3DPEHPK3PXP&issuer=Qingdan',
};
const SETUP_2 = {
  secret: 'KRSXG5CTMVRXEZLUKN2XAZLS',
  otpauthUri: 'otpauth://totp/Qingdan:dev?secret=KRSXG5CTMVRXEZLUKN2XAZLS&issuer=Qingdan',
};
const SETUP_3 = {
  secret: 'MZXW6YTBOIYTEZLSOIYTEZLS',
  otpauthUri: 'otpauth://totp/Qingdan:dev?secret=MZXW6YTBOIYTEZLSOIYTEZLS&issuer=Qingdan',
};
const RECOVERY_CODES_1 = Array.from({ length: 10 }, (_, i) => `CODE-ONE-${String(i).padStart(4, '0')}`);
const RECOVERY_CODES_2 = Array.from({ length: 10 }, (_, i) => `CODE-TWO-${String(i).padStart(4, '0')}`);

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
const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
await context.addInitScript(() => {
  window.__clipboardCalls = 0;
  const block = () => {
    window.__clipboardCalls += 1;
    return Promise.reject(new Error('clipboard blocked in test'));
  };
  try {
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText: block, readText: block, write: block },
      configurable: true,
    });
  } catch {
    try {
      navigator.clipboard.writeText = block;
      navigator.clipboard.readText = block;
    } catch {
      // ignore
    }
  }
});

let passwordNext = 'totp_required';
let passwordChangeNext = 'enrollment_required';
let loggedIn = false;
let verifyHandler;
let setupHandler;
let recoverHandler;
let ackHandler;
let verifyCalls = 0;
let setupCalls = 0;
let recoverCalls = 0;
let ackCalls = 0;
let cancelCalls = 0;
const verifyBodies = [];
const setupBodies = [];
const recoverBodies = [];
const ackBodies = [];
const seen = [];
const bad = [];

function resetScenario() {
  passwordNext = 'totp_required';
  passwordChangeNext = 'enrollment_required';
  loggedIn = false;
  verifyCalls = 0;
  setupCalls = 0;
  recoverCalls = 0;
  ackCalls = 0;
  cancelCalls = 0;
  verifyBodies.length = 0;
  setupBodies.length = 0;
  recoverBodies.length = 0;
  ackBodies.length = 0;
  verifyHandler = (parsed) => {
    if (parsed.code === '000123') {
      return { status: 200, body: { status: 'ok', ...IDENTITY } };
    }
    return { status: 401, body: { code: 'UNAUTHENTICATED', message: '动态码不正确' } };
  };
  setupHandler = () => ({ status: 200, body: SETUP_1 });
  recoverHandler = () => ({ status: 200, body: { status: 'enrollment_required' } });
  ackHandler = () => ({ status: 200, body: { status: 'ok', ...IDENTITY } });
}
resetScenario();

function parseBody(request) {
  const raw = request.postData();
  return raw ? JSON.parse(raw) : {};
}

function respond(route, result) {
  if (result.abort) return route.abort('failed');
  return route.fulfill({
    status: result.status,
    contentType: 'application/json',
    headers: result.headers ?? {},
    body: JSON.stringify(result.body),
  });
}

await context.route('**/api/**', async (route) => {
  const request = route.request();
  const url = new URL(request.url());
  const pathname = url.pathname;
  const body = request.postData();
  seen.push({ path: pathname, method: request.method(), body });
  if (pathname.startsWith('/api/v1/auth/')) bad.push(`员工端点被调用: ${pathname}`);
  if (pathname === '/api/v1/developer/auth/code' || pathname === '/api/v1/developer/auth/login') {
    bad.push(`旧短信入口被调用: ${pathname}`);
  }
  if (pathname === '/api/v1/developer/auth/login-options' && request.method() === 'GET') {
    return respond(route, { status: 200, body: { passwordLoginEnabled: true } });
  }
  if (pathname === '/api/v1/developer/auth/password/login' && request.method() === 'POST') {
    assert.deepEqual(parseBody(request), { phone: PHONE, password: PASSWORD });
    return respond(route, { status: 200, body: { status: passwordNext } });
  }
  if (pathname === '/api/v1/developer/auth/password/change' && request.method() === 'POST') {
    const parsed = parseBody(request);
    assert.deepEqual(Object.keys(parsed), ['newPassword']);
    return respond(route, { status: 200, body: { status: passwordChangeNext } });
  }
  if (pathname === '/api/v1/developer/auth/mfa/verify' && request.method() === 'POST') {
    verifyCalls += 1;
    const parsed = parseBody(request);
    verifyBodies.push(parsed);
    const result = await verifyHandler(parsed);
    if (result.status === 200 && result.body?.status === 'ok') loggedIn = true;
    return respond(route, result);
  }
  if (pathname === '/api/v1/developer/auth/mfa/setup' && request.method() === 'POST') {
    setupCalls += 1;
    const parsed = parseBody(request);
    setupBodies.push(parsed);
    return respond(route, await setupHandler(parsed));
  }
  if (pathname === '/api/v1/developer/auth/mfa/recover' && request.method() === 'POST') {
    recoverCalls += 1;
    const parsed = parseBody(request);
    recoverBodies.push(parsed);
    const result = await recoverHandler(parsed);
    return respond(route, result);
  }
  if (pathname === '/api/v1/developer/auth/mfa/ack' && request.method() === 'POST') {
    ackCalls += 1;
    const parsed = parseBody(request);
    ackBodies.push(parsed);
    assert.deepEqual(parsed, { confirmed: true });
    const result = await ackHandler(parsed);
    if (result.status === 200 && result.body?.status === 'ok') {
      loggedIn = true;
      return respond(route, {
        ...result,
        headers: {
          ...(result.headers ?? {}),
          'set-cookie': `qingdan_admin_session=${'b'.repeat(64)}; Path=/api/v1; HttpOnly; SameSite=Strict`,
        },
      });
    }
    return respond(route, result);
  }
  if (pathname === '/api/v1/developer/auth/mfa/cancel' && request.method() === 'POST') {
    cancelCalls += 1;
    return respond(route, { status: 200, body: { ok: true } });
  }
  if (pathname === '/api/v1/developer/auth/logout' && request.method() === 'POST') {
    loggedIn = false;
    return respond(route, { status: 200, body: { ok: true } });
  }
  if (pathname === '/api/v1/developer/auth/me') {
    return loggedIn
      ? respond(route, { status: 200, body: IDENTITY })
      : respond(route, { status: 401, body: { code: 'UNAUTHENTICATED', message: 'no session' } });
  }
  if (pathname === '/api/v1/developer/customers' && request.method() === 'GET') {
    if (!loggedIn) return respond(route, { status: 401, body: { code: 'UNAUTHENTICATED', message: 'no session' } });
    return respond(route, {
      status: 200,
      body: {
        items: [{ tenantId: TENANT_ID, name: '合成客户甲', status: '启用', version: 1, owners: [] }],
        nextCursor: null,
      },
    });
  }
  bad.push(`未预期 API: ${request.method} ${pathname}`);
  return respond(route, { status: 500, body: { code: 'INTERNAL_ERROR', message: 'unexpected' } });
});

let page = await context.newPage();
const external = [];
const consoleMessages = [];
function watchPage(target) {
  target.on('request', (r) => {
    if (!r.url().startsWith(base) && !r.url().startsWith('data:') && !r.url().startsWith('blob:')) {
      external.push(r.url());
    }
  });
  target.on('console', (msg) => consoleMessages.push(msg.text()));
}
watchPage(page);

async function submitPassword() {
  await page.locator('input[name="phone"]').fill(PHONE);
  await page.locator('input[name="password"]').fill(PASSWORD);
  await page.getByRole('button', { name: '下一步' }).click();
}

async function waitForCancelCount(expected) {
  for (let i = 0; i < 100 && cancelCalls < expected; i += 1) {
    await page.waitForTimeout(20);
  }
  assert.equal(cancelCalls, expected);
}

async function assertNoForbiddenDomText(label) {
  const text = await page.locator('body').innerText();
  assert.ok(!text.includes('短信'), `${label}: 不得出现短信入口`);
  assert.ok(!text.includes('员工登录'), `${label}: 不得出现员工登录入口`);
  assert.ok(!text.includes('验证码登录'), `${label}: 不得引导验证码登录`);
}

async function assertNoSensitiveLeak(markers, label) {
  const state = await page.evaluate(() => ({
    href: location.href,
    localStorage: JSON.stringify(localStorage),
    sessionStorage: JSON.stringify(sessionStorage),
    cookie: document.cookie,
    clipboardCalls: window.__clipboardCalls,
  }));
  assert.equal(state.clipboardCalls, 0, `${label}: 不得调用剪贴板`);
  for (const marker of markers) {
    assert.ok(!state.href.includes(marker), `${label}: URL 不得包含敏感材料`);
    assert.ok(!state.localStorage.includes(marker), `${label}: localStorage 不得包含敏感材料`);
    assert.ok(!state.sessionStorage.includes(marker), `${label}: sessionStorage 不得包含敏感材料`);
    assert.ok(!state.cookie.includes(marker), `${label}: Cookie 不得包含敏感材料`);
    assert.ok(!consoleMessages.join('\n').includes(marker), `${label}: 控制台不得输出敏感材料`);
  }
}

try {
  // 场景 1：已绑定登录——401/429/断网可恢复、不自动重发、6 位含前导零原样发送。
  resetScenario();
  let attackStep = 0;
  verifyHandler = (parsed) => {
    attackStep += 1;
    if (attackStep === 1) return { status: 401, body: { code: 'UNAUTHENTICATED', message: 'x' } };
    if (attackStep === 2) {
      return {
        status: 429,
        body: { code: 'RATE_LIMITED', message: 'x', details: { retryAfterSeconds: 30 } },
      };
    }
    if (attackStep === 3) return { abort: true };
    if (parsed.code === '000123') return { status: 200, body: { status: 'ok', ...IDENTITY } };
    return { status: 401, body: { code: 'UNAUTHENTICATED', message: 'x' } };
  };
  await page.goto(`${base}/developer/login`);
  await page.getByRole('heading', { name: '开发者登录' }).waitFor();
  await submitPassword();
  await page.getByRole('heading', { name: '验证身份验证器' }).waitFor();
  await assertNoForbiddenDomText('bound verify');
  assert.equal(await page.locator('input[name="code"]').count(), 1);

  await page.locator('input[name="code"]').fill('123456');
  await page.getByRole('button', { name: '验证并进入后台' }).click();
  await page.getByText('动态码验证失败').waitFor();
  assert.equal(verifyCalls, 1);
  await page.waitForTimeout(250);
  assert.equal(verifyCalls, 1, '401 后不得自动重发动态码');

  await page.locator('input[name="code"]').fill('000123');
  await page.getByRole('button', { name: '验证并进入后台' }).click();
  await page.getByText('30 秒').waitFor();
  assert.equal(verifyCalls, 2);
  await page.waitForTimeout(250);
  assert.equal(verifyCalls, 2, '429 后不得自动重试');

  await page.getByRole('button', { name: '验证并进入后台' }).click();
  await page.getByText('无法连接服务').waitFor();
  assert.equal(verifyCalls, 3);
  await page.waitForTimeout(250);
  assert.equal(verifyCalls, 3, '断网后不得自动重发');

  await page.locator('input[name="code"]').fill('000123');
  await page.getByRole('button', { name: '验证并进入后台' }).click();
  await page.waitForURL('**/developer/customers');
  await page.getByText('合成客户甲').waitFor();
  assert.equal(verifyCalls, 4);
  assert.deepEqual(verifyBodies.at(-1), { code: '000123' });
  assert.equal(await page.evaluate(() => document.cookie.includes('qingdan_admin_session')), false);

  // 场景 2：enrollment_required 自动 setup 一次；500 错误手动重试；重试挂起时取消返回，
  // 随后迟到的 setup 响应绝不能在页面重新显示绑定材料，也不自动再次 setup/cancel。
  resetScenario();
  passwordNext = 'enrollment_required';
  let setupPhase = 0;
  let releaseLateSetup;
  const lateSetupGate = new Promise((resolve) => {
    releaseLateSetup = resolve;
  });
  setupHandler = async () => {
    setupPhase += 1;
    if (setupPhase === 1) {
      return { status: 500, body: { code: 'INTERNAL_ERROR', message: 'x' } };
    }
    await lateSetupGate;
    return { status: 200, body: SETUP_1 };
  };
  await page.goto(`${base}/developer/login`);
  await page.getByRole('heading', { name: '开发者登录' }).waitFor();
  await submitPassword();
  await page.getByRole('heading', { name: '绑定身份验证器' }).waitFor();
  await page.getByRole('button', { name: '重试获取绑定信息' }).waitFor();
  assert.equal(setupCalls, 1, 'setup 失败后不得自动重试');
  assert.equal(await page.locator('[data-testid="mfa-setup-secret"]').count(), 0);
  await page.waitForTimeout(250);
  assert.equal(setupCalls, 1);

  const retryRequest = page.waitForRequest(
    (r) => new URL(r.url()).pathname === '/api/v1/developer/auth/mfa/setup',
  );
  await page.getByRole('button', { name: '重试获取绑定信息' }).click();
  await retryRequest;
  assert.equal(setupCalls, 2);
  await page.getByRole('button', { name: '取消并返回登录' }).click();
  await page.getByRole('heading', { name: '开发者登录' }).waitFor();
  await page.locator('input[name="phone"]').waitFor();
  await waitForCancelCount(1);
  releaseLateSetup();
  await page.waitForTimeout(350);
  assert.equal(await page.locator('[data-testid="mfa-setup-secret"]').count(), 0, '迟到响应不得显示绑定密钥');
  assert.equal(await page.locator('[data-testid="mfa-setup-qr"]').count(), 0);
  assert.ok(!(await page.locator('body').innerText()).includes(SETUP_1.secret));
  assert.equal(setupCalls, 2, '取消后不得自动再次 setup');
  assert.equal(cancelCalls, 1, '取消只发送一次');
  await assertNoSensitiveLeak([SETUP_1.secret, SETUP_1.otpauthUri], 'late setup after cancel');

  // 场景 3：已绑定改用恢复码（错误不自动重发）→ 绑定中断改用其他恢复码 → 新验证器绑定 →
  // 手动密钥/二维码、手机窄屏不溢出、含前导零动态码 → 10 个恢复码一次展示 → 明确确认后 ack。
  resetScenario();
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto(`${base}/developer/login`);
  await page.getByRole('heading', { name: '开发者登录' }).waitFor();
  await submitPassword();
  await page.getByRole('heading', { name: '验证身份验证器' }).waitFor();
  await page.getByRole('button', { name: '改用恢复码' }).click();
  await page.getByRole('heading', { name: '使用恢复码重新绑定' }).waitFor();
  recoverHandler = (parsed) => {
    if (parsed.recoveryCode === 'RECOVERY-GOOD-0001' || parsed.recoveryCode === 'RECOVERY-GOOD-0002') {
      return { status: 200, body: { status: 'enrollment_required' } };
    }
    return { status: 401, body: { code: 'UNAUTHENTICATED', message: 'x' } };
  };
  await page.locator('input[name="recoveryCode"]').fill('RECOVERY-BAD-0000');
  await page.getByRole('button', { name: '验证恢复码' }).click();
  await page.getByText('恢复码验证失败').waitFor();
  assert.equal(recoverCalls, 1);
  await page.waitForTimeout(250);
  assert.equal(recoverCalls, 1, '恢复码错误后不得自动重发');
  assert.equal(await page.getByRole('button', { name: '改用动态码' }).count(), 0, '恢复尝试后不得误导回已轮换挑战的动态码');

  setupHandler = () => ({ status: 200, body: SETUP_2 });
  await page.locator('input[name="recoveryCode"]').fill('RECOVERY-GOOD-0001');
  await page.getByRole('button', { name: '验证恢复码' }).click();
  await page.getByRole('heading', { name: '重新绑定身份验证器' }).waitFor();
  await page.locator('[data-testid="mfa-setup-qr"] svg').waitFor();
  assert.equal(await page.locator('[data-testid="mfa-setup-secret"]').innerText(), SETUP_2.secret);
  assert.equal(await page.getByText('改用其他恢复码').count(), 1);

  // 中断可用另一个剩余恢复码重新开始，旧绑定密钥立即从页面清除。
  setupHandler = () => ({ status: 200, body: SETUP_3 });
  await page.getByRole('button', { name: '改用其他恢复码' }).click();
  await page.getByRole('heading', { name: '使用恢复码重新绑定' }).waitFor();
  assert.equal(await page.locator('[data-testid="mfa-setup-secret"]').count(), 0);
  await page.locator('input[name="recoveryCode"]').fill('RECOVERY-GOOD-0002');
  await page.getByRole('button', { name: '验证恢复码' }).click();
  await page.getByRole('heading', { name: '重新绑定身份验证器' }).waitFor();
  await page.locator('[data-testid="mfa-setup-qr"] svg').waitFor();
  assert.equal(await page.locator('[data-testid="mfa-setup-secret"]').innerText(), SETUP_3.secret);

  // 手机窄屏切换后继续（验证器换到手机/另一设备仍可手动密钥继续），二维码/密钥/输入不溢出。
  await page.setViewportSize({ width: 320, height: 720 });
  const setupOverflow = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    innerWidth: window.innerWidth,
    secretVisible: Boolean(document.querySelector('[data-testid="mfa-setup-secret"]')),
    qrCount: document.querySelectorAll('[data-testid="mfa-setup-qr"] svg').length,
  }));
  assert.ok(setupOverflow.scrollWidth <= setupOverflow.innerWidth + 1, '窄屏 setup 不得横向溢出');
  assert.equal(setupOverflow.secretVisible, true);
  assert.equal(setupOverflow.qrCount, 1);
  const setupText = await page.locator('body').innerText();
  assert.ok(!setupText.includes('otpauth://'), '不得输出原始 otpauth URI');
  assert.ok(!setupText.includes('otpauthUri'), '不得输出原始响应字段');
  await assertNoForbiddenDomText('setup narrow');

  verifyHandler = (parsed) => {
    if (parsed.code === '000999') {
      return {
        status: 200,
        body: { status: 'enrollment_ack_required', recoveryCodes: RECOVERY_CODES_2 },
      };
    }
    return { status: 401, body: { code: 'UNAUTHENTICATED', message: 'x' } };
  };
  await page.locator('input[name="code"]').fill('000999');
  await page.getByRole('button', { name: '验证并继续' }).click();
  await page.getByRole('heading', { name: '保存恢复码' }).waitFor();
  assert.deepEqual(verifyBodies.at(-1), { code: '000999' });
  assert.equal(await page.locator('[data-testid="mfa-recovery-codes"] code').count(), 10);
  for (let index = 0; index < 10; index += 1) {
    assert.equal(
      await page.locator('[data-testid="mfa-recovery-codes"] code').nth(index).innerText(),
      RECOVERY_CODES_2[index],
    );
  }
  const ackButton = page.getByRole('button', { name: '确认已保存并进入后台' });
  assert.equal(await ackButton.isDisabled(), true);
  assert.equal(ackCalls, 0);
  await assertNoForbiddenDomText('ack narrow');
  const ackOverflow = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    innerWidth: window.innerWidth,
  }));
  assert.ok(ackOverflow.scrollWidth <= ackOverflow.innerWidth + 1, '窄屏 ack 不得横向溢出');
  await assertNoSensitiveLeak(
    [
      SETUP_1.secret,
      SETUP_2.secret,
      SETUP_3.secret,
      RECOVERY_CODES_1[0],
      RECOVERY_CODES_2[0],
      '000999',
      'RECOVERY-GOOD-0001',
      PASSWORD,
    ],
    'ack before confirm',
  );

  await page.getByLabel('我已离线保存全部 10 个恢复码').check();
  assert.equal(await ackButton.isDisabled(), false);
  await ackButton.click();
  await page.waitForURL('**/developer/customers');
  await page.getByText('合成客户甲').waitFor();
  assert.equal(ackCalls, 1);
  assert.deepEqual(ackBodies, [{ confirmed: true }]);
  assert.ok((await context.cookies()).some((c) => c.name === 'qingdan_admin_session'));
  assert.equal(await page.evaluate(() => document.cookie.includes('qingdan_admin_session')), false);
  await assertNoSensitiveLeak(
    [
      SETUP_1.secret,
      SETUP_2.secret,
      SETUP_3.secret,
      SETUP_3.otpauthUri,
      RECOVERY_CODES_1[0],
      RECOVERY_CODES_2[0],
      '000999',
      'RECOVERY-GOOD-0001',
      PASSWORD,
    ],
    'after ack navigation',
  );

  // 场景 4（5C 本地 300 秒挑战截止、清敏与生命周期）：
  // 使用独立 page + Playwright clock 精确推进时间，不等待真实 5 分钟。
  const clockPage = await context.newPage();
  watchPage(clockPage);
  await clockPage.clock.install({ time: new Date('2026-12-30T00:00:00.000Z') });
  page = clockPage;
  await page.setViewportSize({ width: 1280, height: 900 });

  // 4a 首改页 300 秒到期清屏并清空输入。
  resetScenario();
  passwordNext = 'password_change_required';
  await page.goto(`${base}/developer/login`);
  await page.getByRole('heading', { name: '开发者登录' }).waitFor();
  await submitPassword();
  await page.getByRole('heading', { name: '设置新密码' }).waitFor();
  await page.locator('input[name="newPassword"]').fill('New-Pass-5678');
  await page.locator('input[name="confirmPassword"]').fill('New-Pass-5678');
  await page.clock.fastForward(300_100);
  await page.getByText('登录验证已超时，请重新登录。').waitFor();
  await page.getByRole('heading', { name: '开发者登录' }).waitFor();
  assert.equal(await page.locator('input[name="newPassword"]').count(), 0);
  assert.equal(await page.locator('input[name="confirmPassword"]').count(), 0);
  await assertNoSensitiveLeak(['New-Pass-5678'], 'first-change timeout');

  // 4b 绑定页：仅切去手机验证器（visibility hidden→visible）不取消正常流程；
  // 续办 setup 不续期；到期清屏且迟到 setup 不复活。
  resetScenario();
  passwordNext = 'enrollment_required';
  setupHandler = () => ({ status: 200, body: SETUP_1 });
  await page.goto(`${base}/developer/login`);
  await page.getByRole('heading', { name: '开发者登录' }).waitFor();
  await submitPassword();
  await page.getByRole('heading', { name: '绑定身份验证器' }).waitFor();
  await page.locator('[data-testid="mfa-setup-secret"]').waitFor();
  assert.equal(setupCalls, 1);
  await page.evaluate(() => {
    Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
    document.dispatchEvent(new Event('visibilitychange'));
    Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
    document.dispatchEvent(new Event('visibilitychange'));
  });
  assert.equal(await page.locator('[data-testid="mfa-setup-secret"]').innerText(), SETUP_1.secret);
  assert.equal(cancelCalls, 0, '仅切去手机验证器不得取消正常流程');
  await page.clock.fastForward(200_000);
  await page.getByRole('button', { name: '重新获取绑定信息' }).click();
  await page.locator('[data-testid="mfa-setup-secret"]').waitFor();
  assert.equal(setupCalls, 2, '续办 setup 可重新获取绑定信息');

  let releaseLateSetupAfterExpiry;
  const lateSetupAfterExpiryGate = new Promise((resolve) => {
    releaseLateSetupAfterExpiry = resolve;
  });
  setupHandler = async () => {
    await lateSetupAfterExpiryGate;
    return { status: 200, body: SETUP_1 };
  };
  const expirySetupRequest = page.waitForRequest(
    (r) => new URL(r.url()).pathname === '/api/v1/developer/auth/mfa/setup',
  );
  await page.getByRole('button', { name: '重新获取绑定信息' }).click();
  await expirySetupRequest;
  assert.equal(setupCalls, 3);
  await page.clock.fastForward(100_100);
  await page.getByText('登录验证已超时，请重新登录。').waitFor();
  await page.getByRole('heading', { name: '开发者登录' }).waitFor();
  releaseLateSetupAfterExpiry();
  await page.waitForTimeout(300);
  assert.equal(await page.locator('[data-testid="mfa-setup-secret"]').count(), 0, '超时后迟到 setup 不得复活');
  assert.equal(await page.locator('[data-testid="mfa-setup-qr"]').count(), 0);
  assert.ok(!(await page.locator('body').innerText()).includes(SETUP_1.secret));
  assert.equal(cancelCalls, 0, '超时清屏不得误发取消或重试请求');
  await assertNoSensitiveLeak([SETUP_1.secret, SETUP_1.otpauthUri], 'setup timeout late response');

  // 4c pagehide/bfcache 返回清敏：绑定二维码/密钥与验证输入不可复显。
  resetScenario();
  passwordNext = 'enrollment_required';
  setupHandler = () => ({ status: 200, body: SETUP_1 });
  await page.goto(`${base}/developer/login`);
  await page.getByRole('heading', { name: '开发者登录' }).waitFor();
  await submitPassword();
  await page.getByRole('heading', { name: '绑定身份验证器' }).waitFor();
  await page.locator('[data-testid="mfa-setup-secret"]').waitFor();
  await page.evaluate(() => {
    window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true }));
  });
  await page.getByText('已清除本页验证信息，请重新登录。').waitFor();
  await page.getByRole('heading', { name: '开发者登录' }).waitFor();
  assert.equal(await page.locator('[data-testid="mfa-setup-secret"]').count(), 0);
  await page.evaluate(() => {
    window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }));
  });
  await page.waitForTimeout(100);
  assert.equal(await page.locator('[data-testid="mfa-setup-secret"]').count(), 0);
  assert.equal(await page.locator('input[name="phone"]').count(), 1);

  // 4d 已绑定验证页 300 秒到期清屏且不自动重发验证码。
  resetScenario();
  passwordNext = 'totp_required';
  await page.goto(`${base}/developer/login`);
  await page.getByRole('heading', { name: '开发者登录' }).waitFor();
  await submitPassword();
  await page.getByRole('heading', { name: '验证身份验证器' }).waitFor();
  await page.locator('input[name="code"]').fill('000123');
  const verifyNow = await page.evaluate(() => Date.now());
  await page.clock.setSystemTime(verifyNow + 300_100);
  await page.evaluate(() => {
    Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await page.getByText('登录验证已超时，请重新登录。').waitFor();
  await page.getByRole('heading', { name: '开发者登录' }).waitFor();
  assert.equal(await page.locator('input[name="code"]').count(), 0);
  assert.equal(verifyCalls, 0, '超时清屏不得自动重发动态码');

  // 4e 挑战轮换才重置：恢复码成功换新 enrollment 挑战 + enrollment 验证成功换 ack 挑战；
  // 确认页 10 码在 300 秒后清屏。
  resetScenario();
  passwordNext = 'totp_required';
  recoverHandler = (parsed) =>
    parsed.recoveryCode === 'RECOVERY-GOOD-0001'
      ? { status: 200, body: { status: 'enrollment_required' } }
      : { status: 401, body: { code: 'UNAUTHENTICATED', message: 'x' } };
  setupHandler = () => ({ status: 200, body: SETUP_2 });
  verifyHandler = (parsed) =>
    parsed.code === '000123'
      ? { status: 200, body: { status: 'enrollment_ack_required', recoveryCodes: RECOVERY_CODES_2 } }
      : { status: 401, body: { code: 'UNAUTHENTICATED', message: 'x' } };
  await page.goto(`${base}/developer/login`);
  await page.getByRole('heading', { name: '开发者登录' }).waitFor();
  await submitPassword();
  await page.getByRole('heading', { name: '验证身份验证器' }).waitFor();
  await page.clock.fastForward(250_000);
  await page.getByRole('button', { name: '改用恢复码' }).click();
  await page.getByRole('heading', { name: '使用恢复码重新绑定' }).waitFor();
  await page.locator('input[name="recoveryCode"]').fill('RECOVERY-GOOD-0001');
  await page.getByRole('button', { name: '验证恢复码' }).click();
  await page.getByRole('heading', { name: '重新绑定身份验证器' }).waitFor();
  await page.locator('[data-testid="mfa-setup-secret"]').waitFor();
  assert.equal(await page.locator('[data-testid="mfa-setup-secret"]').innerText(), SETUP_2.secret);
  // 距恢复码轮换已 200 秒：原登录挑战（300 秒）已过期，但新挑战 300 秒未到，绑定页仍可继续。
  await page.clock.fastForward(200_000);
  assert.equal(await page.locator('[data-testid="mfa-setup-secret"]').innerText(), SETUP_2.secret);
  await page.locator('input[name="code"]').fill('000123');
  await page.getByRole('button', { name: '验证并继续' }).click();
  await page.getByRole('heading', { name: '保存恢复码' }).waitFor();
  assert.equal(await page.locator('[data-testid="mfa-recovery-codes"] code').count(), 10);
  // 距 ack 挑战轮换已 200 秒：旧挑战（550 秒截止）已过期，新 ack 挑战未到，10 码仍在。
  await page.clock.fastForward(200_000);
  assert.equal(await page.locator('[data-testid="mfa-recovery-codes"] code').count(), 10);
  await page.clock.fastForward(100_100);
  await page.getByText('登录验证已超时，请重新登录。').waitFor();
  await page.getByRole('heading', { name: '开发者登录' }).waitFor();
  assert.equal(await page.locator('[data-testid="mfa-recovery-codes"]').count(), 0);
  assert.ok(!(await page.locator('body').innerText()).includes(RECOVERY_CODES_2[0]));
  await assertNoSensitiveLeak(
    [SETUP_2.secret, SETUP_2.otpauthUri, RECOVERY_CODES_2[0], '000123', 'RECOVERY-GOOD-0001'],
    'ack timeout',
  );

  // 4f 确认失效清敏：ack 返回 401/409 时 10 个恢复码立即清除，不自动重试。
  resetScenario();
  passwordNext = 'totp_required';
  verifyHandler = (parsed) =>
    parsed.code === '000123'
      ? { status: 200, body: { status: 'enrollment_ack_required', recoveryCodes: RECOVERY_CODES_2 } }
      : { status: 401, body: { code: 'UNAUTHENTICATED', message: 'x' } };
  ackHandler = () => ({ status: 409, body: { code: 'STATE_CONFLICT', message: 'x' } });
  await page.goto(`${base}/developer/login`);
  await page.getByRole('heading', { name: '开发者登录' }).waitFor();
  await submitPassword();
  await page.getByRole('heading', { name: '验证身份验证器' }).waitFor();
  await page.locator('input[name="code"]').fill('000123');
  await page.getByRole('button', { name: '验证并进入后台' }).click();
  await page.getByRole('heading', { name: '保存恢复码' }).waitFor();
  await page.getByLabel('我已离线保存全部 10 个恢复码').check();
  await page.getByRole('button', { name: '确认已保存并进入后台' }).click();
  await page.getByText('确认已失效').first().waitFor();
  assert.equal(ackCalls, 1);
  assert.equal(await page.locator('[data-testid="mfa-recovery-codes"]').count(), 0);
  assert.ok(!(await page.locator('body').innerText()).includes(RECOVERY_CODES_2[0]));
  await page.waitForTimeout(300);
  assert.equal(ackCalls, 1, '确认失效后不得自动重试');
  await assertNoSensitiveLeak([RECOVERY_CODES_2[0], SETUP_1.secret], 'confirm expired');

  // 4g 首改成功轮换到 enrollment 挑战时重置本地截止（原登录挑战 300 秒已过仍可继续绑定）。
  resetScenario();
  passwordNext = 'password_change_required';
  passwordChangeNext = 'enrollment_required';
  setupHandler = () => ({ status: 200, body: SETUP_1 });
  await page.goto(`${base}/developer/login`);
  await page.getByRole('heading', { name: '开发者登录' }).waitFor();
  await submitPassword();
  await page.getByRole('heading', { name: '设置新密码' }).waitFor();
  await page.clock.fastForward(250_000);
  await page.locator('input[name="newPassword"]').fill('New-Pass-5678');
  await page.locator('input[name="confirmPassword"]').fill('New-Pass-5678');
  await page.getByRole('button', { name: '确认修改' }).click();
  await page.getByRole('heading', { name: '绑定身份验证器' }).waitFor();
  await page.locator('[data-testid="mfa-setup-secret"]').waitFor();
  assert.equal(await page.locator('[data-testid="mfa-setup-secret"]').innerText(), SETUP_1.secret);
  await page.clock.fastForward(200_000);
  assert.equal(await page.locator('[data-testid="mfa-setup-secret"]').innerText(), SETUP_1.secret);
  await assertNoSensitiveLeak(['New-Pass-5678', SETUP_1.secret], 'password change rotation');

  assert.deepEqual(bad, [], `越界请求: ${bad.join('; ')}`);
  assert.deepEqual(external, [], `发生外站请求: ${external.join('; ')}`);
  assert.ok(!seen.some((r) => r.path === '/api/v1/developer/auth/code' || r.path === '/api/v1/developer/auth/login'));
  console.log('developer-mfa e2e passed: TOTP 401/429/network recovery without auto-retry → cancel clears pending setup and late response → recovery code rebind with remaining code → QR/manual secret/mobile narrow → leading-zero TOTP → 10 recovery codes once → explicit ack → identity landing → 5C 300s local deadlines (first change/setup/verify/ack), setup continuation no-extend, rotation reset, phone-authenticator switch tolerance, pagehide/bfcache/late/confirm-invalid clear; no SMS/employee fallback, no URL/storage/clipboard/log/raw-response leaks');
} finally {
  await context.close();
  await browser.close();
  server.close();
}
