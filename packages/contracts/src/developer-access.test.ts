import { describe, expect, it } from 'vitest';
import {
  DELEGATABLE_DEVELOPER_PERMISSIONS,
  DEVELOPER_ACCESS_ROUTES,
  DeveloperAccountPermissionsSchema,
  DeveloperAccountPermissionsUpdateInputSchema,
} from './developer-access.js';
import { BUSINESS_DOMAIN_KEYS, DEVELOPER_ONLY_DOMAIN_KEYS, DOMAIN_KEYS } from './domains.js';
import { AdminIdentitySchema } from './admin-accounts.js';
import { PositionActionEntrySchema } from './positions.js';
import { ROUTES } from './routes.js';

/**
 * #659 第二阶段：运维授权独立域 developer_access 与预置子账号可委派权限契约。
 *
 * 固定白名单只含 7 项既有可委派权限；developer_access.* 管理本身、业务只读
 * developer_business.read、基础 api_integration.read 与员工权限一律不在可委派集合。
 */
describe('developer_access 权限域与可委派白名单', () => {
  it('developer_access 是独立开发者专属域，不进入员工预设或权限面', () => {
    expect(DOMAIN_KEYS).toContain('developer_access');
    expect(DEVELOPER_ONLY_DOMAIN_KEYS).toContain('developer_access');
    expect(BUSINESS_DOMAIN_KEYS).not.toContain('developer_access');
    expect(
      PositionActionEntrySchema.safeParse({ domain: 'developer_access', actions: ['read'] }).success,
    ).toBe(false);
  });

  it('可委派权限白名单固定为 7 项既有权限', () => {
    expect([...DELEGATABLE_DEVELOPER_PERMISSIONS]).toEqual([
      'api_integration.create',
      'api_integration.update',
      'developer_customer_accounts.read',
      'developer_customer_accounts.create',
      'developer_customer_accounts.update',
      'developer_tenants.create',
      'developer_tenants.update',
    ]);
  });

  it('权限集契约接受空集与完整集合，拒绝重复、未知与受保护权限', () => {
    expect(DeveloperAccountPermissionsUpdateInputSchema.parse({ permissions: [] })).toEqual({
      permissions: [],
    });
    expect(
      DeveloperAccountPermissionsUpdateInputSchema.parse({
        permissions: [...DELEGATABLE_DEVELOPER_PERMISSIONS],
      }).permissions,
    ).toHaveLength(7);
    for (const forbidden of [
      ['developer_access.read'],
      ['developer_access.update'],
      ['developer_business.read'],
      ['developer_employee_login.read'],
      ['developer_employee_password.update'],
      ['api_integration.read'],
      ['employee.update'],
      ['developer_tenants.create', 'developer_tenants.create'],
      ['developer_tenants.create', 'unknown.scope'],
    ]) {
      expect(
        DeveloperAccountPermissionsUpdateInputSchema.safeParse({ permissions: forbidden }).success,
      ).toBe(false);
    }
    // 不允许带状态/权限之外字段，不能借权限接口自动启用。
    expect(
      DeveloperAccountPermissionsUpdateInputSchema.safeParse({ permissions: [], status: 'active' })
        .success,
    ).toBe(false);
  });

  it('响应契约只含最小脱敏字段，拒绝姓名/手机号等 PII', () => {
    const row = {
      accountId: '00000000-0000-4000-8000-000000000001',
      status: 'disabled' as const,
      version: 1,
      permissions: ['api_integration.create'],
      canIssueEmployeePassword: false,
    };
    expect(DeveloperAccountPermissionsSchema.parse(row)).toEqual(row);
    expect(
      DeveloperAccountPermissionsSchema.safeParse({ ...row, name: '姓名', phone: '139****0000' })
        .success,
    ).toBe(false);
    expect(
      DeveloperAccountPermissionsSchema.safeParse({ ...row, phoneMasked: '139****0000' }).success,
    ).toBe(false);
  });

  it('身份契约兼容 new scopes', () => {
    const identity = {
      id: '00000000-0000-4000-8000-000000000001',
      name: '合成运维',
      scopes: ['api_integration.read', 'developer_access.read', 'developer_access.update'],
    };
    expect(AdminIdentitySchema.parse(identity)).toEqual(identity);
  });
});

describe('developer_access 路由注册', () => {
  it('两条路由只服务预置子账号权限读取与强 If-Match 修改，AI 禁止', () => {
    expect(DEVELOPER_ACCESS_ROUTES.map((route) => [
      route.operationId,
      route.method,
      route.path,
      route.domain,
      route.action,
      route.module,
      route.requiresIfMatch,
      route.audit.kind,
      route.ai.policy,
    ])).toEqual([
      [
        'developer_access.account.permissions.read',
        'GET',
        '/api/v1/admin-accounts/{id}/permissions',
        'developer_access',
        'read',
        'developer',
        false,
        'sensitive-read',
        'forbid',
      ],
      [
        'developer_access.account.permissions.update',
        'PATCH',
        '/api/v1/admin-accounts/{id}/permissions',
        'developer_access',
        'update',
        'developer',
        true,
        'write',
        'forbid',
      ],
    ]);
    for (const route of DEVELOPER_ACCESS_ROUTES) {
      expect(ROUTES).toContain(route);
      expect(route.scope).toBe(`developer_access.${route.action}`);
    }
  });
});
