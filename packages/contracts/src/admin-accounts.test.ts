import { describe, expect, it } from 'vitest';
import { ROUTES } from './routes.js';
import { buildOpenApiDocument } from './openapi.js';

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
});
