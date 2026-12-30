// #659 5B 运维账号安全面板真实浏览器交互（静态 dist + 路由拦截合成数据，不启动后端/不连服务器）。
// 覆盖：统一导航入口按身份显示；仅打开面板读取一次 security-events（≤20、六类中文、上海时间、空/错态、无轮询保活）；
// 重生成恢复码（整批旧码作废提示、密码+含前导零动态码、500/429/401 可恢复且不自动重试、迟到响应清理、
// 新 10 码仅本次显示、无存储/URL/剪贴板/日志泄露）；退出全部设备单独确认、网络/5xx 清屏并手动重试、
// 401 确认失效、不动员工 Cookie；窄屏可操作。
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
  id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1',
  name: '安全面板合成账号',
  scopes: ['api_integration.read'],
};
const ACCOUNT = {
  id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1',
  name: '旧人账号严格模式',
  phone: '138****0001',
  status: 'active',
  createdAt: '2026-12-29T10:00:00.000Z',
  version: 1,
  capabilities: {
    canViewPermissions: false,
    canManageStatus: true,
    canConfigureEmployeePasswordGrant: false,
  },
};
const CATEGORIES = [
  'login_failure_burst',
  'new_device_login',
  'recovery_code_used',
  'factor_rebound',
  'recovery_codes_regenerated',
  'all_sessions_revoked',
];
const SECURITY_EVENTS = Array.from({ length: 25 }, (_, index) => ({
  category: CATEGORIES[index % CATEGORIES.length],
  occurredAt:
    index === 0
      ? '2026-12-30T00:00:00.000Z'
      : index === 1
        ? '2026-12-29T16:30:00.000Z'
        : new Date(Date.UTC(2026, 11, 29, 12, 0, 0) - index * 60000).toISOString(),
}));
const NEW_CODES = Array.from({ length: 10 }, (_, index) => `NEW-CODE-${String(index).padStart(4, '0')}`);
const OPS_PASSWORD = 'ops-pass-9';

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
await context.addCookies([
  { name: 'qingdan_session', value: 'employee-cookie-must-stay', domain: '127.0.0.1', path: '/' },
]);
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

let securityHandler = () => ({ status: 200, body: { items: SECURITY_EVENTS } });
let regenerateHandler = () => ({ status: 200, body: { recoveryCodes: NEW_CODES } });
let logoutAllHandler = () => ({ status: 200, body: { ok: true } });
let securityCalls = 0;
let regenerateCalls = 0;
let logoutAllCalls = 0;
let logoutCalls = 0;
const securityHeaders = [];
const regenerateBodies = [];
const regenerateHeaders = [];
const logoutAllBodies = [];
const seen = [];
const bad = [];

function respond(route, result) {
  if (result.abort) return route.abort('failed');
  return route.fulfill({
    status: result.status,
    contentType: 'application/json',
    headers: result.headers ?? {},
    body: JSON.stringify(result.body),
  });
}

function parseBody(request) {
  const raw = request.postData();
  return raw ? JSON.parse(raw) : {};
}

