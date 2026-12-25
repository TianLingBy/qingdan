// #651 权限写操作来源校验失败 / 权限不足 / 未知拒绝反馈浏览器回归。
// 静态 dist + 拦截合成数据，不启动后端、不连服务器、不接触真实账号。
// 覆盖：岗位保存两种来源失败、真实缺 permission.update、未知 403、409 冲突与重试成功；
// 个人权限预览/保存来源失败；新增员工来源失败保留草稿；并断言 PATCH 次数、原 If-Match 与请求体。
import { existsSync } from 'node:fs';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const DIST = join(ROOT, 'apps/web/dist');
const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript',
  '.css': 'text/css',
  '.svg': 'image/svg+xml',
};
const TENANT_ID = '00000000-0000-4000-8000-000000000010';
const OWNER_ID = '00000000-0000-4000-8000-000000000011';
const EMP_ID = '00000000-0000-4000-8000-000000000012';
const COMPANY_ID = '00000000-0000-4000-8000-000000000001';
const POS_ID = '00000000-0000-4000-8000-000000000301';
const POS_CREATE_ID = '00000000-0000-4000-8000-000000000201';
const SOURCE_MISMATCH = 'Cookie 认证的非安全请求来源与本站不同源';
const SOURCE_MISSING_HEADER = 'Cookie 认证的非安全请求必须携带同源 Origin 或 Referer';
const ME_PERMISSION = {
  employeeId: OWNER_ID,
  tenantId: TENANT_ID,
  displayName: '合成老板',
  companyIds: [COMPANY_ID],
  isOwner: true,
  scope: [
    { domain: 'permission', actions: ['read', 'update'] },
    { domain: 'employee', actions: ['read', 'create'] },
    { domain: 'company', actions: ['read'] },
    { domain: 'audit', actions: ['read'] },
  ],
  entries: [],
};
const position = (id, name, actions, version = 1) => ({
  id,
  tenantId: TENANT_ID,
  name,
  presetKey: null,
  actions,
  status: '启用',
  version,
  createdAt: '2026-11-09T00:00:00.000Z',
  updatedAt: '2026-11-09T00:00:00.000Z',
});
const EMPLOYEE = {
  id: EMP_ID,
  employeeNo: '100002',
  name: '合成员工甲',
  status: '在职',
  isOwner: false,
  phoneMasked: '100****0002',
  companies: [{ companyId: COMPANY_ID, companyName: '合成公司', positionId: POS_ID, positionName: '岗位甲' }],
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
const checkOriginPrompt = (name, text) => {
  check(`${name}-says-origin-failed`, text.includes('请求来源未通过校验'), text);
  check(`${name}-says-formal-https`, text.includes('使用正式 HTTPS 入口'), text);
  check(`${name}-says-contact-support`, text.includes('联系维护人员'), text);
  check(`${name}-no-permission-misreport`, !text.includes('权限') && !text.includes('老板'), text);
  check(
    `${name}-no-server-origin-detail`,
    !text.includes('Cookie') &&
      !text.includes('Origin') &&
      !text.includes('Referer') &&
      !text.includes('不同源'),
    text,
  );
  check(
    `${name}-no-address-phone-credential`,
    !/https?:\/\//.test(text) &&
      !/1[0-9]{10}/.test(text) &&
      !/token|password|secret|bearer/i.test(text),
    text,
  );
};

async function scenarioPositions() {
  const context = await browser.newContext({ viewport: { width: 1360, height: 900 } });
  let positions = [
    position(POS_ID, '岗位甲', [{ domain: 'inventory_qty', actions: ['read'] }], 1),
  ];
  const patches = [];
  const patchFailures = [];
  await context.route('**/api/**', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const method = request.method();
    const json = (status, payload, headers = {}) =>
      route.fulfill({
        status,
        contentType: 'application/json',
        headers,
        body: JSON.stringify(payload),
      });
    if (url.pathname === '/api/v1/auth/me') return json(200, ME_PERMISSION);
    if (url.pathname === '/api/v1/positions' && method === 'GET') {
      return json(200, { items: positions, nextCursor: null });
    }
    const match = url.pathname.match(/^\/api\/v1\/positions\/([^/]+)$/);
    if (match && method === 'PATCH') {
      const id = decodeURIComponent(match[1]);
      const body = request.postDataJSON();
      patches.push({ id, ifMatch: request.headers()['if-match'] ?? null, body });
      if (patchFailures.length > 0) {
        const failure = patchFailures.shift();
        return json(failure.status, failure.payload);
      }
      const current = positions.find((item) => item.id === id);
      if (!current) return json(404, { code: 'NOT_FOUND', message: '岗位不存在' });
      if (patches.at(-1).ifMatch !== `"${current.version}"`) {
        return json(409, { code: 'VERSION_CONFLICT', message: '岗位版本与 If-Match 不一致' });
      }
      const updated = {
        ...current,
        actions: body.actions ?? [],
        version: current.version + 1,
        updatedAt: '2026-12-24T00:00:00.000Z',
      };
      positions = positions.map((item) => (item.id === id ? updated : item));
      return json(200, updated, { ETag: `"${updated.version}"` });
    }
    if (method === 'GET') return json(200, { items: [], nextCursor: null });
    return json(200, { ok: true });
  });

  const page = await context.newPage();
  const cell = (domain, action) => page.locator(`[data-cell="${domain}|${action}"]`);
  const save = () => page.getByRole('button', { name: '保存', exact: true });
  const alert = () => page.locator('.alert-bad');
  const rowsWith = (patch) =>
    (patch.body.actions ?? [])
      .map((entry) => `${entry.domain}:${[...entry.actions].sort().join(',')}`)
      .sort();
  const hasRow = (patch, row) => rowsWith(patch).includes(row);
  const waitPositionsGet = () =>
    page.waitForResponse(
      (response) =>
        new URL(response.url()).pathname === '/api/v1/positions' &&
        response.request().method() === 'GET',
    );
  const load = async () => {
    await page.goto(`${base}/permissions`, { waitUntil: 'networkidle' });
    await page.getByText('岗位甲').first().waitFor({ timeout: 10000 });
  };

  try {
    // 1) 来源不匹配 403：准确提示、保留草稿、只发一次原 PATCH；手动重试沿用原 If-Match/请求体并成功。
    await load();
    patchFailures.push({ status: 403, payload: { code: 'FORBIDDEN', message: SOURCE_MISMATCH } });
    await cell('audit', 'read').click();
    await save().click();
    await alert().last().waitFor({ timeout: 8000 });
    const mismatchText = await alert().last().innerText();
    checkOriginPrompt('positions-source-mismatch', mismatchText);
    await page.waitForTimeout(300);
    check(
      'positions-source-mismatch-single-patch-no-retry',
      patches.length === 1,
      JSON.stringify(patches),
    );
    check(
      'positions-source-mismatch-draft-kept',
      (await save().count()) === 1 &&
        (await cell('audit', 'read').getAttribute('class'))?.includes('yes') === true,
    );
    const firstPatch = patches[0];
    check(
      'positions-source-mismatch-original-if-match-and-body',
      firstPatch?.id === POS_ID &&
        firstPatch?.ifMatch === '"1"' &&
        hasRow(firstPatch, 'audit:read') &&
        hasRow(firstPatch, 'inventory_qty:read'),
      JSON.stringify(firstPatch),
    );
    await save().click();
    await page.getByText('岗位模板已保存', { timeout: 8000 }).waitFor();
    await save().waitFor({ state: 'detached', timeout: 8000 });
    check(
      'positions-source-mismatch-retry-reuses-if-match-and-body',
      patches.length === 2 &&
        patches[1]?.ifMatch === firstPatch?.ifMatch &&
        JSON.stringify(patches[1]?.body) === JSON.stringify(firstPatch?.body) &&
        positions.find((item) => item.id === POS_ID)?.version === 2,
      JSON.stringify(patches),
    );
    check(
      'positions-source-mismatch-retry-clears-draft',
      (await save().count()) === 0 &&
        (await cell('audit', 'read').getAttribute('class'))?.includes('yes') === true,
    );

    // 2) 缺少 Origin/Referer 403：准确提示、保留草稿、只发一次 PATCH，不自动重试。
    await load();
    patchFailures.push({
      status: 403,
      payload: { code: 'FORBIDDEN', message: SOURCE_MISSING_HEADER },
    });
    await cell('customer', 'read').click();
    await save().click();
    await alert().last().waitFor({ timeout: 8000 });
    const missingHeaderText = await alert().last().innerText();
    checkOriginPrompt('positions-source-missing-header', missingHeaderText);
    await page.waitForTimeout(300);
    check(
      'positions-source-missing-single-patch-no-retry',
      patches.length === 3,
      JSON.stringify(patches),
    );
    check(
      'positions-source-missing-draft-kept',
      (await save().count()) === 1 &&
        (await cell('customer', 'read').getAttribute('class'))?.includes('yes') === true,
    );
    const missingPatch = patches[2];
    check(
      'positions-source-missing-original-if-match-and-body',
      missingPatch?.ifMatch === '"2"' &&
        hasRow(missingPatch, 'customer:read') &&
        hasRow(missingPatch, 'audit:read') &&
        hasRow(missingPatch, 'inventory_qty:read'),
      JSON.stringify(missingPatch),
    );

    // 3) 真实缺 permission.update：仅此情况提示缺权限并保留草稿。
    await load();
    patchFailures.push({
      status: 403,
      payload: { code: 'FORBIDDEN', message: '缺少 permission.update 权限' },
    });
    await cell('product', 'read').click();
    await save().click();
    await alert().last().waitFor({ timeout: 8000 });
    const missingPermissionText = await alert().last().innerText();
    check(
      'positions-missing-permission-update',
      missingPermissionText.includes('缺少权限设置权限（permission.update）') &&
        missingPermissionText.includes('老板') &&
        !missingPermissionText.includes('请求来源未通过校验'),
      missingPermissionText,
    );
    await page.waitForTimeout(300);
    check(
      'positions-missing-permission-single-patch-no-retry',
      patches.length === 4,
      JSON.stringify(patches),
    );
    check(
      'positions-missing-permission-draft-kept',
      (await save().count()) === 1 &&
        (await cell('product', 'read').getAttribute('class'))?.includes('yes') === true,
    );
    check(
      'positions-missing-permission-original-if-match-and-body',
      patches[3]?.ifMatch === '"2"' &&
        hasRow(patches[3], 'product:read') &&
        hasRow(patches[3], 'audit:read') &&
        hasRow(patches[3], 'inventory_qty:read'),
      JSON.stringify(patches[3]),
    );

    // 4) 未知 403：中性提示，不武断说缺权限/找老板，不冒充来源失败，保留草稿。
    await load();
    patchFailures.push({
      status: 403,
      payload: { code: 'FORBIDDEN', message: '合成未知拒绝原因' },
    });
    await cell('sales', 'read').click();
    await save().click();
    await alert().last().waitFor({ timeout: 8000 });
    const unknownText = await alert().last().innerText();
    check(
      'positions-unknown-403-neutral',
      unknownText.includes('403') &&
        unknownText.includes('服务端拒绝') &&
        unknownText.includes('联系维护人员'),
      unknownText,
    );
    check(
      'positions-unknown-403-no-boss-or-permission-or-origin',
      !unknownText.includes('老板') &&
        !unknownText.includes('permission.update') &&
        !unknownText.includes('缺少权限') &&
        !unknownText.includes('请求来源未通过校验') &&
        !unknownText.includes('合成未知拒绝原因'),
      unknownText,
    );
    await page.waitForTimeout(300);
    check(
      'positions-unknown-403-single-patch-no-retry',
      patches.length === 5,
      JSON.stringify(patches),
    );
    check(
      'positions-unknown-403-draft-kept',
      (await save().count()) === 1 &&
        (await cell('sales', 'read').getAttribute('class'))?.includes('yes') === true,
    );
    check(
      'positions-unknown-403-original-if-match-and-body',
      patches[4]?.ifMatch === '"2"' && hasRow(patches[4], 'sales:read'),
      JSON.stringify(patches[4]),
    );

    // 5) 409 冲突：保留冲突提示、清草稿且不静默覆盖；重读最新后重试成功。
    await load();
    positions = positions.map((item) => ({ ...item, version: 3 }));
    await cell('inventory_flow', 'read').click();
    const conflictRefresh = waitPositionsGet();
    await save().click();
    await conflictRefresh;
    await alert().last().waitFor({ timeout: 8000 });
    const conflictText = await alert().last().innerText();
    check(
      'positions-conflict-keeps-conflict-prompt',
      conflictText.includes('版本冲突') && conflictText.includes('重新读取最新模板'),
      conflictText,
    );
    await page.waitForTimeout(300);
    const conflictPatch = patches.at(-1);
    check(
      'positions-conflict-single-patch-no-overwrite',
      patches.length === 6 &&
        conflictPatch?.ifMatch === '"2"' &&
        hasRow(conflictPatch, 'inventory_flow:read') &&
        positions.find((item) => item.id === POS_ID)?.version === 3,
      JSON.stringify({ conflictPatch, positions }),
    );
    check(
      'positions-conflict-clears-draft',
      (await save().count()) === 0 &&
        (await cell('inventory_flow', 'read').getAttribute('class'))?.includes('no') === true,
    );
    await cell('inventory_flow', 'read').click();
    await save().click();
    await page.getByText('岗位模板已保存', { timeout: 8000 }).waitFor();
    await save().waitFor({ state: 'detached', timeout: 8000 });
    check(
      'positions-conflict-retry-success-uses-latest-version',
      patches.length === 7 &&
        patches[6]?.ifMatch === '"3"' &&
        hasRow(patches[6], 'inventory_flow:read') &&
        positions.find((item) => item.id === POS_ID)?.version === 4,
      JSON.stringify(patches),
    );
  } finally {
    await context.close();
  }
}

