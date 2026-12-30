// #659 第五阶段 C：客户目录员工登录状态 / 历史记录 / 单人临时密码签发 UI 真实浏览器 e2e。
// 只启动本机静态 dist（Playwright-core + 本机 Edge/Chromium）与合成 API mock，不连后端/真实库/外站。
// 临时密码由 mock 每次动态随机合成，测试只做布尔断言，绝不打印任何密码值、截图或 trace。
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { createServer } from 'node:http';
import { randomBytes } from 'node:crypto';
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

const T1 = '11111111-1111-4111-8111-111111111111';
const T2 = '22222222-2222-4222-8222-222222222222';
const TDIS = '33333333-3333-4333-8333-333333333333';
const EMP_A = '44444444-4444-4444-8444-444444444441';
const EMP_OWNER = '44444444-4444-4444-8444-444444444442';
const EMP_DISABLED = '44444444-4444-4444-8444-444444444443';
const EMP_MISSING_OWNER = '44444444-4444-4444-8444-444444444444';
const EMP_NONBOOL_OWNER = '44444444-4444-4444-8444-444444444445';
const EMP_F = '44444444-4444-4444-8444-444444444446';
const EMP_T2 = '44444444-4444-4444-8444-444444444447';
const EMP_TDIS = '44444444-4444-4444-8444-444444444448';
const EMP_OTHER = '44444444-4444-4444-8444-444444444499';
const EMP_CREATED = '44444444-4444-4444-8444-444444444450';
const TNEW = '55555555-5555-4555-8555-555555555555';
const WRONG_TOTP = '000000';
const STEP_UP_LABEL = '身份验证器 6 位动态码';

const FULL_IDENTITY = {
  id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1',
  name: '全权合成账号',
  scopes: [
    'developer_customer_accounts.read',
    'developer_customer_accounts.create',
    'developer_customer_accounts.update',
    'developer_tenants.create',
    'developer_tenants.update',
    'developer_employee_login.read',
    'developer_employee_password.update',
  ],
};
const LOGIN_ONLY_IDENTITY = {
  id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2',
  name: '仅登录读账号',
  scopes: ['developer_customer_accounts.read', 'developer_employee_login.read'],
};
const ISSUE_ONLY_IDENTITY = {
  id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb3',
  name: '仅签发账号',
  scopes: ['developer_customer_accounts.read', 'developer_employee_password.update'],
};
const NEITHER_IDENTITY = {
  id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb4',
  name: '基础目录账号',
  scopes: ['developer_customer_accounts.read'],
};
const PASSWORD_ONLY_IDENTITY = {
  id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb5',
  name: '仅签发表单权限账号',
  scopes: ['developer_employee_password.update'],
};

const TENANT_NAME = {
  [T1]: '合成客户甲',
  [T2]: '合成客户乙',
  [TDIS]: '合成客户停用',
};

const EXPIRES_AT = '2026-12-31T04:00:00.000Z';
const EXPIRES_AT_SHANGHAI = '2026-12-31 12:00:00';
const RAW_ERROR_SENTINEL = 'RAW_UPSTREAM_ERROR_SENTINEL_DO_NOT_RENDER';

let currentIdentity = FULL_IDENTITY;
let loggedOut = false;
let tenants = new Map();
let employeesByTenant = new Map();
let employeesPage2ByTenant = new Map();
let issuedStatusOverrides = new Map();
let statusesErrorOnce = null;
let recordsErrorOnce = null;
let issueMode = 'ok';
let issueHold = null;
let statusesNextGate = null;
let keywordHold = null;
let logoutGate = null;
let lastIssueSecret = null;
let lastIssueMeta = null;
let totpCounter = 0;
let usedTotpCodes = new Set();
let writeHold = null;
let writeFailureOnce = null;

const requests = [];
const bad = [];
const stepUpCodes = [];

function makeSecret() {
  return `合成临时-${randomBytes(10).toString('base64url')}`;
}

