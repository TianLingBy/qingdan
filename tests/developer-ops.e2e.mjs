// #659 第五阶段 B：开发者运维工作台 / 审计 / 账号授权 真实浏览器 e2e。
// 只启动本机静态 dist 与合成 API mock，不启动后端、不连真实库、不发短信、不访问外站。
// Playwright 用仓库 playwright-core + 本机 Edge/Chromium；合成数据，不记录任何凭据。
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
const CODE = '123456';

const ID_MAIN = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1';
const ID_LEGACY = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2';
const ID_SUB_ACTIVE = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa3';
const ID_SUB_DISABLED = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa4';
const ID_SUB_CONFLICT = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa5';
const ID_SUB_EMPTY = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa6';
const ID_SUB_STALE_VIEW = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa8';
const ID_SUB_STALE_EDIT = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa9';
const ID_SUB_STALE_GRANT = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const ID_SUB_STALE_ENABLE = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaab';
const ID_SUB_FORBIDDEN = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaac';

const MAIN_IDENTITY = {
  id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1',
  name: '运维主账号',
  scopes: [
    'api_integration.read',
    'api_integration.create',
    'api_integration.update',
    'developer_access.read',
    'developer_access.update',
    'developer_employee_password.update',
    'developer_overview.read',
    'developer_audit.read',
    'developer_customer_accounts.read',
    'developer_business.read',
  ],
};
const AUDIT_IDENTITY = {
  id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2',
  name: '审计员',
  scopes: ['developer_audit.read'],
};
const DIRECTORY_IDENTITY = {
  id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb3',
  name: '目录员',
  scopes: ['api_integration.read', 'developer_customer_accounts.read'],
};
const NO_ACCESS_IDENTITY = {
  id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb4',
  name: '无权限账号',
  scopes: [],
};

let loggedIn = false;
let currentIdentity = null;
let nextLoginIdentity = null;
let summaryMode = 'healthy';
let nextFailure = null; // { kind: 'status'|'permissions'|'grant', status: 409|428, code: string }
let auditSecondPageHold = null;
let logoutMode = 'ok'; // 'ok' | 'network' | '401' | '403' | '500'
const permissionsForbiddenIds = new Set();

const accounts = [
  {
    id: ID_MAIN,
    name: '主账号甲',
    phone: '138****0001',
    status: 'active',
    createdAt: '2026-12-01T08:00:00.000Z',
    version: 1,
    capabilities: {
      canViewPermissions: false,
      canManageStatus: false,
      canConfigureEmployeePasswordGrant: false,
    },
  },
  {
    id: ID_LEGACY,
    name: '旧账号乙',
    phone: '138****0002',
    status: 'active',
    createdAt: '2026-12-01T08:00:00.000Z',
    version: 3,
    capabilities: {
      canViewPermissions: false,
      canManageStatus: true,
      canConfigureEmployeePasswordGrant: false,
    },
  },
  {
    id: ID_SUB_ACTIVE,
    name: '子账号丙',
    phone: '138****0003',
    status: 'active',
    createdAt: '2026-12-01T08:00:00.000Z',
    version: 5,
    capabilities: {
      canViewPermissions: true,
      canManageStatus: true,
      canConfigureEmployeePasswordGrant: false,
    },
  },
  {
    id: ID_SUB_DISABLED,
    name: '子账号丁',
    phone: '138****0004',
    status: 'disabled',
    createdAt: '2026-12-01T08:00:00.000Z',
    version: 7,
    capabilities: {
      canViewPermissions: true,
      canManageStatus: true,
      canConfigureEmployeePasswordGrant: true,
    },
  },
  {
    id: ID_SUB_CONFLICT,
    name: '子账号戊',
    phone: '138****0005',
    status: 'disabled',
    createdAt: '2026-12-01T08:00:00.000Z',
    version: 9,
    capabilities: {
      canViewPermissions: true,
      canManageStatus: true,
      canConfigureEmployeePasswordGrant: false,
    },
  },
  {
    id: ID_SUB_EMPTY,
    name: '子账号己',
    phone: '138****0006',
    status: 'disabled',
    createdAt: '2026-12-01T08:00:00.000Z',
    version: 11,
    capabilities: {
      canViewPermissions: true,
      canManageStatus: true,
      canConfigureEmployeePasswordGrant: true,
    },
  },
  {
    id: ID_SUB_STALE_VIEW,
    name: '陈旧查看子账号',
    phone: '138****0007',
    status: 'disabled',
    createdAt: '2026-12-01T08:00:00.000Z',
    version: 1,
    capabilities: {
      canViewPermissions: true,
      canManageStatus: true,
      canConfigureEmployeePasswordGrant: false,
    },
  },
  {
    id: ID_SUB_STALE_EDIT,
    name: '陈旧编辑子账号',
    phone: '138****0008',
    status: 'disabled',
    createdAt: '2026-12-01T08:00:00.000Z',
    version: 1,
    capabilities: {
      canViewPermissions: true,
      canManageStatus: true,
      canConfigureEmployeePasswordGrant: false,
    },
  },
  {
    id: ID_SUB_STALE_GRANT,
    name: '陈旧开关子账号',
    phone: '138****0009',
    status: 'disabled',
    createdAt: '2026-12-01T08:00:00.000Z',
    version: 1,
    capabilities: {
      canViewPermissions: true,
      canManageStatus: true,
      canConfigureEmployeePasswordGrant: true,
    },
  },
  {
    id: ID_SUB_STALE_ENABLE,
    name: '陈旧启用子账号',
    phone: '138****0010',
    status: 'disabled',
    createdAt: '2026-12-01T08:00:00.000Z',
    version: 1,
    capabilities: {
      canViewPermissions: true,
      canManageStatus: true,
      canConfigureEmployeePasswordGrant: false,
    },
  },
  {
    id: ID_SUB_FORBIDDEN,
    name: '弹窗无权子账号',
    phone: '138****0011',
    status: 'disabled',
    createdAt: '2026-12-01T08:00:00.000Z',
    version: 2,
    capabilities: {
      canViewPermissions: true,
      canManageStatus: true,
      canConfigureEmployeePasswordGrant: false,
    },
  },
];

const permissionStore = new Map([
  [ID_SUB_ACTIVE, { permissions: ['developer_customer_accounts.read'], canIssueEmployeePassword: false }],
  [
    ID_SUB_DISABLED,
    { permissions: ['api_integration.create', 'developer_customer_accounts.read'], canIssueEmployeePassword: false },
  ],
  [ID_SUB_CONFLICT, { permissions: ['developer_tenants.update'], canIssueEmployeePassword: false }],
  [ID_SUB_EMPTY, { permissions: [], canIssueEmployeePassword: true }],
  [ID_SUB_STALE_VIEW, { permissions: ['developer_tenants.update'], canIssueEmployeePassword: false }],
  [ID_SUB_STALE_EDIT, { permissions: ['developer_tenants.update'], canIssueEmployeePassword: false }],
  [ID_SUB_STALE_GRANT, { permissions: ['developer_tenants.update'], canIssueEmployeePassword: false }],
  [ID_SUB_STALE_ENABLE, { permissions: ['developer_tenants.update'], canIssueEmployeePassword: false }],
  [ID_SUB_FORBIDDEN, { permissions: ['developer_tenants.update'], canIssueEmployeePassword: false }],
]);

