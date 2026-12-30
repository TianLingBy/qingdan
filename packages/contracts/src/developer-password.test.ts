import { describe, expect, it } from 'vitest';
import {
  ADMIN_ACCOUNT_ROUTES,
  AdminIdentitySchema,
  DeveloperPasswordChangeInputSchema,
  DeveloperPasswordChangeOutputSchema,
  DeveloperPasswordLoginInputSchema,
  DeveloperPasswordLoginOptionsSchema,
  DeveloperPasswordLoginOutputSchema,
  DeveloperMfaNextSchema,
} from './admin-accounts.js';

describe('开发者内测密码登录契约', () => {
  const byOp = (id: string) => ADMIN_ACCOUNT_ROUTES.find((route) => route.operationId === id);

  it('三个独立端点：开关、密码登录、首登改密；仅开发者模块用独立 Cookie 语义', () => {
    const options = byOp('api_integration.admin_auth.password_options');
    const login = byOp('api_integration.admin_auth.password_login');
    const change = byOp('api_integration.admin_auth.password_change');
    expect(options).toMatchObject({
      method: 'GET',
      path: '/api/v1/developer/auth/login-options',
      publicAccess: true,
      audit: { kind: 'none' },
    });
    expect(login).toMatchObject({
      method: 'POST',
      path: '/api/v1/developer/auth/password/login',
      publicAccess: true,
      audit: { kind: 'write' },
    });
    expect(change).toMatchObject({
      method: 'POST',
      path: '/api/v1/developer/auth/password/change',
      publicAccess: true,
      audit: { kind: 'write' },
    });
    for (const route of [options, login, change]) {
      expect(route?.module).toBe('developer');
      expect(route?.operationId).toMatch(/^qingdan_|^api_integration\./);
      expect(route?.ai?.policy).toBe('forbid');
    }
    const serialized = JSON.stringify([options, login, change]);
    expect(serialized).not.toContain('qingdan_session');
    expect(serialized).not.toContain('/api/v1/auth/');
  });

  it('密码登录与强改只返回下一步，不再返回 ok 身份', () => {
    const identity = {
      id: '00000000-0000-4000-8000-000000000001',
      name: '合成管理员',
      scopes: ['api_integration.read'],
    };
    const next = DeveloperPasswordLoginOutputSchema;
    expect(next).toBe(DeveloperPasswordChangeOutputSchema);
    expect(next).toBe(DeveloperMfaNextSchema);
    expect(next.safeParse({ status: 'ok' }).success).toBe(false);
    expect(next.safeParse({ status: 'ok', ...identity }).success).toBe(false);
    for (const status of ['password_change_required', 'enrollment_required', 'totp_required'] as const) {
      expect(next.parse({ status })).toEqual({ status });
      expect(next.safeParse({ status, extra: 1 }).success).toBe(false);
    }
    expect(next.safeParse({ status: 'verified' }).success).toBe(false);
    expect(AdminIdentitySchema.parse(identity)).toEqual(identity);
    expect(DeveloperPasswordLoginOptionsSchema.parse({ passwordLoginEnabled: true })).toEqual({
      passwordLoginEnabled: true,
    });
  });

  it('输入严格：密码登录手机号/密码受限；挑战内改密只收新密码', () => {
    expect(DeveloperPasswordLoginInputSchema.parse({ phone: '13900000001', password: 'x' })).toEqual({
      phone: '13900000001',
      password: 'x',
    });
    expect(() => DeveloperPasswordLoginInputSchema.parse({ phone: '1390000000', password: 'x' })).toThrow();
    expect(() => DeveloperPasswordLoginInputSchema.parse({ phone: '13900000001', password: 'x'.repeat(129) })).toThrow();
    expect(() => DeveloperPasswordLoginInputSchema.parse({ phone: '13900000001', password: 'x', extra: 1 })).toThrow();
    expect(
      DeveloperPasswordChangeInputSchema.parse({ newPassword: '12345678' }),
    ).toMatchObject({ newPassword: '12345678' });
    expect(() =>
      DeveloperPasswordChangeInputSchema.parse({ newPassword: '1234567' }),
    ).toThrow();
    expect(() =>
      DeveloperPasswordChangeInputSchema.parse({
        phone: '13900000001',
        currentPassword: 'old',
        newPassword: '12345678',
      }),
    ).toThrow();
  });
});