async function scenarioOverride() {
  const context = await browser.newContext({ viewport: { width: 1360, height: 900 } });
  let overrides = [];
  let version = 1;
  const patches = [];
  const patchFailures = [];
  await context.route('**/api/**', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const method = request.method();
    const json = (status, payload, headers = {}) =>
      route.fulfill({
        status,
        contentType: 'application/json',
        headers,
        body: JSON.stringify(payload),
      });
    if (url.pathname === '/api/v1/auth/me') return json(200, ME_PERMISSION);
    if (url.pathname === '/api/v1/employees' && method === 'GET') {
      return json(200, { items: [EMPLOYEE], nextCursor: null });
    }
    if (url.pathname === '/api/v1/positions' && method === 'GET') {
      return json(200, { items: [], nextCursor: null });
    }
    if (url.pathname === '/api/v1/companies' && method === 'GET') {
      return json(200, { items: [{ id: COMPANY_ID, name: '合成公司', code: '0001' }], nextCursor: null });
    }
    const permMatch = url.pathname.match(/^\/api\/v1\/employees\/([^/]+)\/permissions$/);
    if (permMatch && decodeURIComponent(permMatch[1]) === EMP_ID) {
      if (method === 'GET') {
        return json(200, { items: overrides }, { ETag: `"${version}"` });
      }
      if (method === 'PATCH') {
        const body = request.postDataJSON();
        const dryRun = url.searchParams.get('dryRun') === 'true';
        patches.push({
          url: `${url.pathname}${url.search}`,
          dryRun,
          ifMatch: request.headers()['if-match'] ?? null,
          body,
        });
        if (patchFailures.length > 0) {
          const failure = patchFailures.shift();
          return json(failure.status, failure.payload);
        }
        if (dryRun) {
          return json(200, {
            dryRun: true,
            valid: true,
            changes: body.overrides ?? [],
            errors: [],
          });
        }
        overrides = Array.isArray(body.overrides) ? body.overrides : [];
        version += 1;
        return route.fulfill({ status: 204, headers: { ETag: `"${version}"` } });
      }
    }
    if (method === 'GET') return json(200, { items: [], nextCursor: null });
    return json(200, { ok: true });
  });

  const page = await context.newPage();
  const payload = [{ domain: 'audit', action: 'read', granted: true }];
  try {
    await page.goto(`${base}/employees`, { waitUntil: 'networkidle' });
    await page.getByText(EMPLOYEE.name).first().waitFor({ timeout: 10000 });
    await page
      .getByRole('row', { name: new RegExp(EMPLOYEE.name) })
      .getByRole('button', { name: '权限' })
      .click();
    await page
      .getByRole('heading', { name: new RegExp(`权限覆盖 · ${EMPLOYEE.name}`) })
      .waitFor({ timeout: 5000 });
    await page.getByText('暂无覆盖').waitFor({ timeout: 5000 });
    await page.locator('tbody tr').filter({ hasText: '操作日志' }).locator('button').first().click();
    await page.getByText('已勾选 1 项').waitFor({ timeout: 5000 });
    const message = page.locator('footer [role="status"]');

    // 预览收到来源不匹配 403：复用来源提示，保留草稿，仅一次原 PATCH。
    patchFailures.push({ status: 403, payload: { code: 'FORBIDDEN', message: SOURCE_MISMATCH } });
    const previewResponse = page.waitForResponse(
      (response) =>
        new URL(response.url()).pathname === `/api/v1/employees/${EMP_ID}/permissions` &&
        response.request().method() === 'PATCH',
    );
    await page.getByRole('button', { name: '预览（不落库）' }).click();
    await previewResponse;
    await page.getByRole('button', { name: '预览（不落库）' }).waitFor({ timeout: 8000 });
    const previewText = await message.innerText();
    checkOriginPrompt('override-preview-source-mismatch', previewText);
    await page.waitForTimeout(300);
    check(
      'override-preview-source-mismatch-single-patch-no-retry',
      patches.length === 1,
      JSON.stringify(patches),
    );
    check(
      'override-preview-source-mismatch-draft-kept',
      (await page.getByText('已勾选 1 项').count()) === 1 &&
        (await page.getByRole('button', { name: '保存覆盖' }).isEnabled()),
    );
    check(
      'override-preview-source-mismatch-original-if-match-and-body',
      patches[0]?.dryRun === true &&
        patches[0]?.url.endsWith('?dryRun=true') &&
        patches[0]?.ifMatch === '"1"' &&
        JSON.stringify(patches[0]?.body) === JSON.stringify({ overrides: payload }),
      JSON.stringify(patches[0]),
    );

    // 保存收到缺少 Origin/Referer 403：复用来源提示，保留草稿，仅一次原 PATCH。
    patchFailures.push({
      status: 403,
      payload: { code: 'FORBIDDEN', message: SOURCE_MISSING_HEADER },
    });
    const saveResponse = page.waitForResponse(
      (response) =>
        new URL(response.url()).pathname === `/api/v1/employees/${EMP_ID}/permissions` &&
        response.request().method() === 'PATCH' &&
        !new URL(response.url()).searchParams.has('dryRun'),
    );
    await page.getByRole('button', { name: '保存覆盖' }).click();
    await saveResponse;
    await page.getByRole('button', { name: '保存覆盖' }).waitFor({ timeout: 8000 });
    const saveText = await message.innerText();
    checkOriginPrompt('override-save-source-missing-header', saveText);
    await page.waitForTimeout(300);
    check(
      'override-save-source-missing-header-single-patch-no-retry',
      patches.length === 2,
      JSON.stringify(patches),
    );
    check(
      'override-save-source-missing-header-draft-kept',
      (await page.getByText('已勾选 1 项').count()) === 1 &&
        (await page.getByRole('button', { name: '保存覆盖' }).isEnabled()),
    );
    check(
      'override-save-source-missing-header-original-if-match-and-body',
      patches[1]?.dryRun === false &&
        patches[1]?.ifMatch === '"1"' &&
        JSON.stringify(patches[1]?.body) === JSON.stringify({ overrides: payload }),
      JSON.stringify(patches[1]),
    );

    // 手动重试保存成功：沿用原 If-Match/请求体，清草稿并从服务端读回。
    await page.getByRole('button', { name: '保存覆盖' }).click();
    await page.getByText('已保存 1 项覆盖').waitFor({ timeout: 8000 });
    await page.getByText('操作日志·查 加').waitFor({ timeout: 8000 });
    check(
      'override-save-retry-reuses-if-match-and-body',
      patches.length === 3 &&
        patches[2]?.ifMatch === '"1"' &&
        JSON.stringify(patches[2]?.body) === JSON.stringify({ overrides: payload }) &&
        overrides.length === 1,
      JSON.stringify(patches),
    );
    check(
      'override-save-retry-clears-draft',
      (await page.getByText('已勾选 1 项').count()) === 0 &&
        (await page.getByText('操作日志·查 加').count()) >= 1,
    );
  } finally {
    await context.close();
  }
}

