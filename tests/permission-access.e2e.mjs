// 权限入口只读 / 读失败 / 身份失败 / 初读 ETag 首次提交冲突浏览器回归。
// 静态 dist + 路由拦截合成数据，不连后端/真实库/服务器。
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { DOMAIN_KEYS, ACTION_KEYS } from '../packages/contracts/dist/index.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const DIST = join(ROOT, 'apps/web/dist');
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml' };
const COMPANY_ID = '00000000-0000-4000-8000-000000000001';
const ME_BASE = {
  employeeId: '00000000-0000-4000-8000-000000000011',
  tenantId: '00000000-0000-4000-8000-000000000010',
  displayName: '合成账号',
  companyIds: [COMPANY_ID],
  isOwner: false,
  entries: [],
};
const FULL_SCOPE = DOMAIN_KEYS.map((domain) => ({ domain, actions: [...ACTION_KEYS] }));
const EMP_A = '00000000-0000-4000-8000-000000000012';
const EMPLOYEES = [
  {
    id: EMP_A,
    employeeNo: 'E-002',
    name: '合成员工甲',
    status: '在职',
    isOwner: false,
    phoneMasked: '139****0002',
    companies: [{ companyId: COMPANY_ID, companyName: '合成公司', positionId: 'pos-2', positionName: '普通员工' }],
  },
];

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
function check(name, condition, detail = '') {
  if (!condition) failures.push({ name, detail });
}

async function runScenario(name, { me, routeHandler }, fn) {
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  await context.route('**/api/**', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const method = request.method();
    const json = (status, payload, headers = {}) =>
      route.fulfill({ status, contentType: 'application/json', headers, body: JSON.stringify(payload) });
    if (url.pathname === '/api/v1/auth/me') {
      if (me === 'fail') return json(500, { code: 'INTERNAL_ERROR', message: '身份加载失败' });
      return json(200, me);
    }
    if (routeHandler) {
      const handled = await routeHandler({ request, url, method, json, route });
      if (handled !== false) return;
    }
    if (url.pathname === '/api/v1/employees' && method === 'GET') {
      return json(200, { items: EMPLOYEES, nextCursor: null });
    }
    if (url.pathname === '/api/v1/positions' && method === 'GET') return json(200, { items: [], nextCursor: null });
    if (url.pathname === '/api/v1/companies' && method === 'GET') {
      return json(200, { items: [{ id: COMPANY_ID, name: '合成公司', code: '0001' }], nextCursor: null });
    }
    if (method === 'GET') return json(200, { items: [], nextCursor: null });
    return json(200, { ok: true });
  });
  const page = await context.newPage();
  try {
    await fn(page);
  } catch (error) {
    failures.push({ name: `${name}:exception`, detail: error instanceof Error ? error.stack ?? error.message : String(error) });
  } finally {
    await context.close();
  }
}

const rowButton = (page, name = '合成员工甲') =>
  page.getByRole('row', { name: new RegExp(name) }).getByRole('button', { name: '权限' });
const panelHeading = (page, name = '合成员工甲') =>
  page.getByRole('heading', { name: new RegExp(`权限覆盖 · ${name}`) });

const stats = { get: 0, patch: 0 };

// 1) 只读身份：employee.read + permission.read，无 update → 能看覆盖，不能写。
await runScenario(
  'read-only',
  {
    me: {
      ...ME_BASE,
      scope: [
        { domain: 'employee', actions: ['read'] },
        { domain: 'permission', actions: ['read'] },
      ],
    },
    routeHandler: async ({ url, method, json }) => {
      const match = url.pathname.match(/^\/api\/v1\/employees\/([^/]+)\/permissions$/);
      if (!match) return false;
      if (method === 'GET') {
        stats.get += 1;
        return json(200, { items: [{ domain: 'sales', action: 'view_price', granted: true }] }, { ETag: '"3"' });
      }
      if (method === 'PATCH') {
        stats.patch += 1;
        return json(204, null, { ETag: '"4"' });
      }
      return false;
    },
  },
  async (page) => {
    await page.goto(`${base}/employees`, { waitUntil: 'networkidle' });
    await page.getByText('合成员工甲').first().waitFor({ timeout: 10000 });
    check('read-only-entry-enabled', !(await rowButton(page).isDisabled()));
    await rowButton(page).click();
    await panelHeading(page).waitFor({ timeout: 8000 });
    await page.getByText('只读：缺少 permission.update').waitFor({ timeout: 5000 });
    await page.getByText('销售单·看价 加').waitFor({ timeout: 5000 });
    check('read-only-loads-overrides', stats.get >= 1);
    check('read-only-no-empty-text', (await page.getByText('暂无覆盖').count()) === 0);
    check('read-only-no-write', stats.patch === 0);
    const disabledCells = await page.locator('aside tbody button:disabled').count();
    check('read-only-cells-disabled', disabledCells > 0, `disabledCells=${disabledCells}`);
    const saveDisabled = await page.getByRole('button', { name: '保存覆盖' }).isDisabled();
    check('read-only-save-disabled', saveDisabled);
    await page.getByRole('button', { name: '保存覆盖' }).click({ force: true }).catch(() => undefined);
    check('read-only-click-no-patch', stats.patch === 0);
  },
);

