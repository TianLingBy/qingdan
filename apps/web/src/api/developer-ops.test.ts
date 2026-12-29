import { describe, expect, it, vi } from 'vitest';
import { ApiClient, ApiError } from './client';
import { createDeveloperOpsApi } from './developer-ops';

/**
 * #659 第五阶段 A：开发者运维 API 客户端（仅真实契约接线与合成响应，不做页面）。
 *
 * 覆盖 8 条端点：工作台概览、审计列表、员工登录状态/记录、权限快照 GET/PATCH、
 * 独立签发权开关 PATCH、单个员工临时密码签发 POST。
 */

const TENANT = '11111111-1111-4111-8111-111111111111';
const EMPLOYEE = '22222222-2222-4222-8222-222222222222';
const ACCOUNT = '33333333-3333-4333-8333-333333333333';
const OTHER_ACCOUNT = '44444444-4444-4444-8444-444444444444';
const SYNTHETIC_TEMP_PASSWORD = 'synthetic-temp-password-only';

interface Call {
  url: string;
  init: RequestInit;
}

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

function makeApi(fetchImpl: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>, newRequestId = () => 'req-test') {
  const calls: Call[] = [];
  const client = new ApiClient({
    baseUrl: '/api/v1',
    newRequestId,
    fetchImpl: (input, init) => {
      calls.push({ url: String(input), init: init ?? {} });
      return fetchImpl(input, init);
    },
  });
  return { api: createDeveloperOpsApi(client), calls };
}

const overviewPayload = {
  generatedAt: '2026-12-29T10:00:00.000Z',
  statistics: {
    customersTotal: 2,
    customersEnabled: 1,
    employeesTotal: 5,
    employeesActive: 4,
    recentlyActiveEmployees24h: 2,
    sampledAt: '2026-12-29T10:00:00.000Z',
  },
  service: {
    application: { status: 'reachable', observedAt: '2026-12-29T10:00:00.000Z' },
    database: { status: 'ok', sampledAt: '2026-12-29T10:00:00.000Z' },
    status: 'ok',
    notices: [],
  },
  deployment: {
    status: 'ok',
    capturedAt: '2026-12-29T09:59:00.000Z',
    releases: [],
    backups: [{ at: '2026-12-29T08:00:00.000Z', result: 'success' }],
    alerts: [],
    notices: [],
  },
};

const auditPage = {
  items: [
    {
      occurredAt: '2026-12-29T10:00:00.000Z',
      action: 'developer_overview.workbench.read',
      result: 'success',
      operator: { kind: 'admin', displayName: '合成运维' },
      targetType: 'overview',
      summaryCode: 'overview_read',
    },
  ],
  nextCursor: 'audit-next',
};

const loginStatusPage = {
  items: [
    {
      id: EMPLOYEE,
      tenantId: TENANT,
      name: '合成员工',
      phoneMasked: '138****0001',
      status: '在职',
      isOwner: false,
      version: 3,
      passwordState: 'changed',
      passwordExpiresAt: null,
      hasSuccessfulLogin: true,
      lastSuccessfulLoginAt: '2026-12-29T09:00:00.000Z',
      lastSeenAt: '2026-12-29T09:10:00.000Z',
    },
  ],
  nextCursor: 'status-next',
};

const loginRecordList = {
  items: [{ issuedAt: '2026-12-29T09:00:00.000Z', status: 'active' }],
};

const permissionsPayload = {
  accountId: ACCOUNT,
  status: 'disabled',
  version: 4,
  permissions: ['api_integration.create', 'developer_customer_accounts.read'],
  canIssueEmployeePassword: true,
};

const issuedPayload = {
  tenantId: TENANT,
  employeeId: EMPLOYEE,
  version: 5,
  temporaryPassword: SYNTHETIC_TEMP_PASSWORD,
  expiresAt: '2026-12-30T10:00:00.000Z',
};

function expectNoCacheBypass(call: Call): void {
  expect(call.init.credentials).toBe('include');
  const headers = new Headers(call.init.headers);
  expect(headers.get('authorization')).toBeNull();
  expect(headers.get('idempotency-key')).toBeNull();
}

