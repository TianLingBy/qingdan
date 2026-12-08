import { describe, expect, it } from 'vitest';
import { ApiClient } from './client';
import { createDeveloperAuthApi } from './developer-auth';

/** 开发者独立登录 API：只打契约路径、只传契约字段、携带 Cookie。 */

interface Call {
  url: string;
  init: RequestInit;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

function apiWith(fetchImpl: typeof fetch, calls: Call[]) {
  const client = new ApiClient({
    baseUrl: '/api/v1',
    fetchImpl: async (input, init) => {
      calls.push({ url: String(input), init: init ?? {} });
      return fetchImpl(input as RequestInfo, init);
    },
  });
  return createDeveloperAuthApi(client);
}

const IDENTITY = { id: 'a1', name: '开发甲', scopes: ['developer_customer_accounts.read'] };

describe('developer-auth API', () => {
  it('code/login/logout/me 打真实端点，body 只有契约字段且带 cookie', async () => {
    const calls: Call[] = [];
    const responses = [{ sent: true }, IDENTITY, { ok: true }, IDENTITY];
    const api = apiWith(async () => jsonResponse(responses[calls.length - 1]), calls);

    await api.sendCode('18900000001');
    await api.login({ phone: '18900000001', code: '123456' });
    await api.logout();
    await api.me();

    expect(calls.map((c) => c.url)).toEqual([
      '/api/v1/developer/auth/code',
      '/api/v1/developer/auth/login',
      '/api/v1/developer/auth/logout',
      '/api/v1/developer/auth/me',
    ]);
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({ phone: '18900000001' });
    expect(JSON.parse(String(calls[1]!.init.body))).toEqual({ phone: '18900000001', code: '123456' });
    expect(calls[1]!.init.method).toBe('POST');
    expect(calls[3]!.init.method).toBe('GET');
    for (const call of calls) {
      expect(call.init.credentials).toBe('include');
      expect(new Headers(call.init.headers).get('Authorization')).toBeNull();
    }
  });

  it('401/429 上抛 ApiError，不回退任何身份', async () => {
    const calls: Call[] = [];
    const api = apiWith(async () => jsonResponse({ code: 'UNAUTHENTICATED', message: 'x' }, 401), calls);
    await expect(api.login({ phone: '18900000001', code: '000000' })).rejects.toMatchObject({ status: 401 });
    const api2 = apiWith(async () => jsonResponse({ code: 'RATE_LIMITED', message: 'x' }, 429), []);
    await expect(api2.sendCode('18900000001')).rejects.toMatchObject({ status: 429 });
  });
});
