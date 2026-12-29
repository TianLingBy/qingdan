import { describe, expect, it } from 'vitest';
import {
  DEVELOPER_EMPLOYEE_LOGIN_ROUTES,
  DeveloperEmployeeLoginRecordListSchema,
  DeveloperEmployeeLoginRecordSchema,
  DeveloperEmployeeLoginRecordsQuerySchema,
  DeveloperEmployeeLoginStatusPageSchema,
  DeveloperEmployeeLoginStatusQuerySchema,
  DeveloperEmployeeLoginStatusSchema,
  EmployeeLoginPasswordStateSchema,
} from './developer-employee-login.js';
import {
  BUSINESS_DOMAIN_KEYS,
  DEVELOPER_ONLY_DOMAIN_KEYS,
  DOMAIN_KEYS,
} from './domains.js';
import { AdminIdentitySchema } from './admin-accounts.js';
import { PositionActionEntrySchema } from './positions.js';
import { ROUTES } from './routes.js';
import { DELEGATABLE_DEVELOPER_PERMISSIONS } from './developer-access.js';

/**
 * #659 第三阶段：员工登录状态与成功登录记录读取契约。
 *
 * 独立 developer_employee_login.read 功能点，只读、AI 禁止；
 * 响应严格最小投影：不含明文手机号、密码/哈希、IP、UA、会话标识或原始变更详情。
 */
describe('developer_employee_login 权限域与角色边界', () => {
  it('是独立开发者专属域，不进入员工预设/权限面；不进入可委派七项', () => {
    expect(DOMAIN_KEYS).toContain('developer_employee_login');
    expect(DEVELOPER_ONLY_DOMAIN_KEYS).toContain('developer_employee_login');
    expect(BUSINESS_DOMAIN_KEYS).not.toContain('developer_employee_login');
    expect(
      PositionActionEntrySchema.safeParse({ domain: 'developer_employee_login', actions: ['read'] })
        .success,
    ).toBe(false);
    expect([...DELEGATABLE_DEVELOPER_PERMISSIONS]).toHaveLength(7);
    expect([...DELEGATABLE_DEVELOPER_PERMISSIONS] as string[]).not.toContain(
      'developer_employee_login.read',
    );
  });

  it('身份契约接受 developer_employee_login.read', () => {
    const identity = {
      id: '00000000-0000-4000-8000-000000000001',
      name: '合成运维',
      scopes: ['api_integration.read', 'developer_customer_accounts.read', 'developer_employee_login.read'],
    };
    expect(AdminIdentitySchema.parse(identity)).toEqual(identity);
  });

  it('仅注册两条只读 GET 路由，module=developer、AI forbid、audit sensitive-read、不要求 If-Match', () => {
    expect(
      DEVELOPER_EMPLOYEE_LOGIN_ROUTES.map((route) => [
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
        'developer_employee_login.status.list',
        'GET',
        '/api/v1/developer/customers/{tenantId}/employee-login-statuses',
        'developer_employee_login',
        'read',
        'developer',
        'sensitive-read',
        false,
        'forbid',
      ],
      [
        'developer_employee_login.record.list',
        'GET',
        '/api/v1/developer/customers/{tenantId}/employees/{employeeId}/login-records',
        'developer_employee_login',
        'read',
        'developer',
        'sensitive-read',
        false,
        'forbid',
      ],
    ]);
    for (const route of DEVELOPER_EMPLOYEE_LOGIN_ROUTES) {
      expect(ROUTES).toContain(route);
      expect(route.scope).toBe('developer_employee_login.read');
    }
  });
});

