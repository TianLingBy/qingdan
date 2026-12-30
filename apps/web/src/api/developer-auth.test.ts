import { describe, expect, it } from 'vitest';
import { ApiClient } from './client';
import { createDeveloperAuthApi } from './developer-auth';

/** 开发者运维认证 API：只打真实契约路径、只传契约字段、携带独立 Cookie。 */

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

const IDENTITY = {
  id: '11111111-1111-4111-8111-111111111111',
  name: '开发甲',
  scopes: ['developer_customer_accounts.read'],
};
const NEXT = { status: 'totp_required' as const };
const SETUP = { secret: 'JBSWY3DPEHPK3PXP', otpauthUri: 'otpauth://totp/Qingdan:dev?secret=JBSWY3DPEHPK3PXP' };
const RECOVERY_CODES = Array.from({ length: 10 }, (_, index) => `ABCD-EFGH-${String(index).padStart(4, '0')}`);

describe('developer-auth API', () => {
  it('运维密码登录只返回下一步，首改 body 只发 newPassword，且带 HttpOnly Cookie 不发送 Authorization', async () => {
    const calls: Call[] = [];
    const responses = [
      { passwordLoginEnabled: true },
      NEXT,
      { status: 'enrollment_required' },
      { ok: true },
      IDENTITY,
    ];
    const api = apiWith(async () => jsonResponse(responses[calls.length - 1]), calls);

    await expect(api.loginOptions()).resolves.toEqual({ passwordLoginEnabled: true });
    await expect(api.passwordLogin({ phone: '18900000001', password: 'temp-pass-9' })).resolves.toEqual(NEXT);
    await expect(api.passwordChange({ newPassword: 'final-pass-9' })).resolves.toEqual({
      status: 'enrollment_required',
    });
    await expect(api.logout()).resolves.toEqual({ ok: true });
    await expect(api.me()).resolves.toEqual(IDENTITY);

    expect(calls.map((call) => call.url)).toEqual([
      '/api/v1/developer/auth/login-options',
      '/api/v1/developer/auth/password/login',
      '/api/v1/developer/auth/password/change',
      '/api/v1/developer/auth/logout',
      '/api/v1/developer/auth/me',
    ]);
    expect(calls[0]?.init.method ?? 'GET').toBe('GET');
    expect(calls[1]?.init.method).toBe('POST');
    expect(calls[2]?.init.method).toBe('POST');
    expect(JSON.parse(String(calls[1]!.init.body))).toEqual({
      phone: '18900000001',
      password: 'temp-pass-9',
    });
    expect(JSON.parse(String(calls[2]!.init.body))).toEqual({ newPassword: 'final-pass-9' });
    expect(String(calls[2]!.init.body)).not.toContain('phone');
    expect(String(calls[2]!.init.body)).not.toContain('currentPassword');
    for (const call of calls) {
      expect(call.init.credentials).toBe('include');
      expect(new Headers(call.init.headers).get('Authorization')).toBeNull();
      expect(new Headers(call.init.headers).get('X-Developer-Interaction')).toBeNull();
    }
  });

  it('接通 8 个 MFA 客户端：路径、方法、严格字段与凭据均符合契约（动态码保留前导零）', async () => {
    const calls: Call[] = [];
    const responses = [
      SETUP,
      { status: 'enrollment_ack_required', recoveryCodes: RECOVERY_CODES },
      { status: 'enrollment_required' },
      { ...IDENTITY, status: 'ok' },
      { ok: true },
      { recoveryCodes: RECOVERY_CODES },
      { ok: true },
      { items: [{ category: 'login_failure_burst', occurredAt: '2026-12-30T00:00:00.000Z' }] },
    ];
    const api = apiWith(async () => jsonResponse(responses[calls.length - 1]), calls);

    await expect(api.mfaSetup()).resolves.toEqual(SETUP);
    await expect(api.mfaVerify({ code: '000123' })).resolves.toMatchObject({
      status: 'enrollment_ack_required',
    });
    await expect(api.mfaRecover({ recoveryCode: 'ABCD-EFGH-0000' })).resolves.toEqual({
      status: 'enrollment_required',
    });
    await expect(api.mfaAck({ confirmed: true })).resolves.toMatchObject({ status: 'ok', id: IDENTITY.id });
    await expect(api.mfaCancel()).resolves.toEqual({ ok: true });
    await expect(api.mfaRegenerate({ password: 'final-pass-9', code: '000456' })).resolves.toEqual({
      recoveryCodes: RECOVERY_CODES,
    });
    await expect(api.logoutAll()).resolves.toEqual({ ok: true });
    await expect(api.securityEvents()).resolves.toMatchObject({ items: [expect.any(Object)] });

    expect(calls.map((call) => `${call.init.method ?? 'GET'} ${call.url}`)).toEqual([
      'POST /api/v1/developer/auth/mfa/setup',
      'POST /api/v1/developer/auth/mfa/verify',
      'POST /api/v1/developer/auth/mfa/recover',
      'POST /api/v1/developer/auth/mfa/ack',
      'POST /api/v1/developer/auth/mfa/cancel',
      'POST /api/v1/developer/auth/mfa/regenerate',
      'POST /api/v1/developer/auth/logout-all',
      'GET /api/v1/developer/auth/security-events',
    ]);
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({});
    expect(JSON.parse(String(calls[1]!.init.body))).toEqual({ code: '000123' });
    expect(JSON.parse(String(calls[2]!.init.body))).toEqual({ recoveryCode: 'ABCD-EFGH-0000' });
    expect(JSON.parse(String(calls[3]!.init.body))).toEqual({ confirmed: true });
    expect(JSON.parse(String(calls[4]!.init.body))).toEqual({});
    expect(JSON.parse(String(calls[5]!.init.body))).toEqual({
      password: 'final-pass-9',
      code: '000456',
    });
    expect(JSON.parse(String(calls[6]!.init.body))).toEqual({});
    for (const call of calls) {
      expect(call.init.credentials).toBe('include');
      expect(new Headers(call.init.headers).get('Authorization')).toBeNull();
    }
    // 仅手动恢复码换批属于已认证前台手动操作；其他认证/提醒/退出端点绝不带保活头。
    for (let index = 0; index < calls.length; index += 1) {
      const interaction = new Headers(calls[index]!.init.headers).get('X-Developer-Interaction');
      if (index === 5) expect(interaction, 'mfaRegenerate 必须带保活头').toBe('manual');
      else expect(interaction, `认证端点不得带保活头: ${calls[index]!.url}`).toBeNull();
    }
  });

  it('401/429 原样上抛 ApiError，不自动重试、不回退任何身份', async () => {
    const calls: Call[] = [];
    const api = apiWith(async () => jsonResponse({ code: 'UNAUTHENTICATED', message: 'x' }, 401), calls);
    await expect(api.mfaVerify({ code: '000123' })).rejects.toMatchObject({ status: 401 });
    expect(calls).toHaveLength(1);
    const api2 = apiWith(async () => jsonResponse({ code: 'RATE_LIMITED', message: 'x', details: { retryAfterSeconds: 30 } }, 429), []);
    await expect(api2.passwordLogin({ phone: '18900000001', password: 'x' })).rejects.toMatchObject({
      status: 429,
      details: { retryAfterSeconds: 30 },
    });
    const methods = Object.keys(api);
    expect(methods).toEqual(expect.arrayContaining([
      'mfaSetup',
      'mfaVerify',
      'mfaRecover',
      'mfaAck',
      'mfaCancel',
      'mfaRegenerate',
      'logoutAll',
      'securityEvents',
    ]));
    expect(methods).not.toContain('sendCode');
    expect(methods).not.toContain('login');
  });
});
