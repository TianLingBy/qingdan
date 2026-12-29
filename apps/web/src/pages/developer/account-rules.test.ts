import { describe, expect, it, vi } from 'vitest';
import { createAdminAccountsApi } from '../../api/admin-accounts';
import { ApiClient } from '../../api/client';
import { hasErrors, maskPhone, normalizeAccountForm, validateAccountForm } from './account-rules';

function jsonResponse(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: { 'content-type': 'application/json', 'x-request-id': 'req-test' },
  });
}

function makeApi() {
  const fetchImpl = vi.fn(async (_url?: unknown, _init?: RequestInit) =>
    jsonResponse({ items: [], nextCursor: null }),
  );
  const api = createAdminAccountsApi(
    new ApiClient({
      baseUrl: '/api/v1',
      fetchImpl: fetchImpl as unknown as typeof fetch,
      newRequestId: () => 'req-test',
    }),
  );
  return { api, fetchImpl };
}

describe('validateAccountForm', () => {
  it('合法输入没有错误', () => {
    expect(validateAccountForm({ name: '张三', phone: '13800000002' })).toEqual({});
  });

  it('姓名为空或超长都报错', () => {
    expect(validateAccountForm({ name: '   ', phone: '13800000002' }).name).toBe('请填写姓名');
    expect(validateAccountForm({ name: '字'.repeat(21), phone: '13800000002' }).name).toMatch(/最多 20/);
  });

  it('手机号为空、位数不对、重复都报错', () => {
    expect(validateAccountForm({ name: '张三', phone: '' }).phone).toBe('请填写手机号');
    expect(validateAccountForm({ name: '张三', phone: '1380000' }).phone).toMatch(/11 位/);
    expect(
      validateAccountForm({ name: '张三', phone: '138 0000 0001' }, [{ phone: '13800000001' }]).phone,
    ).toBe('该手机号已有账号');
  });

  it('服务端脱敏手机号不参与前端重复判断（交给后端 409 兜底）', () => {
    expect(
      validateAccountForm({ name: '张三', phone: '13800000001' }, [{ phone: '138****0001' }]).phone,
    ).toBeUndefined();
  });

  it('规整输入：姓名去空白，手机号去 +86 和空格', () => {
    expect(normalizeAccountForm({ name: ' 李四 ', phone: '+86 138-0000-0003' })).toEqual({
      name: '李四',
      phone: '13800000003',
    });
  });

  it('hasErrors / maskPhone', () => {
    expect(hasErrors({})).toBe(false);
    expect(hasErrors({ name: 'x' })).toBe(true);
    expect(maskPhone('13800000001')).toBe('138****0001');
    expect(maskPhone('138****0001')).toBe('138****0001');
  });
});

describe('admin-accounts 真接口（独立开发者会话）', () => {
  it('列表 / 新建 / 启停打真实契约路径，启停带强 ETag', async () => {
    const { api, fetchImpl } = makeApi();

    await api.list({ limit: 100 });
    await api.create({ name: '张三', phone: '13800000002' });
    await api.setStatus('a1', 'disabled', 3);

    const calls = fetchImpl.mock.calls as unknown as [string, RequestInit][];
    expect(calls[0]?.[0]).toBe('/api/v1/admin-accounts?limit=100');
    expect(calls[0]?.[1]?.method).toBe('GET');
    expect(calls[1]?.[0]).toBe('/api/v1/admin-accounts');
    expect(calls[1]?.[1]?.method).toBe('POST');
    expect(JSON.parse(String(calls[1]?.[1]?.body))).toEqual({ name: '张三', phone: '13800000002' });
    expect(calls[2]?.[0]).toBe('/api/v1/admin-accounts/a1');
    expect(calls[2]?.[1]?.method).toBe('PATCH');
    expect(new Headers(calls[2]?.[1]?.headers).get('If-Match')).toBe('"3"');
    expect(JSON.parse(String(calls[2]?.[1]?.body))).toEqual({ status: 'disabled' });
  });

  it('响应带上 capabilities 三个只读能力位，且新建严格只发 name/phone', async () => {
    const account = {
      id: 'a1',
      name: '张三',
      phone: '138****0002',
      status: 'active',
      createdAt: '2026-12-29T10:00:00.000Z',
      version: 1,
      capabilities: {
        canViewPermissions: false,
        canManageStatus: true,
        canConfigureEmployeePasswordGrant: false,
      },
    };
    const fetchImpl = vi.fn(async (_url?: unknown, _init?: RequestInit) =>
      jsonResponse(account, 201),
    );
    const api = createAdminAccountsApi(
      new ApiClient({
        baseUrl: '/api/v1',
        fetchImpl: fetchImpl as unknown as typeof fetch,
        newRequestId: () => 'req-test',
      }),
    );
    const input = { name: '张三', phone: '13800000002', canCreate: true, extra: 'ignored' };
    const created = await api.create(input as never);
    expect(created.capabilities).toEqual(account.capabilities);
    const calls = fetchImpl.mock.calls as unknown as [string, RequestInit][];
    expect(calls[0]?.[0]).toBe('/api/v1/admin-accounts');
    expect(calls[0]?.[1]?.method).toBe('POST');
    expect(JSON.parse(String(calls[0]?.[1]?.body))).toEqual({
      name: '张三',
      phone: '13800000002',
    });
  });
});