// 2) 无 permission.read 但保留 permission.update：不请求 GET / 不假装空覆盖；保存后也不发无权 GET，
//    确认已保存但无读取权限，清草稿并采用响应新 ETag；后续写使用新版本。
let noReadState;
await runScenario(
  'no-read-update-only',
  {
    me: {
      ...ME_BASE,
      scope: [
        { domain: 'employee', actions: ['read'] },
        { domain: 'permission', actions: ['update'] },
      ],
    },
    routeHandler: async ({ url, method, request, json }) => {
      const match = url.pathname.match(/^\/api\/v1\/employees\/([^/]+)\/permissions$/);
      if (!match) return false;
      if (method === 'GET') {
        noReadState.get += 1;
        return json(403, { code: 'FORBIDDEN', message: '缺少 permission.read 权限' });
      }
      if (method === 'PATCH') {
        const ifMatch = request.headers()['if-match'] ?? null;
        noReadState.patches.push({ ifMatch, dryRun: url.searchParams.get('dryRun') });
        if (ifMatch !== null && ifMatch !== `"${noReadState.version}"`) {
          return json(409, { code: 'VERSION_CONFLICT', message: '版本冲突' });
        }
        noReadState.version += 1;
        return json(204, null, { ETag: `"${noReadState.version}"` });
      }
      return false;
    },
  },
  async (page) => {
    noReadState = { get: 0, patches: [], version: 1 };
    await page.goto(`${base}/employees`, { waitUntil: 'networkidle' });
    await page.getByText('合成员工甲').first().waitFor({ timeout: 10000 });
    check('update-only-entry-enabled', !(await rowButton(page).isDisabled()));
    await rowButton(page).click();
    await panelHeading(page).waitFor({ timeout: 8000 });
    await page.getByText(/缺少 permission.read，无法读取已配置的个人覆盖/).waitFor({ timeout: 5000 });
    check('no-read-not-empty', (await page.getByText('暂无覆盖').count()) === 0);
    check('no-read-no-initial-get', noReadState.get === 0, JSON.stringify(noReadState));
    // 独立写授权仍在：勾选自己有权限的 permission.update 并保存，PATCH 发出。
    const row = page.locator('aside tbody tr').filter({ hasText: '权限设置' });
    await row.locator('button').nth(3).click();
    await page.getByText('已勾选 1 项').waitFor({ timeout: 5000 });
    await page.getByRole('button', { name: '保存覆盖' }).click();
    await page.getByText(/已保存 1 项覆盖并立即生效/).waitFor({ timeout: 5000 });
    await page.getByText(/缺少 permission.read，无法读回当前覆盖/).waitFor({ timeout: 5000 });
    check('update-only-still-writes', noReadState.patches.length === 1, JSON.stringify(noReadState));
    check('no-read-save-no-unauthorized-get', noReadState.get === 0, JSON.stringify(noReadState));
    check('no-read-save-not-empty', (await page.getByText('暂无覆盖').count()) === 0);
    check('no-read-save-keeps-unknown', (await page.getByText(/缺少 permission.read，无法读取已配置的个人覆盖/).count()) >= 1);
    check('no-read-save-not-fake-count', (await page.getByText(/当前个人覆盖（— 项/).count()) >= 1);
    check('no-read-save-clears-draft', (await page.getByText(/已勾选/).count()) === 0 && (await page.getByRole('button', { name: '保存覆盖' }).isDisabled()));
    await page.getByText(/ETag "2"/).waitFor({ timeout: 5000 });
    // 采用响应新版本：第二次显式保存发送 If-Match "2"，仍零 GET、零自动重复 PATCH。
    await row.locator('button').nth(3).click();
    await page.getByText('已勾选 1 项').waitFor({ timeout: 5000 });
    await page.getByRole('button', { name: '保存覆盖' }).click();
    await page.getByText(/ETag "3"/).waitFor({ timeout: 5000 });
    check(
      'no-read-save-second-uses-response-etag',
      noReadState.patches.length === 2 &&
        noReadState.patches[0].ifMatch === null &&
        noReadState.patches[1].ifMatch === '"2"' &&
        noReadState.get === 0 &&
        noReadState.version === 3,
      JSON.stringify(noReadState),
    );
    check('no-read-no-duplicate-patch', noReadState.patches.length === 2);
  },
);

// 3) 只有 employee.read（无 permission.read/update）：入口禁用，不能打开假装空覆盖。
await runScenario(
  'employee-read-only',
  {
    me: { ...ME_BASE, scope: [{ domain: 'employee', actions: ['read'] }] },
    routeHandler: async () => false,
  },
  async (page) => {
    await page.goto(`${base}/employees`, { waitUntil: 'networkidle' });
    await page.getByText('合成员工甲').first().waitFor({ timeout: 10000 });
    check('employee-read-only-button-disabled', await rowButton(page).isDisabled());
    await rowButton(page).click({ force: true }).catch(() => undefined);
    check('employee-read-only-no-panel', (await panelHeading(page).count()) === 0);
  },
);

// 4) 有 permission.read 但 GET 403：面板显示读取失败，不误报为空。
await runScenario(
  'read-fails-403',
  {
    me: {
      ...ME_BASE,
      scope: [
        { domain: 'employee', actions: ['read'] },
        { domain: 'permission', actions: ['read'] },
      ],
    },
    routeHandler: async ({ url, method, json }) => {
      const match = url.pathname.match(/^\/api\/v1\/employees\/([^/]+)\/permissions$/);
      if (!match) return false;
      if (method === 'GET') return json(403, { code: 'FORBIDDEN', message: '缺少 permission.read 权限' });
      return false;
    },
  },
  async (page) => {
    await page.goto(`${base}/employees`, { waitUntil: 'networkidle' });
    await page.getByText('合成员工甲').first().waitFor({ timeout: 10000 });
    await rowButton(page).click();
    await panelHeading(page).waitFor({ timeout: 8000 });
    await page.getByText(/缺少 permission.read 权限（403）/).waitFor({ timeout: 5000 });
    check('403-not-empty', (await page.getByText('暂无覆盖').count()) === 0);
  },
);

// 5) 初读 A 拿 ETag，B 修改后再由 A 首次提交：必须带初读 ETag 并识别 409，随后重读最新。
let conflictState;
await runScenario(
  'first-submit-etag-conflict',
  {
    me: { ...ME_BASE, isOwner: true, scope: FULL_SCOPE },
    routeHandler: async ({ url, method, request, json }) => {
      const match = url.pathname.match(/^\/api\/v1\/employees\/([^/]+)\/permissions$/);
      if (!match) return false;
      if (method === 'GET') {
        conflictState.get += 1;
        if (conflictState.get === 1) {
          conflictState.serverVersion = 2; // 读完立刻有 B 修改
          return json(200, { items: [] }, { ETag: '"1"' });
        }
        return json(200, { items: [{ domain: 'product', action: 'read', granted: true }] }, { ETag: '"2"' });
      }
      if (method === 'PATCH') {
        const ifMatch = request.headers()['if-match'] ?? null;
        conflictState.ifMatches.push(ifMatch);
        if (ifMatch !== `"${conflictState.serverVersion}"`) {
          return json(409, { code: 'VERSION_CONFLICT', message: '员工版本与 If-Match 不一致' });
        }
        conflictState.serverVersion += 1;
        conflictState.patchOk += 1;
        return json(204, null, { ETag: `"${conflictState.serverVersion}"` });
      }
      return false;
    },
  },
  async (page) => {
    conflictState = { get: 0, patchOk: 0, serverVersion: 1, ifMatches: [] };
    await page.goto(`${base}/employees`, { waitUntil: 'networkidle' });
    await page.getByText('合成员工甲').first().waitFor({ timeout: 10000 });
    await rowButton(page).click();
    await panelHeading(page).waitFor({ timeout: 8000 });
    await page.getByText('暂无覆盖').waitFor({ timeout: 5000 });
    await page.locator('aside tbody tr').filter({ hasText: '操作日志' }).locator('button').first().click();
    await page.getByText('已勾选 1 项').waitFor({ timeout: 5000 });
    await page.getByRole('button', { name: '保存覆盖' }).click();
    await page.getByText(/版本冲突/).waitFor({ timeout: 8000 });
    check('first-patch-sent-initial-etag', conflictState.ifMatches[0] === '"1"', JSON.stringify(conflictState));
    check('conflict-no-ok-write', conflictState.patchOk === 0);
    check('conflict-shows-message', (await page.getByText(/版本冲突/).count()) >= 1);
    await page.getByText('商品·查 加').waitFor({ timeout: 8000 });
    check('conflict-reloaded-latest', (await page.getByText('商品·查 加').count()) >= 1 && conflictState.get >= 2);
    check('conflict-not-false-success', (await page.getByText('已保存 1 项覆盖').count()) === 0);
    check('conflict-draft-kept-for-review', (await page.getByText('已勾选 1 项').count()) >= 1 && !(await page.getByRole('button', { name: '保存覆盖' }).isDisabled()));
    check('conflict-no-auto-repeat-patch', conflictState.ifMatches.length === 1 && conflictState.patchOk === 0);
  },
);