async function scenarioEmployeeCreate() {
  const context = await browser.newContext({ viewport: { width: 1360, height: 900 } });
  let employees = [{ ...EMPLOYEE, companies: [] }];
  const posts = [];
  const postFailures = [];
  const created = {
    id: '00000000-0000-4000-8000-000000000013',
    employeeNo: '100009',
    name: '合成新人',
    status: '在职',
    isOwner: false,
    phoneMasked: '100****0003',
    companies: [
      {
        companyId: COMPANY_ID,
        companyName: '合成公司',
        positionId: POS_CREATE_ID,
        positionName: '合成岗位甲',
      },
    ],
    version: 1,
  };
  await context.route('**/api/**', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const method = request.method();
    const json = (status, payload) =>
      route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(payload) });
    if (url.pathname === '/api/v1/auth/me') return json(200, ME_PERMISSION);
    if (url.pathname === '/api/v1/employees' && method === 'GET') {
      return json(200, { items: employees, nextCursor: null });
    }
    if (url.pathname === '/api/v1/employees' && method === 'POST') {
      const body = request.postDataJSON();
      posts.push({ body, headers: request.headers() });
      if (postFailures.length > 0) {
        const failure = postFailures.shift();
        return json(failure.status, failure.payload);
      }
      employees = [created, ...employees];
      return json(201, created);
    }
    if (url.pathname === '/api/v1/companies' && method === 'GET') {
      return json(200, {
        items: [{ id: COMPANY_ID, name: '合成公司', code: '0001', status: '启用' }],
        nextCursor: null,
      });
    }
    if (url.pathname === '/api/v1/positions' && method === 'GET') {
      return json(200, {
        items: [{ id: POS_CREATE_ID, name: '合成岗位甲', status: '启用' }],
        nextCursor: null,
      });
    }
    if (method === 'GET') return json(200, { items: [], nextCursor: null });
    return json(200, { ok: true });
  });

  const page = await context.newPage();
  const dialog = () => page.getByRole('dialog', { name: '新增员工' });
  try {
    await page.goto(`${base}/employees`, { waitUntil: 'networkidle' });
    await page.getByText(EMPLOYEE.name).first().waitFor({ timeout: 10000 });
    await page.getByRole('button', { name: '新增员工', exact: true }).click();
    await dialog()
      .getByLabel('公司')
      .locator('option')
      .filter({ hasText: '合成公司' })
      .waitFor({ state: 'attached', timeout: 8000 });
    await dialog()
      .getByLabel('岗位')
      .locator('option')
      .filter({ hasText: '合成岗位甲' })
      .waitFor({ state: 'attached', timeout: 8000 });
    await dialog().getByLabel(/姓名/).fill('合成新人');
    await dialog().getByLabel(/手机号/).fill('10000000001');
    await dialog().getByLabel('公司').selectOption(COMPANY_ID);
    await dialog().getByLabel('岗位').selectOption(POS_CREATE_ID);

    const expectedBody = {
      name: '合成新人',
      phone: '10000000001',
      companyIds: [COMPANY_ID],
      positionIds: [POS_CREATE_ID],
    };
    postFailures.push({ status: 403, payload: { code: 'FORBIDDEN', message: SOURCE_MISMATCH } });
    await dialog().getByRole('button', { name: '确认提交' }).click();
    const errorAlert = dialog().locator('.alert-bad');
    await errorAlert.waitFor({ timeout: 8000 });
    const errorText = await errorAlert.innerText();
    checkOriginPrompt('employee-create-source-mismatch', errorText);
    check('employee-create-source-keeps-draft-note', errorText.includes('当前填写内容已保留'), errorText);
    await page.waitForTimeout(300);
    check('employee-create-source-single-post-no-retry', posts.length === 1, JSON.stringify(posts));
    check(
      'employee-create-source-preserves-draft',
      (await dialog().getByLabel(/姓名/).inputValue()) === '合成新人' &&
        (await dialog().getByLabel(/手机号/).inputValue()) === '10000000001' &&
        (await dialog().getByLabel('公司').inputValue()) === COMPANY_ID &&
        (await dialog().getByLabel('岗位').inputValue()) === POS_CREATE_ID,
    );
    check(
      'employee-create-source-original-body',
      JSON.stringify(posts[0]?.body) === JSON.stringify(expectedBody),
      JSON.stringify(posts[0]),
    );

    // 手动重试成功：不自动重发，重试只多一次 POST 且草稿内容一致。
    await dialog().getByRole('button', { name: '确认提交' }).click();
    await dialog().waitFor({ state: 'detached', timeout: 8000 });
    await page.getByText(/工号 100009/).waitFor({ timeout: 8000 });
    check(
      'employee-create-retry-single-post-same-body',
      posts.length === 2 &&
        JSON.stringify(posts[1]?.body) === JSON.stringify(expectedBody) &&
        employees[0]?.id === created.id,
      JSON.stringify(posts),
    );
  } finally {
    await context.close();
  }
}

for (const [name, scenario] of [
  ['positions', scenarioPositions],
  ['override', scenarioOverride],
  ['employee-create', scenarioEmployeeCreate],
]) {
  try {
    await scenario();
  } catch (error) {
    failures.push({
      name: `${name}-exception`,
      detail: error instanceof Error ? error.stack ?? error.message : String(error),
    });
  }
}

await browser.close();
server.close();
if (failures.length > 0) {
  console.error(JSON.stringify({ failures }, null, 2));
  process.exitCode = 1;
} else {
  console.log(JSON.stringify({ ok: true, checks: 'permission-origin-feedback' }));
}