function deferred() {
  let resolve;
  const promise = new Promise((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function nextStepUpCode() {
  totpCounter = (totpCounter % 999999) + 1;
  const code = String(totpCounter).padStart(6, '0');
  stepUpCodes.push(code);
  return code;
}

function tenantItem(tenantId) {
  const tenant = tenants.get(tenantId);
  assert.ok(tenant, `客户不存在: ${tenantId}`);
  return tenant;
}

async function guardStepUp(route, request, path, method) {
  if (writeHold && writeHold.method === method && writeHold.pathPattern.test(path)) {
    await writeHold.promise;
  }
  const totp = request.headers()['x-developer-totp'];
  const interaction = request.headers()['x-developer-interaction'];
  if (typeof totp !== 'string' || !/^\d{6}$/.test(totp) || interaction !== 'manual') {
    await json(route, 422, { code: 'VALIDATION_FAILED', message: RAW_ERROR_SENTINEL });
    return false;
  }
  if (totp === WRONG_TOTP || usedTotpCodes.has(totp)) {
    await json(route, 401, { code: 'UNAUTHENTICATED', message: RAW_ERROR_SENTINEL });
    return false;
  }
  usedTotpCodes.add(totp);
  const forced = writeFailureOnce;
  if (forced && forced.method === method && forced.pathPattern.test(path)) {
    writeFailureOnce = null;
    if (forced.invalidateSession) loggedOut = true;
    await json(route, forced.status, {
      code: forced.code,
      message: RAW_ERROR_SENTINEL,
      ...(forced.details ? { details: forced.details } : {}),
    });
    return false;
  }
  return true;
}

function baseEmployee(overrides) {
  return { ...overrides };
}

function resetMock(identity = FULL_IDENTITY) {
  currentIdentity = identity;
  loggedOut = false;
  tenants = new Map([
    [
      T1,
      {
        tenantId: T1,
        name: TENANT_NAME[T1],
        status: '启用',
        version: 1,
        owners: [{ id: 'owner-t1', name: '综合主账号乙', phoneMasked: '138****1002', status: '在职' }],
      },
    ],
    [
      T2,
      {
        tenantId: T2,
        name: TENANT_NAME[T2],
        status: '启用',
        version: 1,
        owners: [{ id: 'owner-t2', name: '乙客户主账号', phoneMasked: '138****2100', status: '在职' }],
      },
    ],
    [TDIS, { tenantId: TDIS, name: TENANT_NAME[TDIS], status: '停用', version: 1, owners: [] }],
  ]);
  employeesByTenant = new Map([
    [
      T1,
      [
        baseEmployee({ id: EMP_A, tenantId: T1, name: '综合员工甲', phoneMasked: '138****1001', status: '在职', isOwner: false, version: 7 }),
        baseEmployee({ id: EMP_OWNER, tenantId: T1, name: '综合主账号乙', phoneMasked: '138****1002', status: '在职', isOwner: true, version: 2 }),
        baseEmployee({ id: EMP_DISABLED, tenantId: T1, name: '综合停用员工丙', phoneMasked: '138****1003', status: '停用', isOwner: false, version: 3 }),
        baseEmployee({ id: EMP_MISSING_OWNER, tenantId: T1, name: '综合缺字段员工丁', phoneMasked: '138****1004', status: '在职', version: 4 }),
        baseEmployee({ id: EMP_NONBOOL_OWNER, tenantId: T1, name: '综合非布尔员工戊', phoneMasked: '138****1005', status: '在职', isOwner: 'false', version: 5 }),
      ],
    ],
    [
      T2,
      [
        baseEmployee({ id: EMP_T2, tenantId: T2, name: '乙客户员工', phoneMasked: '138****2001', status: '在职', isOwner: false, version: 1 }),
        baseEmployee({ id: '44444444-4444-4444-8444-444444444451', tenantId: T2, name: '乙客户二员工', phoneMasked: '138****2002', status: '在职', isOwner: false, version: 1 }),
        baseEmployee({ id: '44444444-4444-4444-8444-444444444452', tenantId: T2, name: '乙客户三员工', phoneMasked: '138****2003', status: '在职', isOwner: false, version: 1 }),
        baseEmployee({ id: '44444444-4444-4444-8444-444444444453', tenantId: T2, name: '乙客户四员工', phoneMasked: '138****2004', status: '在职', isOwner: false, version: 1 }),
        baseEmployee({ id: '44444444-4444-4444-8444-444444444454', tenantId: T2, name: '乙客户五员工', phoneMasked: '138****2005', status: '在职', isOwner: false, version: 1 }),
        baseEmployee({ id: '44444444-4444-4444-8444-444444444455', tenantId: T2, name: '乙客户六员工', phoneMasked: '138****2006', status: '在职', isOwner: false, version: 1 }),
        baseEmployee({ id: '44444444-4444-4444-8444-444444444456', tenantId: T2, name: '乙客户七员工', phoneMasked: '138****2007', status: '在职', isOwner: false, version: 1 }),
        baseEmployee({ id: '44444444-4444-4444-8444-444444444457', tenantId: T2, name: '乙客户八员工', phoneMasked: '138****2008', status: '在职', isOwner: false, version: 1 }),
      ],
    ],
    [
      TDIS,
      [
        baseEmployee({ id: EMP_TDIS, tenantId: TDIS, name: '停用户员工', phoneMasked: '138****3001', status: '在职', isOwner: false, version: 1 }),
      ],
    ],
  ]);
  employeesPage2ByTenant = new Map([
    [
      T1,
      [baseEmployee({ id: EMP_F, tenantId: T1, name: '综合分页员工己', phoneMasked: '138****1006', status: '在职', isOwner: false, version: 8 })],
    ],
  ]);
  issuedStatusOverrides = new Map();
  statusesErrorOnce = null;
  recordsErrorOnce = null;
  issueMode = 'ok';
  issueHold = null;
  statusesNextGate = null;
  keywordHold = null;
  logoutGate = null;
  lastIssueSecret = null;
  lastIssueMeta = null;
  totpCounter = 0;
  usedTotpCodes = new Set();
  writeHold = null;
  writeFailureOnce = null;
  stepUpCodes.length = 0;
  requests.length = 0;
}

function findEmployee(tenantId, employeeId) {
  const page1 = employeesByTenant.get(tenantId) ?? [];
  const page2 = employeesPage2ByTenant.get(tenantId) ?? [];
  return [...page1, ...page2].find((e) => e.id === employeeId);
}

function tenantDirectory() {
  return [...tenants.values()].map((tenant) => ({ ...tenant }));
}

function employeesFor(tenantId, keyword, cursor) {
  const page1 = employeesByTenant.get(tenantId) ?? [];
  const page2 = employeesPage2ByTenant.get(tenantId) ?? [];
  if (keyword) {
    const all = [...page1, ...page2].filter((e) => e.name.includes(keyword));
    return { items: all, nextCursor: null };
  }
  if (tenantId === T1) {
    if (cursor === 'emp-page-2') return { items: page2, nextCursor: null };
    if (cursor === undefined) return { items: page1, nextCursor: 'emp-page-2' };
    return { items: [], nextCursor: null };
  }
  return { items: page1, nextCursor: null };
}

function makeStatusRow(employee, overrides = {}) {
  return {
    id: employee.id,
    tenantId: employee.tenantId,
    name: employee.name,
    phoneMasked: employee.phoneMasked,
    status: employee.status,
    isOwner: employee.isOwner === undefined ? false : employee.isOwner,
    version: employee.version,
    passwordState: 'not_set',
    passwordExpiresAt: null,
    hasSuccessfulLogin: false,
    lastSuccessfulLoginAt: null,
    lastSeenAt: null,
    ...overrides,
  };
}

function statusRows(tenantId) {
  if (tenantId === T1) {
    const overrideRows = [...issuedStatusOverrides.values()].filter((r) => r.tenantId === T1);
    const page1 = [
      {
        id: EMP_OTHER,
        tenantId: T1,
        name: '综合员工甲',
        phoneMasked: '138****1001',
        status: '在职',
        isOwner: false,
        version: 7,
        passwordState: 'not_set',
        passwordExpiresAt: null,
        hasSuccessfulLogin: false,
        lastSuccessfulLoginAt: null,
        lastSeenAt: null,
      },
      {
        id: EMP_A,
        tenantId: T1,
        name: '综合员工甲',
        phoneMasked: '138****1001',
        status: '在职',
        isOwner: false,
        version: 6,
        passwordState: 'changed',
        passwordExpiresAt: null,
        hasSuccessfulLogin: true,
        lastSuccessfulLoginAt: '2026-12-20T01:00:00.000Z',
        lastSeenAt: '2026-12-20T02:00:00.000Z',
      },
      {
        id: EMP_OWNER,
        tenantId: T1,
        name: '综合主账号乙',
        phoneMasked: '138****1002',
        status: '在职',
        isOwner: true,
        version: 2,
        passwordState: 'changed',
        passwordExpiresAt: null,
        hasSuccessfulLogin: false,
        lastSuccessfulLoginAt: null,
        lastSeenAt: null,
      },
      {
        id: EMP_DISABLED,
        tenantId: T1,
        name: '综合停用员工丙',
        phoneMasked: '138****1003',
        status: '停用',
        isOwner: false,
        version: 3,
        passwordState: 'temporary_expired',
        passwordExpiresAt: '2026-12-28T16:00:00.000Z',
        hasSuccessfulLogin: true,
        lastSuccessfulLoginAt: '2026-12-27T01:02:03.000Z',
        lastSeenAt: null,
      },
      {
        id: EMP_MISSING_OWNER,
        tenantId: T1,
        name: '综合缺字段员工丁',
        phoneMasked: '138****1004',
        status: '在职',
        isOwner: false,
        version: 4,
        passwordState: 'not_set',
        passwordExpiresAt: null,
        hasSuccessfulLogin: false,
        lastSuccessfulLoginAt: null,
        lastSeenAt: null,
      },
      ...overrideRows,
    ];
    const empA = findEmployee(T1, EMP_A);
    const empF = findEmployee(T1, EMP_F);
    const eaOverride = issuedStatusOverrides.get(`${T1}:${EMP_A}`);
    const page2 = [
      eaOverride ?? {
        id: EMP_A,
        tenantId: T1,
        name: empA.name,
        phoneMasked: empA.phoneMasked,
        status: empA.status,
        isOwner: false,
        version: empA.version,
        passwordState: 'temporary_pending_change',
        passwordExpiresAt: '2026-12-30T16:00:00.000Z',
        hasSuccessfulLogin: true,
        lastSuccessfulLoginAt: '2026-12-29T01:02:03.000Z',
        lastSeenAt: '2026-12-29T02:03:04.000Z',
      },
      makeStatusRow(empF),
    ];
    return { page1, page2 };
  }
  if (tenantId === T2) {
    const emp = findEmployee(T2, EMP_T2);
    const overrideRows = [...issuedStatusOverrides.values()].filter((r) => r.tenantId === T2);
    return {
      page1: [
        makeStatusRow(emp, {
          passwordState: 'changed',
          hasSuccessfulLogin: true,
          lastSuccessfulLoginAt: '2026-12-29T03:04:05.000Z',
          lastSeenAt: '2026-12-29T04:05:06.000Z',
        }),
        ...overrideRows,
      ],
      page2: [],
    };
  }
  const emp = findEmployee(TDIS, EMP_TDIS);
  const overrideRows = [...issuedStatusOverrides.values()].filter((r) => r.tenantId === TDIS);
  return { page1: [makeStatusRow(emp), ...overrideRows], page2: [] };
}

function statusesFor(tenantId, keyword, cursor) {
  const { page1, page2 } = statusRows(tenantId);
  if (keyword) {
    const all = [...page1, ...page2].filter((r) => r.name.includes(keyword));
    return { items: all, nextCursor: null };
  }
  if (tenantId === T1) {
    if (cursor === 'status-page-2') return { items: page2, nextCursor: null };
    if (cursor === undefined) return { items: page1, nextCursor: 'status-page-2' };
    return { items: [], nextCursor: null };
  }
  return { items: page1, nextCursor: null };
}

function recordsFor(employeeId) {
  if (employeeId === EMP_A) {
    return {
      items: [
        { issuedAt: '2026-12-29T01:02:03.000Z', status: 'active' },
        { issuedAt: '2026-12-28T16:30:00.000Z', status: 'revoked' },
        { issuedAt: '2026-12-27T23:15:00.000Z', status: 'expired' },
      ],
    };
  }
  return { items: [] };
}

function applyIssuedEmployee(tenantId, employeeId, newVersion, expiresAt) {
  const employee = findEmployee(tenantId, employeeId);
  if (!employee) return;
  employee.version = newVersion;
  const historical =
    tenantId === T1 && employeeId === EMP_A
      ? {
          hasSuccessfulLogin: true,
          lastSuccessfulLoginAt: '2026-12-29T01:02:03.000Z',
          lastSeenAt: '2026-12-29T02:03:04.000Z',
        }
      : { hasSuccessfulLogin: false, lastSuccessfulLoginAt: null, lastSeenAt: null };
  issuedStatusOverrides.set(`${tenantId}:${employeeId}`, {
    id: employee.id,
    tenantId: employee.tenantId,
    name: employee.name,
    phoneMasked: employee.phoneMasked,
    status: employee.status,
    isOwner: employee.isOwner === undefined ? false : employee.isOwner,
    version: newVersion,
    passwordState: 'temporary_pending_change',
    passwordExpiresAt: expiresAt,
    ...historical,
  });
}

async function waitFor(predicate, label, timeout = 6000) {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.fail(`等待超时: ${label}`);
}

const json = (route, status, body, headers = {}) =>
  route.fulfill({
    status,
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });

function parseRequestBody(request) {
  const raw = request.postData();
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function recordRequest(request, url) {
  const entry = {
    method: request.method(),
    path: url.pathname,
    search: url.search,
    queryKeys: [...url.searchParams.keys()],
    query: Object.fromEntries(url.searchParams.entries()),
    body: parseRequestBody(request),
    ifMatch: request.headers()['if-match'] ?? null,
    idempotencyKey: request.headers()['idempotency-key'] ?? null,
    totp: request.headers()['x-developer-totp'] ?? null,
    interaction: request.headers()['x-developer-interaction'] ?? null,
  };
  requests.push(entry);
  return entry;
}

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
await context.addInitScript(() => {
  window.__copyCalls = 0;
  window.addEventListener('copy', () => {
    window.__copyCalls += 1;
  });
  try {
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        writeText: () => {
          window.__copyCalls += 1;
          return Promise.resolve();
        },
        readText: () => Promise.resolve(''),
      },
    });
  } catch {
    // 忽略：只用于断言应用不会自动写剪贴板。
  }
});

await context.route('**/api/**', async (route) => {
  const request = route.request();
  const url = new URL(request.url());
  const method = request.method();
  const path = url.pathname;
  const entry = recordRequest(request, url);

  if (
    (method === 'GET' || path.startsWith('/api/v1/developer/auth/')) &&
    request.headers()['x-developer-totp'] !== undefined
  ) {
    bad.push(`读取/认证请求不得携带动态码头: ${method} ${path}`);
  }
  if (
    path.startsWith('/api/v1/developer/auth/') &&
    request.headers()['x-developer-interaction'] !== undefined
  ) {
    bad.push(`认证请求不得携带保活头: ${method} ${path}`);
  }
  if (path.startsWith('/api/v1/auth/')) {
    bad.push(`员工登录端点被调用: ${path}`);
    return json(route, 403, { code: 'FORBIDDEN', message: 'employee auth forbidden' });
  }

  const statusMatch = path.match(/^\/api\/v1\/developer\/customers\/([^/]+)\/employee-login-statuses$/);
  const employeesMatch = path.match(/^\/api\/v1\/developer\/customers\/([^/]+)\/employees$/);
  const recordsMatch = path.match(
    /^\/api\/v1\/developer\/customers\/([^/]+)\/employees\/([^/]+)\/login-records$/,
  );
  const issueMatch = path.match(
    /^\/api\/v1\/developer\/customers\/([^/]+)\/employees\/([^/]+)\/temporary-password$/,
  );

  if (path === '/api/v1/developer/auth/me' && method === 'GET') {
    if (loggedOut) return json(route, 401, { code: 'UNAUTHENTICATED', message: 'no session' });
    return json(route, 200, currentIdentity);
  }
  if (path === '/api/v1/developer/auth/login-options' && method === 'GET') {
    return json(route, 200, { passwordLoginEnabled: false });
  }
  if (path === '/api/v1/developer/auth/logout' && method === 'POST') {
    if (logoutGate) {
      const gate = logoutGate;
      logoutGate = null;
      await gate.promise;
    }
    loggedOut = true;
    return json(route, 200, { ok: true });
  }

  if (path === '/api/v1/developer/customers' && method === 'GET') {
    return json(route, 200, { items: tenantDirectory(), nextCursor: null });
  }

  if (path === '/api/v1/developer/customers' && method === 'POST') {
    if (!(await guardStepUp(route, request, path, method))) return;
    assert.deepEqual(
      Object.keys(entry.body ?? {}).sort(),
      ['companyName', 'name', 'ownerName', 'phone'],
      '新开客户 body 只能包含契约四字段',
    );
    assert.equal(entry.search, '');
    assert.equal(entry.ifMatch, null);
    const body = entry.body;
    const created = {
      tenantId: TNEW,
      name: body.name,
      status: '启用',
      version: 1,
      company: {
        id: 'c9999999-9999-4999-8999-999999999991',
        name: body.companyName,
        code: '0001',
      },
      position: { id: 'p9999999-9999-4999-8999-999999999991', name: '普通员工' },
      owner: {
        id: 'o9999999-9999-4999-8999-999999999991',
        employeeNo: '000001',
        name: body.ownerName,
        phoneMasked: `189****${String(body.phone).slice(-4)}`,
        status: '在职',
        version: 1,
      },
    };
    tenants.set(TNEW, {
      tenantId: TNEW,
      name: body.name,
      status: '启用',
      version: 1,
      owners: [
        {
          id: created.owner.id,
          name: body.ownerName,
          phoneMasked: created.owner.phoneMasked,
          status: '在职',
        },
      ],
    });
    employeesByTenant.set(TNEW, []);
    employeesPage2ByTenant.set(TNEW, []);
    return json(route, 201, created);
  }

  const employeeOptionsMatch = path.match(
    /^\/api\/v1\/developer\/customers\/([^/]+)\/employee-options$/,
  );
  if (employeeOptionsMatch && method === 'GET') {
    return json(route, 200, {
      companies: [
        { id: 'c1c1c1c1-1111-4111-8111-111111111111', name: '合成公司甲' },
        { id: 'c2c2c2c2-1212-4212-8212-121212121212', name: '合成公司乙' },
      ],
      positions: [{ id: 'p1p1p1p1-1111-4111-8111-111111111111', name: '综合岗位' }],
    });
  }

  const customerNameMatch = path.match(/^\/api\/v1\/developer\/customers\/([^/]+)\/name$/);
  if (customerNameMatch && method === 'PATCH') {
    if (!(await guardStepUp(route, request, path, method))) return;
    const tenant = tenantItem(customerNameMatch[1]);
    assert.equal(entry.ifMatch, `"${tenant.version}"`, '客户改名强 If-Match 必须是当前版本');
    assert.deepEqual(Object.keys(entry.body ?? {}), ['name'], '客户改名 body 只能有 name');
    assert.equal(entry.search, '');
    tenant.name = entry.body.name;
    tenant.version += 1;
    tenant.owners = tenant.owners.map((owner) => ({ ...owner, name: entry.body.name }));
    return json(route, 200, {
      tenantId: tenant.tenantId,
      name: tenant.name,
      version: tenant.version,
    });
  }

  const customerStatusMatch = path.match(/^\/api\/v1\/developer\/customers\/([^/]+)\/status$/);
  if (customerStatusMatch && method === 'PATCH') {
    if (!(await guardStepUp(route, request, path, method))) return;
    const tenant = tenantItem(customerStatusMatch[1]);
    assert.equal(entry.ifMatch, `"${tenant.version}"`, '整户状态强 If-Match 必须是当前版本');
    assert.deepEqual(Object.keys(entry.body ?? {}), ['status'], '整户状态 body 只能有 status');
    assert.ok(['启用', '停用'].includes(entry.body.status));
    assert.equal(entry.search, '');
    tenant.status = entry.body.status;
    tenant.version += 1;
    return json(route, 200, {
      tenantId: tenant.tenantId,
      name: tenant.name,
      status: tenant.status,
      version: tenant.version,
    });
  }

  const employeeNameMatch = path.match(
    /^\/api\/v1\/developer\/customers\/([^/]+)\/employees\/([^/]+)\/name$/,
  );
  if (employeeNameMatch && method === 'PATCH') {
    if (!(await guardStepUp(route, request, path, method))) return;
    const employee = findEmployee(employeeNameMatch[1], employeeNameMatch[2]);
    assert.ok(employee, '员工不存在');
    assert.equal(entry.ifMatch, `"${employee.version}"`, '员工改名强 If-Match 必须是当前版本');
    assert.deepEqual(Object.keys(entry.body ?? {}), ['name'], '员工改名 body 只能有 name');
    assert.equal(entry.search, '');
    employee.name = entry.body.name;
    employee.version += 1;
    return json(route, 200, { ...employee });
  }

  const employeeStatusMatch = path.match(
    /^\/api\/v1\/developer\/customers\/([^/]+)\/employees\/([^/]+)\/status$/,
  );
  if (employeeStatusMatch && method === 'PATCH') {
    if (!(await guardStepUp(route, request, path, method))) return;
    const employee = findEmployee(employeeStatusMatch[1], employeeStatusMatch[2]);
    assert.ok(employee, '员工不存在');
    assert.equal(entry.ifMatch, `"${employee.version}"`, '员工启停强 If-Match 必须是当前版本');
    assert.deepEqual(Object.keys(entry.body ?? {}), ['status'], '员工启停 body 只能有 status');
    assert.ok(['在职', '停用'].includes(entry.body.status));
    assert.equal(entry.search, '');
    employee.status = entry.body.status;
    employee.version += 1;
    return json(route, 200, { ...employee });
  }

  if (employeesMatch && method === 'GET') {
    const tenantId = employeesMatch[1];
    const keyword = url.searchParams.get('keyword') ?? '';
    if (keywordHold && keyword === keywordHold.keyword) {
      await keywordHold.gate.promise;
    }
    return json(route, 200, employeesFor(tenantId, keyword, url.searchParams.get('cursor') ?? undefined));
  }

  if (employeesMatch && method === 'POST') {
    const tenantId = employeesMatch[1];
    if (!(await guardStepUp(route, request, path, method))) return;
    assert.ok(tenants.has(tenantId), '新建员工客户不存在');
    assert.deepEqual(
      Object.keys(entry.body ?? {}).sort(),
      ['companyIds', 'name', 'phone', 'positionIds'],
      '新建员工 body 只能包含契约四字段',
    );
    assert.equal(entry.search, '');
    assert.equal(entry.ifMatch, null);
    const body = entry.body;
    const created = {
      id: EMP_CREATED,
      tenantId,
      name: body.name,
      phoneMasked: `138****${String(body.phone).slice(-4)}`,
      status: '在职',
      isOwner: false,
      version: 1,
    };
    const list = employeesByTenant.get(tenantId) ?? [];
    if (!list.some((employee) => employee.id === EMP_CREATED)) list.push(created);
    employeesByTenant.set(tenantId, list);
    return json(route, 201, created);
  }

  const summaryMatch = path.match(
    /^\/api\/v1\/developer\/customers\/([^/]+)\/status-summary$/,
  );
  if (summaryMatch && method === 'GET') {
    const tenantId = summaryMatch[1];
    const all = [
      ...(employeesByTenant.get(tenantId) ?? []),
      ...(employeesPage2ByTenant.get(tenantId) ?? []),
    ];
    const disabledEmployees = all.filter((e) => e.status === '停用').length;
    const tenant = tenantItem(tenantId);
    return json(route, 200, {
      tenantId,
      version: tenant.version,
      totalEmployees: all.length,
      activeEmployees: all.length - disabledEmployees,
      disabledEmployees,
    });
  }

  if (statusMatch && method === 'GET') {
    const tenantId = statusMatch[1];
    const keyword = url.searchParams.get('keyword') ?? '';
    if (statusesNextGate) {
      const gate = statusesNextGate;
      statusesNextGate = null;
      await gate.promise;
    }
    if (keywordHold && keyword === keywordHold.keyword) {
      await keywordHold.gate.promise;
    }
    if (statusesErrorOnce) {
      const err = statusesErrorOnce;
      statusesErrorOnce = null;
      return json(route, err.status, { code: err.code, message: RAW_ERROR_SENTINEL });
    }
    const limit = url.searchParams.get('limit');
    const cursor = url.searchParams.get('cursor') ?? undefined;
    return json(route, 200, statusesFor(tenantId, keyword, cursor));
  }

  if (recordsMatch && method === 'GET') {
    const employeeId = recordsMatch[2];
    if (recordsErrorOnce) {
      const err = recordsErrorOnce;
      recordsErrorOnce = null;
      return json(route, err.status, { code: err.code, message: RAW_ERROR_SENTINEL });
    }
    return json(route, 200, recordsFor(employeeId));
  }

  if (issueMatch && method === 'POST') {
    const tenantId = issueMatch[1];
    const employeeId = issueMatch[2];
    if (url.search !== '') bad.push('签发 POST 不得携带查询参数');
    if (
      !entry.body ||
      Object.keys(entry.body).length !== 1 ||
      entry.body.confirm !== true
    ) {
      bad.push('签发 POST 请求体必须严格只有 {confirm:true}');
    }
    if (entry.idempotencyKey !== null) bad.push('签发 POST 不得发送 Idempotency-Key');
    if (!(await guardStepUp(route, request, path, method))) return;
    const employee = findEmployee(tenantId, employeeId);
    if (!employee) {
      return json(route, 404, { code: 'NOT_FOUND', message: RAW_ERROR_SENTINEL });
    }
    if (issueHold) {
      const gate = issueHold;
      issueHold = null;
      await gate.promise;
    }
    const mode = issueMode;
    if (mode === 'abort') {
      return route.abort('failed');
    }
    if (mode === 'conflict409') {
      return json(route, 409, { code: 'VERSION_CONFLICT', message: RAW_ERROR_SENTINEL });
    }
    if (mode === 'conflict428') {
      return json(route, 428, { code: 'PRECONDITION_REQUIRED', message: RAW_ERROR_SENTINEL });
    }
    if (mode === 'error422') {
      return json(route, 422, { code: 'VALIDATION_FAILED', message: RAW_ERROR_SENTINEL });
    }
    if (mode === 'error404') {
      return json(route, 404, { code: 'NOT_FOUND', message: RAW_ERROR_SENTINEL });
    }
    if (mode === 'error500') {
      return json(route, 500, { code: 'INTERNAL_ERROR', message: RAW_ERROR_SENTINEL });
    }
    if (mode === 'error401') {
      return json(route, 401, { code: 'UNAUTHENTICATED', message: RAW_ERROR_SENTINEL });
    }
    if (mode === 'error401Invalid') {
      loggedOut = true;
      return json(route, 401, { code: 'UNAUTHENTICATED', message: RAW_ERROR_SENTINEL });
    }
    if (mode === 'rate429') {
      return json(route, 429, {
        code: 'RATE_LIMITED',
        message: RAW_ERROR_SENTINEL,
        details: { retryAfterSeconds: 12 },
      });
    }
    if (mode === 'error403') {
      return json(route, 403, { code: 'FORBIDDEN', message: RAW_ERROR_SENTINEL });
    }
    if (entry.ifMatch !== `"${employee.version}"`) {
      return json(route, 409, { code: 'VERSION_CONFLICT', message: RAW_ERROR_SENTINEL });
    }
    const secret = makeSecret();
    const newVersion = employee.version + 1;
    lastIssueSecret = secret;
    lastIssueMeta = { targetVersion: employee.version, newVersion, expiresAt: EXPIRES_AT };
    if (mode === 'badTarget') {
      return json(route, 200, {
        tenantId,
        employeeId: EMP_OTHER,
        version: newVersion,
        temporaryPassword: secret,
        expiresAt: EXPIRES_AT,
      });
    }
    if (mode === 'badVersion') {
      return json(route, 200, {
        tenantId,
        employeeId,
        version: employee.version,
        temporaryPassword: secret,
        expiresAt: EXPIRES_AT,
      });
    }
    if (mode !== 'ok') {
      bad.push(`未知签发 mock 模式: ${mode}`);
      return json(route, 500, { code: 'INTERNAL_ERROR', message: RAW_ERROR_SENTINEL });
    }
    applyIssuedEmployee(tenantId, employeeId, newVersion, EXPIRES_AT);
    return json(
      route,
      200,
      {
        tenantId,
        employeeId,
        version: newVersion,
        temporaryPassword: secret,
        expiresAt: EXPIRES_AT,
      },
      { etag: `"${newVersion}"` },
    );
  }

  bad.push(`未预期 API: ${method} ${path}${url.search}`);
  return json(route, 500, { code: 'INTERNAL_ERROR', message: 'unexpected' });
});

const page = await context.newPage();
page.setDefaultTimeout(10_000);
const external = [];
const consoleMessages = [];
page.on('request', (r) => {
  if (!r.url().startsWith(base) && !r.url().startsWith('data:') && !r.url().startsWith('blob:')) {
    external.push(r.url());
  }
});
page.on('console', (message) => consoleMessages.push(message.text()));

const row = (name) => page.getByRole('row').filter({ hasText: name });
const statusRequests = (tenantId) =>
  requests.filter(
    (r) =>
      r.method === 'GET' &&
      r.path === `/api/v1/developer/customers/${tenantId}/employee-login-statuses`,
  );
const recordsRequests = (tenantId, employeeId) =>
  requests.filter(
    (r) =>
      r.method === 'GET' &&
      r.path === `/api/v1/developer/customers/${tenantId}/employees/${employeeId}/login-records`,
  );
const issueRequests = () =>
  requests.filter(
    (r) => r.method === 'POST' && r.path.endsWith('/temporary-password'),
  );
const employeeRequests = (tenantId) =>
  requests.filter(
    (r) => r.method === 'GET' && r.path === `/api/v1/developer/customers/${tenantId}/employees`,
  );
const directoryRequests = () =>
  requests.filter((r) => r.method === 'GET' && r.path === '/api/v1/developer/customers');

function assertQuery(req, expected, label) {
  const keys = Object.keys(expected).sort();
  assert.deepEqual([...req.queryKeys].sort(), keys, `${label} 查询参数集合不符`);
  assert.equal(req.queryKeys.length, keys.length, `${label} 不得重复查询参数`);
  for (const [key, value] of Object.entries(expected)) {
    assert.equal(req.query[key] === value, true, `${label} 参数 ${key} 不符`);
  }
}

async function selectTenant(name) {
  await page.locator('.dev-cust__row').filter({ hasText: name }).click();
  await page.getByRole('row').filter({ hasText: name === TENANT_NAME[T1] ? '综合员工甲' : name === TENANT_NAME[T2] ? '乙客户员工' : '停用户员工' }).waitFor();
}

async function gotoDirectory(identity) {
  resetMock(identity);
  await page.goto(`${base}/developer/customers`);
  await page.locator('.dev-cust__row').filter({ hasText: TENANT_NAME[T1] }).waitFor();
  await waitFor(
    () => requests.some((r) => r.method === 'GET' && r.path === '/api/v1/developer/auth/me'),
    '读取开发者身份',
  );
  const meRequest = requests.find(
    (r) => r.method === 'GET' && r.path === '/api/v1/developer/auth/me',
  );
  assert.equal(meRequest.interaction, null, 'me 自动读取绝不带手动保活头');
  for (const request of directoryRequests()) {
    assert.equal(request.interaction, null, '初始目录自动加载不得带手动保活头');
  }
}

async function assertRowHas(name, text) {
  const content = await row(name).innerText();
  assert.equal(content.includes(text), true, `${name} 行应包含期望内容: ${text}`);
}

async function assertRowLacks(name, text) {
  const content = await row(name).innerText();
  assert.equal(content.includes(text), false, `${name} 行不应包含内容: ${text}`);
}

async function bodyText() {
  return page.locator('body').innerText();
}

async function bodyHtml() {
  return page.evaluate(() => document.body.innerHTML);
}

async function assertNoSecretAnywhere(secret, label) {
  const text = await bodyText();
  const html = await bodyHtml();
  assert.equal(text.includes(secret), false, `${label}: 页面文本不得残留临时密码`);
  assert.equal(html.includes(secret), false, `${label}: 页面 DOM 不得残留临时密码`);
}

async function openIssueConfirm() {
  await row('综合员工甲').getByRole('button', { name: '签发临时密码', exact: true }).click();
  await page.getByRole('dialog', { name: '签发临时密码' }).waitFor();
}

async function fillStepUp(dialog, code = nextStepUpCode()) {
  await dialog.getByLabel(STEP_UP_LABEL).fill(code);
  return code;
}

async function assertStepUpCleared(dialog) {
  const input = dialog.getByLabel(STEP_UP_LABEL);
  assert.equal(await input.inputValue(), '', '目标/版本/取消/响应后动态码输入必须清空');
  assert.equal(await input.isDisabled(), false, '清码后应可手动输入下一码');
}

async function assertNoStepUpLeak(label, codes = stepUpCodes) {
  const state = await page.evaluate(() => ({
    href: location.href,
    localStorage: JSON.stringify(localStorage),
    sessionStorage: JSON.stringify(sessionStorage),
    cookie: document.cookie,
    body: document.body.innerText,
    copied: window.__copyCalls ?? 0,
  }));
  for (const marker of new Set(codes)) {
    assert.ok(!state.href.includes(marker), `${label}: URL 不得包含动态码`);
    assert.ok(!state.localStorage.includes(marker), `${label}: localStorage 不得包含动态码`);
    assert.ok(!state.sessionStorage.includes(marker), `${label}: sessionStorage 不得包含动态码`);
    assert.ok(!state.cookie.includes(marker), `${label}: Cookie 不得包含动态码`);
    assert.ok(!state.body.includes(marker), `${label}: 页面文本不得残留动态码`);
    assert.ok(!consoleMessages.some((text) => text.includes(marker)), `${label}: 控制台不得输出动态码`);
  }
  assert.equal(state.copied, 0, `${label}: 不得写入剪贴板`);
}

async function confirmIssueOnce(code) {
  const dialog = page.getByRole('dialog', { name: '签发临时密码' });
  await fillStepUp(dialog, code);
  await dialog.getByRole('button', { name: '确认签发临时密码', exact: true }).click();
}

try {
  // ===== 1. 未选客户零查询；四种权限组合 + 仅签发 scope 无目录读 =====
  await gotoDirectory(FULL_IDENTITY);
  assert.equal(statusRequests(T1).length, 0, '未选客户不得请求员工登录状态');
  assert.equal(recordsRequests(T1, EMP_A).length, 0, '未选客户不得请求登录记录');
  assert.equal(issueRequests().length, 0, '未选客户不得签发');

  await gotoDirectory(NEITHER_IDENTITY);
  await selectTenant(TENANT_NAME[T1]);
  await row('综合员工甲').waitFor();
  assert.equal(await page.getByRole('columnheader', { name: '密码状态' }).count(), 0, '无登录读不得出现密码状态列');
  assert.equal(await page.getByRole('button', { name: '登录记录', exact: true }).count(), 0);
  assert.equal(await page.getByRole('button', { name: '签发临时密码', exact: true }).count(), 0);
  assert.equal(statusRequests(T1).length, 0, '无登录读不得请求登录状态');
  assert.equal(recordsRequests(T1, EMP_A).length, 0, '无登录读不得请求登录记录');
  assert.equal(issueRequests().length, 0, '无签发权不得签发');

  await gotoDirectory(LOGIN_ONLY_IDENTITY);
  await selectTenant(TENANT_NAME[T1]);
  await row('综合员工甲').waitFor();
  await waitFor(() => statusRequests(T1).length >= 1, '仅登录读加载登录状态');
  const loginStatusReq = statusRequests(T1)[0];
  assertQuery(loginStatusReq, { limit: '20' }, '登录状态首屏');
  assert.equal(loginStatusReq.search.includes('version'), false, '登录状态 GET 不得带版本');
  assert.equal(loginStatusReq.query.employeeId === undefined, true, '登录状态 GET 不得按员工请求');
  assert.equal(await page.getByRole('button', { name: '签发临时密码', exact: true }).count(), 0, '仅登录读不得出现签发按钮');
  assert.equal(await page.getByRole('button', { name: '登录记录', exact: true }).count(), 5, '登录读可打开每名员工历史');
  await row('综合主账号乙').getByRole('button', { name: '登录记录', exact: true }).click();
  await page.getByRole('dialog', { name: '员工登录记录' }).waitFor();
  await page.getByText('暂无成功登录记录。').waitFor();
  assert.equal(recordsRequests(T1, EMP_OWNER).length, 1, '历史记录只在按需打开时请求一次');
  assertQuery(recordsRequests(T1, EMP_OWNER)[0], { limit: '20' }, '登录记录 GET');
  await page.getByRole('dialog', { name: '员工登录记录' }).getByRole('button', { name: '关闭', exact: true }).click();
  assert.equal(issueRequests().length, 0);

  await gotoDirectory(ISSUE_ONLY_IDENTITY);
  await selectTenant(TENANT_NAME[T1]);
  await row('综合员工甲').waitFor();
  assert.equal(statusRequests(T1).length, 0, '仅签发不得发登录状态查询');
  assert.equal(recordsRequests(T1, EMP_A).length, 0, '仅签发不得发历史记录查询');
  assert.equal(await page.getByRole('columnheader', { name: '密码状态' }).count(), 0, '仅签发不得显示登录状态列');
  assert.equal(await page.getByRole('button', { name: '登录记录', exact: true }).count(), 0, '仅签发不得显示历史记录入口');
  assert.equal(await row('综合员工甲').getByRole('button', { name: '签发临时密码', exact: true }).count(), 1);
  assert.equal(await row('综合主账号乙').getByRole('button', { name: '签发临时密码', exact: true }).count(), 0, 'owner 无签发按钮');
  await openIssueConfirm();
  assert.equal(issueRequests().length, 0, '打开确认弹窗不得发 POST');
  await page.keyboard.press('Enter');
  await page.waitForTimeout(120);
  assert.equal(issueRequests().length, 0, '回车不得误发 POST');
  if ((await page.getByRole('dialog', { name: '签发临时密码' }).count()) > 0) {
    await page.getByRole('dialog', { name: '签发临时密码' }).getByRole('button', { name: '取消', exact: true }).click();
  }
  assert.equal(await page.getByRole('dialog', { name: '签发临时密码' }).count(), 0);
  assert.equal(issueRequests().length, 0, '取消不得发 POST');
  await openIssueConfirm();
  await page.getByRole('dialog', { name: '签发临时密码' }).getByRole('button', { name: '取消', exact: true }).click();
  assert.equal(await page.getByRole('dialog', { name: '签发临时密码' }).count(), 0);
  assert.equal(issueRequests().length, 0, '显式取消不得发 POST');
  await page.locator('.dev-cust__row').filter({ hasText: TENANT_NAME[TDIS] }).click();
  await row('停用户员工').waitFor();
  assert.equal(await row('停用户员工').getByRole('button', { name: '签发临时密码', exact: true }).count(), 0, '停用租户无签发按钮');
  assert.equal(statusRequests(TDIS).length, 0, '仅签发在停用租户也不得发登录状态查询');

  await gotoDirectory(PASSWORD_ONLY_IDENTITY);
  await selectTenant(TENANT_NAME[T1]);
  await row('综合员工甲').waitFor();
  assert.equal(await page.getByRole('button', { name: '签发临时密码', exact: true }).count(), 0, '缺账号读 scope 不得签发');
  assert.equal(statusRequests(T1).length, 0, '缺登录读不得请求状态');

  // ===== 2. 全权：目标保护、状态分页/严格匹配/上海时间、记录按需、搜索乱序、读取错误重试 =====
  await gotoDirectory(FULL_IDENTITY);
  await selectTenant(TENANT_NAME[T1]);
  await row('综合员工甲').waitFor();
  await waitFor(() => statusRequests(T1).length >= 1, '全权加载首屏状态');
  assert.equal(
    employeeRequests(T1).at(-1).interaction,
    'manual',
    '用户切户加载员工列表必须带手动保活头',
  );
  assert.equal(
    statusRequests(T1).at(-1).interaction,
    'manual',
    '用户切户加载员工登录状态必须带手动保活头',
  );
  assert.equal(
    requests
      .filter((r) => r.method === 'GET' && r.path.endsWith('/status-summary'))
      .at(-1).interaction,
    'manual',
    '用户切户加载整户统计必须带手动保活头',
  );
  await waitFor(
    async () => (await row('综合主账号乙').innerText()).includes('已改密'),
    '首屏状态渲染完成',
  );
  assertQuery(statusRequests(T1)[0], { limit: '20' }, '全权登录状态首屏');
  assert.equal(statusRequests(T1).length, 1, '不得按员工 N+1 查询登录状态');
  assert.equal(await page.getByRole('button', { name: '签发临时密码', exact: true }).count(), 1, '仅在职普通员工且有双权限可签发');
  assert.equal(await row('综合主账号乙').getByRole('button', { name: '签发临时密码', exact: true }).count(), 0, '主账号不得签发');
  assert.equal(await row('综合停用员工丙').getByRole('button', { name: '签发临时密码', exact: true }).count(), 0, '停用员工不得签发');
  assert.equal(await row('综合缺字段员工丁').getByRole('button', { name: '签发临时密码', exact: true }).count(), 0, '缺 isOwner 不得签发');
  assert.equal(await row('综合非布尔员工戊').getByRole('button', { name: '签发临时密码', exact: true }).count(), 0, '非布尔 isOwner 不得签发');

  assert.equal((await bodyText()).includes('最近实际访问不是实时在线'), true, '页面须说明最近实际访问不等于在线');
  // 首屏状态分页不含 EA 版本 7 行：同名不同 id 与旧版本不得合并，显示未知而不是未登录/未设置。
  await assertRowHas('综合员工甲', '未知');
  await assertRowLacks('综合员工甲', '未设置');
  await assertRowLacks('综合员工甲', '临时待改');
  await assertRowHas('综合主账号乙', '已改密');
  await assertRowHas('综合主账号乙', '—');
  await assertRowHas('综合主账号乙', '无成功登录');
  await assertRowHas('综合主账号乙', '无成功登录记录');
  await assertRowHas('综合主账号乙', '无访问记录');
  await assertRowHas('综合停用员工丙', '临时已过期');
  await assertRowHas('综合停用员工丙', '2026-12-29 00:00:00');
  await assertRowHas('综合停用员工丙', '有成功登录');
  await assertRowHas('综合停用员工丙', '2026-12-27 09:02:03');
  await assertRowHas('综合停用员工丙', '无访问记录');
  await assertRowHas('综合缺字段员工丁', '未知');
  await assertRowLacks('综合缺字段员工丁', '未设置');

  // 员工列主账号乙的空历史按需打开；关闭后不保留弹窗。
  await row('综合主账号乙').getByRole('button', { name: '登录记录', exact: true }).click();
  await page.getByText('暂无成功登录记录。').waitFor();
  assert.equal(recordsRequests(T1, EMP_OWNER).length, 1, '按需打开历史才发请求');
  assertQuery(recordsRequests(T1, EMP_OWNER)[0], { limit: '20' }, '历史记录查询');
  await page.getByRole('dialog', { name: '员工登录记录' }).getByRole('button', { name: '关闭', exact: true }).click();

  // 加载更多：员工与登录状态都翻页，状态页码响应后补全 EA 临时待改与上海时间，EF 为未设置。
  await page.getByRole('button', { name: '加载更多', exact: true }).click();
  await row('综合分页员工己').waitFor();
  await waitFor(() => statusRequests(T1).some((r) => r.query.cursor === 'status-page-2'), '状态第二页请求');
  const statusPage2 = statusRequests(T1).find((r) => r.query.cursor === 'status-page-2');
  assertQuery(statusPage2, { limit: '20', cursor: 'status-page-2' }, '登录状态第二页');
  const empPage2 = employeeRequests(T1).find((r) => r.query.cursor === 'emp-page-2');
  assert.ok(statusPage2 && empPage2, '加载更多同时请求员工与登录状态下一页');
  assert.equal(statusPage2.interaction, 'manual', '加载更多登录状态必须带手动保活头');
  assert.equal(empPage2.interaction, 'manual', '加载更多员工必须带手动保活头');
  assertQuery(empPage2, { limit: '20', cursor: 'emp-page-2' }, '员工第二页');
  await waitFor(
    async () => (await row('综合员工甲').innerText()).includes('临时待改'),
    'EA 状态版本匹配后展示临时待改',
  );
  await assertRowHas('综合员工甲', '2026-12-31 00:00:00');
  await assertRowHas('综合员工甲', '有成功登录');
  await assertRowHas('综合员工甲', '2026-12-29 09:02:03');
  await assertRowHas('综合员工甲', '2026-12-29 10:03:04');
  await assertRowHas('综合分页员工己', '未设置');
  await assertRowHas('综合分页员工己', '—');
  await assertRowHas('综合分页员工己', '无成功登录');
  await assertRowHas('综合分页员工己', '无成功登录记录');
  await assertRowHas('综合分页员工己', '无访问记录');

  // 搜索乱序：旧 keyword 请求与状态响应迟到，不得覆盖新 keyword 结果。
  const oldKeyword = '综合主账号乙';
  const newKeyword = '综合员工甲';
  const oldGate = deferred();
  keywordHold = { keyword: oldKeyword, gate: oldGate };
  const searchInput = page.getByPlaceholder('搜索该客户员工');
  await searchInput.fill(oldKeyword);
  await waitFor(
    () =>
      requests.some(
        (r) =>
          r.method === 'GET' &&
          r.path === `/api/v1/developer/customers/${T1}/employees` &&
          r.query.keyword === oldKeyword,
      ) &&
      statusRequests(T1).some((r) => r.query.keyword === oldKeyword),
    '旧 keyword 请求已发出并挂起',
  );
  await searchInput.fill(newKeyword);
  await waitFor(
    () =>
      statusRequests(T1).some((r) => r.query.keyword === newKeyword) &&
      requests.some(
        (r) =>
          r.method === 'GET' &&
          r.path === `/api/v1/developer/customers/${T1}/employees` &&
          r.query.keyword === newKeyword,
      ),
    '新 keyword 请求完成',
  );
  await waitFor(async () => (await row('综合员工甲').innerText()).includes('临时待改'), '新 keyword 展示 EA');
  const keywordStatusReq = statusRequests(T1).find((r) => r.query.keyword === newKeyword);
  assertQuery(keywordStatusReq, { limit: '20', keyword: newKeyword }, '状态搜索');
  assert.equal(keywordStatusReq.search.includes('version'), false, '搜索 GET 不得带版本');
  assert.equal(keywordStatusReq.interaction, 'manual', '员工搜索筛选必须带手动保活头');
  const keywordEmployeeReq = employeeRequests(T1).find((r) => r.query.keyword === newKeyword);
  assert.equal(keywordEmployeeReq.interaction, 'manual', '员工搜索必须带手动保活头');
  oldGate.resolve();
  keywordHold = null;
  await page.waitForTimeout(150);
  assert.equal(await row('综合员工甲').innerText().then((t) => t.includes('临时待改')), true, '迟到旧搜索不得覆盖新状态');
  assert.equal(await row('综合主账号乙').count(), 0, '迟到旧搜索不得把旧员工行串入当前视图');

  // 当前搜索为 EA：打开历史，先 500 安全错误，手动重试成功；三个记录状态都显示。
  recordsErrorOnce = { status: 500, code: 'INTERNAL_ERROR' };
  await row('综合员工甲').getByRole('button', { name: '登录记录', exact: true }).click();
  await page.getByRole('dialog', { name: '员工登录记录' }).waitFor();
  await page.getByText('员工登录记录加载失败').waitFor();
  assert.equal((await bodyText()).includes(RAW_ERROR_SENTINEL), false, '读取错误不得透传原始异常');
  const recordsCountBeforeRetry = recordsRequests(T1, EMP_A).length;
  assert.equal(recordsCountBeforeRetry, 1, '打开历史只发一次请求且不自动重试');
  assert.equal(
    recordsRequests(T1, EMP_A)[0].interaction,
    'manual',
    '手动打开员工登录记录必须带手动保活头',
  );
  await page.waitForTimeout(150);
  assert.equal(recordsRequests(T1, EMP_A).length, 1, '读取失败不得自动重试');
  assertQuery(recordsRequests(T1, EMP_A)[0], { limit: '20' }, '登录记录查询只有 limit');
  await page.getByRole('button', { name: '重试读取记录', exact: true }).click();
  await page.getByRole('list', { name: '员工成功登录记录' }).waitFor();
  assert.equal(recordsRequests(T1, EMP_A).length, 2, '手动重试才发第二次读取');
  assert.equal(
    recordsRequests(T1, EMP_A)[1].interaction,
    'manual',
    '手动重试登录记录必须带手动保活头',
  );
  const recordsDialog = page.getByRole('dialog', { name: '员工登录记录' });
  const recordsText = await recordsDialog.innerText();
  for (const text of ['2026-12-29 09:02:03', '2026-12-29 00:30:00', '2026-12-28 07:15:00', '有效', '已撤销', '已过期']) {
    assert.equal(recordsText.includes(text), true, `登录历史应显示时间/状态: ${text}`);
  }
  assert.equal((await recordsDialog.locator('li').count()), 3, '撤销与过期仍计入历史记录');
  await recordsDialog.getByRole('button', { name: '关闭', exact: true }).click();

  // 搜索空态：不残留旧员工行。
  await searchInput.fill('不存在的员工');
  await page.getByText('该客户还没有员工').waitFor();
  assert.equal(await row('综合员工甲').count(), 0, '搜索空态不得残留旧员工行');
  await searchInput.fill('');

  // 登录状态读取失败重试；以及 403 清屏不重试。
  await gotoDirectory(FULL_IDENTITY);
  statusesErrorOnce = { status: 500, code: 'INTERNAL_ERROR' };
  await selectTenant(TENANT_NAME[T1]);
  await row('综合员工甲').waitFor();
  await page.getByText('员工登录状态加载失败').waitFor();
  assert.equal((await bodyText()).includes(RAW_ERROR_SENTINEL), false, '状态读取失败不得透传原始异常');
  assert.equal(statusRequests(T1).length, 1, '状态读取失败不自动重试');
  await page.waitForTimeout(150);
  assert.equal(statusRequests(T1).length, 1, '状态读取失败等待后仍不自动重试');
  await page.getByRole('button', { name: '重试登录状态', exact: true }).click();
  await waitFor(() => statusRequests(T1).length === 2, '手动重试登录状态');
  assert.equal(
    statusRequests(T1)[0].interaction,
    'manual',
    '切户首次加载登录状态必须带手动保活头',
  );
  assert.equal(
    statusRequests(T1)[1].interaction,
    'manual',
    '手动重试登录状态必须带手动保活头',
  );
  await waitFor(
    async () => (await row('综合主账号乙').innerText()).includes('已改密'),
    '重试后状态渲染完成',
  );
  await assertRowHas('综合主账号乙', '已改密');
  assert.equal(await page.getByText('员工登录状态加载失败').count(), 0, '重试成功后错误提示消失');

  await gotoDirectory(FULL_IDENTITY);
  statusesErrorOnce = { status: 403, code: 'FORBIDDEN' };
  await page.locator('.dev-cust__row').filter({ hasText: TENANT_NAME[T1] }).click();
  await page.getByText('未获查看权限').waitFor();
  assert.equal((await bodyText()).includes('综合员工甲'), false, '403 清屏不得残留员工姓名');
  assert.equal((await bodyText()).includes('138****1001'), false, '403 清屏不得残留掩码手机号');
  assert.equal(statusRequests(T1).length, 1, '403 不得自动重试');
  await page.waitForTimeout(150);
  assert.equal(statusRequests(T1).length, 1, '403 等待后仍不得自动重试');
  assert.equal((await bodyText()).includes(RAW_ERROR_SENTINEL), false);

  await gotoDirectory(FULL_IDENTITY);
  await selectTenant(TENANT_NAME[T1]);
  await row('综合员工甲').waitFor();
  recordsErrorOnce = { status: 403, code: 'FORBIDDEN' };
  await row('综合员工甲').getByRole('button', { name: '登录记录', exact: true }).click();
  await page.getByText('未获查看权限').waitFor();
  assert.equal(await page.getByRole('dialog', { name: '员工登录记录' }).count(), 0, '记录 403 必须关闭弹窗');
  assert.equal((await bodyText()).includes('综合员工甲'), false, '记录 403 清屏不得残留姓名');
  assert.equal((await bodyText()).includes('138****1001'), false, '记录 403 清屏不得残留手机号');
  assert.equal(recordsRequests(T1, EMP_A).length, 1, '记录 403 不得自动重试');

  // ===== 3. 签发成功：显式确认、防双击、请求精确、严格核对、交付一次性、刷新不误关、关闭销毁、新版防重 =====
  await gotoDirectory(FULL_IDENTITY);
  await selectTenant(TENANT_NAME[T1]);
  await row('综合员工甲').waitFor();
  await waitFor(() => statusRequests(T1).length >= 1, '签发前状态加载');
  await row('综合员工甲').getByRole('button', { name: '签发临时密码', exact: true }).click();
  const confirmDialog = page.getByRole('dialog', { name: '签发临时密码' });
  await confirmDialog.waitFor();
  const confirmText = await confirmDialog.innerText();
  for (const text of [
    '合成客户甲',
    '综合员工甲',
    '138****1001',
    'v7',
    '旧密码',
    '旧业务会话',
    '24 小时',
    '首次登录',
    '强制修改密码',
    '本次交付弹窗展示一次',
    '身份验证器 6 位动态码',
    '签发员工临时密码',
  ]) {
    assert.equal(confirmText.includes(text), true, `确认弹窗应说明: ${text}`);
  }
  assert.equal(await confirmDialog.locator('input').count(), 1, '确认弹窗只允许通用动态码输入框');
  assert.equal(await confirmDialog.locator('input[name="step-up-code"]').count(), 1);
  assert.equal(await confirmDialog.locator('textarea, select').count(), 0);
  assert.equal(
    await confirmDialog.getByRole('button', { name: '确认签发临时密码', exact: true }).isDisabled(),
    true,
    '未输入动态码前不得签发',
  );
  assert.equal(issueRequests().length, 0, '打开确认弹窗零 POST');
  await page.keyboard.press('Enter');
  await page.waitForTimeout(120);
  assert.equal(issueRequests().length, 0, '打开后回车不得误发');
  if ((await page.getByRole('dialog', { name: '签发临时密码' }).count()) > 0) {
    await page.getByRole('dialog', { name: '签发临时密码' }).getByRole('button', { name: '取消', exact: true }).click();
  }
  assert.equal(await page.getByRole('dialog', { name: '签发临时密码' }).count(), 0);
  assert.equal(issueRequests().length, 0, '取消零 POST');

  await openIssueConfirm();
  const issueCode = await fillStepUp(page.getByRole('dialog', { name: '签发临时密码' }));
  const postGate = deferred();
  issueHold = postGate;
  const refreshGate = deferred();
  statusesNextGate = refreshGate;
  const statusBeforeIssueRefresh = statusRequests(T1).length;
  const confirmButton = page
    .getByRole('dialog', { name: '签发临时密码' })
    .getByRole('button', { name: '确认签发临时密码', exact: true });
  await confirmButton.evaluate((button) => {
    button.click();
    button.click();
  });
  await waitFor(() => issueRequests().length === 1, '双击只发一次 POST');
  await page.getByRole('button', { name: '签发中…', exact: true }).waitFor();
  assert.equal(
    await page.getByRole('button', { name: '签发中…', exact: true }).isDisabled(),
    true,
    '在途时确认按钮锁定',
  );
  assert.equal(
    await page
      .getByRole('dialog', { name: '签发临时密码' })
      .getByRole('button', { name: '取消', exact: true })
      .isDisabled(),
    true,
    '在途时取消按钮锁定',
  );
  assert.equal(issueRequests().length, 1, '双击与在途锁定只允许一个请求');
  postGate.resolve();
  await page.getByRole('dialog', { name: '临时密码已签发' }).waitFor();
  const deliveryDialog = page.getByRole('dialog', { name: '临时密码已签发' });
  const issuedReq = issueRequests()[0];
  assert.equal(
    issuedReq.path,
    `/api/v1/developer/customers/${T1}/employees/${EMP_A}/temporary-password`,
    '签发 URL 必须是单一目标员工路径',
  );
  assert.equal(issuedReq.search, '', '签发 POST 不得带查询参数');
  assert.deepEqual(issuedReq.body, { confirm: true }, '签发请求体严格只有 confirm:true');
  assert.equal(issuedReq.ifMatch, '"7"', '签发强 If-Match 必须是目标员工当前版本');
  assert.equal(issuedReq.totp, issueCode, '动态码只经本次请求头传递且保留前导零');
  assert.equal(issuedReq.interaction, 'manual', '敏感写必须带手动交互标记');
  assert.equal(issuedReq.idempotencyKey, null, '签发不得发送 Idempotency-Key');
  assert.ok(!JSON.stringify(issuedReq.body).includes(issueCode), '动态码不得进入请求体');
  assert.ok(!issuedReq.search.includes(issueCode), '动态码不得进入 URL');
  assert.equal(issueRequests().length, 1, '只发一次 POST');
  const secretElement = page.getByTestId('employee-temporary-password');
  assert.equal(await secretElement.count(), 1, '交付弹窗展示一次性临时密码');
  assert.equal(await secretElement.evaluate((el) => el.tagName.toLowerCase()), 'code', '临时密码不得渲染为输入框');
  const shownSecret = await secretElement.innerText();
  assert.equal(shownSecret === lastIssueSecret, true, '交付明文必须与本次动态合成响应一致');
  assert.equal(await deliveryDialog.locator('input, textarea, select').count(), 0, '交付组件不得包含输入控件');
  const deliveryText = await deliveryDialog.innerText();
  for (const text of [
    '综合员工甲',
    '138****1001',
    '仅本次展示一次',
    EXPIRES_AT_SHANGHAI,
    'v8',
    '首次登录必须修改密码',
  ]) {
    assert.equal(deliveryText.includes(text), true, `交付弹窗应包含: ${text}`);
  }
  assert.equal(await page.evaluate(() => window.__copyCalls), 0, '不得自动复制到剪贴板');
  await waitFor(() => statusRequests(T1).length > statusBeforeIssueRefresh, '签发成功后刷新登录状态');
  for (const refreshReq of statusRequests(T1).slice(statusBeforeIssueRefresh)) {
    assert.equal(refreshReq.interaction, null, '签发成功后自动刷新登录状态不得带保活头');
  }
  assert.equal(await page.getByRole('dialog', { name: '临时密码已签发' }).count(), 1, '延迟状态刷新不得关闭交付弹窗');
  assert.equal((await secretElement.innerText()) === lastIssueSecret, true, '刷新期间交付明文仍在本次内存展示');
  await waitFor(() => directoryRequests().length >= 2, '签发成功后刷新目录');
  await waitFor(() => employeeRequests(T1).length >= 2, '签发成功后刷新员工列表');
  assert.equal(
    employeeRequests(T1).at(-1).interaction,
    null,
    '签发成功后自动刷新员工列表不得带保活头',
  );
  const secretAtDelivery = lastIssueSecret;
  await deliveryDialog.getByRole('button', { name: '已收妥，关闭', exact: true }).click();
  assert.equal(await page.getByRole('dialog', { name: '临时密码已签发' }).count(), 0);
  await assertNoSecretAnywhere(secretAtDelivery, '关闭交付弹窗后');
  // 延迟状态刷新尚未返回：此时重新打开确认弹窗，必须已用新版本 v8，旧版本 v7 不得再提交。
  await openIssueConfirm();
  const confirmAfterIssue = await page.getByRole('dialog', { name: '签发临时密码' }).innerText();
  assert.equal(confirmAfterIssue.includes('v8'), true, '关闭后再次确认必须使用新版本 v8');
  assert.equal(confirmAfterIssue.includes('v7'), false, '关闭后不得再使用旧版本 v7');
  await assertStepUpCleared(page.getByRole('dialog', { name: '签发临时密码' }));
  assert.equal(issueRequests().length, 1, '仅打开确认不得再发 POST');
  await page.getByRole('dialog', { name: '签发临时密码' }).getByRole('button', { name: '取消', exact: true }).click();
  refreshGate.resolve();
  await waitFor(
    async () => (await row('综合员工甲').innerText()).includes(EXPIRES_AT_SHANGHAI),
    '状态刷新返回后显示新到期时间',
  );
  await assertRowHas('综合员工甲', '临时待改');

  // ===== 4. 安全销毁：交付后 pagehide / popstate / 切户 / 退登 =====
  async function issueAndGetDelivery() {
    await openIssueConfirm();
    await confirmIssueOnce();
    await page.getByRole('dialog', { name: '临时密码已签发' }).waitFor();
    assert.equal((await page.getByTestId('employee-temporary-password').innerText()) === lastIssueSecret, true, '交付明文匹配');
    return lastIssueSecret;
  }

  await gotoDirectory(FULL_IDENTITY);
  await selectTenant(TENANT_NAME[T1]);
  await row('综合员工甲').waitFor();
  const pagehideSecret = await issueAndGetDelivery();
  await page.evaluate(() => window.dispatchEvent(new Event('pagehide')));
  await waitFor(
    async () => (await page.getByRole('dialog', { name: '临时密码已签发' }).count()) === 0,
    'pagehide 关闭交付',
  );
  await assertNoSecretAnywhere(pagehideSecret, 'pagehide 销毁');

  await gotoDirectory(FULL_IDENTITY);
  await selectTenant(TENANT_NAME[T1]);
  await row('综合员工甲').waitFor();
  const popstateSecret = await issueAndGetDelivery();
  await page.evaluate(() => window.dispatchEvent(new PopStateEvent('popstate')));
  await waitFor(
    async () => (await page.getByRole('dialog', { name: '临时密码已签发' }).count()) === 0,
    'popstate 关闭交付',
  );
  await assertNoSecretAnywhere(popstateSecret, 'popstate 销毁');

  await gotoDirectory(FULL_IDENTITY);
  await selectTenant(TENANT_NAME[T1]);
  await row('综合员工甲').waitFor();
  const switchSecret = await issueAndGetDelivery();
  await page.evaluate((name) => {
    const target = [...document.querySelectorAll('.dev-cust__row')].find((el) => el.textContent?.includes(name));
    target?.click();
  }, TENANT_NAME[T2]);
  await row('乙客户员工').waitFor();
  assert.equal(await page.getByRole('dialog', { name: '临时密码已签发' }).count(), 0, '切户关闭交付');
  await assertNoSecretAnywhere(switchSecret, '切户销毁');

  await gotoDirectory(FULL_IDENTITY);
  await selectTenant(TENANT_NAME[T1]);
  await row('综合员工甲').waitFor();
  const logoutSecret = await issueAndGetDelivery();
  const logoutDeliverGate = deferred();
  logoutGate = logoutDeliverGate;
  await page.evaluate(() => {
    const buttons = [...document.querySelectorAll('button')];
    const target = buttons.find((b) => b.textContent?.includes('退出开发者登录'));
    target?.click();
  });
  await page.getByText('正在退出开发者登录…').waitFor();
  assert.equal(await page.getByRole('dialog', { name: '临时密码已签发' }).count(), 0, '退登清屏关闭交付');
  assert.equal((await bodyText()).includes(logoutSecret), false, '退登清屏不得残留临时密码');
  logoutDeliverGate.resolve();
  await page.waitForURL('**/developer/login');
  await page.getByRole('heading', { name: '开发者登录' }).waitFor();

  // ===== 5. 迟到响应：pagehide / popstate / 切户 / 退登 / SPA 卸载，均不可显示密码 =====
  async function beginHeldIssue() {
    const gate = deferred();
    issueHold = gate;
    await openIssueConfirm();
    await confirmIssueOnce();
    await waitFor(() => issueRequests().length === 1, '在途 POST 已发出');
    return gate;
  }

  await gotoDirectory(FULL_IDENTITY);
  await selectTenant(TENANT_NAME[T1]);
  await row('综合员工甲').waitFor();
  let gate = await beginHeldIssue();
  await page.evaluate(() => window.dispatchEvent(new Event('pagehide')));
  gate.resolve();
  await page.waitForTimeout(180);
  assert.equal(await page.getByRole('dialog', { name: '临时密码已签发' }).count(), 0, 'pagehide 迟到响应不得显示');
  await assertNoSecretAnywhere(lastIssueSecret, 'pagehide 迟到响应');
  assert.equal(issueRequests().length, 1, '迟到响应后不得自动重发');

  await gotoDirectory(FULL_IDENTITY);
  await selectTenant(TENANT_NAME[T1]);
  await row('综合员工甲').waitFor();
  gate = await beginHeldIssue();
  await page.evaluate(() => window.dispatchEvent(new PopStateEvent('popstate')));
  gate.resolve();
  await page.waitForTimeout(180);
  assert.equal(await page.getByRole('dialog', { name: '临时密码已签发' }).count(), 0, 'popstate 迟到响应不得显示');
  await assertNoSecretAnywhere(lastIssueSecret, 'popstate 迟到响应');
  assert.equal(issueRequests().length, 1);

  await gotoDirectory(FULL_IDENTITY);
  await selectTenant(TENANT_NAME[T1]);
  await row('综合员工甲').waitFor();
  gate = await beginHeldIssue();
  await page.evaluate((name) => {
    const target = [...document.querySelectorAll('.dev-cust__row')].find((el) => el.textContent?.includes(name));
    target?.click();
  }, TENANT_NAME[T2]);
  await row('乙客户员工').waitFor();
  gate.resolve();
  await page.waitForTimeout(180);
  assert.equal(await page.getByRole('dialog', { name: '临时密码已签发' }).count(), 0, '切户迟到响应不得显示');
  await assertNoSecretAnywhere(lastIssueSecret, '切户迟到响应');
  assert.equal(issueRequests().length, 1);

  await gotoDirectory(FULL_IDENTITY);
  await selectTenant(TENANT_NAME[T1]);
  await row('综合员工甲').waitFor();
  gate = await beginHeldIssue();
  const logoutLateGate = deferred();
  logoutGate = logoutLateGate;
  await page.evaluate(() => {
    const buttons = [...document.querySelectorAll('button')];
    const target = buttons.find((b) => b.textContent?.includes('退出开发者登录'));
    target?.click();
  });
  await page.getByText('正在退出开发者登录…').waitFor();
  gate.resolve();
  await page.waitForTimeout(180);
  await assertNoSecretAnywhere(lastIssueSecret, '退登迟到响应');
  assert.equal(await page.getByRole('dialog', { name: '临时密码已签发' }).count(), 0);
  logoutLateGate.resolve();
  await page.waitForURL('**/developer/login');
  await page.getByRole('heading', { name: '开发者登录' }).waitFor();

  await gotoDirectory(FULL_IDENTITY);
  await selectTenant(TENANT_NAME[T1]);
  await row('综合员工甲').waitFor();
  gate = await beginHeldIssue();
  await page.evaluate(() => {
    window.history.pushState({}, '', '/developer/login');
    window.dispatchEvent(new PopStateEvent('popstate'));
  });
  await page.waitForURL('**/developer/login');
  await page.getByRole('heading', { name: '开发者登录' }).waitFor();
  gate.resolve();
  await page.waitForTimeout(180);
  await assertNoSecretAnywhere(lastIssueSecret, 'SPA 卸载迟到响应');
  assert.equal(issueRequests().length, 1);

  // ===== 6. 确认前目标变化：零 POST、关闭确认、安全提示、刷新 GET =====
  await gotoDirectory(FULL_IDENTITY);
  await selectTenant(TENANT_NAME[T1]);
  await row('综合员工甲').waitFor();
  await openIssueConfirm();
  assert.equal((await page.getByRole('dialog', { name: '签发临时密码' }).innerText()).includes('v7'), true);
  await fillStepUp(page.getByRole('dialog', { name: '签发临时密码' }));
  const empAfterMutation = findEmployee(T1, EMP_A);
  empAfterMutation.version = 9;
  const employeesBeforeMismatch = employeeRequests(T1).length;
  await page.evaluate(() => {
    const input = document.querySelector('input[placeholder="搜索该客户员工"]');
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
    setter.call(input, '综合');
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await waitFor(
    () =>
      employeeRequests(T1).some(
        (r) => r.query.keyword === '综合' && r.method === 'GET',
      ),
    '确认前员工行已刷新为新版本',
  );
  await page.waitForTimeout(80);
  const confirmMismatchDialog = page.getByRole('dialog', { name: '签发临时密码' });
  if ((await confirmMismatchDialog.count()) > 0) {
    await confirmMismatchDialog.getByRole('button', { name: '确认签发临时密码', exact: true }).click();
  }
  await page.getByText('目标员工或客户已变化').waitFor();
  assert.equal(issueRequests().length, 0, '确认前目标版本不一致必须零 POST');
  assert.equal(await page.getByRole('dialog', { name: '签发临时密码' }).count(), 0, '目标变化后关闭确认弹窗');
  await waitFor(() => employeeRequests(T1).length > employeesBeforeMismatch, '目标变化后刷新 GET');
  assert.equal((await bodyText()).includes('不会自动重试'), true, '目标变化提示不得自动重试');

  // ===== 7. 失败与不确定：409/428/422/404/500/网络断连/401/403，不自动重试、不透传原始异常 =====
  const failureCases = [
    {
      mode: 'conflict409',
      title: '员工版本已变化',
      blocked: false,
      uncertain: false,
      needsRefresh: true,
    },
    {
      mode: 'conflict428',
      title: '员工版本已变化',
      blocked: false,
      uncertain: false,
      needsRefresh: true,
    },
    {
      mode: 'error422',
      title: '签发请求未通过校验',
      blocked: false,
      uncertain: false,
      needsRefresh: true,
    },
    {
      mode: 'error404',
      title: '目标员工不存在或已变化',
      blocked: false,
      uncertain: false,
      needsRefresh: true,
    },
    {
      mode: 'error500',
      title: '签发结果未确认',
      blocked: false,
      uncertain: true,
      needsRefresh: true,
    },
    {
      mode: 'abort',
      title: '签发结果未确认',
      blocked: false,
      uncertain: true,
      needsRefresh: true,
    },
    {
      mode: 'error403',
      title: '未获签发权限',
      blocked: true,
      uncertain: false,
      needsRefresh: false,
    },
  ];
  for (const testCase of failureCases) {
    await gotoDirectory(FULL_IDENTITY);
    issueMode = testCase.mode;
    await selectTenant(TENANT_NAME[T1]);
    await row('综合员工甲').waitFor();
    await openIssueConfirm();
    await confirmIssueOnce();
    await waitFor(() => issueRequests().length === 1, `${testCase.mode} 仅发一次 POST`);
    await page.getByText(testCase.title).waitFor();
    if (testCase.blocked) {
      assert.equal((await bodyText()).includes('综合员工甲'), false, `${testCase.mode} 必须清屏旧员工`);
      assert.equal((await bodyText()).includes('138****1001'), false, `${testCase.mode} 必须清屏旧手机号`);
    } else {
      assert.equal(await page.getByRole('dialog', { name: '签发临时密码' }).count(), 0, `${testCase.mode} 失败后关闭确认`);
      assert.equal(await page.getByRole('dialog', { name: '临时密码已签发' }).count(), 0, `${testCase.mode} 不得交付`);
    }
    assert.equal((await bodyText()).includes(RAW_ERROR_SENTINEL), false, `${testCase.mode} 不得透传原始异常`);
    if (testCase.uncertain) {
      const text = await bodyText();
      assert.equal(text.includes('签发可能已生效'), true, '不确定结果必须提示可能已生效');
      assert.equal(text.includes('核对'), true, '不确定结果必须提示核对');
      assert.equal(text.includes('不会自动重试'), true, '不确定结果必须说明不自动重试');
    }
    await page.waitForTimeout(180);
    assert.equal(issueRequests().length, 1, `${testCase.mode} 失败后不得自动重试或再签`);
    if (testCase.needsRefresh) {
      const empCount = employeeRequests(T1).length;
      const statusCount = statusRequests(T1).length;
      await page.getByRole('button', { name: '刷新状态核对', exact: true }).click();
      await waitFor(
        () => employeeRequests(T1).length > empCount || statusRequests(T1).length > statusCount,
        `${testCase.mode} 刷新状态核对触发 GET`,
      );
      assert.equal(issueRequests().length, 1, `${testCase.mode} 刷新核对不得重发 POST`);
    }
  }

  // ===== 8. 成功响应严格核对：目标不匹配 / 版本未前进时丢弃明文、安全提示、刷新不重试 =====
  for (const invalidMode of ['badTarget', 'badVersion']) {
    await gotoDirectory(FULL_IDENTITY);
    issueMode = invalidMode;
    await selectTenant(TENANT_NAME[T1]);
    await row('综合员工甲').waitFor();
    await openIssueConfirm();
    await confirmIssueOnce();
    await page.getByText('签发响应未通过核对').waitFor();
    const generatedSecret = lastIssueSecret;
    assert.equal(generatedSecret !== null, true, 'mock 已生成动态合成响应');
    await assertNoSecretAnywhere(generatedSecret, `${invalidMode} 非法响应丢弃`);
    assert.equal(await page.getByRole('dialog', { name: '临时密码已签发' }).count(), 0, `${invalidMode} 不得打开交付`);
    assert.equal(issueRequests().length, 1, `${invalidMode} 只发一次 POST`);
    await waitFor(() => employeeRequests(T1).length >= 2, `${invalidMode} 刷新 GET`);
    await page.waitForTimeout(150);
    assert.equal(issueRequests().length, 1, `${invalidMode} 不得自动重试`);
  }

  // ===== 9. 6B：客户/员工 7 项敏感写复用动态码确认（401 / 429 / 取消 / 目标变化 / 重复点击 / 窄屏） =====
  // 9a) 签发动态码错误（401）时 /me 复核仍有效：等待下一码、不退出、手动重试成功。
  await gotoDirectory(FULL_IDENTITY);
  await selectTenant(TENANT_NAME[T1]);
  await row('综合员工甲').waitFor();
  const meRechecksBeforeWrong = requests.filter(
    (r) => r.method === 'GET' && r.path === '/api/v1/developer/auth/me',
  ).length;
  await openIssueConfirm();
  const wrongCodeDialog = page.getByRole('dialog', { name: '签发临时密码' });
  await wrongCodeDialog.getByLabel(STEP_UP_LABEL).fill(WRONG_TOTP);
  await wrongCodeDialog.getByRole('button', { name: '确认签发临时密码', exact: true }).click();
  await wrongCodeDialog
    .getByRole('alert')
    .filter({ hasText: '动态码不正确或该时间步已使用，请等待下一码后再试。' })
    .waitFor();
  assert.equal(page.url(), `${base}/developer/customers`, '动态码错误不得整页退出');
  assert.equal(issueRequests().length, 1, '动态码错误只发一次 POST');
  await assertStepUpCleared(wrongCodeDialog);
  assert.equal(
    await wrongCodeDialog.getByRole('button', { name: '确认签发临时密码', exact: true }).isDisabled(),
    true,
    '动态码错误后必须等待手动输入下一码',
  );
  await waitFor(
    () =>
      requests.filter((r) => r.method === 'GET' && r.path === '/api/v1/developer/auth/me').length ===
      meRechecksBeforeWrong + 1,
    '动态码错误 401 必须结合 /me 复核',
  );
  await page.waitForTimeout(180);
  assert.equal(issueRequests().length, 1, '动态码错误不得自动重试');
  const issueRetryCode = await fillStepUp(wrongCodeDialog);
  assert.ok(issueRetryCode.startsWith('0'), '动态码保留前导零');
  await wrongCodeDialog.getByRole('button', { name: '确认签发临时密码', exact: true }).click();
  await page.getByRole('dialog', { name: '临时密码已签发' }).waitFor();
  assert.equal(issueRequests().length, 2, '手动输入下一码后才允许重试');
  await page
    .getByRole('dialog', { name: '临时密码已签发' })
    .getByRole('button', { name: '已收妥，关闭', exact: true })
    .click();
  await assertNoStepUpLeak('签发动态码错误重试后', [WRONG_TOTP, issueRetryCode]);

  // 9b) 签发 429：保留等待时间语义、不自动重试；手动下一码重试成功。
  await gotoDirectory(FULL_IDENTITY);
  await selectTenant(TENANT_NAME[T1]);
  await row('综合员工甲').waitFor();
  issueMode = 'rate429';
  await openIssueConfirm();
  const rateDialog = page.getByRole('dialog', { name: '签发临时密码' });
  const rateCode = await fillStepUp(rateDialog);
  await rateDialog.getByRole('button', { name: '确认签发临时密码', exact: true }).click();
  await rateDialog
    .getByRole('alert')
    .filter({ hasText: '动态码尝试次数过多，请等待 12 秒后再试；本页不会自动重试。' })
    .waitFor();
  assert.equal(page.url(), `${base}/developer/customers`, '429 不得整页退出');
  assert.equal(issueRequests().length, 1);
  await assertStepUpCleared(rateDialog);
  assert.equal(
    await rateDialog.getByRole('button', { name: '确认签发临时密码', exact: true }).isDisabled(),
    true,
  );
  await page.waitForTimeout(180);
  assert.equal(issueRequests().length, 1, '429 不得自动重试');
  issueMode = 'ok';
  const rateRetryCode = await fillStepUp(rateDialog);
  await rateDialog.getByRole('button', { name: '确认签发临时密码', exact: true }).click();
  await page.getByRole('dialog', { name: '临时密码已签发' }).waitFor();
  assert.equal(issueRequests().length, 2, '429 后手动下一码重试成功');
  await page
    .getByRole('dialog', { name: '临时密码已签发' })
    .getByRole('button', { name: '已收妥，关闭', exact: true })
    .click();
  await assertNoStepUpLeak('签发429重试后', [rateCode, rateRetryCode]);

  // 9c) 真实会话失效（写 401 且 /me 401）：清屏回登录，不残留敏感数据。
  await gotoDirectory(FULL_IDENTITY);
  await selectTenant(TENANT_NAME[T1]);
  await row('综合员工甲').waitFor();
  issueMode = 'error401Invalid';
  await openIssueConfirm();
  const invalidSessionDialog = page.getByRole('dialog', { name: '签发临时密码' });
  const invalidSessionCode = await fillStepUp(invalidSessionDialog);
  await invalidSessionDialog.getByRole('button', { name: '确认签发临时密码', exact: true }).click();
  await page.waitForURL('**/developer/login');
  await page.getByRole('heading', { name: '开发者登录' }).waitFor();
  assert.equal(await page.getByRole('dialog', { name: '签发临时密码' }).count(), 0);
  assert.equal((await bodyText()).includes('综合员工甲'), false, '真实失效必须清屏旧员工');
  assert.equal((await bodyText()).includes('138****1001'), false, '真实失效必须清屏旧手机号');
  assert.equal(issueRequests().length, 1, '真实失效只发一次 POST');
  await page.waitForTimeout(180);
  assert.equal(issueRequests().length, 1, '真实失效不得自动重试');
  await assertNoStepUpLeak('真实会话失效后', [invalidSessionCode]);

  // 9d) 新开客户：取消零写入 → 目标变化清码 → 重复点击仅一次 → 仅本次请求头 + 原 body。
  await gotoDirectory(FULL_IDENTITY);
  const createCustomerPosts = () =>
    requests.filter((r) => r.method === 'POST' && r.path === '/api/v1/developer/customers');
  const newCustomerDialog = page.getByRole('dialog', { name: '新开客户' });
  await page.getByRole('button', { name: '新开客户', exact: true }).click();
  await newCustomerDialog.waitFor();
  await assertStepUpCleared(newCustomerDialog);
  await newCustomerDialog.getByRole('textbox', { name: '客户姓名', exact: true }).fill('取消客户');
  await newCustomerDialog.getByRole('textbox', { name: '公司名称', exact: true }).fill('取消公司');
  await newCustomerDialog.getByRole('textbox', { name: '手机号', exact: true }).fill('18900003002');
  const cancelCustomerCode = await fillStepUp(newCustomerDialog);
  await newCustomerDialog.getByRole('button', { name: '取消', exact: true }).click();
  await newCustomerDialog.waitFor({ state: 'detached' });
  assert.equal(createCustomerPosts().length, 0, '取消新开客户必须零写入');
  await assertNoStepUpLeak('新开客户取消', [cancelCustomerCode]);

  await page.getByRole('button', { name: '新开客户', exact: true }).click();
  await newCustomerDialog.waitFor();
  await assertStepUpCleared(newCustomerDialog);
  await newCustomerDialog.getByRole('textbox', { name: '客户姓名', exact: true }).fill('合成新客户');
  await newCustomerDialog.getByRole('textbox', { name: '公司名称', exact: true }).fill('合成新公司');
  await newCustomerDialog.getByRole('textbox', { name: '手机号', exact: true }).fill('18900003001');
  await fillStepUp(newCustomerDialog, '000401');
  await newCustomerDialog.getByRole('textbox', { name: '客户姓名', exact: true }).fill('目标变化客户');
  await assertStepUpCleared(newCustomerDialog);
  assert.equal(
    await newCustomerDialog.getByRole('button', { name: '确认开户', exact: true }).isDisabled(),
    true,
    '新开客户目标变化后必须清码并禁用确认',
  );
  await newCustomerDialog.getByRole('textbox', { name: '客户姓名', exact: true }).fill('合成新客户');
  const finalCustomerCode = await fillStepUp(newCustomerDialog, '000402');
  const createCustomerHold = deferred();
  writeHold = {
    method: 'POST',
    pathPattern: /^\/api\/v1\/developer\/customers$/,
    promise: createCustomerHold.promise,
  };
  await newCustomerDialog
    .getByRole('button', { name: '确认开户', exact: true })
    .evaluate((button) => {
      button.click();
      button.click();
    });
  await waitFor(() => createCustomerPosts().length === 1, '新开客户双击只发一次 POST');
  await page.waitForTimeout(150);
  assert.equal(createCustomerPosts().length, 1, '新开客户挂起期间不得重发');
  writeHold = null;
  createCustomerHold.resolve();
  await newCustomerDialog.waitFor({ state: 'detached' });
  await page.getByText(/已新开客户「合成新客户」/).waitFor();
  await page.locator('.dev-cust__row').filter({ hasText: '合成新客户' }).waitFor();
  const createdCustomerReq = createCustomerPosts()[0];
  assert.equal(createdCustomerReq.totp, finalCustomerCode);
  assert.equal(createdCustomerReq.interaction, 'manual');
  assert.equal(createdCustomerReq.ifMatch, null);
  assert.equal(createdCustomerReq.search, '');
  assert.deepEqual(createdCustomerReq.body, {
    name: '合成新客户',
    ownerName: '合成新客户',
    companyName: '合成新公司',
    phone: '18900003001',
  });
  assert.ok(!JSON.stringify(createdCustomerReq.body).includes(finalCustomerCode));
  await assertNoStepUpLeak('新开客户成功后', ['000401', '000402']);

  // 9e) 客户改名：取消零写入 → 目标变化清码 → 强 If-Match + 仅本次请求头。
  await gotoDirectory(FULL_IDENTITY);
  await selectTenant(TENANT_NAME[T1]);
  await row('综合员工甲').waitFor();
  const customerNamePatches = () =>
    requests.filter(
      (r) => r.method === 'PATCH' && r.path === `/api/v1/developer/customers/${T1}/name`,
    );
  const renameCustomerDialog = page.getByRole('dialog', { name: '修改客户姓名' });
  await page.getByRole('button', { name: '修改客户姓名', exact: true }).click();
  await renameCustomerDialog.waitFor();
  await assertStepUpCleared(renameCustomerDialog);
  const renameCustomerOriginalText = await renameCustomerDialog.innerText();
  assert.ok(renameCustomerOriginalText.includes('原客户：合成客户甲'), '改名确认必须显示原客户名');
  assert.ok(renameCustomerOriginalText.includes('138****1002'), '改名确认必须显示已有脱敏主账号号码');
  await renameCustomerDialog.getByRole('textbox', { name: '客户姓名', exact: true }).fill('改名客户甲');
  assert.ok(
    (await renameCustomerDialog.innerText()).includes('新名：改名客户甲'),
    '改名确认必须显示原名 → 新名',
  );
  const cancelRenameCustomerCode = await fillStepUp(renameCustomerDialog);
  await renameCustomerDialog.getByRole('button', { name: '取消', exact: true }).click();
  await renameCustomerDialog.waitFor({ state: 'detached' });
  assert.equal(customerNamePatches().length, 0, '取消客户改名必须零写入');
  await assertNoStepUpLeak('客户改名取消', [cancelRenameCustomerCode]);

  await page.getByRole('button', { name: '修改客户姓名', exact: true }).click();
  await renameCustomerDialog.waitFor();
  await renameCustomerDialog.getByRole('textbox', { name: '客户姓名', exact: true }).fill('改名客户甲');
  await fillStepUp(renameCustomerDialog, '000411');
  await renameCustomerDialog.getByRole('textbox', { name: '客户姓名', exact: true }).fill('改名客户乙');
  await assertStepUpCleared(renameCustomerDialog);
  assert.equal(
    await renameCustomerDialog.getByRole('button', { name: '确认改名', exact: true }).isDisabled(),
    true,
  );
  await renameCustomerDialog.getByRole('textbox', { name: '客户姓名', exact: true }).fill('改名客户甲');
  const finalRenameCustomerCode = await fillStepUp(renameCustomerDialog, '000412');
  await renameCustomerDialog.getByRole('button', { name: '确认改名', exact: true }).click();
  await renameCustomerDialog.waitFor({ state: 'detached' });
  await page.getByText(/客户姓名已改为「改名客户甲」/).waitFor();
  await page.locator('.dev-cust__row').filter({ hasText: '改名客户甲' }).waitFor();
  const renameCustomerReq = customerNamePatches()[0];
  assert.equal(renameCustomerReq.ifMatch, '"1"');
  assert.equal(renameCustomerReq.totp, finalRenameCustomerCode);
  assert.equal(renameCustomerReq.interaction, 'manual');
  assert.equal(renameCustomerReq.search, '');
  assert.deepEqual(renameCustomerReq.body, { name: '改名客户甲' });
  assert.ok(!JSON.stringify(renameCustomerReq.body).includes(finalRenameCustomerCode));
  await assertNoStepUpLeak('客户改名成功后', ['000411', '000412']);

  // 9f) 整户停用：取消零写入 → 强 If-Match + 仅本次请求头。
  await gotoDirectory(FULL_IDENTITY);
  await selectTenant(TENANT_NAME[T1]);
  await row('综合员工甲').waitFor();
  const customerStatusPatches = () =>
    requests.filter(
      (r) => r.method === 'PATCH' && r.path === `/api/v1/developer/customers/${T1}/status`,
    );
  const tenantStatusDialog = page.getByRole('dialog', { name: '整户停用客户' });
  await page.getByRole('button', { name: '整户停用', exact: true }).click();
  await tenantStatusDialog.waitFor();
  assert.equal(
    requests.filter((r) => r.method === 'GET' && r.path.endsWith('/status-summary')).at(-1)
      .interaction,
    'manual',
    '打开整户停用确认前手动重取人数必须带保活头',
  );
  await assertStepUpCleared(tenantStatusDialog);
  const cancelTenantStatusCode = await fillStepUp(tenantStatusDialog);
  await tenantStatusDialog.getByRole('button', { name: '取消', exact: true }).click();
  await tenantStatusDialog.waitFor({ state: 'detached' });
  assert.equal(customerStatusPatches().length, 0, '取消整户停用必须零写入');
  await assertNoStepUpLeak('整户停用取消', [cancelTenantStatusCode]);

  await page.getByRole('button', { name: '整户停用', exact: true }).click();
  await tenantStatusDialog.waitFor();
  const finalTenantStatusCode = await fillStepUp(tenantStatusDialog);
  await tenantStatusDialog.getByRole('button', { name: '确认整户停用', exact: true }).click();
  await tenantStatusDialog.waitFor({ state: 'detached' });
  await page.getByText(/客户「合成客户甲」已整户停用/).waitFor();
  const tenantStatusReq = customerStatusPatches()[0];
  assert.equal(tenantStatusReq.ifMatch, '"1"');
  assert.equal(tenantStatusReq.totp, finalTenantStatusCode);
  assert.equal(tenantStatusReq.interaction, 'manual');
  assert.equal(tenantStatusReq.search, '');
  assert.deepEqual(tenantStatusReq.body, { status: '停用' });
  assert.ok(!JSON.stringify(tenantStatusReq.body).includes(finalTenantStatusCode));
  await assertNoStepUpLeak('整户停用成功后', [finalTenantStatusCode]);

  // 9g) 新建员工：取消零写入 → 目标变化清码 → 仅本次请求头 + 原四字段 body。
  await gotoDirectory(FULL_IDENTITY);
  await selectTenant(TENANT_NAME[T1]);
  await row('综合员工甲').waitFor();
  const createEmployeePosts = () =>
    requests.filter(
      (r) =>
        r.method === 'POST' &&
        r.path === `/api/v1/developer/customers/${T1}/employees`,
    );
  const newEmployeeDialog = page.getByRole('dialog', { name: '新建员工账号' });
  await page.getByRole('button', { name: '新建员工账号', exact: true }).click();
  await newEmployeeDialog.waitFor();
  await newEmployeeDialog.getByRole('checkbox', { name: /合成公司甲/ }).waitFor();
  assert.equal(
    requests.filter((r) => r.method === 'GET' && r.path.endsWith('/employee-options')).at(-1)
      .interaction,
    'manual',
    '打开新建员工弹窗读取候选必须带保活头',
  );
  await assertStepUpCleared(newEmployeeDialog);
  await newEmployeeDialog.getByRole('textbox', { name: '姓名', exact: true }).fill('取消员工');
  await newEmployeeDialog.getByRole('textbox', { name: '手机号', exact: true }).fill('18900004002');
  await newEmployeeDialog.getByRole('checkbox', { name: /合成公司甲/ }).check();
  await newEmployeeDialog.getByRole('checkbox', { name: /综合岗位/ }).check();
  const cancelCreateEmployeeCode = await fillStepUp(newEmployeeDialog);
  await newEmployeeDialog.getByRole('button', { name: '取消', exact: true }).click();
  await newEmployeeDialog.waitFor({ state: 'detached' });
  assert.equal(createEmployeePosts().length, 0, '取消新建员工必须零写入');
  await assertNoStepUpLeak('新建员工取消', [cancelCreateEmployeeCode]);

  await page.getByRole('button', { name: '新建员工账号', exact: true }).click();
  await newEmployeeDialog.waitFor();
  await newEmployeeDialog.getByRole('checkbox', { name: /合成公司甲/ }).waitFor();
  assert.equal(
    requests.filter((r) => r.method === 'GET' && r.path.endsWith('/employee-options')).at(-1)
      .interaction,
    'manual',
    '重新打开新建员工弹窗读取候选必须带保活头',
  );
  await newEmployeeDialog.getByRole('textbox', { name: '姓名', exact: true }).fill('新建员工庚');
  await newEmployeeDialog.getByRole('textbox', { name: '手机号', exact: true }).fill('18900004001');
  await newEmployeeDialog.getByRole('checkbox', { name: /合成公司甲/ }).check();
  await newEmployeeDialog.getByRole('checkbox', { name: /综合岗位/ }).check();
  await fillStepUp(newEmployeeDialog, '000421');
  await newEmployeeDialog.getByRole('textbox', { name: '姓名', exact: true }).fill('目标变化员工');
  await assertStepUpCleared(newEmployeeDialog);
  assert.equal(
    await newEmployeeDialog.getByRole('button', { name: '新建', exact: true }).isDisabled(),
    true,
  );
  await newEmployeeDialog.getByRole('textbox', { name: '姓名', exact: true }).fill('新建员工庚');
  const finalCreateEmployeeCode = await fillStepUp(newEmployeeDialog, '000422');
  await newEmployeeDialog.getByRole('button', { name: '新建', exact: true }).click();
  await newEmployeeDialog.waitFor({ state: 'detached' });
  await page.getByText(/已新建员工「新建员工庚」/).waitFor();
  await row('新建员工庚').waitFor();
  const createdEmployeeReq = createEmployeePosts()[0];
  assert.equal(createdEmployeeReq.ifMatch, null);
  assert.equal(createdEmployeeReq.totp, finalCreateEmployeeCode);
  assert.equal(createdEmployeeReq.interaction, 'manual');
  assert.equal(createdEmployeeReq.search, '');
  assert.deepEqual(createdEmployeeReq.body, {
    name: '新建员工庚',
    phone: '18900004001',
    companyIds: ['c1c1c1c1-1111-4111-8111-111111111111'],
    positionIds: ['p1p1p1p1-1111-4111-8111-111111111111'],
  });
  assert.ok(!JSON.stringify(createdEmployeeReq.body).includes(finalCreateEmployeeCode));
  await assertNoStepUpLeak('新建员工成功后', ['000421', '000422']);

  // 9h) 员工改名：取消零写入 → 目标变化清码 → 强 If-Match + 仅本次请求头。
  await gotoDirectory(FULL_IDENTITY);
  await selectTenant(TENANT_NAME[T1]);
  await row('综合员工甲').waitFor();
  const employeeNamePatches = () =>
    requests.filter(
      (r) =>
        r.method === 'PATCH' &&
        r.path === `/api/v1/developer/customers/${T1}/employees/${EMP_A}/name`,
    );
  const renameEmployeeDialog = page.getByRole('dialog', { name: '修改员工姓名' });
  await row('综合员工甲').getByRole('button', { name: '改名', exact: true }).click();
  await renameEmployeeDialog.waitFor();
  await assertStepUpCleared(renameEmployeeDialog);
  await renameEmployeeDialog.getByRole('textbox', { name: '员工姓名', exact: true }).fill('改名员工甲');
  const cancelRenameEmployeeCode = await fillStepUp(renameEmployeeDialog);
  await renameEmployeeDialog.getByRole('button', { name: '取消', exact: true }).click();
  await renameEmployeeDialog.waitFor({ state: 'detached' });
  assert.equal(employeeNamePatches().length, 0, '取消员工改名必须零写入');
  await assertNoStepUpLeak('员工改名取消', [cancelRenameEmployeeCode]);

  await row('综合员工甲').getByRole('button', { name: '改名', exact: true }).click();
  await renameEmployeeDialog.waitFor();
  const renameEmployeeOriginalText = await renameEmployeeDialog.innerText();
  assert.ok(renameEmployeeOriginalText.includes('原员工：综合员工甲'), '改名确认必须显示原员工名');
  assert.ok(renameEmployeeOriginalText.includes('138****1001'), '改名确认必须显示已有脱敏手机号');
  await renameEmployeeDialog.getByRole('textbox', { name: '员工姓名', exact: true }).fill('改名员工甲');
  assert.ok(
    (await renameEmployeeDialog.innerText()).includes('新名：改名员工甲'),
    '改名确认必须显示原员工 → 新名',
  );
  await fillStepUp(renameEmployeeDialog, '000431');
  await renameEmployeeDialog.getByRole('textbox', { name: '员工姓名', exact: true }).fill('改名员工乙');
  await assertStepUpCleared(renameEmployeeDialog);
  assert.equal(
    await renameEmployeeDialog.getByRole('button', { name: '确认改名', exact: true }).isDisabled(),
    true,
  );
  await renameEmployeeDialog.getByRole('textbox', { name: '员工姓名', exact: true }).fill('改名员工甲');
  const finalRenameEmployeeCode = await fillStepUp(renameEmployeeDialog, '000432');
  await renameEmployeeDialog.getByRole('button', { name: '确认改名', exact: true }).click();
  await renameEmployeeDialog.waitFor({ state: 'detached' });
  await page.getByText(/员工姓名已改为「改名员工甲」/).waitFor();
  await row('改名员工甲').waitFor();
  const renameEmployeeReq = employeeNamePatches()[0];
  assert.equal(renameEmployeeReq.ifMatch, '"7"');
  assert.equal(renameEmployeeReq.totp, finalRenameEmployeeCode);
  assert.equal(renameEmployeeReq.interaction, 'manual');
  assert.equal(renameEmployeeReq.search, '');
  assert.deepEqual(renameEmployeeReq.body, { name: '改名员工甲' });
  assert.ok(!JSON.stringify(renameEmployeeReq.body).includes(finalRenameEmployeeCode));
  await assertNoStepUpLeak('员工改名成功后', ['000431', '000432']);

  // 9i) 员工启停：取消零写入 → 重复点击仅一次请求 → 强 If-Match + 仅本次请求头。
  await gotoDirectory(FULL_IDENTITY);
  await selectTenant(TENANT_NAME[T1]);
  await row('综合员工甲').waitFor();
  const employeeStatusPatches = () =>
    requests.filter(
      (r) =>
        r.method === 'PATCH' &&
        r.path === `/api/v1/developer/customers/${T1}/employees/${EMP_A}/status`,
    );
  const employeeStatusDialog = page.getByRole('dialog', { name: '停用员工账号' });
  await row('综合员工甲').getByRole('button', { name: '停用', exact: true }).click();
  await employeeStatusDialog.waitFor();
  await assertStepUpCleared(employeeStatusDialog);
  const cancelEmployeeStatusCode = await fillStepUp(employeeStatusDialog);
  await employeeStatusDialog.getByRole('button', { name: '取消', exact: true }).click();
  await employeeStatusDialog.waitFor({ state: 'detached' });
  assert.equal(employeeStatusPatches().length, 0, '取消员工停用必须零写入');
  await assertNoStepUpLeak('员工停用取消', [cancelEmployeeStatusCode]);

  await row('综合员工甲').getByRole('button', { name: '停用', exact: true }).click();
  await employeeStatusDialog.waitFor();
  const finalEmployeeStatusCode = await fillStepUp(employeeStatusDialog);
  const employeeStatusHold = deferred();
  writeHold = {
    method: 'PATCH',
    pathPattern: new RegExp(
      `/api/v1/developer/customers/${T1}/employees/${EMP_A}/status$`,
    ),
    promise: employeeStatusHold.promise,
  };
  await employeeStatusDialog
    .getByRole('button', { name: '确认停用', exact: true })
    .evaluate((button) => {
      button.click();
      button.click();
    });
  await waitFor(() => employeeStatusPatches().length === 1, '员工停用重复点击只发一次 PATCH');
  await page.waitForTimeout(150);
  assert.equal(employeeStatusPatches().length, 1, '员工停用挂起期间不得重发');
  writeHold = null;
  employeeStatusHold.resolve();
  await employeeStatusDialog.waitFor({ state: 'detached' });
  await page.getByText(/已停用「综合员工甲」/).waitFor();
  const employeeStatusReq = employeeStatusPatches()[0];
  assert.equal(employeeStatusReq.ifMatch, '"7"');
  assert.equal(employeeStatusReq.totp, finalEmployeeStatusCode);
  assert.equal(employeeStatusReq.interaction, 'manual');
  assert.equal(employeeStatusReq.search, '');
  assert.deepEqual(employeeStatusReq.body, { status: '停用' });
  assert.ok(!JSON.stringify(employeeStatusReq.body).includes(finalEmployeeStatusCode));
  await assertNoStepUpLeak('员工停用成功后', [finalEmployeeStatusCode]);

  // 9j) 新写流程冲突 409：只发一次、关闭确认、显示冲突提示，不自动重送。
  await gotoDirectory(FULL_IDENTITY);
  await selectTenant(TENANT_NAME[T1]);
  await row('综合员工甲').waitFor();
  await row('综合员工甲').getByRole('button', { name: '停用', exact: true }).click();
  await employeeStatusDialog.waitFor();
  writeFailureOnce = {
    method: 'PATCH',
    pathPattern: new RegExp(
      `/api/v1/developer/customers/${T1}/employees/${EMP_A}/status$`,
    ),
    status: 409,
    code: 'VERSION_CONFLICT',
  };
  const conflictCode = await fillStepUp(employeeStatusDialog);
  await employeeStatusDialog.getByRole('button', { name: '确认停用', exact: true }).click();
  await page.getByText('状态已被其他人修改').waitFor();
  await employeeStatusDialog.waitFor({ state: 'detached' });
  assert.equal(employeeStatusPatches().length, 1, '409 后不得自动重送');
  await page.waitForTimeout(180);
  assert.equal(employeeStatusPatches().length, 1, '409 等待后仍不得自动重送');
  assert.equal((await bodyText()).includes(RAW_ERROR_SENTINEL), false, '409 不得透传原始异常');
  await assertNoStepUpLeak('员工停用409后', [conflictCode]);
  const conflictRefreshBefore = employeeRequests(T1).length;
  await page.getByRole('button', { name: '刷新', exact: true }).click();
  await waitFor(
    () => employeeRequests(T1).length > conflictRefreshBefore,
    '冲突提示手动刷新重载员工',
  );
  assert.equal(
    employeeRequests(T1).at(-1).interaction,
    'manual',
    '冲突提示中的手动刷新必须带保活头',
  );

  // 9k) 切户：写确认弹窗打开时切换客户 → 关闭旧户弹窗、清码、零写入。
  await gotoDirectory(FULL_IDENTITY);
  await selectTenant(TENANT_NAME[T1]);
  await row('综合员工甲').waitFor();
  const switchRenameDialog = page.getByRole('dialog', { name: '修改员工姓名' });
  await row('综合员工甲').getByRole('button', { name: '改名', exact: true }).click();
  await switchRenameDialog.waitFor();
  const switchRenameCode = await fillStepUp(switchRenameDialog);
  await page.evaluate((name) => {
    const target = [...document.querySelectorAll('.dev-cust__row')].find((el) =>
      el.textContent?.includes(name),
    );
    target?.click();
  }, TENANT_NAME[T2]);
  await row('乙客户员工').waitFor();
  assert.equal(await switchRenameDialog.count(), 0, '切户必须关闭旧户写弹窗');
  assert.equal(
    requests.filter(
      (r) =>
        r.method === 'PATCH' &&
        r.path === `/api/v1/developer/customers/${T1}/employees/${EMP_A}/name`,
    ).length,
    0,
    '切户未确认必须零写入',
  );
  await assertNoStepUpLeak('切户清码后', [switchRenameCode]);

  // 9l) 迟到响应：员工改名在途时切户，旧响应不得在新客户页显示成功或旧数据、不得重发。
  await gotoDirectory(FULL_IDENTITY);
  await selectTenant(TENANT_NAME[T1]);
  await row('综合员工甲').waitFor();
  const lateRenameDialog = page.getByRole('dialog', { name: '修改员工姓名' });
  await row('综合员工甲').getByRole('button', { name: '改名', exact: true }).click();
  await lateRenameDialog.waitFor();
  await lateRenameDialog.getByRole('textbox', { name: '员工姓名', exact: true }).fill('迟到员工');
  const lateRenameCode = await fillStepUp(lateRenameDialog);
  const lateRenameHold = deferred();
  writeHold = {
    method: 'PATCH',
    pathPattern: new RegExp(
      `/api/v1/developer/customers/${T1}/employees/${EMP_A}/name$`,
    ),
    promise: lateRenameHold.promise,
  };
  await lateRenameDialog.getByRole('button', { name: '确认改名', exact: true }).click();
  await waitFor(
    () =>
      requests.filter(
        (r) =>
          r.method === 'PATCH' &&
          r.path === `/api/v1/developer/customers/${T1}/employees/${EMP_A}/name`,
      ).length === 1,
    '迟到响应请求已发出',
  );
  await page.evaluate((name) => {
    const target = [...document.querySelectorAll('.dev-cust__row')].find((el) =>
      el.textContent?.includes(name),
    );
    target?.click();
  }, TENANT_NAME[T2]);
  await row('乙客户员工').waitFor();
  assert.equal(await lateRenameDialog.count(), 0, '切户关闭在途写弹窗');
  writeHold = null;
  lateRenameHold.resolve();
  await page.waitForTimeout(200);
  assert.equal(
    requests.filter(
      (r) =>
        r.method === 'PATCH' &&
        r.path === `/api/v1/developer/customers/${T1}/employees/${EMP_A}/name`,
    ).length,
    1,
    '迟到响应不得自动重发',
  );
  assert.equal((await bodyText()).includes('迟到员工'), false, '迟到响应不得在新客户页显示旧数据');
  assert.equal((await bodyText()).includes('员工姓名已改为'), false, '迟到响应不得显示旧成功提示');
  await assertNoStepUpLeak('迟到响应丢弃后', [lateRenameCode]);

  // 9m) 320px 窄屏：客户写弹窗与签发确认框输入/按钮/内容不横向溢出，取消零写入。
  await page.setViewportSize({ width: 320, height: 800 });
  const assertNarrowStepUpDialog = async (dialog, label) => {
    const metrics = await dialog.evaluate((element) => {
      const rect = element.getBoundingClientRect();
      const input = element.querySelector('input[name="step-up-code"]');
      const inputRect = input?.getBoundingClientRect() ?? null;
      return {
        dialogLeft: rect.left,
        dialogRight: rect.right,
        dialogScrollWidth: element.scrollWidth,
        dialogClientWidth: element.clientWidth,
        inputLeft: inputRect?.left ?? null,
        inputRight: inputRect?.right ?? null,
        viewportWidth: window.innerWidth,
        docScrollWidth: document.documentElement.scrollWidth,
      };
    });
    assert.ok(
      metrics.docScrollWidth <= metrics.viewportWidth + 1,
      `${label}: 320px 页面不得横向溢出（${metrics.docScrollWidth} > ${metrics.viewportWidth}）`,
    );
    assert.ok(
      metrics.dialogLeft >= 0 && metrics.dialogRight <= metrics.viewportWidth + 1,
      `${label}: 弹窗必须在 320px 视口内`,
    );
    assert.ok(
      metrics.dialogScrollWidth <= metrics.dialogClientWidth + 1,
      `${label}: 弹窗内容不得横向溢出`,
    );
    assert.ok(
      metrics.inputLeft !== null &&
        metrics.inputRight !== null &&
        metrics.inputLeft >= metrics.dialogLeft &&
        metrics.inputRight <= metrics.dialogRight + 1,
      `${label}: 动态码输入必须完整可见`,
    );
  };
  await gotoDirectory(FULL_IDENTITY);
  await page.getByRole('button', { name: '新开客户', exact: true }).click();
  await newCustomerDialog.waitFor();
  await assertNarrowStepUpDialog(newCustomerDialog, '新开客户320');
  await newCustomerDialog.getByRole('textbox', { name: '客户姓名', exact: true }).fill('窄屏客户');
  await fillStepUp(newCustomerDialog, '000441');
  assert.equal(
    await newCustomerDialog.getByRole('button', { name: '确认开户', exact: true }).isDisabled(),
    false,
  );
  await newCustomerDialog.getByRole('button', { name: '取消', exact: true }).click();
  await newCustomerDialog.waitFor({ state: 'detached' });
  assert.equal(createCustomerPosts().length, 0, '320px 新开客户取消零写入');

  await selectTenant(TENANT_NAME[T1]);
  await row('综合员工甲').waitFor();
  await openIssueConfirm();
  const narrowIssueDialog = page.getByRole('dialog', { name: '签发临时密码' });
  await assertNarrowStepUpDialog(narrowIssueDialog, '签发临时密码320');
  await fillStepUp(narrowIssueDialog, '000442');
  await narrowIssueDialog.getByRole('button', { name: '取消', exact: true }).click();
  assert.equal(await narrowIssueDialog.count(), 0);
  assert.equal(issueRequests().length, 0, '320px 签发取消零写入');

  await row('综合员工甲').getByRole('button', { name: '停用', exact: true }).click();
  const narrowEmployeeStatus = page.getByRole('dialog', { name: '停用员工账号' });
  await narrowEmployeeStatus.waitFor();
  await assertNarrowStepUpDialog(narrowEmployeeStatus, '停用员工账号320');
  await fillStepUp(narrowEmployeeStatus, '000443');
  await narrowEmployeeStatus.getByRole('button', { name: '取消', exact: true }).click();
  await narrowEmployeeStatus.waitFor({ state: 'detached' });
  assert.equal(employeeStatusPatches().length, 0, '320px 员工停用取消零写入');
  await assertNoStepUpLeak('320px 取消后', ['000441', '000442', '000443']);
  await page.setViewportSize({ width: 1280, height: 900 });

  // ===== 10. 6B 复核回归：8 行目录 × 1280×900 / 320 窄屏正常 click（不 force）与改名原信息、409 重载清码 =====
  const assertRealDialogVisible = async (dialog, label) => {
    const metrics = await dialog.evaluate((element) => {
      const rect = element.getBoundingClientRect();
      const style = getComputedStyle(element);
      return {
        left: rect.left,
        right: rect.right,
        top: rect.top,
        bottom: rect.bottom,
        viewportWidth: window.innerWidth,
        viewportHeight: window.innerHeight,
        overflowY: style.overflowY,
      };
    });
    assert.ok(
      metrics.left >= -1 &&
        metrics.right <= metrics.viewportWidth + 1 &&
        metrics.top >= -1 &&
        metrics.bottom <= metrics.viewportHeight + 1,
      `${label}: 确认弹层必须完整位于视口内`,
    );
    assert.equal(metrics.overflowY, 'auto', `${label}: 确认弹层必须可滚动`);
  };

  await page.setViewportSize({ width: 1280, height: 900 });
  await gotoDirectory(FULL_IDENTITY);
  await page.locator('.dev-cust__row').filter({ hasText: TENANT_NAME[T2] }).click();
  await row('乙客户员工').waitFor();
  assert.equal(
    await page.locator('.dev-cust__detail table tbody tr').count(),
    8,
    '回归前置：客户应有 8 行员工',
  );

  // 10a) 1280×900 真实点击：员工改名（原员工+脱敏手机号 → 新名）。
  const r10EmployeeRenameDialog = page.getByRole('dialog', { name: '修改员工姓名' });
  await row('乙客户员工').getByRole('button', { name: '改名', exact: true }).click();
  await r10EmployeeRenameDialog.waitFor();
  await assertRealDialogVisible(r10EmployeeRenameDialog, '1280×900员工改名');
  const r10EmployeeRenameText = await r10EmployeeRenameDialog.innerText();
  assert.ok(r10EmployeeRenameText.includes('原员工：乙客户员工'), '应显示原员工名');
  assert.ok(r10EmployeeRenameText.includes('138****2001'), '应显示原员工脱敏手机号');
  await r10EmployeeRenameDialog.getByRole('textbox', { name: '员工姓名', exact: true }).fill('八行改名员工');
  assert.ok(
    (await r10EmployeeRenameDialog.innerText()).includes('新名：八行改名员工'),
    '应显示原员工 → 新名',
  );
  await fillStepUp(r10EmployeeRenameDialog, '000501');
  await r10EmployeeRenameDialog.getByRole('button', { name: '确认改名', exact: true }).click();
  await r10EmployeeRenameDialog.waitFor({ state: 'detached' });
  await page.getByText(/员工姓名已改为「八行改名员工」/).waitFor();
  await row('八行改名员工').waitFor();

  // 10b) 1280×900 真实点击：客户改名（原客户+脱敏主账号号码 → 新名）。
  const r10CustomerRenameDialog = page.getByRole('dialog', { name: '修改客户姓名' });
  await page.getByRole('button', { name: '修改客户姓名', exact: true }).click();
  await r10CustomerRenameDialog.waitFor();
  await assertRealDialogVisible(r10CustomerRenameDialog, '1280×900客户改名');
  const r10CustomerRenameText = await r10CustomerRenameDialog.innerText();
  assert.ok(r10CustomerRenameText.includes('原客户：合成客户乙'), '应显示原客户名');
  assert.ok(r10CustomerRenameText.includes('138****2100'), '应显示已有脱敏主账号号码');
  await r10CustomerRenameDialog.getByRole('textbox', { name: '客户姓名', exact: true }).fill('八行改名客户');
  assert.ok(
    (await r10CustomerRenameDialog.innerText()).includes('新名：八行改名客户'),
    '应显示原客户 → 新名',
  );
  await fillStepUp(r10CustomerRenameDialog, '000502');
  await r10CustomerRenameDialog.getByRole('button', { name: '确认改名', exact: true }).click();
  await r10CustomerRenameDialog.waitFor({ state: 'detached' });
  await page.getByText(/客户姓名已改为「八行改名客户」/).waitFor();

  // 10c) 1280×900 真实点击：整户停用。
  const r10TenantStatusDialog = page.getByRole('dialog', { name: '整户停用客户' });
  await page.getByRole('button', { name: '整户停用', exact: true }).click();
  await r10TenantStatusDialog.waitFor();
  await assertRealDialogVisible(r10TenantStatusDialog, '1280×900整户停用');
  await fillStepUp(r10TenantStatusDialog, '000503');
  await r10TenantStatusDialog.getByRole('button', { name: '确认整户停用', exact: true }).click();
  await r10TenantStatusDialog.waitFor({ state: 'detached' });
  await page.getByText(/客户「八行改名客户」已整户停用/).waitFor();

  // 10d) 1280×900 真实点击：员工停用。
  const r10EmployeeStatusDialog = page.getByRole('dialog', { name: '停用员工账号' });
  await row('八行改名员工').getByRole('button', { name: '停用', exact: true }).click();
  await r10EmployeeStatusDialog.waitFor();
  await assertRealDialogVisible(r10EmployeeStatusDialog, '1280×900员工停用');
  await fillStepUp(r10EmployeeStatusDialog, '000504');
  await r10EmployeeStatusDialog.getByRole('button', { name: '确认停用', exact: true }).click();
  await r10EmployeeStatusDialog.waitFor({ state: 'detached' });
  await page.getByText(/已停用「八行改名员工」/).waitFor();

  // 10e) 1280×900 真实点击：新建员工。
  const r10EmployeeCreateDialog = page.getByRole('dialog', { name: '新建员工账号' });
  await page.getByRole('button', { name: '新建员工账号', exact: true }).click();
  await r10EmployeeCreateDialog.waitFor();
  await r10EmployeeCreateDialog.getByRole('checkbox', { name: /合成公司甲/ }).waitFor();
  await assertRealDialogVisible(r10EmployeeCreateDialog, '1280×900新建员工');
  await r10EmployeeCreateDialog.getByRole('textbox', { name: '姓名', exact: true }).fill('八行新增员工');
  await r10EmployeeCreateDialog.getByRole('textbox', { name: '手机号', exact: true }).fill('18900005001');
  await r10EmployeeCreateDialog.getByRole('checkbox', { name: /合成公司甲/ }).check();
  await r10EmployeeCreateDialog.getByRole('checkbox', { name: /综合岗位/ }).check();
  await fillStepUp(r10EmployeeCreateDialog, '000505');
  await r10EmployeeCreateDialog.getByRole('button', { name: '新建', exact: true }).click();
  await r10EmployeeCreateDialog.waitFor({ state: 'detached' });
  await page.getByText(/已新建员工「八行新增员工」/).waitFor();
  await row('八行新增员工').waitFor();

  // 10f) 1280×900 真实点击：新开客户。
  const r10NewCustomerDialog = page.getByRole('dialog', { name: '新开客户' });
  await page.getByRole('button', { name: '新开客户', exact: true }).click();
  await r10NewCustomerDialog.waitFor();
  await assertRealDialogVisible(r10NewCustomerDialog, '1280×900新开客户');
  await r10NewCustomerDialog.getByRole('textbox', { name: '客户姓名', exact: true }).fill('八行新客户');
  await r10NewCustomerDialog.getByRole('textbox', { name: '公司名称', exact: true }).fill('八行新公司');
  await r10NewCustomerDialog.getByRole('textbox', { name: '手机号', exact: true }).fill('18900005002');
  await fillStepUp(r10NewCustomerDialog, '000506');
  await r10NewCustomerDialog.getByRole('button', { name: '确认开户', exact: true }).click();
  await r10NewCustomerDialog.waitFor({ state: 'detached' });
  await page.getByText(/已新开客户「八行新客户」/).waitFor();
  await assertNoStepUpLeak('1280×900真实点击六写后', [
    '000501',
    '000502',
    '000503',
    '000504',
    '000505',
    '000506',
  ]);

  // 10g) 320px 窄屏真实点击：员工改名与客户改名都能正常确认（不 force、不放大屏幕）。
  await page.setViewportSize({ width: 320, height: 800 });
  await gotoDirectory(FULL_IDENTITY);
  await selectTenant(TENANT_NAME[T2]);
  await row('乙客户员工').waitFor();
  const r10NarrowRenameDialog = page.getByRole('dialog', { name: '修改员工姓名' });
  await row('乙客户员工').getByRole('button', { name: '改名', exact: true }).click();
  await r10NarrowRenameDialog.waitFor();
  await assertRealDialogVisible(r10NarrowRenameDialog, '320px员工改名');
  await r10NarrowRenameDialog.getByRole('textbox', { name: '员工姓名', exact: true }).fill('窄屏改名员工');
  await fillStepUp(r10NarrowRenameDialog, '000511');
  await r10NarrowRenameDialog.getByRole('button', { name: '确认改名', exact: true }).click();
  await r10NarrowRenameDialog.waitFor({ state: 'detached' });
  await page.getByText(/员工姓名已改为「窄屏改名员工」/).waitFor();

  const r10NarrowCustomerRenameDialog = page.getByRole('dialog', { name: '修改客户姓名' });
  await page.getByRole('button', { name: '修改客户姓名', exact: true }).click();
  await r10NarrowCustomerRenameDialog.waitFor();
  await assertRealDialogVisible(r10NarrowCustomerRenameDialog, '320px客户改名');
  await r10NarrowCustomerRenameDialog.getByRole('textbox', { name: '客户姓名', exact: true }).fill('窄屏改名客户');
  await fillStepUp(r10NarrowCustomerRenameDialog, '000512');
  await r10NarrowCustomerRenameDialog.getByRole('button', { name: '确认改名', exact: true }).click();
  await r10NarrowCustomerRenameDialog.waitFor({ state: 'detached' });
  await page.getByText(/客户姓名已改为「窄屏改名客户」/).waitFor();
  await assertNoStepUpLeak('320px真实点击改名后', ['000511', '000512']);

  // 10h) 409 重载清码且不重试：旧版本提交冲突 → 自动重载最新版本、清码、关闭确认、不自动重送。
  await page.setViewportSize({ width: 1280, height: 900 });
  await gotoDirectory(FULL_IDENTITY);
  await selectTenant(TENANT_NAME[T1]);
  await row('综合员工甲').waitFor();
  const r10EmployeesBeforeConflict = employeeRequests(T1).length;
  const r10ConflictDialog = page.getByRole('dialog', { name: '修改员工姓名' });
  await row('综合员工甲').getByRole('button', { name: '改名', exact: true }).click();
  await r10ConflictDialog.waitFor();
  await r10ConflictDialog.getByRole('textbox', { name: '员工姓名', exact: true }).fill('冲突改名员工');
  const r10ConflictCode = await fillStepUp(r10ConflictDialog, '000521');
  findEmployee(T1, EMP_A).version = 9;
  writeFailureOnce = {
    method: 'PATCH',
    pathPattern: new RegExp(
      `/api/v1/developer/customers/${T1}/employees/${EMP_A}/name$`,
    ),
    status: 409,
    code: 'VERSION_CONFLICT',
  };
  await r10ConflictDialog.getByRole('button', { name: '确认改名', exact: true }).click();
  await page.getByText('姓名已被其他人修改').waitFor();
  await r10ConflictDialog.waitFor({ state: 'detached' });
  await waitFor(
    () => employeeRequests(T1).length > r10EmployeesBeforeConflict,
    '409 后自动重载最新员工目录',
  );
  assert.equal(
    employeeRequests(T1).at(-1).interaction,
    null,
    '409 后的自动重载不得带手动保活头',
  );
  const r10ConflictPatches = () =>
    requests.filter(
      (r) =>
        r.method === 'PATCH' &&
        r.path === `/api/v1/developer/customers/${T1}/employees/${EMP_A}/name`,
    );
  assert.equal(r10ConflictPatches().length, 1, '409 只发一次 PATCH');
  await page.waitForTimeout(180);
  assert.equal(r10ConflictPatches().length, 1, '409 不得自动重试');
  assert.equal((await bodyText()).includes(RAW_ERROR_SENTINEL), false, '409 不得透传原始异常');
  await row('综合员工甲').getByRole('button', { name: '改名', exact: true }).click();
  await r10ConflictDialog.waitFor();
  await assertStepUpCleared(r10ConflictDialog);
  const r10ReopenedText = await r10ConflictDialog.innerText();
  assert.ok(r10ReopenedText.includes('提交版本：v9'), '409 重载后必须显示最新版本 v9');
  assert.equal(
    await r10ConflictDialog.getByRole('button', { name: '确认改名', exact: true }).isDisabled(),
    true,
    '409 重开后动态码已清空，确认必须禁用',
  );
  await r10ConflictDialog.getByRole('button', { name: '取消', exact: true }).click();
  await r10ConflictDialog.waitFor({ state: 'detached' });
  await assertNoStepUpLeak('改名409重载清码后', [r10ConflictCode]);

  // 10i) 客户搜索筛选：用户输入筛选必须带保活头；随后无手动操作的自动状态不继承。
  await gotoDirectory(FULL_IDENTITY);
  const customerGetsBefore = directoryRequests().length;
  await page.getByPlaceholder('搜索客户名称').fill('合成客户');
  await waitFor(
    () => directoryRequests().length > customerGetsBefore,
    '客户搜索筛选请求',
  );
  assert.equal(
    directoryRequests().at(-1).interaction,
    'manual',
    '客户搜索筛选必须带手动保活头',
  );
  const customerGetsAfterSearch = directoryRequests().length;
  await page.getByPlaceholder('搜索客户名称').fill('');
  await page.waitForTimeout(150);
  // 初始空关键词数据仍在 30 秒缓存新鲜期内：清空筛选直接复用缓存，不发自动请求。
  assert.equal(
    directoryRequests().length,
    customerGetsAfterSearch,
    '清空筛选命中新鲜缓存时不得额外发自动请求',
  );

  assert.deepEqual(bad, [], `越界/未预期请求: ${bad.join('; ')}`);
  assert.deepEqual(external, [], `发生外站请求: ${external.join('; ')}`);
  console.log(
    'developer-employee-ops e2e passed: permission combos (both/login/issue/neither/password-only) → target guards & zero requests → statuses pagination/strict matching/Shanghai time/out-of-order/search empty/error retry/403 clear → records on-demand/retry/blocked → issue confirm step-up/double-click/exact If-Match+body/response validation/delivery once/refresh keeps dialog/close destroys/new version prevents stale → late response pagehide/popstate/tenant-switch/logout/unmount discard → 409/428/422/404/500/network/401/403 single POST no retry & safe copy → invalid response discards secret → 6B seven sensitive writes: customer create/rename/status, employee create/rename/status, issue temp password with leading-zero TOTP header + manual interaction, unchanged bodies/If-Match/capability/target rules, cancel/target-change/duplicate-click zero-write/once, 401 /me recheck wait-next vs invalid clear, 429/409, tenant-switch/late-response drop, 320px, no URL/storage/clipboard/console leak, reads/auth no code header',
  );
} finally {
  await context?.close().catch(() => undefined);
  await browser?.close().catch(() => undefined);
  server.close();
}
