// #659 第五阶段 B 二次退回：StrictMode 开发模式下的开发者退出回归。
// 独立启动本机 Vite dev（不修改 Vite 配置、不启动后端），Playwright + 本机 Edge/Chromium
// 拦截全部 /api/** 合成数据，验证 StrictMode 重挂载后退出失败警告/手动重试/401/403 语义。
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { chromium } from 'playwright-core';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const WEB_DIR = join(ROOT, 'apps/web');
const { createServer: createViteServer } = await import(
  pathToFileURL(join(WEB_DIR, 'node_modules/vite/dist/node/index.js')).href
);

// 选一个本机空闲端口，由 inline server 选项覆盖 config 的 5173（不改 vite.config.ts）。
const probe = createServer();
await new Promise((resolve) => probe.listen(0, '127.0.0.1', resolve));
const port = probe.address().port;
await new Promise((resolve) => probe.close(resolve));

const vite = await createViteServer({
  root: WEB_DIR,
  configFile: join(WEB_DIR, 'vite.config.ts'),
  server: { host: '127.0.0.1', port, strictPort: true },
  logLevel: 'error',
  clearScreen: false,
});
let viteClosed = false;
let browser;
let context;

const base = `http://127.0.0.1:${port}`;
const IDENTITY = {
  id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1',
  name: '严格模式合成账号',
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

try {
  await vite.listen();
  const browserPath =
    process.env.CHROMIUM_PATH ||
    ['/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/google-chrome'].find((p) => existsSync(p));
  if (browserPath) {
    browser = await chromium.launch({ executablePath: browserPath, headless: true });
  } else {
    try {
      browser = await chromium.launch({ channel: 'msedge', headless: true });
    } catch {
      browser = await chromium.launch({ headless: true });
    }
  }
  context = await browser.newContext();
  const page = await context.newPage();
  page.setDefaultTimeout(5000);

  let loggedIn = true;
  let logoutMode = 'network';
  let logoutRequests = 0;
  const bad = [];
  const external = [];

  const json = (route, status, body) =>
    route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });

  // 只拦截真实 API 路径；不能匹配 Vite dev 源码模块 /src/api/query.ts。
  await context.route(/\/api\/v1\//, async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const path = url.pathname;
    const method = request.method();

    if (path === '/api/v1/developer/auth/login-options' && method === 'GET') {
      return json(route, 200, { passwordLoginEnabled: false });
    }
    if (path === '/api/v1/developer/auth/me' && method === 'GET') {
      return loggedIn
        ? json(route, 200, IDENTITY)
        : json(route, 401, { code: 'UNAUTHENTICATED', message: 'no session' });
    }
    if (path === '/api/v1/admin-accounts' && method === 'GET') {
      return loggedIn
        ? json(route, 200, { items: [ACCOUNT], nextCursor: null })
        : json(route, 401, { code: 'UNAUTHENTICATED', message: 'no session' });
    }
    if (path === '/api/v1/developer/auth/logout' && method === 'POST') {
      logoutRequests += 1;
      if (logoutMode === 'network') return route.abort('failed');
      if (logoutMode === '403') {
        return json(route, 403, { code: 'FORBIDDEN', message: '当前会话不能退出' });
      }
      if (logoutMode === '401') {
        loggedIn = false;
        return json(route, 401, { code: 'UNAUTHENTICATED', message: '会话已失效' });
      }
      loggedIn = false;
      return json(route, 200, { ok: true });
    }
    bad.push(`未预期 API: ${method} ${path}${url.search}`);
    return json(route, 500, { code: 'INTERNAL_ERROR', message: 'unexpected' });
  });

  page.on('request', (request) => {
    if (
      !request.url().startsWith(base) &&
      !request.url().startsWith('data:') &&
      !request.url().startsWith('blob:')
    ) {
      external.push(request.url());
    }
  });

  // 进入 dev StrictMode 页面：先确认正常页面与退出按钮已渲染。
  await page.goto(`${base}/developer`);
  await page.getByRole('heading', { name: '管理员账号' }).waitFor();
  await page.getByText('旧人账号严格模式').waitFor();
  await page.getByRole('button', { name: '退出开发者登录', exact: true }).waitFor();

  // 断网失败：StrictMode effect 重挂载后 mountedRef 必须恢复 true，不能卡在 pending。
  await page.getByRole('button', { name: '退出开发者登录', exact: true }).click();
  await page.getByText(/未确认退出，请勿离开设备/).waitFor();
  await page.getByRole('button', { name: '重试退出', exact: true }).waitFor();
  assert.equal(await page.getByText(/正在退出开发者登录/).count(), 0, '失败后不得停在退出中');
  assert.equal(page.url(), `${base}/developer`, '退出失败不得跳走');
  assert.equal(await page.getByText('旧人账号严格模式').count(), 0, '退出尝试必须立即清屏');
  assert.equal(logoutRequests, 1, 'StrictMode 下首次退出只允许 1 个请求');
  await page.waitForTimeout(200);
  assert.equal(logoutRequests, 1, '失败后不得自动重试');

  // 手动重试遇 403：仍不得假成功。
  logoutMode = '403';
  const forbidden = page.waitForResponse(
    (response) =>
      response.request().method() === 'POST' &&
      new URL(response.url()).pathname === '/api/v1/developer/auth/logout' &&
      response.status() === 403,
  );
  await page.getByRole('button', { name: '重试退出', exact: true }).click();
  await forbidden;
  await page.getByText(/未确认退出，请勿离开设备/).waitFor();
  await page.getByRole('button', { name: '重试退出', exact: true }).waitFor();
  assert.equal(logoutRequests, 2);
  assert.equal(page.url(), `${base}/developer`, '403 不得当已退出');
  assert.equal(await page.getByRole('heading', { name: '开发者登录' }).count(), 0);

  // 手动重试遇明确 401（会话已失效）：可确认退出并回独立登录页。
  logoutMode = '401';
  const expired = page.waitForResponse(
    (response) =>
      response.request().method() === 'POST' &&
      new URL(response.url()).pathname === '/api/v1/developer/auth/logout' &&
      response.status() === 401,
  );
  await page.getByRole('button', { name: '重试退出', exact: true }).click();
  await expired;
  await page.waitForURL('**/developer/login');
  await page.getByRole('heading', { name: '开发者登录' }).waitFor();
  assert.equal(logoutRequests, 3);
  assert.equal(await page.getByText('旧人账号严格模式').count(), 0, '退出后旧数据必须消失');
  assert.equal(await page.getByText(/未确认退出，请勿离开设备/).count(), 0);
  assert.equal(await page.getByText(/正在退出开发者登录/).count(), 0);
  // 5A/5C：开关关闭时登录页不显示密码表单，也不得提供短信或员工登录降级。
  await page.getByText('运维密码登录未开启').waitFor();
  assert.equal(await page.locator('input[name="phone"]').count(), 0, '密码登录未开启不得出现手机号输入');
  assert.equal(await page.locator('input[name="password"]').count(), 0, '密码登录未开启不得出现密码输入');
  assert.equal(await page.getByRole('button', { name: '发送验证码' }).count(), 0, '不得出现短信发码入口');
  assert.equal(await page.getByText('员工登录').count(), 0, '不得出现员工登录降级');

  assert.deepEqual(bad, [], `越界请求: ${bad.join('; ')}`);
  assert.deepEqual(external, [], `发生外站请求: ${external.join('; ')}`);

  // 确保 Vite dev 服务确实关闭。
  await vite.close();
  viteClosed = true;
  await assert.rejects(fetch(base, { signal: AbortSignal.timeout(1000) }), 'Vite dev 服务未关闭');
  console.log(
    'developer-logout-strict e2e passed: Vite dev StrictMode → network failure warning/retry (1 request, no auto retry) → 403 still warning → 401 confirmed → independent login; Vite closed',
  );
} finally {
  await context?.close().catch(() => undefined);
  await browser?.close().catch(() => undefined);
  if (!viteClosed) {
    await vite.close().catch(() => undefined);
  }
}