// 6) 身份加载失败：页面错误，不误报为空、不显示员工/上一人数据。
await runScenario(
  'identity-load-fails',
  { me: 'fail', routeHandler: async () => false },
  async (page) => {
    await page.goto(`${base}/employees`, { waitUntil: 'networkidle' });
    await page.getByText('页面加载失败').waitFor({ timeout: 8000 });
    check('identity-fail-not-empty', (await page.getByText('没有员工管理权限').count()) === 0);
    check('identity-fail-no-employee-data', (await page.getByText('合成员工甲').count()) === 0);
    check('identity-fail-no-permission-button', (await page.getByRole('button', { name: '权限' }).count()) === 0);
  },
);

// 7) 冲突后重读失败：禁止再次无版本提交，不能悄悄覆盖。
let reloadFailState;
await runScenario(
  'conflict-reload-failure-blocks-versionless-write',
  {
    me: { ...ME_BASE, isOwner: true, scope: FULL_SCOPE },
    routeHandler: async ({ url, method, request, json }) => {
      const match = url.pathname.match(/^\/api\/v1\/employees\/([^/]+)\/permissions$/);
      if (!match) return false;
      if (method === 'GET') {
        reloadFailState.get += 1;
        if (reloadFailState.get === 1) return json(200, { items: [] }, { ETag: '"1"' });
        return json(500, { code: 'INTERNAL_ERROR', message: '重读失败' });
      }
      if (method === 'PATCH') {
        reloadFailState.patches.push(request.headers()['if-match'] ?? null);
        if (reloadFailState.patches.length === 1) {
          return json(409, { code: 'VERSION_CONFLICT', message: '版本冲突' });
        }
        return json(204, null, { ETag: '"9"' });
      }
      return false;
    },
  },
  async (page) => {
    reloadFailState = { get: 0, patches: [] };
    await page.goto(`${base}/employees`, { waitUntil: 'networkidle' });
    await page.getByText('合成员工甲').first().waitFor({ timeout: 10000 });
    await rowButton(page).click();
    await panelHeading(page).waitFor({ timeout: 8000 });
    await page.getByText('暂无覆盖').waitFor({ timeout: 5000 });
    await page.locator('aside tbody tr').filter({ hasText: '操作日志' }).locator('button').first().click();
    await page.getByText('已勾选 1 项').waitFor({ timeout: 5000 });
    await page.getByRole('button', { name: '保存覆盖' }).click();
    await page.getByText(/版本冲突/).first().waitFor({ timeout: 8000 });
    await page.getByText(/版本未确认/).waitFor({ timeout: 8000 });
    check('conflict-reload-fail-reloaded-attempted', reloadFailState.get >= 2);
    check('conflict-reload-fail-save-disabled', await page.getByRole('button', { name: '保存覆盖' }).isDisabled());
    check('conflict-reload-fail-draft-kept', (await page.getByText('已勾选 1 项').count()) >= 1);
    check('conflict-reload-fail-cells-disabled', (await page.locator('aside tbody button:disabled').count()) > 0);
    await page.getByRole('button', { name: '保存覆盖' }).click({ force: true }).catch(() => undefined);
    await page.waitForTimeout(200);
    check('conflict-reload-fail-no-versionless-patch', reloadFailState.patches.length === 1 && reloadFailState.patches[0] === '"1"', JSON.stringify(reloadFailState));
  },
);