function accountById(id) {
  const account = accounts.find((item) => item.id === id);
  assert.ok(account, `账号不存在: ${id}`);
  return account;
}

function snapshotOf(account) {
  const store = permissionStore.get(account.id) ?? {
    permissions: [],
    canIssueEmployeePassword: false,
  };
  return {
    accountId: account.id,
    status: account.status,
    version: account.version,
    permissions: store.permissions,
    canIssueEmployeePassword: store.canIssueEmployeePassword,
  };
}

function summaryBody(mode) {
  const sampledAt = '2026-12-29T10:00:00.000Z';
  const statistics = {
    customersTotal: 3,
    customersEnabled: 2,
    employeesTotal: 11,
    employeesActive: 9,
    recentlyActiveEmployees24h: 2,
    sampledAt,
  };
  const healthyDeployment = {
    status: 'ok',
    capturedAt: '2026-12-29T09:59:00.000Z',
    releases: [
      { version: 'v2026.12.29', releasedAt: '2026-12-29T09:30:00.000Z', commit: 'abc1234' },
    ],
    backups: [{ at: '2026-12-29T09:00:00.000Z', result: 'success' }],
    alerts: [],
    notices: [],
  };
  if (mode === 'warning') {
    return {
      generatedAt: sampledAt,
      statistics,
      service: {
        application: { status: 'reachable', observedAt: sampledAt },
        database: { status: 'ok', sampledAt },
        status: 'degraded',
        notices: ['DEPLOYMENT_ALERT_WARNING'],
      },
      deployment: {
        ...healthyDeployment,
        alerts: [{ code: 'backup_stale', level: 'warning' }],
      },
    };
  }
  if (mode === 'critical') {
    return {
      generatedAt: sampledAt,
      statistics,
      service: {
        application: { status: 'reachable', observedAt: sampledAt },
        database: { status: 'ok', sampledAt },
        status: 'degraded',
        notices: ['DEPLOYMENT_ALERT_CRITICAL', 'DEPLOYMENT_LATEST_BACKUP_FAILED'],
      },
      deployment: {
        ...healthyDeployment,
        backups: [{ at: '2026-12-29T09:00:00.000Z', result: 'failed' }],
        alerts: [{ code: 'deployment_unhealthy', level: 'critical' }],
      },
    };
  }
  if (mode === 'stale') {
    return {
      generatedAt: sampledAt,
      statistics,
      service: {
        application: { status: 'reachable', observedAt: sampledAt },
        database: { status: 'ok', sampledAt },
        status: 'degraded',
        notices: ['DEPLOYMENT_SUMMARY_STALE'],
      },
      deployment: {
        status: 'stale',
        capturedAt: '2026-12-29T07:00:00.000Z',
        releases: [
          { version: 'v2026.12.28', releasedAt: '2026-12-28T09:30:00.000Z', commit: 'def5678' },
        ],
        backups: [{ at: '2026-12-29T06:00:00.000Z', result: 'failed' }],
        alerts: [{ code: 'deployment_unhealthy', level: 'critical' }],
        notices: ['DEPLOYMENT_SUMMARY_STALE'],
      },
    };
  }
  if (mode === 'missing') {
    return {
      generatedAt: sampledAt,
      statistics,
      service: {
        application: { status: 'reachable', observedAt: sampledAt },
        database: { status: 'ok', sampledAt },
        status: 'degraded',
        notices: ['DEPLOYMENT_SUMMARY_MISSING'],
      },
      deployment: {
        status: 'missing',
        capturedAt: null,
        releases: null,
        backups: null,
        alerts: null,
        notices: ['DEPLOYMENT_SUMMARY_MISSING'],
      },
    };
  }
  return {
    generatedAt: sampledAt,
    statistics,
    service: {
      application: { status: 'reachable', observedAt: sampledAt },
      database: { status: 'ok', sampledAt },
      status: 'ok',
      notices: [],
    },
    deployment: healthyDeployment,
  };
}

const auditEvents = [
  {
    occurredAt: '2026-12-29T10:00:00.000Z',
    action: 'developer_overview.workbench.read',
    result: 'success',
    operator: { kind: 'admin', displayName: '运维甲' },
    targetType: 'overview',
    summaryCode: 'overview_read',
    // 越界字段：投影契约不会返回，前端也不得渲染。
    rawChanges: 'SECRET_RAW_CHANGES',
    actorId: 'SECRET_ACTOR_ID',
    ip: '203.0.113.99',
    phone: '13900001234',
  },
  {
    occurredAt: '2026-12-29T09:00:00.000Z',
    action: 'developer_employee_password.employee.issue',
    result: 'fail',
    operator: { kind: 'ops_cli', displayName: '运维 CLI' },
    targetType: 'employee',
    summaryCode: 'employee_password_issued',
  },
  {
    occurredAt: '2026-12-29T08:00:00.000Z',
    action: 'developer_audit.event.list',
    result: 'success',
    operator: { kind: 'admin', displayName: '审计员' },
    targetType: 'audit_log',
    summaryCode: 'audit_read',
  },
];

function deferred() {
  let resolve;
  const promise = new Promise((done) => {
    resolve = done;
  });
  return { promise, resolve };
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
const requests = [];
const bad = [];

const json = (route, status, body) =>
  route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });

