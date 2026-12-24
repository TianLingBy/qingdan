// 员工个人权限覆盖面板浏览器回归（静态 dist + 路由拦截合成数据，不启动后端/不连服务器）。
// 覆盖：#566 打开面板 GET 读回、空覆盖显示「暂无覆盖」、保存 PATCH 后重新 GET 并展示、
// 刷新页面后仍从服务端读回、切换员工时旧请求晚到不得覆盖新员工数据。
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
const SCOPE = DOMAIN_KEYS.map((domain) => ({ domain, actions: [...ACTION_KEYS] }));
const ME = {
  employeeId: '00000000-0000-4000-8000-000000000011',
  tenantId: '00000000-0000-4000-8000-000000000010',
  displayName: '合成老板',
  companyIds: [COMPANY_ID],
  isOwner: true,
  scope: SCOPE,
};
const EMPLOYEES = [
  {
    id: ME.employeeId,
    employeeNo: 'E-001',
    name: '合成老板',
    status: '在职',
    isOwner: true,
    phoneMasked: '139****0001',
    companies: [{ companyId: COMPANY_ID, companyName: '合成公司', positionId: 'pos-1', positionName: '老板' }],
  },
  {
    id: '00000000-0000-4000-8000-000000000012',
    employeeNo: 'E-002',
    name: '合成员工甲',
    status: '在职',
    isOwner: false,
    phoneMasked: '139****0002',
    companies: [{ companyId: COMPANY_ID, companyName: '合成公司', positionId: 'pos-2', positionName: '销售' }],
  },
  {
    id: '00000000-0000-4000-8000-000000000013',
    employeeNo: 'E-003',
    name: '合成员工乙',
    status: '在职',
    isOwner: false,
    phoneMasked: '139****0003',
    companies: [{ companyId: COMPANY_ID, companyName: '合成公司', positionId: 'pos-2', positionName: '销售' }],
  },
];
const EMP_A = EMPLOYEES[1].id;
const EMP_B = EMPLOYEES[2].id;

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
const context = await browser.newContext({ viewport: { width: 1280, height: 720 } });

const overrides = new Map([
  [EMP_A, []],
  [EMP_B, [{ domain: 'inventory_qty', action: 'read', granted: false }]],
]);
const versions = new Map([
  [EMP_A, 1],
  [EMP_B, 1],
]);
const stats = { getA: 0, patchA: 0, getB: 0 };
const patchIfMatches = [];

let releaseEmpBGet;
const empBGate = new Promise((resolve) => {
  releaseEmpBGet = resolve;
});
let empBGetArrivedResolve;
const empBGetArrived = new Promise((resolve) => {
  empBGetArrivedResolve = resolve;
});
let empBGetHeld = false;

await context.route('**/api/**', async (route) => {
  const request = route.request();
  const url = new URL(request.url());
  const method = request.method();
  const json = (status, payload, headers = {}) =>
    route.fulfill({ status, contentType: 'application/json', headers, body: JSON.stringify(payload) });

  if (url.pathname === '/api/v1/auth/me') return json(200, ME);
  if (url.pathname === '/api/v1/employees' && method === 'GET') {
    return json(200, { items: EMPLOYEES, nextCursor: null });
  }
  if (url.pathname === '/api/v1/positions' && method === 'GET') {
    return json(200, { items: [], nextCursor: null });
  }
  if (url.pathname === '/api/v1/companies' && method === 'GET') {
    return json(200, { items: [{ id: COMPANY_ID, name: '合成公司', code: '0001' }], nextCursor: null });
  }
  const permMatch = url.pathname.match(/^\/api\/v1\/employees\/([^/]+)\/permissions$/);
  if (permMatch) {
    const employeeId = decodeURIComponent(permMatch[1]);
    if (method === 'GET' && employeeId === EMP_B && !empBGetHeld) {
      empBGetHeld = true;
      stats.getB += 1;
      empBGetArrivedResolve();
      try {
        await empBGate;
        return await json(200, { items: overrides.get(EMP_B) ?? [] }, { ETag: `"${versions.get(EMP_B)}"` });
      } catch (error) {
        return undefined;
      }
    }
    if (method === 'GET') {
      if (employeeId === EMP_A) stats.getA += 1;
      if (employeeId === EMP_B) stats.getB += 1;
      return json(200, { items: overrides.get(employeeId) ?? [] }, { ETag: `"${versions.get(employeeId) ?? 1}"` });
    }
    if (method === 'PATCH') {
      const body = request.postDataJSON();
      if (employeeId === EMP_A) stats.patchA += 1;
      patchIfMatches.push(request.headers()['if-match'] ?? null);
      overrides.set(employeeId, Array.isArray(body?.overrides) ? body.overrides : []);
      const nextVersion = (versions.get(employeeId) ?? 1) + 1;
      versions.set(employeeId, nextVersion);
      return route.fulfill({
        status: 204,
        headers: { ETag: `"${nextVersion}"` },
      });
    }
  }
  if (method === 'GET') return json(200, { items: [], nextCursor: null });
  return json(200, { ok: true });
});