// 8) 两窗口：先读同版 → A 保存 → B 首次保存 409 不覆盖 → B 刷新重提成功。
let twoWindow;
await runScenario(
  'two-window-first-submit-409-then-retry',
  {
    me: { ...ME_BASE, isOwner: true, scope: FULL_SCOPE },
    routeHandler: async ({ url, method, request, json }) => {
      const match = url.pathname.match(/^\/api\/v1\/employees\/([^/]+)\/permissions$/);
      if (!match) return false;
      if (method === 'GET') {
        twoWindow.get += 1;
        return json(200, { items: [...twoWindow.items] }, { ETag: `"${twoWindow.version}"` });
      }
      if (method === 'PATCH') {
        const ifMatch = request.headers()['if-match'] ?? null;
        twoWindow.patches.push({ ifMatch, version: twoWindow.version, body: request.postDataJSON() });
        if (ifMatch !== `"${twoWindow.version}"`) {
          return json(409, { code: 'VERSION_CONFLICT', message: '员工版本与 If-Match 不一致' });
        }
        const body = request.postDataJSON();
        for (const item of body?.overrides ?? []) {
          const idx = twoWindow.items.findIndex((x) => x.domain === item.domain && x.action === item.action);
          if (item.granted) {
            if (idx === -1) twoWindow.items.push({ ...item });
            else twoWindow.items[idx] = { ...item };
          } else if (idx !== -1) {
            twoWindow.items.splice(idx, 1);
          }
        }
        twoWindow.version += 1;
        return json(204, null, { ETag: `"${twoWindow.version}"` });
      }
      return false;
    },
  },
  async () => {
    twoWindow = { get: 0, version: 1, items: [], patches: [] };
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    await context.route('**/api/**', async (route) => {
      const request = route.request();
      const url = new URL(request.url());
      const method = request.method();
      const json = (status, payload, headers = {}) =>
        route.fulfill({ status, contentType: 'application/json', headers, body: JSON.stringify(payload) });
      if (url.pathname === '/api/v1/auth/me') return json(200, { ...ME_BASE, isOwner: true, scope: FULL_SCOPE });
      if (url.pathname === '/api/v1/employees' && method === 'GET') return json(200, { items: EMPLOYEES, nextCursor: null });
      if (url.pathname === '/api/v1/positions' && method === 'GET') return json(200, { items: [], nextCursor: null });
      if (url.pathname === '/api/v1/companies' && method === 'GET') return json(200, { items: [{ id: COMPANY_ID, name: '合成公司', code: '0001' }], nextCursor: null });
      const match = url.pathname.match(/^\/api\/v1\/employees\/[^/]+\/permissions$/);
      if (match) {
        if (method === 'GET') {
          twoWindow.get += 1;
          return json(200, { items: [...twoWindow.items] }, { ETag: `"${twoWindow.version}"` });
        }
        if (method === 'PATCH') {
          const ifMatch = request.headers()['if-match'] ?? null;
          const body = request.postDataJSON();
          twoWindow.patches.push({ ifMatch, version: twoWindow.version, body });
          if (ifMatch !== `"${twoWindow.version}"`) {
            return json(409, { code: 'VERSION_CONFLICT', message: '员工版本与 If-Match 不一致' });
          }
          for (const item of body?.overrides ?? []) {
            const idx = twoWindow.items.findIndex((x) => x.domain === item.domain && x.action === item.action);
            if (item.granted) {
              if (idx === -1) twoWindow.items.push({ ...item });
              else twoWindow.items[idx] = { ...item };
            } else if (idx !== -1) {
              twoWindow.items.splice(idx, 1);
            }
          }
          twoWindow.version += 1;
          return json(204, null, { ETag: `"${twoWindow.version}"` });
        }
      }
      if (method === 'GET') return json(200, { items: [], nextCursor: null });
      return json(200, { ok: true });
    });
    const pageA = await context.newPage();
    const pageB = await context.newPage();
    for (const page of [pageA, pageB]) {
      await page.goto(`${base}/employees`, { waitUntil: 'networkidle' });
      await page.getByText('合成员工甲').first().waitFor({ timeout: 10000 });
      await page.getByRole('row', { name: /合成员工甲/ }).getByRole('button', { name: '权限' }).click();
      await page.getByRole('heading', { name: /权限覆盖 · 合成员工甲/ }).waitFor({ timeout: 8000 });
      await page.getByText('暂无覆盖').waitFor({ timeout: 5000 });
    }
    check('two-window-both-read-same-version', twoWindow.version === 1 && twoWindow.get >= 2);
    await pageA.locator('aside tbody tr').filter({ hasText: '操作日志' }).locator('button').first().click();
    await pageA.getByRole('button', { name: '保存覆盖' }).click();
    await pageA.getByText('操作日志·查 加').waitFor({ timeout: 8000 });
    check('two-window-a-saved', twoWindow.version === 2 && twoWindow.items.length === 1);
    // B 仍持初读版本 1：首次保存应 409，不得覆盖 A 的 audit。
    await pageB.locator('aside tbody tr').filter({ hasText: '商品' }).locator('button').first().click();
    await pageB.getByRole('button', { name: '保存覆盖' }).click();
    await pageB.getByText(/版本冲突/).waitFor({ timeout: 8000 });
    await pageB.getByText('操作日志·查 加').waitFor({ timeout: 8000 });
    check('two-window-b-first-patch-stale', twoWindow.patches.length === 2 && twoWindow.patches[1].ifMatch === '"1"' && twoWindow.version === 2);
    check('two-window-b-conflict-no-overwrite', twoWindow.items.length === 1 && twoWindow.items[0].domain === 'audit');
    // B 刷新后再保存：应带新版本 2，合并而不是覆盖 A 的覆盖。
    await pageB.getByRole('button', { name: '保存覆盖' }).click();
    await pageB.getByText(/已保存 1 项覆盖/).waitFor({ timeout: 8000 });
    await pageB.getByText('商品·查 加').waitFor({ timeout: 8000 });
    check(
      'two-window-b-retry-uses-new-version',
      twoWindow.patches.length === 3 && twoWindow.patches[2].ifMatch === '"2"' && twoWindow.version === 3,
      JSON.stringify(twoWindow.patches),
    );
    check(
      'two-window-b-retry-merges',
      twoWindow.items.length === 2 && twoWindow.items.some((x) => x.domain === 'audit') && twoWindow.items.some((x) => x.domain === 'product'),
    );
    check('two-window-no-versionless-patch', twoWindow.patches.every((patch) => typeof patch.ifMatch === 'string' && patch.ifMatch.length > 2));
    // A 刷新复核看到双方覆盖。
    await pageA.reload({ waitUntil: 'networkidle' });
    await pageA.getByText('合成员工甲').first().waitFor({ timeout: 10000 });
    await pageA.getByRole('row', { name: /合成员工甲/ }).getByRole('button', { name: '权限' }).click();
    await pageA.getByText('操作日志·查 加').waitFor({ timeout: 8000 });
    await pageA.getByText('商品·查 加').waitFor({ timeout: 8000 });
    check('two-window-a-refresh-sees-both', (await pageA.getByText('操作日志·查 加').count()) >= 1 && (await pageA.getByText('商品·查 加').count()) >= 1);
    await context.close();
  },
);