await context.route('**/api/**', async (route) => {
  const request = route.request();
  const url = new URL(request.url());
  const method = request.method();
  const path = url.pathname;
  const rawBody = request.postData();
  const parsedBody = rawBody ? JSON.parse(rawBody) : null;
  requests.push({
    method,
    path,
    search: url.search,
    body: parsedBody,
    ifMatch: request.headers()['if-match'],
  });

  if (path.startsWith('/api/v1/auth/')) {
    bad.push(`员工登录端点被调用: ${path}`);
    return json(route, 403, { code: 'FORBIDDEN', message: 'employee auth forbidden' });
  }
  if (
    path.includes('/employee-login-statuses') ||
    path.includes('/login-records') ||
    path.includes('/temporary-password')
  ) {
    bad.push(`第五阶段 C 未接入端点被调用: ${path}`);
    return json(route, 403, { code: 'FORBIDDEN', message: 'phase C forbidden' });
  }

  if (path === '/api/v1/developer/auth/login-options' && method === 'GET') {
    return json(route, 200, { passwordLoginEnabled: false });
  }
  if (path === '/api/v1/developer/auth/code' && method === 'POST') {
    assert.deepEqual(parsedBody, { phone: PHONE });
    return json(route, 200, { sent: true });
  }
  if (path === '/api/v1/developer/auth/login' && method === 'POST') {
    assert.deepEqual(parsedBody, { phone: PHONE, code: CODE });
    assert.ok(nextLoginIdentity, '登录前必须指定合成身份');
    loggedIn = true;
    currentIdentity = nextLoginIdentity;
    return json(route, 200, currentIdentity);
  }
  if (path === '/api/v1/developer/auth/me' && method === 'GET') {
    return loggedIn ? json(route, 200, currentIdentity) : json(route, 401, { code: 'UNAUTHENTICATED', message: 'no session' });
  }
  if (path === '/api/v1/developer/auth/logout' && method === 'POST') {
    if (logoutMode === 'network') return route.abort('failed');
    if (logoutMode === '500') {
      return json(route, 503, { code: 'INTERNAL_ERROR', message: '服务暂不可用' });
    }
    if (logoutMode === '403') {
      return json(route, 403, { code: 'FORBIDDEN', message: '当前会话不能退出' });
    }
    if (logoutMode === '401') {
      loggedIn = false;
      currentIdentity = null;
      return json(route, 401, { code: 'UNAUTHENTICATED', message: '会话已失效' });
    }
    loggedIn = false;
    currentIdentity = null;
    return json(route, 200, { ok: true });
  }

  if (path === '/api/v1/developer/overview' && method === 'GET') {
    if (!loggedIn) return json(route, 401, { code: 'UNAUTHENTICATED', message: 'no session' });
    assert.equal(url.search, '', '工作台 GET 不得携带查询参数');
    return json(route, 200, summaryBody(summaryMode));
  }

  if (path === '/api/v1/developer/audit-logs' && method === 'GET') {
    if (!loggedIn) return json(route, 401, { code: 'UNAUTHENTICATED', message: 'no session' });
    const allowed = new Set(['limit', 'cursor', 'result']);
    const extra = [...url.searchParams.keys()].filter((key) => !allowed.has(key));
    assert.deepEqual(extra, [], `审计查询出现未批准参数: ${extra.join(',')}`);
    assert.equal(url.searchParams.get('limit'), '20');
    const result = url.searchParams.get('result');
    const cursor = url.searchParams.get('cursor');
    let filtered = auditEvents;
    if (result === 'success' || result === 'fail') {
      filtered = auditEvents.filter((event) => event.result === result);
    }
    let items;
    let nextCursor = null;
    if (cursor === 'audit-cursor-2') {
      const gate = auditSecondPageHold;
      if (gate) {
        await gate.promise;
      }
      items = [auditEvents[2]];
    } else if (cursor === null) {
      if (result === 'success') items = filtered;
      else if (result === 'fail') items = filtered;
      else {
        items = filtered.slice(0, 2);
        nextCursor = 'audit-cursor-2';
      }
    } else {
      assert.fail(`未预期审计 cursor: ${cursor}`);
    }
    return json(route, 200, { items, nextCursor });
  }

  if (path === '/api/v1/developer/customers' && method === 'GET') {
    if (!loggedIn) return json(route, 401, { code: 'UNAUTHENTICATED', message: 'no session' });
    return json(route, 200, {
      items: [
        {
          tenantId: 'cccccccc-cccc-4ccc-8ccc-ccccccccccc1',
          name: '目录客户甲',
          status: '启用',
          version: 1,
          owners: [],
        },
      ],
      nextCursor: null,
    });
  }

  if (path === '/api/v1/admin-accounts' && method === 'GET') {
    if (!loggedIn) return json(route, 401, { code: 'UNAUTHENTICATED', message: 'no session' });
    assert.equal(url.search, '?limit=100', '账号列表只允许 limit=100');
    return json(route, 200, { items: accounts, nextCursor: null });
  }
  if (path === '/api/v1/admin-accounts' && method === 'POST') {
    if (!loggedIn) return json(route, 401, { code: 'UNAUTHENTICATED', message: 'no session' });
    assert.deepEqual(Object.keys(parsedBody).sort(), ['name', 'phone']);
    const created = {
      id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa7',
      name: parsedBody.name,
      phone: `138****${String(parsedBody.phone).slice(-4)}`,
      status: 'active',
      createdAt: '2026-12-29T10:00:00.000Z',
      version: 1,
      capabilities: {
        canViewPermissions: false,
        canManageStatus: true,
        canConfigureEmployeePasswordGrant: false,
      },
    };
    accounts.push(created);
    return json(route, 201, created);
  }

  const permissionMatch = path.match(/^\/api\/v1\/admin-accounts\/([^/]+)\/permissions$/);
  if (permissionMatch) {
    if (!loggedIn) return json(route, 401, { code: 'UNAUTHENTICATED', message: 'no session' });
    const id = permissionMatch[1];
    const account = accountById(id);
    if (method === 'GET') {
      assert.equal(request.headers()['if-match'], undefined, 'GET 权限快照不得带 If-Match');
      if (permissionsForbiddenIds.has(id)) {
        return json(route, 403, { code: 'FORBIDDEN', message: '没有读取该账号权限快照的权限' });
      }
      return json(route, 200, snapshotOf(account));
    }
    if (method === 'PATCH') {
      if (nextFailure?.kind === 'permissions') {
        const failure = nextFailure;
        nextFailure = null;
        return json(route, failure.status, { code: failure.code, message: '合成版本冲突' });
      }
      assert.equal(request.headers()['if-match'], `"${account.version}"`, '权限 PATCH If-Match 必须是当前强版本');
      assert.deepEqual(Object.keys(parsedBody).sort(), ['permissions'], '权限 PATCH 只能发送 permissions');
      const previous = permissionStore.get(id) ?? { canIssueEmployeePassword: false };
      permissionStore.set(id, {
        permissions: parsedBody.permissions,
        canIssueEmployeePassword: previous.canIssueEmployeePassword,
      });
      account.version += 1;
      return json(route, 200, snapshotOf(account));
    }
  }

  const grantMatch = path.match(/^\/api\/v1\/admin-accounts\/([^/]+)\/employee-password-grant$/);
  if (grantMatch && method === 'PATCH') {
    if (!loggedIn) return json(route, 401, { code: 'UNAUTHENTICATED', message: 'no session' });
    const id = grantMatch[1];
    const account = accountById(id);
    if (nextFailure?.kind === 'grant') {
      const failure = nextFailure;
      nextFailure = null;
      return json(route, failure.status, { code: failure.code, message: '合成版本冲突' });
    }
    assert.equal(request.headers()['if-match'], `"${account.version}"`, '签发权 PATCH If-Match 必须是当前强版本');
    assert.deepEqual(Object.keys(parsedBody).sort(), ['granted'], '签发权 PATCH 只能发送 granted');
    const previous = permissionStore.get(id) ?? { permissions: [] };
    permissionStore.set(id, {
      permissions: previous.permissions,
      canIssueEmployeePassword: parsedBody.granted === true,
    });
    account.version += 1;
    return json(route, 200, snapshotOf(account));
  }

  const accountMatch = path.match(/^\/api\/v1\/admin-accounts\/([^/]+)$/);
  if (accountMatch && method === 'PATCH') {
    if (!loggedIn) return json(route, 401, { code: 'UNAUTHENTICATED', message: 'no session' });
    const id = accountMatch[1];
    const account = accountById(id);
    if (nextFailure?.kind === 'status') {
      const failure = nextFailure;
      nextFailure = null;
      return json(route, failure.status, { code: failure.code, message: '合成版本冲突' });
    }
    assert.equal(request.headers()['if-match'], `"${account.version}"`, '启停 PATCH If-Match 必须是当前强版本');
    assert.deepEqual(Object.keys(parsedBody).sort(), ['status'], '启停 PATCH 只能发送 status');
    account.status = parsedBody.status;
    account.version += 1;
    if (account.capabilities.canViewPermissions) {
      account.capabilities = {
        ...account.capabilities,
        canConfigureEmployeePasswordGrant: parsedBody.status === 'disabled',
      };
    }
    return json(route, 200, account);
  }

  bad.push(`未预期 API: ${method} ${path}${url.search}`);
  return json(route, 500, { code: 'INTERNAL_ERROR', message: 'unexpected' });
});

