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

const FULL_IDENTITY = {
  id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1',
  name: '全权合成账号',
  scopes: [
    'developer_customer_accounts.read',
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

const requests = [];
const bad = [];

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

function baseEmployee(overrides) {
  return { ...overrides };
}

function resetMock(identity = FULL_IDENTITY) {
  currentIdentity = identity;
  loggedOut = false;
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
  requests.length = 0;
}

function findEmployee(tenantId, employeeId) {
  const page1 = employeesByTenant.get(tenantId) ?? [];
  const page2 = employeesPage2ByTenant.get(tenantId) ?? [];
  return [...page1, ...page2].find((e) => e.id === employeeId);
}

function tenantDirectory() {
  return [
    { tenantId: T1, name: TENANT_NAME[T1], status: '启用', version: 1, owners: [] },
    { tenantId: T2, name: TENANT_NAME[T2], status: '启用', version: 1, owners: [] },
    { tenantId: TDIS, name: TENANT_NAME[TDIS], status: '停用', version: 1, owners: [] },
  ];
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

  if (employeesMatch && method === 'GET') {
    const tenantId = employeesMatch[1];
    const keyword = url.searchParams.get('keyword') ?? '';
    if (keywordHold && keyword === keywordHold.keyword) {
      await keywordHold.gate.promise;
    }
    return json(route, 200, employeesFor(tenantId, keyword, url.searchParams.get('cursor') ?? undefined));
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
    return json(route, 200, {
      tenantId,
      version: 1,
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
page.on('request', (r) => {
  if (!r.url().startsWith(base) && !r.url().startsWith('data:') && !r.url().startsWith('blob:')) {
    external.push(r.url());
  }
});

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

async function confirmIssueOnce() {
  const dialog = page.getByRole('dialog', { name: '签发临时密码' });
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
  await page.waitForTimeout(150);
  assert.equal(recordsRequests(T1, EMP_A).length, 1, '读取失败不得自动重试');
  assertQuery(recordsRequests(T1, EMP_A)[0], { limit: '20' }, '登录记录查询只有 limit');
  await page.getByRole('button', { name: '重试读取记录', exact: true }).click();
  await page.getByRole('list', { name: '员工成功登录记录' }).waitFor();
  assert.equal(recordsRequests(T1, EMP_A).length, 2, '手动重试才发第二次读取');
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
  ]) {
    assert.equal(confirmText.includes(text), true, `确认弹窗应说明: ${text}`);
  }
  assert.equal(await confirmDialog.locator('input, textarea, select').count(), 0, '确认弹窗不得有输入控件');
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
  assert.equal(issuedReq.idempotencyKey, null, '签发不得发送 Idempotency-Key');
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
  assert.equal(await page.getByRole('dialog', { name: '临时密码已签发' }).count(), 1, '延迟状态刷新不得关闭交付弹窗');
  assert.equal((await secretElement.innerText()) === lastIssueSecret, true, '刷新期间交付明文仍在本次内存展示');
  await waitFor(() => directoryRequests().length >= 2, '签发成功后刷新目录');
  await waitFor(() => employeeRequests(T1).length >= 2, '签发成功后刷新员工列表');
  const secretAtDelivery = lastIssueSecret;
  await deliveryDialog.getByRole('button', { name: '已收妥，关闭', exact: true }).click();
  assert.equal(await page.getByRole('dialog', { name: '临时密码已签发' }).count(), 0);
  await assertNoSecretAnywhere(secretAtDelivery, '关闭交付弹窗后');
  // 延迟状态刷新尚未返回：此时重新打开确认弹窗，必须已用新版本 v8，旧版本 v7 不得再提交。
  await openIssueConfirm();
  const confirmAfterIssue = await page.getByRole('dialog', { name: '签发临时密码' }).innerText();
  assert.equal(confirmAfterIssue.includes('v8'), true, '关闭后再次确认必须使用新版本 v8');
  assert.equal(confirmAfterIssue.includes('v7'), false, '关闭后不得再使用旧版本 v7');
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
      mode: 'error401',
      title: '需要登录开发者后台',
      blocked: true,
      uncertain: false,
      needsRefresh: false,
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

  assert.deepEqual(bad, [], `越界/未预期请求: ${bad.join('; ')}`);
  assert.deepEqual(external, [], `发生外站请求: ${external.join('; ')}`);
  console.log(
    'developer-employee-ops e2e passed: permission combos (both/login/issue/neither/password-only) → target guards & zero requests → statuses pagination/strict matching/Shanghai time/out-of-order/search empty/error retry/403 clear → records on-demand/retry/blocked → issue confirm/double-click/exact If-Match+body/response validation/delivery once/refresh keeps dialog/close destroys/new version prevents stale → late response pagehide/popstate/tenant-switch/logout/unmount discard → 409/428/422/404/500/network/401/403 single POST no retry & safe copy → invalid response discards secret',
  );
} finally {
  await context?.close().catch(() => undefined);
  await browser?.close().catch(() => undefined);
  server.close();
}
