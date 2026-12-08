import { describe, expect, it } from 'vitest';
import { ApiClient, ApiError } from './client';
import { createDeveloperCustomersApi } from './developer-customers';

/**
 * #600 F1：只读目录 API 接线形状测试。
 * - 真实后端路径与 query 编码（keyword/limit/cursor）；
 * - 两家客户的员工请求分别按各自 tenantId 构造；
 * - 401/403 以 ApiError 上抛，不回退假数据、不落到员工登录、不发业务 customer 请求。
 */

interface Call {
  url: string;
  init: RequestInit;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function apiWith(fetchImpl: typeof fetch, calls: Call[]) {
  const client = new ApiClient({
    baseUrl: '/api/v1',
    fetchImpl: async (input, init) => {
      calls.push({ url: String(input), init: init ?? {} });
      return fetchImpl(input as RequestInfo, init);
    },
  });
  return createDeveloperCustomersApi(client);
}

const TENANT_A = '11111111-1111-4111-8111-111111111111';
const TENANT_B = '22222222-2222-4222-8222-222222222222';

describe('developer-customers API 接线', () => {
  it('目录请求打真实端点并编码 keyword/limit/cursor', async () => {
    const calls: Call[] = [];
    const api = apiWith(async () => jsonResponse({ items: [], nextCursor: null }), calls);
    const page = await api.listCustomers({ keyword: '甲客户', limit: 20, cursor: 'abc+/=' });
    expect(page).toEqual({ items: [], nextCursor: null });

    expect(calls).toHaveLength(1);
    const url = new URL(calls[0]!.url, 'https://qingdan.example');
    expect(url.pathname).toBe('/api/v1/developer/customers');
    expect(url.searchParams.get('limit')).toBe('20');
    expect(url.searchParams.get('cursor')).toBe('abc+/=');
    expect(url.searchParams.get('keyword')).toBe('甲客户');
    expect(calls[0]!.init.credentials).toBe('include');
    expect(calls[0]!.init.method).toBe('GET');
  });

  it('两家客户的员工请求分别按各自 tenantId 构造', async () => {
    const calls: Call[] = [];
    const api = apiWith(
      async () => jsonResponse({ items: [], nextCursor: null }),
      calls,
    );
    await api.listEmployees(TENANT_A, { keyword: '老板' });
    await api.listEmployees(TENANT_B, { limit: 5 });

    const paths = calls.map((c) => new URL(c.url, 'https://qingdan.example').pathname);
    expect(paths).toEqual([
      `/api/v1/developer/customers/${TENANT_A}/employees`,
      `/api/v1/developer/customers/${TENANT_B}/employees`,
    ]);
    expect(new URL(calls[0]!.url, 'https://qingdan.example').searchParams.get('keyword')).toBe('老板');
    expect(new URL(calls[1]!.url, 'https://qingdan.example').searchParams.get('limit')).toBe('5');
    for (const call of calls) expect(call.init.credentials).toBe('include');
  });

  it('401 上抛 ApiError，不回退假数据也不发其它请求', async () => {
    const calls: Call[] = [];
    const api = apiWith(
      async () => jsonResponse({ code: 'UNAUTHENTICATED', message: '开发者账号或凭证无效' }, 401),
      calls,
    );
    await expect(api.listCustomers()).rejects.toMatchObject({ code: 'UNAUTHENTICATED', status: 401 });
    await expect(api.listCustomers()).rejects.toBeInstanceOf(ApiError);
    expect(calls).toHaveLength(2);
    for (const call of calls) {
      expect(new URL(call.url, 'https://qingdan.example').pathname).toBe('/api/v1/developer/customers');
    }
  });

  it('403 上抛 ApiError，且全程不请求业务 customer 接口', async () => {
    const calls: Call[] = [];
    const api = apiWith(
      async () => jsonResponse({ code: 'FORBIDDEN', message: '未授予该开发者操作权限' }, 403),
      calls,
    );
    await expect(api.listCustomers()).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
    await expect(api.listEmployees(TENANT_A)).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
    expect(calls).toHaveLength(2);
    for (const call of calls) {
      const path = new URL(call.url, 'https://qingdan.example').pathname;
      expect(path.startsWith('/api/v1/developer/customers')).toBe(true);
      expect(path).not.toBe('/api/v1/customers');
    }
  });

  it('响应原样返回契约结构：多/无 owners、掩码与个人状态不被改写', async () => {    const payload = {
      items: [
        {
          tenantId: TENANT_A,
          name: '甲客户',
          status: '启用',
          version: 1,
          owners: [
            { id: 'o1', name: '张老板', phoneMasked: '189****1001', status: '在职' },
            { id: 'o2', name: '李老板', phoneMasked: '189****1002', status: '停用' },
          ],
        },
        { tenantId: TENANT_B, name: '乙客户', status: '停用', version: 4, owners: [] },
      ],
      nextCursor: null,
    };
    const calls: Call[] = [];
    const api = apiWith(async () => jsonResponse(payload), calls);
    await expect(api.listCustomers()).resolves.toEqual(payload);
    expect(JSON.stringify(calls)).not.toContain('18900001001');
  });

  it('身份与启停：只打独立开发者端点，PATCH 带强 If-Match，body 只有 status', async () => {
    const calls: Call[] = [];
    const api = apiWith(async (input) => {
      const path = new URL(String(input), 'https://qingdan.example').pathname;
      if (path.endsWith('/status')) {
        return jsonResponse({
          id: 'e1', tenantId: TENANT_A, name: '甲员工', phoneMasked: '189****2001',
          status: '停用', isOwner: false, version: 3,
        });
      }
      return jsonResponse({ id: 'a1', name: '开发甲', scopes: ['developer_customer_accounts.read'] });
    }, calls);

    await expect(api.getMe()).resolves.toMatchObject({ name: '开发甲' });
    await expect(api.setEmployeeStatus(TENANT_A, 'e1', { status: '停用' }, 2)).resolves.toMatchObject({
      status: '停用',
      version: 3,
    });

    const paths = calls.map((c) => new URL(c.url, 'https://qingdan.example').pathname);
    // 不碰员工 /auth/me，也不碰业务 customer 接口。
    expect(paths).toEqual([
      '/api/v1/developer/auth/me',
      `/api/v1/developer/customers/${TENANT_A}/employees/e1/status`,
    ]);
    expect(calls[1]!.init.method).toBe('PATCH');
    expect(calls[1]!.init.credentials).toBe('include');
    expect(new Headers(calls[1]!.init.headers).get('If-Match')).toBe('"2"');
    expect(JSON.parse(String(calls[1]!.init.body))).toEqual({ status: '停用' });
  });

  it('新建员工：候选走 GET employee-options，创建走 POST employees，body 只有四个字段且不带 If-Match', async () => {
    const calls: Call[] = [];
    const api = apiWith(async (input) => {
      const path = new URL(String(input), 'https://qingdan.example').pathname;
      if (path.endsWith('/employee-options')) {
        return jsonResponse({
          companies: [{ id: 'c1c1c1c1-1111-4111-8111-111111111111', name: '合成公司' }],
          positions: [{ id: 'p1p1p1p1-1111-4111-8111-111111111111', name: '合成岗位' }],
        });
      }
      return jsonResponse({
        id: 'e9', tenantId: TENANT_A, name: '新员工', phoneMasked: '189****2009',
        status: '在职', isOwner: false, version: 1,
      }, 201);
    }, calls);

    await api.getEmployeeOptions(TENANT_A);
    await api.createEmployee(TENANT_A, {
      name: '新员工',
      phone: '18900002009',
      companyIds: ['c1c1c1c1-1111-4111-8111-111111111111'],
      positionIds: ['p1p1p1p1-1111-4111-8111-111111111111'],
    });

    const paths = calls.map((c) => new URL(c.url, 'https://qingdan.example').pathname);
    expect(paths).toEqual([
      `/api/v1/developer/customers/${TENANT_A}/employee-options`,
      `/api/v1/developer/customers/${TENANT_A}/employees`,
    ]);
    expect(calls[0]!.init.method).toBe('GET');
    expect(calls[1]!.init.method).toBe('POST');
    expect(new Headers(calls[1]!.init.headers).get('If-Match')).toBeNull();
    expect(JSON.parse(String(calls[1]!.init.body))).toEqual({
      name: '新员工',
      phone: '18900002009',
      companyIds: ['c1c1c1c1-1111-4111-8111-111111111111'],
      positionIds: ['p1p1p1p1-1111-4111-8111-111111111111'],
    });
  });

  it('新开客户 POST 无 If-Match；整户 summary/status 路径与强 ETag 正确', async () => {
    const calls: Call[] = [];
    const responses: unknown[] = [
      {
        tenantId: TENANT_A,
        name: '合成客户',
        status: '启用',
        version: 1,
        company: { id: 'c1c1c1c1-1111-4111-8111-111111111111', name: '首家公司', code: '0001' },
        position: { id: 'p1p1p1p1-1111-4111-8111-111111111111', name: '普通员工' },
        owner: {
          id: 'e1e1e1e1-1111-4111-8111-111111111111',
          employeeNo: '000001',
          name: '老板',
          phoneMasked: '189****0001',
          status: '在职',
          version: 1,
        },
      },
      { tenantId: TENANT_A, version: 1, totalEmployees: 3, activeEmployees: 2, disabledEmployees: 1 },
      { tenantId: TENANT_A, name: '合成客户', status: '停用', version: 2 },
    ];
    const api = apiWith(async () => jsonResponse(responses[calls.length - 1]), calls);

    await api.createCustomer({ name: '合成客户', companyName: '首家公司', ownerName: '老板', phone: '18900001234' });
    await api.getTenantSummary(TENANT_A);
    await api.setTenantStatus(TENANT_A, '停用', 1);

    expect(calls[0]!.url).toBe('/api/v1/developer/customers');
    expect(calls[0]!.init.method).toBe('POST');
    expect(new Headers(calls[0]!.init.headers).get('If-Match')).toBeNull();
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({
      name: '合成客户',
      companyName: '首家公司',
      ownerName: '老板',
      phone: '18900001234',
    });
    expect(new URL(calls[1]!.url, 'https://x').pathname).toBe(
      `/api/v1/developer/customers/${TENANT_A}/status-summary`,
    );
    expect(new URL(calls[2]!.url, 'https://x').pathname).toBe(
      `/api/v1/developer/customers/${TENANT_A}/status`,
    );
    expect(calls[2]!.init.method).toBe('PATCH');
    expect(new Headers(calls[2]!.init.headers).get('If-Match')).toBe('"1"');
    expect(JSON.parse(String(calls[2]!.init.body))).toEqual({ status: '停用' });
  });

  it('改名：客户/员工各打 PATCH name 端点，body 只有 name，If-Match 用目标当前版本', async () => {
    const calls: Call[] = [];
    const responses = [
      { tenantId: TENANT_A, name: '改名客户', version: 4 },
      { id: 'e1e1e1e1-1111-4111-8111-111111111111', tenantId: TENANT_A, name: '改名员工', phoneMasked: '189****0001', status: '在职', isOwner: false, version: 7 },
    ];
    const api = apiWith(async () => jsonResponse(responses[calls.length - 1]), calls);

    await api.renameCustomer(TENANT_A, '改名客户', 3);
    await api.renameEmployee(TENANT_A, 'e1e1e1e1-1111-4111-8111-111111111111', '改名员工', 6);

    expect(new URL(calls[0]!.url, 'https://x').pathname).toBe(`/api/v1/developer/customers/${TENANT_A}/name`);
    expect(new URL(calls[1]!.url, 'https://x').pathname).toBe(
      `/api/v1/developer/customers/${TENANT_A}/employees/e1e1e1e1-1111-4111-8111-111111111111/name`,
    );
    for (const call of calls) {
      expect(call.init.method).toBe('PATCH');
      expect(JSON.parse(String(call.init.body))).toEqual({ name: call === calls[0] ? '改名客户' : '改名员工' });
    }
    expect(new Headers(calls[0]!.init.headers).get('If-Match')).toBe('"3"');
    expect(new Headers(calls[1]!.init.headers).get('If-Match')).toBe('"6"');
  });
});