// 9) 首次 GET 仍 pending：有读写权限者不得无版本保存（可控延迟断言零 PATCH）；读取完成后可按 GET ETag 保存。
let pendingGetState;
await runScenario(
  'initial-get-pending-blocks-versionless-save',
  {
    me: { ...ME_BASE, isOwner: true, scope: FULL_SCOPE },
    routeHandler: async ({ url, method, request, json }) => {
      const match = url.pathname.match(/^\/api\/v1\/employees\/([^/]+)\/permissions$/);
      if (!match) return false;
      if (method === 'GET') {
        pendingGetState.get += 1;
        if (pendingGetState.get === 1) {
          pendingGetState.arrivedResolve();
          await pendingGetState.gate;
        }
        return json(200, { items: [...pendingGetState.items] }, { ETag: `"${pendingGetState.version}"` });
      }
      if (method === 'PATCH') {
        const ifMatch = request.headers()['if-match'] ?? null;
        pendingGetState.patches.push({ ifMatch, dryRun: url.searchParams.get('dryRun'), body: request.postDataJSON() });
        if (ifMatch !== `"${pendingGetState.version}"`) {
          return json(409, { code: 'VERSION_CONFLICT', message: '员工版本与 If-Match 不一致' });
        }
        const body = request.postDataJSON();
        for (const item of body?.overrides ?? []) {
          const idx = pendingGetState.items.findIndex((x) => x.domain === item.domain && x.action === item.action);
          if (item.granted) {
            if (idx === -1) pendingGetState.items.push({ ...item });
            else pendingGetState.items[idx] = { ...item };
          } else if (idx !== -1) pendingGetState.items.splice(idx, 1);
        }
        pendingGetState.version += 1;
        return json(204, null, { ETag: `"${pendingGetState.version}"` });
      }
      return false;
    },
  },
  async (page) => {
    let arrivedResolve;
    let releaseGet;
    pendingGetState = {
      get: 0,
      version: 1,
      items: [],
      patches: [],
      arrived: new Promise((resolve) => {
        arrivedResolve = resolve;
      }),
      arrivedResolve,
      gate: new Promise((resolve) => {
        releaseGet = resolve;
      }),
      releaseGet,
    };
    await page.goto(`${base}/employees`, { waitUntil: 'networkidle' });
    await page.getByText('合成员工甲').first().waitFor({ timeout: 10000 });
    await rowButton(page).click();
    await panelHeading(page).waitFor({ timeout: 8000 });
    await pendingGetState.arrived;
    await page.getByText('版本读取中').waitFor({ timeout: 8000 });
    // 读取中仍可勾选，但保存/预览必须拦截且零 PATCH。
    await page.locator('aside tbody tr').filter({ hasText: '操作日志' }).locator('button').first().click();
    await page.getByText('已勾选 1 项').waitFor({ timeout: 5000 });
    check('pending-get-save-disabled', await page.getByRole('button', { name: '保存覆盖' }).isDisabled());
    check('pending-get-preview-disabled', await page.getByRole('button', { name: '预览（不落库）' }).isDisabled());
    await page.getByRole('button', { name: '保存覆盖' }).click({ force: true }).catch(() => undefined);
    await page.getByRole('button', { name: '预览（不落库）' }).click({ force: true }).catch(() => undefined);
    await page.waitForTimeout(200);
    check('pending-get-zero-patch', pendingGetState.patches.length === 0 && pendingGetState.get === 1, JSON.stringify(pendingGetState));
    // 释放首次 GET：拿到 ETag 后才允许保存，且首次 PATCH 带该 ETag。
    pendingGetState.releaseGet();
    await page.waitForFunction(() => {
      const button = [...document.querySelectorAll('button')].find((el) => el.textContent?.trim() === '保存覆盖');
      return button instanceof HTMLButtonElement && !button.disabled;
    });
    await page.getByText('版本读取中').waitFor({ state: 'detached', timeout: 5000 });
    await page.getByRole('button', { name: '保存覆盖' }).click();
    await page.getByText('已保存 1 项覆盖').waitFor({ timeout: 8000 });
    await page.getByText('操作日志·查 加').waitFor({ timeout: 8000 });
    check(
      'pending-get-released-saves-with-etag',
      pendingGetState.patches.length === 1 &&
        pendingGetState.patches[0].ifMatch === '"1"' &&
        pendingGetState.patches[0].dryRun === null &&
        pendingGetState.version === 2,
      JSON.stringify(pendingGetState),
    );
  },
);

// 10) 有读权限但首次 GET 失败：不能拿空 lastEtag 无版本保存；可控延迟/请求计数断言零 PATCH。
let readFailState;
await runScenario(
  'initial-get-failure-blocks-versionless-save',
  {
    me: { ...ME_BASE, isOwner: true, scope: FULL_SCOPE },
    routeHandler: async ({ url, method, request, json }) => {
      const match = url.pathname.match(/^\/api\/v1\/employees\/([^/]+)\/permissions$/);
      if (!match) return false;
      if (method === 'GET') {
        readFailState.get += 1;
        return json(500, { code: 'INTERNAL_ERROR', message: '读取失败' });
      }
      if (method === 'PATCH') {
        readFailState.patches.push({ ifMatch: request.headers()['if-match'] ?? null });
        return json(204, null, { ETag: '"9"' });
      }
      return false;
    },
  },
  async (page) => {
    readFailState = { get: 0, patches: [] };
    await page.goto(`${base}/employees`, { waitUntil: 'networkidle' });
    await page.getByText('合成员工甲').first().waitFor({ timeout: 10000 });
    await rowButton(page).click();
    await panelHeading(page).waitFor({ timeout: 8000 });
    await page.getByText('版本未读取').waitFor({ timeout: 8000 });
    await page.locator('aside tbody tr').filter({ hasText: '操作日志' }).locator('button').first().click();
    await page.getByText('已勾选 1 项').waitFor({ timeout: 5000 });
    check('read-fail-save-disabled', await page.getByRole('button', { name: '保存覆盖' }).isDisabled());
    await page.getByRole('button', { name: '保存覆盖' }).click({ force: true }).catch(() => undefined);
    await page.getByRole('button', { name: '预览（不落库）' }).click({ force: true }).catch(() => undefined);
    await page.waitForTimeout(200);
    check('read-fail-no-patch', readFailState.patches.length === 0 && readFailState.get === 1, JSON.stringify(readFailState));
  },
);

