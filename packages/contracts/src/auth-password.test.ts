import { describe, expect, it } from 'vitest';
import { ROUTES } from './routes.js';
import { validateRegistry } from './registry.js';

/**
 * 员工内测密码登录契约（本地候选）：
 *   - 只增 3 条 auth 端点，原短信登录/开发者登录端点不动；
 *   - 登录方式查询是公开只读，密码登录/改密是写审计且禁止 AI 凭证。
 */
describe('员工内测密码登录契约', () => {
  const byId = (id: string) => ROUTES.find((route) => route.operationId === id);

  it('三条路由登记齐全，路径/方法/审计/AI 策略正确', () => {
    const options = byId('platform.auth.login_options');
    expect(options).toMatchObject({
      method: 'GET',
      path: '/api/v1/auth/login-options',
      domain: 'employee',
      action: 'read',
      publicAccess: true,
      audit: { kind: 'none' },
    });

    const login = byId('platform.auth.password_login');
    expect(login).toMatchObject({
      method: 'POST',
      path: '/api/v1/auth/password/login',
      domain: 'employee',
      action: 'read',
      publicAccess: false,
      audit: { kind: 'write' },
      ai: { policy: 'forbid' },
    });

    const change = byId('platform.auth.password_change');
    expect(change).toMatchObject({
      method: 'POST',
      path: '/api/v1/auth/password/change',
      domain: 'employee',
      action: 'read',
      publicAccess: false,
      audit: { kind: 'write' },
      ai: { policy: 'forbid' },
    });
  });

  it('原短信登录与登出端点仍在且未被改动口径', () => {
    expect(byId('platform.auth.login')?.path).toBe('/api/v1/auth/login');
    expect(byId('platform.code.send')?.path).toBe('/api/v1/auth/code');
    expect(byId('platform.auth.logout')?.path).toBe('/api/v1/auth/logout');
    expect(validateRegistry(ROUTES)).toEqual([]);
  });
});