describe('员工登录/密码状态与记录最小投影契约', () => {
  const statusRow = {
    id: '00000000-0000-4000-8000-000000000010',
    tenantId: '00000000-0000-4000-8000-000000000001',
    name: '合成员工',
    phoneMasked: '138****0010',
    status: '在职',
    isOwner: false,
    version: 3,
    passwordState: 'temporary_pending_change',
    passwordExpiresAt: '2026-02-01T00:00:00.000Z',
    hasSuccessfulLogin: false,
    lastSuccessfulLoginAt: null,
    lastSeenAt: null,
  };

  it('密码状态词表与状态行严格最小字段；拒绝任何敏感字段', () => {
    expect(EmployeeLoginPasswordStateSchema.options).toEqual([
      'not_set',
      'temporary_pending_change',
      'temporary_expired',
      'changed',
    ]);
    expect(DeveloperEmployeeLoginStatusSchema.parse(statusRow)).toEqual(statusRow);
    for (const extra of [
      { phone: '13800000010' },
      { password: 'secret' },
      { passwordHash: 'scrypt$hash' },
      { passwordChangedAt: '2026-01-01T00:00:00.000Z' },
      { ip: '203.0.113.1' },
      { userAgent: 'synthetic-agent' },
      { sessionId: '00000000-0000-4000-8000-000000000099' },
      { tokenHash: 'hash' },
      { changes: 'raw audit changes' },
    ]) {
      expect(
        DeveloperEmployeeLoginStatusSchema.safeParse({ ...statusRow, ...extra }).success,
        JSON.stringify(extra),
      ).toBe(false);
    }
    expect(
      DeveloperEmployeeLoginStatusSchema.safeParse({ ...statusRow, passwordState: 'unknown' })
        .success,
    ).toBe(false);
    expect(
      DeveloperEmployeeLoginStatusPageSchema.parse({ items: [statusRow], nextCursor: null }),
    ).toEqual({ items: [statusRow], nextCursor: null });
  });

  it('成功登录历史记录仅回时间与必要状态，拒绝会话标识/IP/UA/哈希', () => {
    for (const status of ['active', 'revoked', 'expired'] as const) {
      const record = { issuedAt: '2026-01-01T10:00:00.000Z', status };
      expect(DeveloperEmployeeLoginRecordSchema.parse(record)).toEqual(record);
    }
    expect(DeveloperEmployeeLoginRecordListSchema.parse({ items: [] })).toEqual({ items: [] });
    for (const extra of [
      { sessionId: '00000000-0000-4000-8000-000000000099' },
      { id: '00000000-0000-4000-8000-000000000099' },
      { ip: '203.0.113.1' },
      { userAgent: 'synthetic-agent' },
      { tokenHash: 'hash' },
      { expiresAt: '2026-02-01T00:00:00.000Z' },
      { revokedAt: '2026-01-02T00:00:00.000Z' },
    ]) {
      expect(
        DeveloperEmployeeLoginRecordSchema.safeParse({
          issuedAt: '2026-01-01T10:00:00.000Z',
          status: 'active',
          ...extra,
        }).success,
        JSON.stringify(extra),
      ).toBe(false);
    }
  });

  it('查询规则沿用现有分页/筛选；历史记录只收有界 limit，不接受多余参数', () => {
    expect(
      DeveloperEmployeeLoginStatusQuerySchema.parse({
        limit: '2',
        cursor: 'cursor',
        keyword: ' 老板 ',
      }),
    ).toEqual({ limit: 2, cursor: 'cursor', keyword: '老板' });
    for (const query of [{ limit: 0 }, { limit: 201 }, { keyword: '   ' }, { unknown: 'x' }]) {
      expect(
        DeveloperEmployeeLoginStatusQuerySchema.safeParse(query).success,
        JSON.stringify(query),
      ).toBe(false);
    }
    expect(DeveloperEmployeeLoginRecordsQuerySchema.parse({ limit: '10' })).toEqual({ limit: 10 });
    for (const query of [{ limit: 0 }, { limit: 201 }, { cursor: 'x' }, { extra: 'x' }]) {
      expect(
        DeveloperEmployeeLoginRecordsQuerySchema.safeParse(query).success,
        JSON.stringify(query),
      ).toBe(false);
    }
  });
});
