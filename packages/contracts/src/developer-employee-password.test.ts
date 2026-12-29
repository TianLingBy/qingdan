import { describe, expect, it } from 'vitest';
import {
  DEVELOPER_EMPLOYEE_PASSWORD_ROUTES,
  DeveloperEmployeePasswordGrantInputSchema,
  DeveloperEmployeePasswordIssueInputSchema,
  DeveloperEmployeePasswordIssuedSchema,
} from './developer-employee-password.js';
import { DeveloperAccountPermissionsSchema, DELEGATABLE_DEVELOPER_PERMISSIONS } from './developer-access.js';
import {
  BUSINESS_DOMAIN_KEYS,
  DEVELOPER_ONLY_DOMAIN_KEYS,
  DOMAIN_KEYS,
} from './domains.js';
import { AdminIdentitySchema } from './admin-accounts.js';
import { PositionActionEntrySchema } from './positions.js';
import { ROUTES } from './routes.js';

/**
 * #659 第三阶段 B：普通员工单人 24 小时临时密码签发与主账号逐人单独授予签发权限。
 *
 * - 新域 developer_employee_password（developer-only），不进入员工预设，也不在可委派七项内；
 * - 签发只接受确认标志和强 If-Match，禁止客户端传密码/有效期/手机号/多个目标；
 * - 成功响应只在本次交付临时密码与 24h 有效期，契约严格拒绝额外敏感字段。
 */
describe('developer_employee_password 权限域与边界', () => {
  it('是独立开发者专属域，不进入员工权限面与可委派七项', () => {
    expect(DOMAIN_KEYS).toContain('developer_employee_password');
    expect(DEVELOPER_ONLY_DOMAIN_KEYS).toContain('developer_employee_password');
    expect(BUSINESS_DOMAIN_KEYS).not.toContain('developer_employee_password');
    expect(
      PositionActionEntrySchema.safeParse({
        domain: 'developer_employee_password',
        actions: ['update'],
      }).success,
    ).toBe(false);
    expect([...DELEGATABLE_DEVELOPER_PERMISSIONS]).toHaveLength(7);
    expect([...DELEGATABLE_DEVELOPER_PERMISSIONS] as string[]).not.toContain(
      'developer_employee_password.update',
    );
  });

  it('身份契约接受 developer_employee_password.update', () => {
    const identity = {
      id: '00000000-0000-4000-8000-000000000001',
      name: '合成运维',
      scopes: [
        'api_integration.read',
        'developer_customer_accounts.read',
        'developer_employee_password.update',
      ],
    };
    expect(AdminIdentitySchema.parse(identity)).toEqual(identity);
  });

  it('注册单独的签发权限开关与单人临时密码签发端点，POST 强 If-Match、AI forbid、write 审计', () => {
    expect(
      DEVELOPER_EMPLOYEE_PASSWORD_ROUTES.map((route) => [
        route.operationId,
        route.method,
        route.path,
        route.domain,
        route.action,
        route.module,
        route.audit.kind,
        route.requiresIfMatch,
        route.ai.policy,
      ]),
    ).toEqual([
      [
        'developer_employee_password.grant.update',
        'PATCH',
        '/api/v1/admin-accounts/{id}/employee-password-grant',
        'developer_employee_password',
        'update',
        'developer',
        'write',
        true,
        'forbid',
      ],
      [
        'developer_employee_password.employee.issue',
        'POST',
        '/api/v1/developer/customers/{tenantId}/employees/{employeeId}/temporary-password',
        'developer_employee_password',
        'update',
        'developer',
        'write',
        true,
        'forbid',
      ],
    ]);
    for (const route of DEVELOPER_EMPLOYEE_PASSWORD_ROUTES) {
      expect(ROUTES).toContain(route);
      expect(route.scope).toBe('developer_employee_password.update');
    }
  });
});

describe('临时密码签发与独立开关契约', () => {
  it('开关请求只接受 granted 布尔；原七项权限快照新增独立布尔状态', () => {
    expect(DeveloperEmployeePasswordGrantInputSchema.parse({ granted: true })).toEqual({
      granted: true,
    });
    for (const body of [{ granted: 'true' }, {}, { granted: true, status: 'active' }, { granted: true, permissions: [] }]) {
      expect(
        DeveloperEmployeePasswordGrantInputSchema.safeParse(body).success,
        JSON.stringify(body),
      ).toBe(false);
    }
    const snapshot = {
      accountId: '00000000-0000-4000-8000-000000000001',
      status: 'disabled' as const,
      version: 3,
      permissions: ['developer_customer_accounts.read'],
      canIssueEmployeePassword: true,
    };
    expect(DeveloperAccountPermissionsSchema.parse(snapshot)).toEqual(snapshot);
    expect(
      DeveloperAccountPermissionsSchema.safeParse({ ...snapshot, phone: '139****0001' }).success,
    ).toBe(false);
  });

  it('签发请求只接受 confirm=true；禁止客户端密码/有效期/手机号/批量字段', () => {
    expect(DeveloperEmployeePasswordIssueInputSchema.parse({ confirm: true })).toEqual({
      confirm: true,
    });
    for (const body of [
      {},
      { confirm: false },
      { confirm: 'true' },
      { confirm: true, password: 'client-password' },
      { confirm: true, ttlMinutes: 1440 },
      { confirm: true, phone: '13900000001' },
      { confirm: true, employeeIds: ['00000000-0000-4000-8000-000000000001'] },
    ]) {
      expect(
        DeveloperEmployeePasswordIssueInputSchema.safeParse(body).success,
        JSON.stringify(body),
      ).toBe(false);
    }
  });

  it('签发响应严格最小字段：只在本次响应交付密码与 24h 过期时间，拒绝哈希/手机号/IP 等', () => {
    const issued = {
      tenantId: '00000000-0000-4000-8000-000000000001',
      employeeId: '00000000-0000-4000-8000-000000000010',
      version: 2,
      temporaryPassword: 'SyntheticPass-24h-9',
      expiresAt: '2026-12-31T00:00:00.000Z',
    };
    expect(DeveloperEmployeePasswordIssuedSchema.parse(issued)).toEqual(issued);
    for (const extra of [
      { phone: '13900000010' },
      { name: '合成员工' },
      { passwordHash: 'hash' },
      { ip: '203.0.113.1' },
      { userAgent: 'ua' },
      { sessionId: '00000000-0000-4000-8000-000000000099' },
      { mustChangePassword: true },
    ]) {
      expect(
        DeveloperEmployeePasswordIssuedSchema.safeParse({ ...issued, ...extra }).success,
        JSON.stringify(extra),
      ).toBe(false);
    }
    expect(
      DeveloperEmployeePasswordIssuedSchema.safeParse({ ...issued, temporaryPassword: 'short' }).success,
    ).toBe(false);
    expect(
      DeveloperEmployeePasswordIssuedSchema.safeParse({ ...issued, version: 0 }).success,
    ).toBe(false);
  });
});
