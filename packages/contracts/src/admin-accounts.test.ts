import { describe, expect, it } from 'vitest';
import { ROUTES } from './routes.js';
import { buildOpenApiDocument } from './openapi.js';
import {
  AdminIdentitySchema,
  DeveloperMfaNextSchema,
  DeveloperPasswordLoginOutputSchema,
} from './admin-accounts.js';

describe('开发者后台凭证与权限契约 #597', () => {
  const directory = '/api/v1/admin-accounts';
  const doc = buildOpenApiDocument(ROUTES);

  it('管理员名册不允许公开、员工 cookie 或 bearer 认证，三个动作各自独立', () => {
    for (const [method, suffix, action] of [['GET', '', 'read'], ['POST', '', 'create'], ['PATCH', '/{id}', 'update']] as const) {
      const path = directory + suffix;
      const route = ROUTES.find((r) => r.method === method && r.path === path);
      expect(route).toMatchObject({ module: 'developer', publicAccess: false, scope: 'api_integration.' + action });
      expect(doc.paths[path]?.[method.toLowerCase()]).toMatchObject({ security: [{ adminCookieAuth: [] }] });
      expect(route?.requiresIfMatch).toBe(method === 'PATCH');
    }
    expect(doc.components.securitySchemes.adminCookieAuth).toMatchObject({ in: 'cookie', name: 'qingdan_admin_session' });
  });

  it('只有发码、登录是控制台匿名入口；logout 和 me 都不接受业务凭据', () => {
    for (const [name, method] of [['code', 'post'], ['login', 'post'], ['me', 'get'], ['logout', 'post']] as const) {
      const path = '/api/v1/developer/auth/' + name;
      const op = doc.paths[path]?.[method];
      expect(op).toMatchObject({security: name === 'code' || name === 'login' ? [] : [{adminCookieAuth: []}]});
    }
  });

  it('身份契约允许 D111 业务只读投影 scope，但不新增员工/未知/越权 scope', () => {
    const identity = {
      id: '11111111-1111-4111-8111-111111111111',
      name: '合成预置主账号',
      scopes: ['api_integration.read', 'developer_business.read'],
    };
    expect(AdminIdentitySchema.parse(identity)).toEqual(identity);
    expect(DeveloperPasswordLoginOutputSchema).toBe(DeveloperMfaNextSchema);
    expect(DeveloperPasswordLoginOutputSchema.safeParse({ status: 'ok', ...identity }).success).toBe(false);
    for (const status of ['password_change_required', 'enrollment_required', 'totp_required'] as const) {
      expect(DeveloperPasswordLoginOutputSchema.parse({ status })).toEqual({ status });
    }
    for (const scope of [
      'employee.read',
      'developer_business.write',
      'developer_business.delete',
      'developer_purchase.read',
    ]) {
      expect(
        AdminIdentitySchema.safeParse({ ...identity, scopes: [scope] }).success,
        scope,
      ).toBe(false);
    }
  });
});