const page = await context.newPage();
page.setDefaultTimeout(10_000);
const external = [];
page.on('request', (r) => {
  if (!r.url().startsWith(base) && !r.url().startsWith('data:') && !r.url().startsWith('blob:')) external.push(r.url());
});

async function fillLogin() {
  await page.getByLabel('手机号').fill(PHONE);
  await page.getByLabel('验证码').fill(CODE);
}

async function loginAs(identity) {
  nextLoginIdentity = identity;
  await page.goto(`${base}/developer/login`);
  await page.getByRole('heading', { name: '开发者登录' }).waitFor();
  await fillLogin();
  await page.getByRole('button', { name: '登录并进入后台' }).click();
}

function requestsSince(index) {
  return requests.slice(index);
}

function rowOf(name) {
  return page.getByRole('row').filter({ hasText: name });
}

function logoutRequestCount() {
  return requests.filter(
    (r) => r.method === 'POST' && r.path === '/api/v1/developer/auth/logout',
  ).length;
}

function mutateAccountToStaleActive(id) {
  const account = accountById(id);
  account.status = 'active';
  account.version = 3;
  account.capabilities = {
    canViewPermissions: true,
    canManageStatus: true,
    canConfigureEmployeePasswordGrant: false,
  };
  permissionStore.set(id, {
    permissions: ['developer_tenants.update'],
    canIssueEmployeePassword: false,
  });
}

async function expectStaleSnapshotAborted(name, id, buttonName) {
  mutateAccountToStaleActive(id);
  const patchesBefore = requests.filter(
    (r) => r.method === 'PATCH' && r.path.includes(id),
  ).length;
  const refresh = page.waitForResponse(
    (r) => r.request().method() === 'GET' && new URL(r.url()).pathname === '/api/v1/admin-accounts',
  );
  await rowOf(name).getByRole('button', { name: buttonName, exact: true }).click();
  await refresh;
  await page.getByText(/已重新加载最新名册，请重新核对/).waitFor();
  assert.equal(await page.getByRole('dialog').count(), 0, `${name} 过时快照必须关闭旧弹窗`);
  assert.equal(
    requests.filter((r) => r.method === 'PATCH' && r.path.includes(id)).length,
    patchesBefore,
    `${name} 过时快照不得提交任何 PATCH`,
  );
  assert.equal(await rowOf(name).getByRole('button', { name: '编辑权限', exact: true }).count(), 0);
  assert.equal(await rowOf(name).getByRole('button', { name: '配置签发权', exact: true }).count(), 0);
  assert.equal(await rowOf(name).getByRole('button', { name: '启用', exact: true }).count(), 0);
}