const page = await context.newPage();
const failures = [];
const check = (name, condition, detail = '') => {
  if (!condition) failures.push({ name, detail });
};
const rowButton = (name) =>
  page.getByRole('row', { name: new RegExp(name) }).getByRole('button', { name: '权限' });
const panelHeading = (name) => page.getByRole('heading', { name: new RegExp(`权限覆盖 · ${name}`) });

try {
  await page.goto(`${base}/employees`, { waitUntil: 'networkidle' });
  await page.getByText('合成员工甲').first().waitFor({ timeout: 10000 });

  // 1) 打开面板：GET 读回空覆盖 → 显示「暂无覆盖」。
  await rowButton('合成员工甲').click();
  await panelHeading('合成员工甲').waitFor({ timeout: 5000 });
  await page.getByText('暂无覆盖').waitFor({ timeout: 5000 });
  check('empty-overrides', (await page.getByText('暂无覆盖').count()) === 1);

  // 2) 勾选操作日志·查 + 保存：PATCH 204 + 新 ETag，随后必须 GET 重读并展示。
  const auditRow = page.locator('tbody tr').filter({ hasText: '操作日志' });
  await auditRow.locator('button').first().click();
  await page.getByText('已勾选 1 项').waitFor({ timeout: 5000 });
  const getsBeforeSave = stats.getA;
  await page.getByRole('button', { name: '保存覆盖' }).click();
  await page.getByText('已保存 1 项覆盖').waitFor({ timeout: 5000 });
  await page.getByText('操作日志·查 加').waitFor({ timeout: 5000 });
  check('save-triggered-refetch', stats.patchA === 1 && stats.getA > getsBeforeSave, JSON.stringify(stats));
  check('first-patch-sent-get-etag', patchIfMatches.length === 1 && patchIfMatches[0] === '"1"', JSON.stringify(patchIfMatches));
  check('saved-item-rendered', (await page.getByText('操作日志·查 加').count()) >= 1);

  // 3) 刷新页面后重开面板：覆盖仍从服务端 GET 读回。
  await page.reload({ waitUntil: 'networkidle' });
  await page.getByText('合成员工甲').first().waitFor({ timeout: 10000 });
  await rowButton('合成员工甲').click();
  await panelHeading('合成员工甲').waitFor({ timeout: 5000 });
  await page.getByText('操作日志·查 加').waitFor({ timeout: 5000 });
  check('reload-persists-from-server', (await page.getByText('操作日志·查 加').count()) >= 1);

  // 4) 延迟返回切换员工：打开乙时 GET 被挂起，关闭后打开甲；释放乙旧响应不得覆盖甲。
  await page.getByRole('button', { name: '关闭', exact: true }).click();
  await panelHeading('合成员工甲').waitFor({ state: 'detached', timeout: 5000 });
  await rowButton('合成员工乙').click();
  await panelHeading('合成员工乙').waitFor({ timeout: 5000 });
  await empBGetArrived;
  await page.getByRole('button', { name: '关闭', exact: true }).click();
  await panelHeading('合成员工乙').waitFor({ state: 'detached', timeout: 5000 });
  await rowButton('合成员工甲').click();
  await panelHeading('合成员工甲').waitFor({ timeout: 5000 });
  await page.getByText('操作日志·查 加').waitFor({ timeout: 5000 });
  releaseEmpBGet();
  await page.waitForTimeout(250);
  check(
    'stale-employee-response-discarded',
    (await page.getByText('库存数量·查 减').count()) === 0 &&
      (await page.getByText('操作日志·查 加').count()) >= 1,
  );
} catch (error) {
  failures.push({ name: 'exception', detail: error instanceof Error ? error.stack ?? error.message : String(error) });
}

await browser.close();
server.close();
if (failures.length > 0) {
  console.error(JSON.stringify({ failures, stats, patchIfMatches }, null, 2));
  process.exitCode = 1;
} else {
  console.log(JSON.stringify({ ok: true, stats, patchIfMatches }));
}