// 11) 有读权限且 GET 成功但 ETag 缺失/空/空白/弱/格式错误：统一按不可用处理，不得无版本保存且零 PATCH。
const invalidEtagHeaders = [
  ['missing', null],
  ['empty', ''],
  ['whitespace', '   '],
  ['weak', 'W/"1"'],
  ['no-quotes', '1'],
  ['letters', '"abc"'],
];
for (const [label, etagHeader] of invalidEtagHeaders) {
  let noEtagState;
  await runScenario(
    `initial-get-${label}-etag-blocks-versionless-save`,
    {
      me: { ...ME_BASE, isOwner: true, scope: FULL_SCOPE },
      routeHandler: async ({ url, method, request, json }) => {
        const match = url.pathname.match(/^\/api\/v1\/employees\/([^/]+)\/permissions$/);
        if (!match) return false;
        if (method === 'GET') {
          noEtagState.get += 1;
          return json(200, { items: [] }, etagHeader === null ? {} : { ETag: etagHeader });
        }
        if (method === 'PATCH') {
          noEtagState.patches.push({ ifMatch: request.headers()['if-match'] ?? null });
          return json(204, null, { ETag: '"9"' });
        }
        return false;
      },
    },
    async (page) => {
      noEtagState = { get: 0, patches: [] };
      await page.goto(`${base}/employees`, { waitUntil: 'networkidle' });
      await page.getByText('合成员工甲').first().waitFor({ timeout: 10000 });
      await rowButton(page).click();
      await panelHeading(page).waitFor({ timeout: 8000 });
      await page.getByText('版本未返回').waitFor({ timeout: 8000 });
      await page.locator('aside tbody tr').filter({ hasText: '操作日志' }).locator('button').first().click();
      await page.getByText('已勾选 1 项').waitFor({ timeout: 5000 });
      check(`no-etag-${label}-save-disabled`, await page.getByRole('button', { name: '保存覆盖' }).isDisabled());
      await page.getByRole('button', { name: '保存覆盖' }).click({ force: true }).catch(() => undefined);
      await page.getByRole('button', { name: '预览（不落库）' }).click({ force: true }).catch(() => undefined);
      await page.waitForTimeout(200);
      check(
        `no-etag-${label}-zero-patch`,
        noEtagState.patches.length === 0 && noEtagState.get === 1,
        JSON.stringify(noEtagState),
      );
    },
  );
}

// 11b) 有效强 ETag 头回归：有读写者允许保存，首次 PATCH 带该 ETag。
let validEtagState;
await runScenario(
  'initial-get-valid-strong-etag-allows-save',
  {
    me: { ...ME_BASE, isOwner: true, scope: FULL_SCOPE },
    routeHandler: async ({ url, method, request, json }) => {
      const match = url.pathname.match(/^\/api\/v1\/employees\/([^/]+)\/permissions$/);
      if (!match) return false;
      if (method === 'GET') {
        validEtagState.get += 1;
        return json(200, { items: [...validEtagState.items] }, { ETag: `"${validEtagState.version}"` });
      }
      if (method === 'PATCH') {
        const ifMatch = request.headers()['if-match'] ?? null;
        validEtagState.patches.push({ ifMatch });
        if (ifMatch !== `"${validEtagState.version}"`) {
          return json(409, { code: 'VERSION_CONFLICT', message: '版本冲突' });
        }
        const body = request.postDataJSON();
        for (const item of body?.overrides ?? []) {
          const idx = validEtagState.items.findIndex((x) => x.domain === item.domain && x.action === item.action);
          if (item.granted) {
            if (idx === -1) validEtagState.items.push({ ...item });
            else validEtagState.items[idx] = { ...item };
          } else if (idx !== -1) validEtagState.items.splice(idx, 1);
        }
        validEtagState.version += 1;
        return json(204, null, { ETag: `"${validEtagState.version}"` });
      }
      return false;
    },
  },
  async (page) => {
    validEtagState = { get: 0, patches: [], version: 1, items: [] };
    await page.goto(`${base}/employees`, { waitUntil: 'networkidle' });
    await page.getByText('合成员工甲').first().waitFor({ timeout: 10000 });
    await rowButton(page).click();
    await panelHeading(page).waitFor({ timeout: 8000 });
    await page.getByText('暂无覆盖').waitFor({ timeout: 5000 });
    check('valid-etag-no-blocked-banner', (await page.getByText('版本未返回').count()) === 0);
    await page.locator('aside tbody tr').filter({ hasText: '操作日志' }).locator('button').first().click();
    await page.getByText('已勾选 1 项').waitFor({ timeout: 5000 });
    check('valid-etag-save-enabled', !(await page.getByRole('button', { name: '保存覆盖' }).isDisabled()));
    await page.getByRole('button', { name: '保存覆盖' }).click();
    await page.getByText(/已保存 1 项覆盖，立即生效/).waitFor({ timeout: 8000 });
    check(
      'valid-etag-save-once',
      validEtagState.patches.length === 1 &&
        validEtagState.patches[0].ifMatch === '"1"' &&
        validEtagState.version === 2 &&
        validEtagState.get === 2,
      JSON.stringify(validEtagState),
    );
  },
);

// 11c) 冲突重读返回弱 ETag：按不可用处理，禁止再保存/重复 PATCH，草稿保留待核对。
let conflictWeakState;
await runScenario(
  'conflict-reload-weak-etag-blocks-retry',
  {
    me: { ...ME_BASE, isOwner: true, scope: FULL_SCOPE },
    routeHandler: async ({ url, method, request, json }) => {
      const match = url.pathname.match(/^\/api\/v1\/employees\/([^/]+)\/permissions$/);
      if (!match) return false;
      if (method === 'GET') {
        conflictWeakState.get += 1;
        if (conflictWeakState.get === 1) return json(200, { items: [] }, { ETag: '"1"' });
        return json(200, { items: [] }, { ETag: 'W/"2"' });
      }
      if (method === 'PATCH') {
        const ifMatch = request.headers()['if-match'] ?? null;
        conflictWeakState.patches.push({ ifMatch });
        if (conflictWeakState.patches.length === 1) {
          return json(409, { code: 'VERSION_CONFLICT', message: '版本冲突' });
        }
        return json(204, null, { ETag: '"9"' });
      }
      return false;
    },
  },
  async (page) => {
    conflictWeakState = { get: 0, patches: [] };
    await page.goto(`${base}/employees`, { waitUntil: 'networkidle' });
    await page.getByText('合成员工甲').first().waitFor({ timeout: 10000 });
    await rowButton(page).click();
    await panelHeading(page).waitFor({ timeout: 8000 });
    await page.getByText('暂无覆盖').waitFor({ timeout: 5000 });
    await page.locator('aside tbody tr').filter({ hasText: '操作日志' }).locator('button').first().click();
    await page.getByText('已勾选 1 项').waitFor({ timeout: 5000 });
    await page.getByRole('button', { name: '保存覆盖' }).click();
    await page.getByText(/版本冲突/).first().waitFor({ timeout: 8000 });
    await page.getByText(/未返回有效强版本 ETag/).waitFor({ timeout: 8000 });
    await page.getByText(/版本未确认/).waitFor({ timeout: 8000 });
    check(
      'conflict-weak-etag-blocked',
      (await page.getByRole('button', { name: '保存覆盖' }).isDisabled()) &&
        (await page.getByText('已勾选 1 项').count()) >= 1 &&
        conflictWeakState.patches.length === 1 &&
        conflictWeakState.patches[0].ifMatch === '"1"' &&
        conflictWeakState.get === 2,
      JSON.stringify(conflictWeakState),
    );
    await page.getByRole('button', { name: '保存覆盖' }).click({ force: true }).catch(() => undefined);
    await page.waitForTimeout(200);
    check('conflict-weak-etag-zero-repeat-patch', conflictWeakState.patches.length === 1);
  },
);