describe('developer-ops API 接线（8 条真实契约）', () => {
  it('工作台概览 GET：只打真实端点，无 query/If-Match，支持 AbortSignal，原样返回聚合', async () => {
    const { api, calls } = makeApi(async () => jsonResponse(overviewPayload));
    const controller = new AbortController();
    const result = await api.getOverview({ signal: controller.signal });

    expect(result).toEqual(overviewPayload);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe('/api/v1/developer/overview');
    expect(calls[0]!.init.method).toBe('GET');
    expect(new Headers(calls[0]!.init.headers).get('If-Match')).toBeNull();
    expect(calls[0]!.init.signal).toBeInstanceOf(AbortSignal);
    expectNoCacheBypass(calls[0]!);
  });

  it('审计列表 GET：有界分页/result 筛选/游标编码准确，不发送未传或额外参数', async () => {
    const { api, calls } = makeApi(async () => jsonResponse(auditPage));
    await api.listAuditEvents();
    await api.listAuditEvents({
      limit: 20,
      cursor: 'audit+/=',
      result: 'fail',
      page: 1,
    } as never);

    expect(calls).toHaveLength(2);
    expect(calls[0]!.url).toBe('/api/v1/developer/audit-logs');
    expect(calls[0]!.init.method).toBe('GET');
    expect(new Headers(calls[0]!.init.headers).get('If-Match')).toBeNull();
    expectNoCacheBypass(calls[0]!);

    const url = new URL(calls[1]!.url, 'https://qingdan.example');
    expect(url.pathname).toBe('/api/v1/developer/audit-logs');
    expect(url.searchParams.get('limit')).toBe('20');
    expect(url.searchParams.get('cursor')).toBe('audit+/=');
    expect(url.searchParams.get('result')).toBe('fail');
    expect(url.searchParams.has('page')).toBe(false);
    expectNoCacheBypass(calls[1]!);
  });

  it('员工登录状态 GET：双授权只读端点形状、keyword/limit/cursor 白名单编码，不含 If-Match', async () => {
    const { api, calls } = makeApi(async () => jsonResponse(loginStatusPage));
    const result = await api.listEmployeeLoginStatuses(TENANT, {
      keyword: '合成',
      limit: 10,
      cursor: 'status-cur',
      extra: 'ignored',
    } as never);

    expect(result).toEqual(loginStatusPage);
    expect(calls).toHaveLength(1);
    const url = new URL(calls[0]!.url, 'https://qingdan.example');
    expect(url.pathname).toBe(`/api/v1/developer/customers/${TENANT}/employee-login-statuses`);
    expect(url.searchParams.get('keyword')).toBe('合成');
    expect(url.searchParams.get('limit')).toBe('10');
    expect(url.searchParams.get('cursor')).toBe('status-cur');
    expect(url.searchParams.has('extra')).toBe(false);
    expect(calls[0]!.init.method).toBe('GET');
    expect(new Headers(calls[0]!.init.headers).get('If-Match')).toBeNull();
    expectNoCacheBypass(calls[0]!);
  });

  it('员工登录记录 GET：只传有界 limit，不传 cursor，路径含租户与单员工标识', async () => {
    const { api, calls } = makeApi(async () => jsonResponse(loginRecordList));
    const result = await api.listEmployeeLoginRecords(TENANT, EMPLOYEE, {
      limit: 5,
      cursor: 'should-not-send',
      result: 'fail',
    } as never);

    expect(result).toEqual(loginRecordList);
    expect(calls).toHaveLength(1);
    const url = new URL(calls[0]!.url, 'https://qingdan.example');
    expect(url.pathname).toBe(
      `/api/v1/developer/customers/${TENANT}/employees/${EMPLOYEE}/login-records`,
    );
    expect(url.searchParams.get('limit')).toBe('5');
    expect(url.searchParams.has('cursor')).toBe(false);
    expect(url.searchParams.has('result')).toBe(false);
    expect(calls[0]!.init.method).toBe('GET');
    expect(new Headers(calls[0]!.init.headers).get('If-Match')).toBeNull();
    expectNoCacheBypass(calls[0]!);
  });

  it('权限快照 GET：无 If-Match/无 body，PATH 编码并保留契约结构', async () => {
    const { api, calls } = makeApi(async () => jsonResponse(permissionsPayload));
    const result = await api.getAccountPermissions(ACCOUNT);

    expect(result).toEqual(permissionsPayload);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe(`/api/v1/admin-accounts/${ACCOUNT}/permissions`);
    expect(calls[0]!.init.method).toBe('GET');
    expect(calls[0]!.init.body).toBeUndefined();
    expect(new Headers(calls[0]!.init.headers).get('If-Match')).toBeNull();
    expectNoCacheBypass(calls[0]!);
  });

  it('权限修改 PATCH：强 If-Match + 完整权限体，严格不透传调用方额外属性', async () => {
    const { api, calls } = makeApi(async () => jsonResponse(permissionsPayload));
    await api.updateAccountPermissions(
      ACCOUNT,
      {
        permissions: ['api_integration.create', 'developer_customer_accounts.read'],
        version: 99,
        status: 'active',
        extra: 'ignored',
      } as never,
      7,
    );

    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe(`/api/v1/admin-accounts/${ACCOUNT}/permissions`);
    expect(calls[0]!.init.method).toBe('PATCH');
    expect(new Headers(calls[0]!.init.headers).get('If-Match')).toBe('"7"');
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({
      permissions: ['api_integration.create', 'developer_customer_accounts.read'],
    });
    expectNoCacheBypass(calls[0]!);
  });

  it('独立签发权开关 PATCH：强 If-Match + 仅 granted 布尔，不影响七项权限体', async () => {
    const { api, calls } = makeApi(async () => jsonResponse({ ...permissionsPayload, version: 5 }));
    await api.setEmployeePasswordGrant(
      ACCOUNT,
      { granted: false, permissions: ['developer_tenants.create'], extra: true } as never,
      4,
    );

    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe(`/api/v1/admin-accounts/${ACCOUNT}/employee-password-grant`);
    expect(calls[0]!.init.method).toBe('PATCH');
    expect(new Headers(calls[0]!.init.headers).get('If-Match')).toBe('"4"');
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({ granted: false });
    expectNoCacheBypass(calls[0]!);
  });

  it('单员工临时密码签发 POST：单目标路径 + 强 If-Match + 仅 confirm:true，不重试/不落幂等键/不回显到 URL', async () => {
    const fetchImpl = vi.fn(async () => jsonResponse(issuedPayload));
    const { api, calls } = makeApi(fetchImpl);
    const result = await api.issueTemporaryEmployeePassword(
      TENANT,
      EMPLOYEE,
      {
        confirm: true,
        temporaryPassword: 'ignored-extra',
        tenantId: OTHER_ACCOUNT,
        confirm2: true,
      } as never,
      4,
    );

    expect(result).toEqual(issuedPayload);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(calls).toHaveLength(1);
    const url = new URL(calls[0]!.url, 'https://qingdan.example');
    expect(url.pathname).toBe(
      `/api/v1/developer/customers/${TENANT}/employees/${EMPLOYEE}/temporary-password`,
    );
    expect(url.search).toBe('');
    expect(calls[0]!.init.method).toBe('POST');
    expect(new Headers(calls[0]!.init.headers).get('If-Match')).toBe('"4"');
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({ confirm: true });
    const headers = new Headers(calls[0]!.init.headers);
    expect(headers.get('Idempotency-Key')).toBeNull();
    expect(headers.get('Authorization')).toBeNull();
    expect(String(calls[0]!.url)).not.toContain(SYNTHETIC_TEMP_PASSWORD);
    expect(calls[0]!.init.credentials).toBe('include');
  });

  it('签发显式确认缺失或 false 时拒绝且不发任何请求', async () => {
    const fetchImpl = vi.fn(async () => jsonResponse(issuedPayload));
    const { api, calls } = makeApi(fetchImpl);
    await expect(
      api.issueTemporaryEmployeePassword(TENANT, EMPLOYEE, { confirm: false } as never, 2),
    ).rejects.toMatchObject({ code: 'VALIDATION_FAILED', status: 0 });
    await expect(
      api.issueTemporaryEmployeePassword(TENANT, EMPLOYEE, undefined as never, 2),
    ).rejects.toMatchObject({ code: 'VALIDATION_FAILED', status: 0 });
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(calls).toHaveLength(0);
  });

  it('401/403/409/428 全部以 ApiError 上抛，不重试、不回退员工端点或假数据', async () => {
    for (const [status, code] of [
      [401, 'UNAUTHENTICATED'],
      [403, 'FORBIDDEN'],
      [409, 'VERSION_CONFLICT'],
      [428, 'PRECONDITION_REQUIRED'],
    ] as const) {
      const fetchImpl = vi.fn(async () => jsonResponse({ code, message: '合成错误' }, status));
      const { api, calls } = makeApi(fetchImpl);
      const error = await api
        .issueTemporaryEmployeePassword(TENANT, EMPLOYEE, { confirm: true }, 3)
        .catch((e: unknown) => e);
      expect(error).toBeInstanceOf(ApiError);
      expect(error).toMatchObject({ status, code });
      expect(fetchImpl).toHaveBeenCalledTimes(1);
      expect(calls).toHaveLength(1);
      expect(new URL(calls[0]!.url, 'https://qingdan.example').pathname).toBe(
        `/api/v1/developer/customers/${TENANT}/employees/${EMPLOYEE}/temporary-password`,
      );
    }
  });

  it('8 条读取/写入既有独立开发者会话：401/403 不只读接口回退，写操作不自动重试', async () => {
    const forbidden = vi.fn(async () => jsonResponse({ code: 'FORBIDDEN', message: '未授权' }, 403));
    const { api, calls } = makeApi(forbidden);
    await expect(api.getOverview()).rejects.toMatchObject({ status: 403, code: 'FORBIDDEN' });
    await expect(api.listAuditEvents()).rejects.toMatchObject({ status: 403, code: 'FORBIDDEN' });
    await expect(api.listEmployeeLoginStatuses(TENANT)).rejects.toMatchObject({
      status: 403,
      code: 'FORBIDDEN',
    });
    await expect(api.listEmployeeLoginRecords(TENANT, EMPLOYEE)).rejects.toMatchObject({
      status: 403,
      code: 'FORBIDDEN',
    });
    await expect(api.getAccountPermissions(ACCOUNT)).rejects.toMatchObject({
      status: 403,
      code: 'FORBIDDEN',
    });
    await expect(
      api.updateAccountPermissions(ACCOUNT, { permissions: [] }, 2),
    ).rejects.toMatchObject({ status: 403, code: 'FORBIDDEN' });
    await expect(
      api.setEmployeePasswordGrant(ACCOUNT, { granted: true }, 2),
    ).rejects.toMatchObject({ status: 403, code: 'FORBIDDEN' });
    expect(forbidden).toHaveBeenCalledTimes(7);
    expect(calls).toHaveLength(7);
    for (const call of calls) {
      const path = new URL(call.url, 'https://qingdan.example').pathname;
      expect(path.startsWith('/api/v1/developer/') || path.startsWith('/api/v1/admin-accounts/')).toBe(
        true,
      );
      expect(path).not.toContain('/api/v1/auth/');
      expect(path).not.toContain('/api/v1/employee');
    }
  });

  it('旧 admin-accounts 客户端保持兼容：列表/新建/启停路径与强 ETag 不变，并返回 capabilities', async () => {
    const calls: Call[] = [];
    const account = {
      id: ACCOUNT,
      name: '合成账号',
      phone: '138****0001',
      status: 'disabled' as const,
      createdAt: '2026-12-29T10:00:00.000Z',
      version: 6,
      capabilities: {
        canViewPermissions: true,
        canManageStatus: true,
        canConfigureEmployeePasswordGrant: false,
      },
    };
    const client = new ApiClient({
      baseUrl: '/api/v1',
      fetchImpl: async (input, init) => {
        calls.push({ url: String(input), init: init ?? {} });
        if (init?.method === 'GET') {
          return jsonResponse({ items: [account], nextCursor: null });
        }
        return jsonResponse(account);
      },
    });
    const { createAdminAccountsApi } = await import('./admin-accounts');
    const adminApi = createAdminAccountsApi(client);
    const page = await adminApi.list({ cursor: 'cur-1', limit: 5 });
    expect(page.items[0]?.capabilities).toEqual(account.capabilities);
    expect(calls[0]!.url).toBe('/api/v1/admin-accounts?cursor=cur-1&limit=5');
    expect(calls[0]!.init.method).toBe('GET');
    expect(new Headers(calls[0]!.init.headers).get('If-Match')).toBeNull();
    expectNoCacheBypass(calls[0]!);

    const created = await adminApi.create({
      name: '合成账号',
      phone: '13800000001',
      extra: 'ignored',
    } as never);
    expect(created.capabilities).toEqual(account.capabilities);
    expect(calls[1]!.url).toBe('/api/v1/admin-accounts');
    expect(calls[1]!.init.method).toBe('POST');
    expect(JSON.parse(String(calls[1]!.init.body))).toEqual({
      name: '合成账号',
      phone: '13800000001',
    });
    expectNoCacheBypass(calls[1]!);

    const updated = await adminApi.setStatus(ACCOUNT, 'disabled', 6);
    expect(updated.capabilities).toEqual(account.capabilities);
    expect(calls[2]!.url).toBe(`/api/v1/admin-accounts/${ACCOUNT}`);
    expect(calls[2]!.init.method).toBe('PATCH');
    expect(new Headers(calls[2]!.init.headers).get('If-Match')).toBe('"6"');
    expect(JSON.parse(String(calls[2]!.init.body))).toEqual({ status: 'disabled' });
    expectNoCacheBypass(calls[2]!);
  });
});