try {
  // ===== 1. 未登录访问私有工作台：明示登录入口，零工作台请求 =====
  await page.goto(`${base}/developer/overview`);
  await page.getByText('需要登录开发者后台').waitFor();
  await page.getByRole('button', { name: '去开发者登录' }).click();
  await page.waitForURL('**/developer/login');
  assert.equal(
    requests.filter((r) => r.path === '/api/v1/developer/overview').length,
    0,
    '未登录不得请求工作台数据',
  );

  // ===== 2. 可读工作台优先落点 + 摘要/服务状态与统计真实展示 =====
  let mark = requests.length;
  await loginAs(MAIN_IDENTITY);
  await page.waitForURL('**/developer/overview');
  await page.getByRole('heading', { name: '运维工作台' }).waitFor();
  await page.getByText('客户总数').waitFor();
  let bodyText = await page.locator('body').innerText();
  assert.match(bodyText, /客户总数/);
  assert.match(bodyText, /启用客户/);
  assert.match(bodyText, /员工总数/);
  assert.match(bodyText, /最近 24 小时活跃在职员工/);
  assert.match(bodyText, /统计时点：2026-12-29 18:00:00/);
  assert.match(bodyText, /v2026\.12\.29/);
  assert.match(bodyText, /abc1234/);
  assert.match(bodyText, /无服务降级提示/);
  assert.equal(
    requestsSince(mark).filter((r) => r.path === '/api/v1/developer/overview' && r.method === 'GET').length,
    1,
  );
  assert.equal(
    requestsSince(mark).filter((r) => r.path === '/api/v1/developer/customers').length,
    0,
    '工作台落点不得请求客户目录',
  );
  await page.getByRole('link', { name: '工作台' }).waitFor();
  await page.getByRole('link', { name: '审计' }).waitFor();
  await page.getByRole('link', { name: '管理员名册' }).waitFor();
  await page.getByRole('link', { name: '客户目录' }).waitFor();
  await page.getByRole('link', { name: '业务只读' }).waitFor();

  // 2b) 刷新 → warning：deployment 仍 ok/notices=[]，但 service 降级并展示告警。
  summaryMode = 'warning';
  await Promise.all([
    page.waitForResponse(
      (r) => r.request().method() === 'GET' && new URL(r.url()).pathname === '/api/v1/developer/overview',
    ),
    page.getByRole('button', { name: '刷新', exact: true }).click(),
  ]);
  await page.getByText('存在警告级别告警').waitFor();
  await page.getByText('降级', { exact: true }).waitFor();
  await page.getByText('备份过期').waitFor();
  assert.match(await page.locator('body').innerText(), /当前告警/);
  assert.equal(
    requests.filter((r) => r.path === '/api/v1/developer/overview' && r.method === 'GET').length,
    2,
  );

  // 2c) 刷新 → critical + 最新备份失败。
  summaryMode = 'critical';
  await Promise.all([
    page.waitForResponse(
      (r) => r.request().method() === 'GET' && new URL(r.url()).pathname === '/api/v1/developer/overview',
    ),
    page.getByRole('button', { name: '刷新', exact: true }).click(),
  ]);
  await page.getByText('存在严重级别告警').waitFor();
  await page.getByText('最新一次备份失败').waitFor();
  await page.getByText('部署异常').waitFor();
  assert.ok((await page.locator('body').innerText()).includes('失败'));

  // 2d) 刷新 → stale：摘要自身过期，旧告警只在「快照告警」区，不冒充当前故障。
  summaryMode = 'stale';
  await Promise.all([
    page.waitForResponse(
      (r) => r.request().method() === 'GET' && new URL(r.url()).pathname === '/api/v1/developer/overview',
    ),
    page.getByRole('button', { name: '刷新', exact: true }).click(),
  ]);
  await page.getByText('快照告警（旧数据，非当前故障）').waitFor();
  await page.getByText('摘要已过时（非当前状态）').first().waitFor();
  assert.equal(await page.getByText('存在严重级别告警').count(), 0, '过时快照旧告警不得显示为当前服务降级原因');
  assert.equal(await page.getByText('当前告警', { exact: true }).count(), 0, '过时快照不得显示为当前告警');
  assert.ok(
    (await page.locator('body').innerText()).includes('摘要已过时：以下为旧快照内容，不代表当前告警、备份或发布状态。'),
  );

  // 2e) 刷新 → missing：缺失不得当成健康，版本/备份/告警均未知。
  summaryMode = 'missing';
  await Promise.all([
    page.waitForResponse(
      (r) => r.request().method() === 'GET' && new URL(r.url()).pathname === '/api/v1/developer/overview',
    ),
    page.getByRole('button', { name: '刷新', exact: true }).click(),
  ]);
  await page.getByText('摘要文件缺失').first().waitFor();
  await page.getByText('未知：摘要不可用，无法确认备份状态。').waitFor();
  await page.getByText('未知：摘要不可用，无法确认告警状态。').waitFor();
  assert.equal(await page.getByText('v2026.12.29').count(), 0, '缺失摘要不得残留旧发布版本');
  await page.getByText('缺失', { exact: true }).first().waitFor();
  assert.ok((await page.locator('body').innerText()).includes('摘要不可用，不能视为健康'));

  // ===== 3. 管理员名册：能力位 + scope 双门禁、逐项确认、强版本与冲突重载 =====
  await page.getByRole('link', { name: '管理员名册' }).click();
  await page.waitForURL('**/developer');
  await page.getByRole('heading', { name: '管理员账号' }).waitFor();
  await page.getByText('主账号甲').waitFor();
  const accountsGetCountBefore = requests.filter(
    (r) => r.method === 'GET' && r.path === '/api/v1/admin-accounts',
  ).length;

  assert.equal(await rowOf('主账号甲').getByRole('button', { name: '停用', exact: true }).count(), 0);
  assert.equal(await rowOf('主账号甲').getByRole('button', { name: '查看权限', exact: true }).count(), 0);

  assert.equal(await rowOf('旧账号乙').getByRole('button', { name: '停用', exact: true }).count(), 1);
  assert.equal(await rowOf('旧账号乙').getByRole('button', { name: '查看权限', exact: true }).count(), 0);
  assert.equal(await rowOf('旧账号乙').getByRole('button', { name: '配置签发权', exact: true }).count(), 0);

  assert.equal(await rowOf('子账号丙').getByRole('button', { name: '查看权限', exact: true }).count(), 1);
  assert.equal(await rowOf('子账号丙').getByRole('button', { name: '编辑权限', exact: true }).count(), 0);
  assert.equal(await rowOf('子账号丙').getByRole('button', { name: '停用', exact: true }).count(), 1);

  assert.equal(await rowOf('子账号丁').getByRole('button', { name: '查看权限', exact: true }).count(), 1);
  assert.equal(await rowOf('子账号丁').getByRole('button', { name: '编辑权限', exact: true }).count(), 1);
  assert.equal(await rowOf('子账号丁').getByRole('button', { name: '配置签发权', exact: true }).count(), 1);
  assert.equal(await rowOf('子账号丁').getByRole('button', { name: '启用', exact: true }).count(), 1);

  // 3a) 启用态只能查看只读快照：GET 无 If-Match，复选框禁用，无保存按钮。
  await rowOf('子账号丙').getByRole('button', { name: '查看权限', exact: true }).click();
  const readDialog = page.getByRole('dialog', { name: '权限快照' });
  await readDialog.waitFor();
  await readDialog.getByRole('checkbox', { name: /developer_customer_accounts\.read/ }).waitFor();
  assert.equal(
    await readDialog.getByRole('checkbox', { name: /developer_customer_accounts\.read/ }).isDisabled(),
    true,
  );
  assert.equal(await readDialog.getByRole('button', { name: '确认保存权限', exact: true }).count(), 0);
  const activePermGet = requests.filter(
    (r) => r.method === 'GET' && r.path === `/api/v1/admin-accounts/${ID_SUB_ACTIVE}/permissions`,
  );
  assert.equal(activePermGet.length, 1);
  assert.equal(activePermGet[0].ifMatch, undefined);
  await readDialog.getByRole('button', { name: '关闭', exact: true }).click();
  await readDialog.waitFor({ state: 'detached' });

  // 3a-2) 最新快照复核 accountId/status/version/operator：旧行 v1 与最新 active v3 不一致时，
  // 查看/编辑/签发开关/启用前预检都必须废弃旧弹窗与缓存、重取名册并提示核对，零 PATCH。
  await expectStaleSnapshotAborted('陈旧查看子账号', ID_SUB_STALE_VIEW, '查看权限');
  await expectStaleSnapshotAborted('陈旧编辑子账号', ID_SUB_STALE_EDIT, '编辑权限');
  await expectStaleSnapshotAborted('陈旧开关子账号', ID_SUB_STALE_GRANT, '配置签发权');
  await expectStaleSnapshotAborted('陈旧启用子账号', ID_SUB_STALE_ENABLE, '启用');

  // 3b) 停用态编辑七项权限：严格权限体、强 If-Match、保存后刷新列表与版本，不联动其他开关。
  await rowOf('子账号丁').getByRole('button', { name: '编辑权限', exact: true }).click();
  const editDialog = page.getByRole('dialog', { name: '编辑账号权限' });
  await editDialog.waitFor();
  const checkRead = editDialog.getByRole('checkbox', { name: /developer_customer_accounts\.read/ });
  await checkRead.waitFor();
  assert.equal(await checkRead.isChecked(), true);
  const checkTenantUpdate = editDialog.getByRole('checkbox', { name: /developer_tenants\.update/ });
  await checkRead.click();
  await checkTenantUpdate.click();
  const permissionPatchBefore = requests.filter(
    (r) => r.method === 'PATCH' && r.path.includes(`/${ID_SUB_DISABLED}/permissions`),
  ).length;
  const listRefresh1 = page.waitForResponse(
    (r) => r.request().method() === 'GET' && new URL(r.url()).pathname === '/api/v1/admin-accounts',
  );
  await editDialog.getByRole('button', { name: '确认保存权限', exact: true }).click();
  await editDialog.waitFor({ state: 'detached' });
  await listRefresh1;
  const permPatches = requests.filter(
    (r) => r.method === 'PATCH' && r.path.includes(`/${ID_SUB_DISABLED}/permissions`),
  );
  assert.equal(permPatches.length, permissionPatchBefore + 1);
  const permPatch = permPatches.at(-1);
  assert.equal(permPatch.ifMatch, '"7"');
  assert.deepEqual(permPatch.body, {
    permissions: ['api_integration.create', 'developer_tenants.update'],
  });
  assert.equal(
    requests.filter((r) => r.method === 'PATCH' && r.path === `/api/v1/admin-accounts/${ID_SUB_DISABLED}`).length,
    0,
    '保存权限不得隐式联动启停',
  );
  assert.equal(
    requests.filter(
      (r) => r.method === 'PATCH' && r.path === `/api/v1/admin-accounts/${ID_SUB_DISABLED}/employee-password-grant`,
    ).length,
    0,
    '保存权限不得隐式联动签发权开关',
  );
  await page.getByText(/已保存账号「子账号丁」的七项权限/).waitFor();

  // 3c) 独立签发权开关：读取当前状态后确认，只发 granted；强 If-Match 用最新版本。
  await rowOf('子账号丁').getByRole('button', { name: '配置签发权', exact: true }).click();
  const grantDialog = page.getByRole('dialog', { name: '配置员工临时密码签发权' });
  await grantDialog.waitFor();
  await grantDialog.getByText('未开启').waitFor();
  assert.equal(
    requests.filter(
      (r) => r.method === 'PATCH' && r.path === `/api/v1/admin-accounts/${ID_SUB_DISABLED}/employee-password-grant`,
    ).length,
    0,
    '打开签发权确认前不得提前 PATCH',
  );
  const listRefresh2 = page.waitForResponse(
    (r) => r.request().method() === 'GET' && new URL(r.url()).pathname === '/api/v1/admin-accounts',
  );
  await grantDialog.getByRole('button', { name: '确认开启签发权', exact: true }).click();
  await grantDialog.waitFor({ state: 'detached' });
  await listRefresh2;
  const grantPatches = requests.filter(
    (r) => r.method === 'PATCH' && r.path === `/api/v1/admin-accounts/${ID_SUB_DISABLED}/employee-password-grant`,
  );
  assert.equal(grantPatches.length, 1);
  assert.equal(grantPatches[0].ifMatch, '"8"');
  assert.deepEqual(grantPatches[0].body, { granted: true });
  assert.equal(
    requests.filter((r) => r.method === 'PATCH' && r.path.includes(`/${ID_SUB_DISABLED}/permissions`)).length,
    permissionPatchBefore + 1,
    '签发权开关不得隐式修改七项权限',
  );
  await page.getByText(/已开启账号「子账号丁」的员工临时密码签发权/).waitFor();

  // 3d) 空集允许保存撤权，但绝不能被启用：首次加载空快照后点击启停不再发 PATCH。
  await rowOf('子账号己').getByRole('button', { name: '编辑权限', exact: true }).click();
  const emptyDialog = page.getByRole('dialog', { name: '编辑账号权限' });
  await emptyDialog.waitFor();
  await emptyDialog.getByText(/当前权限集为空/).waitFor();
  const listRefresh3 = page.waitForResponse(
    (r) => r.request().method() === 'GET' && new URL(r.url()).pathname === '/api/v1/admin-accounts',
  );
  await emptyDialog.getByRole('button', { name: '确认保存权限', exact: true }).click();
  await emptyDialog.waitFor({ state: 'detached' });
  await listRefresh3;
  const emptyPatches = requests.filter(
    (r) => r.method === 'PATCH' && r.path.includes(`/${ID_SUB_EMPTY}/permissions`),
  );
  assert.equal(emptyPatches.length, 1);
  assert.equal(emptyPatches[0].ifMatch, '"11"');
  assert.deepEqual(emptyPatches[0].body, { permissions: [] });
  await rowOf('子账号己').getByRole('button', { name: '启用', exact: true }).click();
  await page.getByText(/当前权限集为空，允许撤权但不能启用/).waitFor();
  assert.equal(
    requests.filter((r) => r.method === 'PATCH' && r.path === `/api/v1/admin-accounts/${ID_SUB_EMPTY}`).length,
    0,
    '空权限集不得被启用',
  );
  assert.equal(await page.getByRole('dialog', { name: '启用账号' }).count(), 0);

  // 3e) 非空子账号启用：未缓存权限时先 GET 权限快照核对，再显式确认；只发 status。
  await rowOf('子账号戊').getByRole('button', { name: '启用', exact: true }).click();
  const confirmEnable = page.getByRole('dialog', { name: '启用账号' });
  await confirmEnable.waitFor();
  assert.equal(
    requests.filter((r) => r.method === 'GET' && r.path === `/api/v1/admin-accounts/${ID_SUB_CONFLICT}/permissions`).length,
    1,
    '启用预置子账号前必须先核对权限集',
  );
  const listRefresh4 = page.waitForResponse(
    (r) => r.request().method() === 'GET' && new URL(r.url()).pathname === '/api/v1/admin-accounts',
  );
  await confirmEnable.getByRole('button', { name: '确认启用', exact: true }).click();
  await confirmEnable.waitFor({ state: 'detached' });
  await listRefresh4;
  const enablePatches = requests.filter(
    (r) => r.method === 'PATCH' && r.path === `/api/v1/admin-accounts/${ID_SUB_CONFLICT}`,
  );
  assert.equal(enablePatches.length, 1);
  assert.equal(enablePatches[0].ifMatch, '"9"');
  assert.deepEqual(enablePatches[0].body, { status: 'active' });
  assert.equal(
    requests.filter((r) => r.method === 'PATCH' && r.path.includes(`/${ID_SUB_CONFLICT}/`)).length,
    0,
    '启停不得隐式修改权限或签发权',
  );

  // 3f) 409 / 428：只发一次 PATCH，不自动重送；重新加载最新列表并提示核对。
  nextFailure = { kind: 'status', status: 409, code: 'VERSION_CONFLICT' };
  await rowOf('旧账号乙').getByRole('button', { name: '停用', exact: true }).click();
  const confirmDisable = page.getByRole('dialog', { name: '停用账号' });
  await confirmDisable.waitFor();
  const conflictRefresh1 = page.waitForResponse(
    (r) => r.request().method() === 'GET' && new URL(r.url()).pathname === '/api/v1/admin-accounts',
  );
  await confirmDisable.getByRole('button', { name: '确认停用', exact: true }).click();
  await confirmDisable.waitFor({ state: 'detached' });
  await conflictRefresh1;
  await page.getByText(/账号版本已变化，已重新加载最新账号状态/).waitFor();
  assert.equal(
    requests.filter((r) => r.method === 'PATCH' && r.path === `/api/v1/admin-accounts/${ID_LEGACY}`).length,
    1,
    '409 后不得自动重送',
  );

  await rowOf('子账号丁').getByRole('button', { name: '编辑权限', exact: true }).click();
  const editConflictDialog = page.getByRole('dialog', { name: '编辑账号权限' });
  await editConflictDialog.waitFor();
  nextFailure = { kind: 'permissions', status: 428, code: 'PRECONDITION_REQUIRED' };
  const conflictRefresh2 = page.waitForResponse(
    (r) => r.request().method() === 'GET' && new URL(r.url()).pathname === '/api/v1/admin-accounts',
  );
  await editConflictDialog.getByRole('button', { name: '确认保存权限', exact: true }).click();
  await editConflictDialog.waitFor({ state: 'detached' });
  await conflictRefresh2;
  assert.equal(
    requests.filter((r) => r.method === 'PATCH' && r.path.includes(`/${ID_SUB_DISABLED}/permissions`)).length,
    permissionPatchBefore + 2,
    '428 后不得自动重送权限 PATCH',
  );

  // 3g) 新建普通账号兼容：严格 name/phone，成功后刷新列表。
  await page.getByRole('button', { name: '新建账号', exact: true }).click();
  const createDialog = page.getByRole('dialog', { name: '新建账号' });
  await createDialog.waitFor();
  await createDialog.locator('input[name="account-name"]').fill('新账号庚');
  await createDialog.locator('input[name="account-phone"]').fill('13800009001');
  const createRefresh = page.waitForResponse(
    (r) => r.request().method() === 'GET' && new URL(r.url()).pathname === '/api/v1/admin-accounts',
  );
  await createDialog.getByRole('button', { name: '保存', exact: true }).click();
  await createDialog.waitFor({ state: 'detached' });
  await createRefresh;
  await rowOf('新账号庚').waitFor();
  const createPosts = requests.filter((r) => r.method === 'POST' && r.path === '/api/v1/admin-accounts');
  assert.equal(createPosts.length, 1);
  assert.deepEqual(createPosts[0].body, { name: '新账号庚', phone: '13800009001' });
  assert.ok(accountsGetCountBefore >= 1);

  // 3h) 打开权限弹窗时遇到 403：关停弹窗、清空旧名册/创建表单/提示，不残留可操作内容，零 PATCH。
  permissionsForbiddenIds.add(ID_SUB_FORBIDDEN);
  const forbiddenPatchesBefore = requests.filter(
    (r) => r.method === 'PATCH' && r.path.includes(ID_SUB_FORBIDDEN),
  ).length;
  await rowOf('弹窗无权子账号').getByRole('button', { name: '编辑权限', exact: true }).click();
  await page.getByText('未获操作权限').waitFor();
  assert.equal(await page.getByRole('dialog').count(), 0, '403 后不得残留权限弹窗');
  assert.equal(await page.getByText('主账号甲').count(), 0, '403 后不得残留旧名册数据');
  assert.equal(await page.getByRole('button', { name: '新建账号', exact: true }).count(), 0);
  assert.equal(
    requests.filter((r) => r.method === 'PATCH' && r.path.includes(ID_SUB_FORBIDDEN)).length,
    forbiddenPatchesBefore,
  );
  permissionsForbiddenIds.delete(ID_SUB_FORBIDDEN);
  await page.goto(`${base}/developer`);
  await page.getByRole('heading', { name: '管理员账号' }).waitFor();
  await rowOf('主账号甲').waitFor();

  // ===== 4. 统一开发者退出：断网/5xx/403 不得假成功，立即清屏、重试成功才回登录 =====
  const logoutBefore = logoutRequestCount();
  logoutMode = 'network';
  await page.getByRole('button', { name: '退出开发者登录', exact: true }).click();
  await page.getByText(/未确认退出，请勿离开设备/).waitFor();
  await page.getByRole('button', { name: '重试退出', exact: true }).waitFor();
  assert.equal(page.url(), `${base}/developer`, '退出未确认不得跳走或假装成功');
  assert.equal(await page.getByText('主账号甲').count(), 0, '退出尝试必须立即清屏隔离旧数据');
  assert.equal(await page.getByRole('button', { name: '新建账号', exact: true }).count(), 0);
  assert.equal(await page.getByRole('navigation', { name: '开发者后台导航' }).count(), 0);
  assert.equal(await page.getByRole('heading', { name: '开发者登录' }).count(), 0);
  assert.equal(logoutRequestCount(), logoutBefore + 1);
  await page.waitForTimeout(180);
  assert.equal(logoutRequestCount(), logoutBefore + 1, '退出失败不得自动重试');

  await page.getByRole('button', { name: '重试退出', exact: true }).click();
  await page.getByText(/未确认退出，请勿离开设备/).waitFor();
  await page.waitForTimeout(100);
  assert.equal(logoutRequestCount(), logoutBefore + 2);
  assert.equal(page.url(), `${base}/developer`);

  logoutMode = '500';
  await page.getByRole('button', { name: '重试退出', exact: true }).click();
  await page.getByText(/未确认退出，请勿离开设备/).waitFor();
  await page.waitForTimeout(100);
  assert.equal(logoutRequestCount(), logoutBefore + 3);
  assert.equal(page.url(), `${base}/developer`, '5xx 不得当作已退出');
  assert.equal(await page.getByRole('heading', { name: '开发者登录' }).count(), 0);

  // 明确 401（会话已失效）才可视为已退出，回到独立登录页。
  logoutMode = '401';
  await page.getByRole('button', { name: '重试退出', exact: true }).click();
  await page.waitForURL('**/developer/login');
  await page.getByRole('heading', { name: '开发者登录' }).waitFor();
  assert.equal(logoutRequestCount(), logoutBefore + 4);
  logoutMode = 'ok';
  assert.equal(await page.getByText('主账号甲').count(), 0, '注销后旧账号列表必须消失');

  // ===== 4b. 无入口账户的退出同样不得假成功，失败警告 + 重试成功才回登录表单 =====
  mark = requests.length;
  nextLoginIdentity = NO_ACCESS_IDENTITY;
  await fillLogin();
  await page.getByRole('button', { name: '登录并进入后台' }).click();
  await page.getByRole('heading', { name: '无可访问功能' }).waitFor();
  await page.getByText(/当前开发者账号没有可访问的运维功能/).waitFor();
  const noAccessRequests = requestsSince(mark).filter(
    (r) =>
      r.path === '/api/v1/developer/overview' ||
      r.path === '/api/v1/developer/audit-logs' ||
      r.path === '/api/v1/admin-accounts' ||
      r.path === '/api/v1/developer/customers' ||
      r.path === '/api/v1/developer/business/tenants',
  );
  assert.deepEqual(noAccessRequests, [], '无可访问项不得请求任何无权数据');
  const noAccessLogoutBefore = logoutRequestCount();
  logoutMode = 'network';
  await page.getByRole('button', { name: '退出开发者登录', exact: true }).click();
  await page.getByText(/未确认退出，请勿离开设备/).waitFor();
  await page.getByRole('button', { name: '重试退出', exact: true }).waitFor();
  assert.equal(await page.getByRole('heading', { name: '开发者登录' }).count(), 0, '无入口退出失败不得回登录表单');
  assert.equal(await page.getByText(/已退出/).count(), 0, '无入口退出失败不得提示已退出');
  assert.equal(await page.getByRole('button', { name: '退出开发者登录', exact: true }).count(), 0);
  assert.equal(logoutRequestCount(), noAccessLogoutBefore + 1);
  await page.waitForTimeout(150);
  assert.equal(logoutRequestCount(), noAccessLogoutBefore + 1);

  logoutMode = '403';
  await page.getByRole('button', { name: '重试退出', exact: true }).click();
  await page.getByText(/未确认退出，请勿离开设备/).waitFor();
  await page.waitForTimeout(100);
  assert.equal(await page.getByRole('heading', { name: '开发者登录' }).count(), 0, '403 不得假装退出成功');
  assert.equal(logoutRequestCount(), noAccessLogoutBefore + 2);

  logoutMode = 'ok';
  await page.getByRole('button', { name: '重试退出', exact: true }).click();
  await page.getByRole('heading', { name: '开发者登录' }).waitFor();
  assert.equal(logoutRequestCount(), noAccessLogoutBefore + 3);
  assert.equal(await page.getByText(/未确认退出/).count(), 0);
  await page.getByLabel('手机号').waitFor();

  // ===== 5. 仅目录读者仍落到客户目录，且不请求工作台/审计/名册 =====
  mark = requests.length;
  await loginAs(DIRECTORY_IDENTITY);
  await page.waitForURL('**/developer/customers');
  await page.getByText('目录客户甲').waitFor();
  assert.equal(await page.getByRole('link', { name: '业务只读' }).count(), 0, '无 business.read 不显示业务只读');
  assert.equal(await page.getByRole('link', { name: '管理员名册' }).count(), 1);
  const directoryRequests = requestsSince(mark).filter(
    (r) =>
      r.method === 'GET' &&
      !r.path.startsWith('/api/v1/developer/auth/') &&
      r.path !== '/api/v1/developer/customers',
  );
  assert.deepEqual(directoryRequests, [], '仅目录读者不得请求其他无权数据');
  const directoryLogoutBefore = logoutRequestCount();
  logoutMode = '401';
  await page.getByRole('button', { name: '退出开发者登录', exact: true }).click();
  await page.waitForURL('**/developer/login');
  await page.getByRole('heading', { name: '开发者登录' }).waitFor();
  assert.equal(logoutRequestCount(), directoryLogoutBefore + 1);
  logoutMode = 'ok';
  assert.equal(await page.getByText('目录客户甲').count(), 0);

  // ===== 6. 审计：仅脱敏投影、结果筛选、有界游标分页无串页、无权限零请求 =====
  mark = requests.length;
  await loginAs(AUDIT_IDENTITY);
  await page.waitForURL('**/developer/audit-logs');
  await page.getByRole('heading', { name: '运维审计' }).waitFor();
  await page.getByText('运维甲').waitFor();
  await page.getByText('运维 CLI').first().waitFor();
  assert.equal(await page.getByRole('link', { name: '业务只读' }).count(), 0, '审计单权限不显示业务只读');
  assert.equal(await page.getByRole('link', { name: '审计' }).count(), 1);
  const auditFirst = requestsSince(mark).filter((r) => r.path === '/api/v1/developer/audit-logs');
  assert.equal(auditFirst.length, 1);
  assert.equal(auditFirst[0].method, 'GET');
  const auditUrl = new URL(`http://x${auditFirst[0].search}`);
  assert.equal(auditUrl.searchParams.get('limit'), '20');
  assert.equal(auditUrl.searchParams.get('result'), null);
  assert.equal(auditUrl.searchParams.get('cursor'), null);
  const auditText = await page.locator('body').innerText();
  for (const sentinel of ['SECRET_RAW_CHANGES', 'SECRET_ACTOR_ID', '203.0.113.99', '13900001234']) {
    assert.equal(auditText.includes(sentinel), false, `审计页面不得展示越界字段: ${sentinel}`);
  }
  assert.match(auditText, /developer_overview\.workbench\.read/);
  assert.match(auditText, /查看运维工作台/);

  // 结果筛选：失败 → 只发 result=fail / limit=20，无 cursor；成功事件清掉。
  await Promise.all([
    page.waitForResponse((r) => {
      const u = new URL(r.url());
      return u.pathname === '/api/v1/developer/audit-logs' && u.searchParams.get('result') === 'fail';
    }),
    page.getByRole('button', { name: '失败', exact: true }).click(),
  ]);
  await page.getByText('运维 CLI').first().waitFor();
  assert.equal(await page.getByText('运维甲').count(), 0);
  const failReq = requests.filter((r) => r.path === '/api/v1/developer/audit-logs').at(-1);
  assert.equal(failReq.search, '?limit=20&result=fail');

  // 回到全部：第 1 批有下一页；挂起第 2 批响应时旧页行必须立即清掉，响应后不串页。
  await Promise.all([
    page.waitForResponse((r) => {
      const u = new URL(r.url());
      return u.pathname === '/api/v1/developer/audit-logs' && u.searchParams.get('result') === null;
    }),
    page.getByRole('button', { name: '全部', exact: true }).click(),
  ]);
  await page.getByText('运维甲').waitFor();
  const gate = deferred();
  auditSecondPageHold = gate;
  await page.getByRole('button', { name: '下一批', exact: true }).click();
  await page.getByText('运维甲').waitFor({ state: 'detached' });
  gate.resolve();
  auditSecondPageHold = null;
  await page.getByText('审计员').waitFor();
  assert.equal(await page.getByText('运维甲').count(), 0, '翻页时上一批行不得残留');
  assert.equal(await page.getByText('运维 CLI').count(), 0);
  const secondReq = requests.filter((r) => r.path === '/api/v1/developer/audit-logs').at(-1);
  assert.equal(secondReq.search, '?cursor=audit-cursor-2&limit=20');
  await page.getByRole('button', { name: '上一批', exact: true }).click();
  await page.getByText('运维甲').waitFor();

  // 无审计权限的私有页：不请求工作台/名册数据；直接访问工作台/名册也零越权请求。
  mark = requests.length;
  await page.goto(`${base}/developer/overview`);
  await page.getByText('未获查看权限').waitFor();
  assert.equal(await page.getByText('工作台', { exact: true }).count(), 0);
  await page.goto(`${base}/developer`);
  await page.getByText('没有开发者控制台权限').waitFor();
  const forbiddenRequests = requestsSince(mark).filter(
    (r) =>
      r.path === '/api/v1/developer/overview' ||
      r.path === '/api/v1/admin-accounts' ||
      r.path === '/api/v1/developer/audit-logs',
  );
  assert.deepEqual(forbiddenRequests, [], '无权限页面不得请求对应数据');

  assert.deepEqual(bad, [], `越界请求: ${bad.join('; ')}`);
  assert.deepEqual(external, [], `发生外站请求: ${external.join('; ')}`);
  console.log(
    'developer-ops e2e passed: overview states/refresh → accounts capability+scope gates, permissions/grant/status confirms, empty-permission enable block, 409/428 reload no retry, create, logout/identity isolation → directory landing isolation → audit filter/cursor pagination/no leakage/forbidden zero requests',
  );
} finally {
  await context.close();
  await browser.close();
  server.close();
}