// 11d) 保存重读返回弱 ETag：不采用无效头，回退到 PATCH 响应有效强版本继续可用，且无重复 PATCH。
let reloadWeakState;
await runScenario(
  'saved-reload-weak-etag-falls-back-to-response-etag',
  {
    me: { ...ME_BASE, isOwner: true, scope: FULL_SCOPE },
    routeHandler: async ({ url, method, request, json }) => {
      const match = url.pathname.match(/^\/api\/v1\/employees\/([^/]+)\/permissions$/);
      if (!match) return false;
      if (method === 'GET') {
        reloadWeakState.get += 1;
        if (reloadWeakState.get === 1) return json(200, { items: [] }, { ETag: '"1"' });
        return json(
          200,
          { items: [{ domain: 'audit', action: 'read', granted: true }] },
          { ETag: 'W/"2"' },
        );
      }
      if (method === 'PATCH') {
        const ifMatch = request.headers()['if-match'] ?? null;
        reloadWeakState.patches.push({ ifMatch });
        if (ifMatch !== '"1"') return json(409, { code: 'VERSION_CONFLICT', message: '版本冲突' });
        return json(204, null, { ETag: '"2"' });
      }
      return false;
    },
  },
  async (page) => {
    reloadWeakState = { get: 0, patches: [] };
    await page.goto(`${base}/employees`, { waitUntil: 'networkidle' });
    await page.getByText('合成员工甲').first().waitFor({ timeout: 10000 });
    await rowButton(page).click();
    await panelHeading(page).waitFor({ timeout: 8000 });
    await page.getByText('暂无覆盖').waitFor({ timeout: 5000 });
    await page.locator('aside tbody tr').filter({ hasText: '操作日志' }).locator('button').first().click();
    await page.getByText('已勾选 1 项').waitFor({ timeout: 5000 });
    await page.getByRole('button', { name: '保存覆盖' }).click();
    await page.getByText(/已保存 1 项覆盖，立即生效/).waitFor({ timeout: 8000 });
    await page.getByText('操作日志·查 加').waitFor({ timeout: 8000 });
    const footerText = (await page.locator('aside footer').textContent()) ?? '';
    check(
      'reload-weak-etag-not-adopted-falls-back-strong',
      footerText.includes('ETag "2"') &&
        !footerText.includes('W/"2"') &&
        reloadWeakState.patches.length === 1 &&
        reloadWeakState.patches[0].ifMatch === '"1"' &&
        reloadWeakState.get === 2,
      JSON.stringify({ footerText, state: reloadWeakState }),
    );
    check('reload-weak-etag-no-duplicate-patch', reloadWeakState.patches.length === 1);
  },
);