await context.route('**/api/**', async (route) => {
  const request = route.request();
  const url = new URL(request.url());
  const pathname = url.pathname;
  const headers = request.headers();
  seen.push({ path: pathname, method: request.method(), body: request.postData(), headers });
  if (pathname.startsWith('/api/v1/auth/')) bad.push(`员工端点被调用: ${pathname}`);
  if (headers['x-developer-totp'] !== undefined) {
    bad.push(`认证/安全/管理读取不得携带动态码头: ${pathname}`);
  }
  if (pathname === '/api/v1/developer/auth/mfa/regenerate') {
    if (headers['x-developer-interaction'] !== 'manual') {
      bad.push('手动恢复码换批缺少 manual 保活头');
    }
  } else if (headers['x-developer-interaction'] !== undefined) {
    bad.push(`非手动恢复码端点不得出现保活头: ${pathname}`);
  }
  if (pathname === '/api/v1/developer/auth/login-options' && request.method() === 'GET') {
    return respond(route, { status: 200, body: { passwordLoginEnabled: true } });
  }
  if (pathname === '/api/v1/developer/auth/me' && request.method() === 'GET') {
    return respond(route, { status: 200, body: IDENTITY });
  }
  if (pathname === '/api/v1/admin-accounts' && request.method() === 'GET') {
    return respond(route, { status: 200, body: { items: [ACCOUNT], nextCursor: null } });
  }
  if (pathname === '/api/v1/developer/auth/security-events' && request.method() === 'GET') {
    securityCalls += 1;
    securityHeaders.push(headers);
    return respond(route, await securityHandler(request));
  }
  if (pathname === '/api/v1/developer/auth/mfa/regenerate' && request.method() === 'POST') {
    regenerateCalls += 1;
    regenerateHeaders.push(headers);
    const parsed = parseBody(request);
    regenerateBodies.push(parsed);
    return respond(route, await regenerateHandler(parsed));
  }
  if (pathname === '/api/v1/developer/auth/logout-all' && request.method() === 'POST') {
    logoutAllCalls += 1;
    logoutAllBodies.push(parseBody(request));
    return respond(route, await logoutAllHandler());
  }
  if (pathname === '/api/v1/developer/auth/logout' && request.method() === 'POST') {
    logoutCalls += 1;
    return respond(route, { status: 200, body: { ok: true } });
  }
  bad.push(`未预期 API: ${request.method()} ${pathname}`);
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
  target.on('console', (message) => consoleMessages.push(message.text()));
}
watchPage(page);

async function waitForCount(read, expected, label) {
  for (let i = 0; i < 100 && read() !== expected; i += 1) {
    await page.waitForTimeout(20);
  }
  assert.equal(read(), expected, label);
}

async function openSecurityPanel() {
  await page.getByRole('button', { name: '账号安全', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: '账号安全' });
  await dialog.waitFor();
  return dialog;
}

async function fillRegenerate(dialog, password, code) {
  await dialog.locator('input[name="password"]').fill(password);
  await dialog.locator('input[name="code"]').fill(code);
}

async function submitRegenerate(dialog) {
  await dialog.getByRole('button', { name: '重新生成恢复码', exact: true }).click();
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
  // 场景 1：仅打开面板读取 security-events；≤20 条、六类中文、上海时间、无轮询保活；
  // 空态/错误/401 过期、窄屏操作与关闭重开。
  await page.goto(`${base}/developer`);
  await page.getByRole('heading', { name: '管理员账号' }).waitFor();
  await page.getByText('旧人账号严格模式').waitFor();
  assert.equal(securityCalls, 0, '未打开面板不得调用 security-events');
  for (const href of ['/developer/overview', '/developer/audit-logs', '/developer/customers', '/developer/business']) {
    assert.equal(await page.locator(`a[href="${href}"]`).count(), 0, `无权入口必须隐藏: ${href}`);
  }
  assert.equal(await page.locator('a[href="/developer"]').count(), 1);
  const dialog = await openSecurityPanel();
  await dialog.locator('[data-testid="security-events"] li').first().waitFor();
  assert.equal(securityCalls, 1, '打开面板只读取一次安全提醒');
  assert.equal(securityHeaders[0]['x-developer-interaction'], undefined, '不得发送保活头');
  await page.waitForTimeout(500);
  assert.equal(securityCalls, 1, '安全面板不得轮询或保活');
  const eventItems = dialog.locator('[data-testid="security-events"] li');
  assert.equal(await eventItems.count(), 20, '最多显示 20 条安全提醒');
  const eventsText = await dialog.locator('[data-testid="security-events"]').innerText();
  for (const label of ['连续登录失败', '新设备登录', '使用恢复码', '重新绑定验证器', '重新生成恢复码', '退出全部设备']) {
    assert.ok(eventsText.includes(label), `六类中文标签缺失: ${label}`);
  }
  assert.ok(eventsText.includes('2026-12-30 08:00:00'), 'UTC 00:00 必须显示上海时间 08:00');
  assert.ok(eventsText.includes('2026-12-30 00:30:00'), '跨日 UTC 16:30 必须显示上海时间次日 00:30');
  assert.ok((await dialog.innerText()).includes('上海时间'), '必须标明上海时间');
  await assertNoSensitiveLeak([], 'events open');

  // 窄屏可操作且不横向溢出。
  await page.setViewportSize({ width: 320, height: 720 });
  const cardOverflow = await page.evaluate(() => {
    const card = document.querySelector('.dev-sec__card');
    return {
      cardScroll: card ? card.scrollWidth : 0,
      cardClient: card ? card.clientWidth : 0,
      docScroll: document.documentElement.scrollWidth,
      inner: window.innerWidth,
    };
  });
  assert.ok(cardOverflow.cardScroll <= cardOverflow.cardClient + 1, '窄屏安全面板不得横向溢出');
  assert.ok(cardOverflow.docScroll <= cardOverflow.inner + 1, '窄屏页面不得横向溢出');
  await page.setViewportSize({ width: 1280, height: 900 });

  // 关闭不读取；重开才读取第二次；空态中文。
  await dialog.getByRole('button', { name: '关闭', exact: true }).click();
  await dialog.waitFor({ state: 'detached' });
  await page.waitForTimeout(300);
  assert.equal(securityCalls, 1, '关闭面板不得继续读取');
  securityHandler = () => ({ status: 200, body: { items: [] } });
  const emptyDialog = await openSecurityPanel();
  await emptyDialog.getByText('暂无安全提醒').waitFor();
  assert.equal(securityCalls, 2);
  await emptyDialog.getByRole('button', { name: '关闭', exact: true }).click();
  await emptyDialog.waitFor({ state: 'detached' });

  // 错误可手动重试、不自动重试；401 显示登录失效并清空内容。
  securityHandler = () => ({ status: 500, body: { code: 'INTERNAL_ERROR', message: 'x' } });
  const errorDialog = await openSecurityPanel();
  await errorDialog.getByText('操作未完成').waitFor();
  assert.equal(securityCalls, 3);
  await page.waitForTimeout(300);
  assert.equal(securityCalls, 3, 'security-events 失败不得自动重试');
  securityHandler = () => ({ status: 401, body: { code: 'UNAUTHENTICATED', message: 'x' } });
  await errorDialog.getByRole('button', { name: '重试加载', exact: true }).click();
  await errorDialog.getByText('登录状态已失效').first().waitFor();
  assert.equal(securityCalls, 4);
  assert.equal(await errorDialog.locator('[data-testid="security-events"]').count(), 0);
  await page.waitForTimeout(300);
  assert.equal(securityCalls, 4);
  await errorDialog.getByRole('button', { name: '关闭', exact: true }).click();
  await errorDialog.waitFor({ state: 'detached' });

  // 场景 2：安全重生成恢复码——校验、500/429/401 可恢复且不自动重试、迟到响应清理、
  // 新 10 码仅本次展示、无存储/URL/剪贴板/日志泄露。
  securityHandler = () => ({ status: 200, body: { items: SECURITY_EVENTS } });
  const regenDialog = await openSecurityPanel();
  await regenDialog.locator('[data-testid="security-events"] li').first().waitFor();
  const regenText = await regenDialog.innerText();
  assert.ok(regenText.includes('整批作废'), '必须显式提示整批旧码作废');
  assert.ok(regenText.includes('旧恢复码'), '必须说明旧恢复码失效');
  assert.ok(regenText.includes('运维密码'));
  assert.ok(regenText.includes('动态码'));
  assert.equal(await regenDialog.locator('input[name="password"]').getAttribute('type'), 'password');
  assert.equal(regenerateCalls, 0, '未确认前不得自动重生成恢复码');
  await fillRegenerate(regenDialog, OPS_PASSWORD, '12345');
  await submitRegenerate(regenDialog);
  await regenDialog.getByText('请输入 6 位数字动态码（可含前导零）').waitFor();
  assert.equal(regenerateCalls, 0, '客户端校验失败不得发请求');

  // 500 可手动重试、不自动重试，提交后立即清空密码/动态码。
  regenerateHandler = () => ({ status: 500, body: { code: 'INTERNAL_ERROR', message: 'x' } });
  await fillRegenerate(regenDialog, OPS_PASSWORD, '000123');
  await submitRegenerate(regenDialog);
  await regenDialog.getByText('操作未完成').waitFor();
  assert.deepEqual(regenerateBodies.at(-1), { password: OPS_PASSWORD, code: '000123' });
  assert.equal(regenerateCalls, 1);
  assert.equal(await regenDialog.locator('input[name="password"]').inputValue(), '');
  assert.equal(await regenDialog.locator('input[name="code"]').inputValue(), '');
  await page.waitForTimeout(300);
  assert.equal(regenerateCalls, 1, '500 后不得自动重试');
  await assertNoSensitiveLeak([OPS_PASSWORD, '000123'], 'regen 500');

  // 429 带等待时间、不自动重试。
  regenerateHandler = () => ({
    status: 429,
    body: { code: 'RATE_LIMITED', message: 'x', details: { retryAfterSeconds: 30 } },
  });
  await fillRegenerate(regenDialog, OPS_PASSWORD, '000123');
  await submitRegenerate(regenDialog);
  await regenDialog.getByText('30 秒').waitFor();
  assert.ok((await regenDialog.innerText()).includes('不会自动重试'));
  assert.equal(regenerateCalls, 2);
  await page.waitForTimeout(300);
  assert.equal(regenerateCalls, 2, '429 后不得自动重试');

  // 401 过期：清空敏感输入并显示重新登录入口。
  regenerateHandler = () => ({ status: 401, body: { code: 'UNAUTHENTICATED', message: 'x' } });
  await fillRegenerate(regenDialog, OPS_PASSWORD, '000123');
  await submitRegenerate(regenDialog);
  await regenDialog.getByText('登录状态已失效').first().waitFor();
  assert.equal(regenerateCalls, 3);
  assert.equal(await regenDialog.locator('input[name="password"]').inputValue(), '');
  assert.equal(await regenDialog.locator('input[name="code"]').inputValue(), '');
  assert.equal(await regenDialog.locator('[data-testid="regenerated-recovery-codes"]').count(), 0);
  await assertNoSensitiveLeak([OPS_PASSWORD, '000123'], 'regen 401');
  await page.waitForTimeout(300);
  assert.equal(regenerateCalls, 3, '401 后不得自动重试');

  // 迟到响应：提交后关闭面板，随后返回的新 10 码不得显示、不得落存储。
  let releaseRegenerate;
  const regenerateGate = new Promise((resolve) => {
    releaseRegenerate = resolve;
  });
  regenerateHandler = async () => {
    await regenerateGate;
    return { status: 200, body: { recoveryCodes: NEW_CODES } };
  };
  await fillRegenerate(regenDialog, OPS_PASSWORD, '000999');
  await submitRegenerate(regenDialog);
  await regenDialog.getByRole('button', { name: '关闭', exact: true }).click();
  await regenDialog.waitFor({ state: 'detached' });
  releaseRegenerate();
  await page.waitForTimeout(350);
  assert.ok(!(await page.locator('body').innerText()).includes(NEW_CODES[0]), '迟到响应不得显示新恢复码');
  assert.equal(await page.locator('[data-testid="regenerated-recovery-codes"]').count(), 0);
  await assertNoSensitiveLeak([NEW_CODES[0], OPS_PASSWORD, '000999'], 'late regenerate');

  // 正常路径：只发本次密码+动态码（含前导零）；新 10 码仅本次显示；关闭后重开不再显示。
  regenerateHandler = () => ({ status: 200, body: { recoveryCodes: NEW_CODES } });
  const successDialog = await openSecurityPanel();
  await successDialog.locator('[data-testid="security-events"] li').first().waitFor();
  await fillRegenerate(successDialog, OPS_PASSWORD, '000777');
  await submitRegenerate(successDialog);
  await successDialog.locator('[data-testid="regenerated-recovery-codes"]').waitFor();
  assert.deepEqual(regenerateBodies.at(-1), { password: OPS_PASSWORD, code: '000777' });
  const newCodes = successDialog.locator('[data-testid="regenerated-recovery-codes"] code');
  assert.equal(await newCodes.count(), 10);
  for (let index = 0; index < 10; index += 1) {
    assert.equal(await newCodes.nth(index).innerText(), NEW_CODES[index]);
  }
  assert.equal(await successDialog.locator('input[name="password"]').count(), 0, '成功后不得保留密码输入');
  assert.equal(await successDialog.getByRole('button', { name: /复制/ }).count(), 0, '不得提供剪贴板复制入口');
  const successText = await successDialog.innerText();
  assert.ok(successText.includes('仅本次显示'));
  assert.ok(successText.includes('整批作废'));
  await assertNoSensitiveLeak(
    [OPS_PASSWORD, '000777', NEW_CODES[0], ...NEW_CODES],
    'regenerated codes shown',
  );
  await page.setViewportSize({ width: 320, height: 720 });
  const codesOverflow = await page.evaluate(() => {
    const card = document.querySelector('.dev-sec__card');
    return {
      cardScroll: card ? card.scrollWidth : 0,
      cardClient: card ? card.clientWidth : 0,
      docScroll: document.documentElement.scrollWidth,
      inner: window.innerWidth,
    };
  });
  assert.ok(codesOverflow.cardScroll <= codesOverflow.cardClient + 1, '窄屏新恢复码不得横向溢出');
  assert.ok(codesOverflow.docScroll <= codesOverflow.inner + 1, '窄屏页面不得横向溢出');
  await page.setViewportSize({ width: 1280, height: 900 });
  await successDialog.getByRole('button', { name: '关闭', exact: true }).click();
  await successDialog.waitFor({ state: 'detached' });
  const reopenDialog = await openSecurityPanel();
  await reopenDialog.locator('[data-testid="security-events"] li').first().waitFor();
  assert.equal(await reopenDialog.locator('[data-testid="regenerated-recovery-codes"]').count(), 0, '关闭重开不得再次显示旧的新恢复码');
  assert.equal(await reopenDialog.locator('input[name="password"]').count(), 1);
  await reopenDialog.getByRole('button', { name: '关闭', exact: true }).click();
  await reopenDialog.waitFor({ state: 'detached' });
  await assertNoSensitiveLeak([OPS_PASSWORD, '000777', NEW_CODES[0]], 'after close/reopen');

  // 场景 3：退出全部设备单独确认；网络/5xx 清屏并手动重试；401 确认失效；员工 Cookie/端点不动。
  await page.goto(`${base}/developer`);
  await page.getByRole('heading', { name: '管理员账号' }).waitFor();
  await page.getByText('旧人账号严格模式').waitFor();
  const logoutDialog = await openSecurityPanel();
  await logoutDialog.locator('[data-testid="security-events"] li').first().waitFor();
  assert.equal(logoutAllCalls, 0);
  await logoutDialog.getByRole('button', { name: '退出全部设备', exact: true }).click();
  await logoutDialog.getByText('确认退出本人全部运维设备').waitFor();
  assert.equal(logoutAllCalls, 0, '仅点击退出全部设备不得直接请求，必须单独确认');
  await logoutDialog.getByRole('button', { name: '取消', exact: true }).click();
  assert.equal(await logoutDialog.getByRole('button', { name: '确认退出全部设备', exact: true }).count(), 0);
  assert.equal(logoutAllCalls, 0);
  await logoutDialog.getByRole('button', { name: '退出全部设备', exact: true }).click();
  logoutAllHandler = () => ({ abort: true });
  await logoutDialog.getByRole('button', { name: '确认退出全部设备', exact: true }).click();
  await page.getByText(/未确认退出，请勿离开设备/).waitFor();
  await page.getByRole('button', { name: '重试退出', exact: true }).waitFor();
  assert.equal(logoutAllCalls, 1);
  assert.equal(await page.getByText('旧人账号严格模式').count(), 0, '未确认退出必须清屏隐藏旧数据');
  assert.equal(await page.getByRole('dialog', { name: '账号安全' }).count(), 0);
  await page.waitForTimeout(300);
  assert.equal(logoutAllCalls, 1, '网络失败不得自动重试');
  const employeeCookieAfterNetwork = (await context.cookies()).find((c) => c.name === 'qingdan_session');
  assert.equal(employeeCookieAfterNetwork?.value, 'employee-cookie-must-stay', '不得触碰员工 Cookie');

  logoutAllHandler = () => ({ status: 500, body: { code: 'INTERNAL_ERROR', message: 'x' } });
  await page.getByRole('button', { name: '重试退出', exact: true }).click();
  await page.getByText(/未确认退出，请勿离开设备/).waitFor();
  assert.equal(logoutAllCalls, 2);
  assert.equal(await page.getByText('旧人账号严格模式').count(), 0);
  await page.waitForTimeout(300);
  assert.equal(logoutAllCalls, 2, '5xx 失败不得自动重试');

  logoutAllHandler = () => ({ status: 401, body: { code: 'UNAUTHENTICATED', message: '会话已失效' } });
  await page.getByRole('button', { name: '重试退出', exact: true }).click();
  await page.waitForURL('**/developer/login');
  await page.getByRole('heading', { name: '开发者登录' }).waitFor();
  assert.equal(logoutAllCalls, 3);
  assert.deepEqual(logoutAllBodies, [{}, {}, {}]);
  assert.equal(logoutCalls, 0, '退出全部设备不得误用单设备退出端点');
  const employeeCookieAfter401 = (await context.cookies()).find((c) => c.name === 'qingdan_session');
  assert.equal(employeeCookieAfter401?.value, 'employee-cookie-must-stay', '401 确认失效也不触碰员工 Cookie');
  await page.waitForTimeout(300);
  assert.equal(logoutAllCalls, 3, '401 确认后不自动重试');

  // 2xx 成功路径：确认后同样返回独立登录页，不自动重放。
  await page.goto(`${base}/developer`);
  await page.getByRole('heading', { name: '管理员账号' }).waitFor();
  const successLogoutDialog = await openSecurityPanel();
  await successLogoutDialog.locator('[data-testid="security-events"] li').first().waitFor();
  logoutAllHandler = () => ({ status: 200, body: { ok: true } });
  await successLogoutDialog.getByRole('button', { name: '退出全部设备', exact: true }).click();
  await successLogoutDialog.getByRole('button', { name: '确认退出全部设备', exact: true }).click();
  await page.waitForURL('**/developer/login');
  await page.getByRole('heading', { name: '开发者登录' }).waitFor();
  assert.equal(logoutAllCalls, 4);
  assert.equal(logoutCalls, 0);

  // 场景 4（5C）：5B 换批新恢复码同样短时展示——300 秒到期/回前台实际时间核查、
  // pagehide/bfcache 返回清敏、禁用长时残留与后退复显。
  const clockPage = await context.newPage();
  watchPage(clockPage);
  await clockPage.clock.install({ time: new Date('2026-12-30T00:00:00.000Z') });
  page = clockPage;
  await page.setViewportSize({ width: 1280, height: 900 });
  securityHandler = () => ({ status: 200, body: { items: SECURITY_EVENTS } });
  regenerateHandler = () => ({ status: 200, body: { recoveryCodes: NEW_CODES } });
  await page.goto(`${base}/developer`);
  await page.getByRole('heading', { name: '管理员账号' }).waitFor();
  const expiryDialog = await openSecurityPanel();
  await expiryDialog.locator('[data-testid="security-events"] li').first().waitFor();
  await fillRegenerate(expiryDialog, OPS_PASSWORD, '000555');
  const callsBeforeDisplay = regenerateCalls;
  await submitRegenerate(expiryDialog);
  await expiryDialog.locator('[data-testid="regenerated-recovery-codes"]').waitFor();
  assert.equal(await expiryDialog.locator('[data-testid="regenerated-recovery-codes"] code').count(), 10);
  // 切后台/回前台但未到期：不误清正常显示。
  await page.evaluate(() => {
    Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
    document.dispatchEvent(new Event('visibilitychange'));
    Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
    document.dispatchEvent(new Event('visibilitychange'));
  });
  assert.equal(await expiryDialog.locator('[data-testid="regenerated-recovery-codes"] code').count(), 10);
  // 回前台按实际时间核查：时间已超过 300 秒则清掉新恢复码，不自动重发。
  const shownNow = await page.evaluate(() => Date.now());
  await page.clock.setSystemTime(shownNow + 300_100);
  await page.evaluate(() => {
    Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await expiryDialog.getByText('恢复码显示已超时').waitFor();
  assert.equal(await expiryDialog.locator('[data-testid="regenerated-recovery-codes"]').count(), 0);
  assert.equal(await expiryDialog.locator('input[name="password"]').count(), 1);
  assert.equal(regenerateCalls, callsBeforeDisplay + 1, '到期清屏不得自动重发重生成请求');
  await page.waitForTimeout(300);
  assert.equal(regenerateCalls, callsBeforeDisplay + 1);
  await assertNoSensitiveLeak([OPS_PASSWORD, '000555', NEW_CODES[0], ...NEW_CODES], 'security code timeout');

  // 再生成一批后 pagehide/bfcache 返回：面板关闭且新恢复码不可复显。
  await fillRegenerate(expiryDialog, OPS_PASSWORD, '000666');
  await submitRegenerate(expiryDialog);
  await expiryDialog.locator('[data-testid="regenerated-recovery-codes"]').waitFor();
  await page.evaluate(() => {
    window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true }));
  });
  await page.getByRole('dialog', { name: '账号安全' }).waitFor({ state: 'detached' });
  assert.equal(await page.locator('[data-testid="regenerated-recovery-codes"]').count(), 0);
  await page.evaluate(() => {
    window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }));
  });
  await page.waitForTimeout(150);
  assert.equal(await page.getByRole('dialog', { name: '账号安全' }).count(), 0);
  assert.equal(await page.locator('[data-testid="regenerated-recovery-codes"]').count(), 0);
  assert.ok(!(await page.locator('body').innerText()).includes(NEW_CODES[0]));
  await assertNoSensitiveLeak([OPS_PASSWORD, '000666', NEW_CODES[0], ...NEW_CODES], 'security pagehide bfcache');

  assert.deepEqual(bad, [], `越界/保活/员工请求: ${bad.join('; ')}`);
  assert.equal(regenerateHeaders.length, regenerateCalls, '每次恢复码换批均记录请求头');
  for (const header of regenerateHeaders) {
    assert.equal(header['x-developer-interaction'], 'manual', '手动恢复码换批必须带 manual 保活头');
    assert.equal(header['x-developer-totp'], undefined, '恢复码换批不得携带步骤动态码头');
  }
  assert.deepEqual(external, [], `发生外站请求: ${external.join('; ')}`);
  const employeeCookieFinal = (await context.cookies()).find((c) => c.name === 'qingdan_session');
  assert.equal(employeeCookieFinal?.value, 'employee-cookie-must-stay');
  console.log('developer-security e2e passed: nav entry only when logged in → open-only security-events (≤20, six Chinese categories, Shanghai time, empty/error/401, no polling/keepalive) → regenerate warns batch revoke + password/leading-zero TOTP + no auto-retry + late response cleanup + new 10 codes once + no URL/storage/clipboard/log leak + 320px → logout-all separate confirm + network/5xx clear-screen retry + 401 confirmed + employee cookie/endpoints untouched → 5C regenerate display 300s expiry/foreground actual-time check/pagehide-bfcache clear');
} finally {
  await context.close();
  await browser.close();
  server.close();
}