// 12) 有读写权限：PATCH 成功但重读失败 → 区分已写入/未能确认，清已提交草稿，
//     不显示过期覆盖为最新，禁止沿用旧/新版本重复提交；重读有效强版本后才可再保存。
let unverifiedState;
await runScenario(
  'saved-unverified-readback-failure',
  {
    me: { ...ME_BASE, isOwner: true, scope: FULL_SCOPE },
    routeHandler: async ({ url, method, request, json }) => {
      const match = url.pathname.match(/^\/api\/v1\/employees\/([^/]+)\/permissions$/);
      if (!match) return false;
      if (method === 'GET') {
        unverifiedState.get += 1;
        if (unverifiedState.get === 1) {
          return json(200, { items: [...unverifiedState.items] }, { ETag: `"${unverifiedState.version}"` });
        }
        if (unverifiedState.reloadFail) {
          return json(500, { code: 'INTERNAL_ERROR', message: '读取失败' });
        }
        return json(200, { items: [...unverifiedState.items] }, { ETag: `"${unverifiedState.version}"` });
      }
      if (method === 'PATCH') {
        const ifMatch = request.headers()['if-match'] ?? null;
        const dryRun = url.searchParams.get('dryRun');
        unverifiedState.patches.push({ ifMatch, dryRun });
        if (ifMatch !== `"${unverifiedState.version}"`) {
          return json(409, { code: 'VERSION_CONFLICT', message: '版本冲突' });
        }
        const body = request.postDataJSON();
        for (const item of body?.overrides ?? []) {
          const idx = unverifiedState.items.findIndex((x) => x.domain === item.domain && x.action === item.action);
          if (item.granted) {
            if (idx === -1) unverifiedState.items.push({ ...item });
            else unverifiedState.items[idx] = { ...item };
          } else if (idx !== -1) unverifiedState.items.splice(idx, 1);
        }
        unverifiedState.version += 1;
        return json(204, null, { ETag: `"${unverifiedState.version}"` });
      }
      return false;
    },
  },
  async (page) => {
    unverifiedState = {
      get: 0,
      patches: [],
      version: 1,
      items: [{ domain: 'product', action: 'read', granted: true }],
      reloadFail: true,
    };
    await page.goto(`${base}/employees`, { waitUntil: 'networkidle' });
    await page.getByText('合成员工甲').first().waitFor({ timeout: 10000 });
    await rowButton(page).click();
    await panelHeading(page).waitFor({ timeout: 8000 });
    await page.getByText('商品·查 加').waitFor({ timeout: 5000 });
    await page.locator('aside tbody tr').filter({ hasText: '操作日志' }).locator('button').first().click();
    await page.getByText('已勾选 1 项').waitFor({ timeout: 5000 });
    await page.getByRole('button', { name: '保存覆盖' }).click();
    await page.getByText(/已保存 1 项覆盖（写入已成功）/).waitFor({ timeout: 8000 });
    await page.getByText(/已写入但未能确认/).first().waitFor({ timeout: 8000 });
    check(
      'unverified-request-counts',
      unverifiedState.patches.length === 1 &&
        unverifiedState.patches[0].ifMatch === '"1"' &&
        unverifiedState.get === 2,
      JSON.stringify(unverifiedState),
    );
    // 不显示过期覆盖为最新；清草稿；旧 ETag 不再展示；禁止重复提交。
    check('unverified-stale-overrides-not-latest', (await page.getByText('商品·查 加').count()) === 0);
    check('unverified-count-good', (await page.getByText(/当前个人覆盖（— 项/).count()) >= 1);
    check('unverified-draft-cleared', (await page.getByText(/已勾选/).count()) === 0);
    const footerText = (await page.locator('aside footer').textContent()) ?? '';
    check('unverified-old-etag-cleared', !/ETag "/.test(footerText), footerText);
    check('unverified-save-disabled', await page.getByRole('button', { name: '保存覆盖' }).isDisabled());
    // 即使重新勾选，版本守卫仍阻止保存/预览，零重复 PATCH。
    await page.locator('aside tbody tr').filter({ hasText: '操作日志' }).locator('button').first().click();
    await page.getByText('已勾选 1 项').waitFor({ timeout: 5000 });
    check('unverified-reselect-save-disabled', await page.getByRole('button', { name: '保存覆盖' }).isDisabled());
    await page.getByRole('button', { name: '保存覆盖' }).click({ force: true }).catch(() => undefined);
    await page.getByRole('button', { name: '预览（不落库）' }).click({ force: true }).catch(() => undefined);
    await page.waitForTimeout(200);
    check('unverified-no-repeat-patch', unverifiedState.patches.length === 1, JSON.stringify(unverifiedState));
    // 关闭重开 -> 重读拿到有效强版本 ETag "2" 后才可再保存，且新保存用新版本。
    unverifiedState.reloadFail = false;
    await page.getByRole('button', { name: '关闭', exact: true }).click();
    await panelHeading(page).waitFor({ state: 'detached', timeout: 5000 });
    await rowButton(page).click();
    await panelHeading(page).waitFor({ timeout: 8000 });
    await page.getByText('操作日志·查 加').waitFor({ timeout: 8000 });
    await page.getByText('商品·查 加').waitFor({ timeout: 8000 });
    check('unverified-reopen-read-valid-version', unverifiedState.get === 3);
    await page.locator('aside tbody tr').filter({ hasText: '客户' }).locator('button').first().click();
    await page.getByText('已勾选 1 项').waitFor({ timeout: 5000 });
    check('unverified-reopen-save-enabled', !(await page.getByRole('button', { name: '保存覆盖' }).isDisabled()));
    await page.getByRole('button', { name: '保存覆盖' }).click();
    await page.getByText(/已保存 1 项覆盖，立即生效/).waitFor({ timeout: 8000 });
    check(
      'unverified-reopen-uses-new-etag-no-duplicate',
      unverifiedState.patches.length === 2 &&
        unverifiedState.patches[1].ifMatch === '"2"' &&
        unverifiedState.version === 3 &&
        unverifiedState.get === 4,
      JSON.stringify(unverifiedState),
    );
  },
);

// 13) 真正 PATCH 失败（非 409/非重读失败）：保留待核对草稿与旧 ETag，修正后可重试，无自动重复 PATCH。
let patchFailState;
await runScenario(
  'patch-failure-retains-draft',
  {
    me: { ...ME_BASE, isOwner: true, scope: FULL_SCOPE },
    routeHandler: async ({ url, method, request, json }) => {
      const match = url.pathname.match(/^\/api\/v1\/employees\/([^/]+)\/permissions$/);
      if (!match) return false;
      if (method === 'GET') {
        patchFailState.get += 1;
        return json(200, { items: [...patchFailState.items] }, { ETag: `"${patchFailState.version}"` });
      }
      if (method === 'PATCH') {
        const ifMatch = request.headers()['if-match'] ?? null;
        patchFailState.patches.push({ ifMatch });
        if (patchFailState.patches.length === 1) {
          return json(422, { code: 'VALIDATION_FAILED', message: '模拟校验失败' });
        }
        if (ifMatch !== `"${patchFailState.version}"`) {
          return json(409, { code: 'VERSION_CONFLICT', message: '版本冲突' });
        }
        const body = request.postDataJSON();
        for (const item of body?.overrides ?? []) {
          const idx = patchFailState.items.findIndex((x) => x.domain === item.domain && x.action === item.action);
          if (item.granted) {
            if (idx === -1) patchFailState.items.push({ ...item });
            else patchFailState.items[idx] = { ...item };
          } else if (idx !== -1) patchFailState.items.splice(idx, 1);
        }
        patchFailState.version += 1;
        return json(204, null, { ETag: `"${patchFailState.version}"` });
      }
      return false;
    },
  },
  async (page) => {
    patchFailState = { get: 0, patches: [], version: 1, items: [] };
    await page.goto(`${base}/employees`, { waitUntil: 'networkidle' });
    await page.getByText('合成员工甲').first().waitFor({ timeout: 10000 });
    await rowButton(page).click();
    await panelHeading(page).waitFor({ timeout: 8000 });
    await page.getByText('暂无覆盖').waitFor({ timeout: 5000 });
    await page.locator('aside tbody tr').filter({ hasText: '操作日志' }).locator('button').first().click();
    await page.getByText('已勾选 1 项').waitFor({ timeout: 5000 });
    await page.getByRole('button', { name: '保存覆盖' }).click();
    await page.getByText(/覆盖内容未通过校验（422）/).waitFor({ timeout: 8000 });
    check(
      'patch-fail-draft-and-etag-kept',
      patchFailState.patches.length === 1 &&
        patchFailState.get === 1 &&
        patchFailState.patches[0].ifMatch === '"1"' &&
        (await page.getByText('已勾选 1 项').count()) >= 1 &&
        !(await page.getByRole('button', { name: '保存覆盖' }).isDisabled()) &&
        ((await page.locator('aside footer').textContent()) ?? '').includes('ETag "1"'),
      JSON.stringify(patchFailState),
    );
    // 用户核对后重试：仍用旧版本 "1"，成功后采用新版本，请求计数精确（无自动重复 PATCH）。
    await page.getByRole('button', { name: '保存覆盖' }).click();
    await page.getByText(/已保存 1 项覆盖，立即生效/).waitFor({ timeout: 8000 });
    check(
      'patch-fail-retry-uses-kept-etag',
      patchFailState.patches.length === 2 &&
        patchFailState.patches[1].ifMatch === '"1"' &&
        patchFailState.version === 2 &&
        patchFailState.get === 2,
      JSON.stringify(patchFailState),
    );
    check('patch-fail-save-clears-draft', (await page.getByText(/已勾选/).count()) === 0);
  },
);

await browser.close();
server.close();
if (failures.length > 0) {
  console.error(JSON.stringify({ failures, stats, conflictState }, null, 2));
  process.exitCode = 1;
} else {
  console.log(JSON.stringify({ ok: true, stats, conflictState }));
}
