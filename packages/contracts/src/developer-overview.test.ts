import { describe, expect, it } from 'vitest';
import {
  DEVELOPER_OVERVIEW_ROUTES,
  DeveloperOverviewEmptyQuerySchema,
  DeveloperOverviewSchema,
  OPS_SUMMARY_NOTICES,
  OpsSummaryFileSchema,
  type DeveloperOverview,
} from './developer-overview.js';
import {
  DEVELOPER_AUDIT_ROUTES,
  DeveloperAuditEventSchema,
  DeveloperAuditEventPageSchema,
  DeveloperAuditQuerySchema,
  OPS_AUDIT_ACTIONS,
  OPS_AUDIT_SUMMARY_CODES,
  OPS_AUDIT_TARGET_TYPES,
} from './developer-audit.js';
import {
  BUSINESS_DOMAIN_KEYS,
  DEVELOPER_ONLY_DOMAIN_KEYS,
  DOMAIN_KEYS,
} from './domains.js';
import { AdminIdentitySchema, AdminAccountSchema } from './admin-accounts.js';
import { PositionActionEntrySchema } from './positions.js';
import { DELEGATABLE_DEVELOPER_PERMISSIONS } from './developer-access.js';
import { ROUTES } from './routes.js';

/**
 * #659 第四阶段：运维工作台只读聚合、受限部署摘要、脱敏运维审计列表与账号 DTO 可操作性元数据契约。
 */

const validOverview: DeveloperOverview = {
  generatedAt: '2026-12-29T10:00:00.000Z',
  statistics: {
    customersTotal: 2,
    customersEnabled: 1,
    employeesTotal: 5,
    employeesActive: 4,
    recentlyActiveEmployees24h: 2,
    sampledAt: '2026-12-29T10:00:00.000Z',
  },
  service: {
    application: { status: 'reachable', observedAt: '2026-12-29T10:00:00.000Z' },
    database: { status: 'ok', sampledAt: '2026-12-29T10:00:00.000Z' },
    status: 'ok',
    notices: [],
  },
  deployment: {
    status: 'ok',
    capturedAt: '2026-12-29T09:59:00.000Z',
    releases: [
      {
        version: '1.2.3',
        releasedAt: '2026-12-29T09:00:00.000Z',
        commit: 'abc1234',
      },
    ],
    backups: [{ at: '2026-12-29T08:00:00.000Z', result: 'success' }],
    alerts: [],
    notices: [],
  },
};

describe('developer_overview / developer_audit 权限域', () => {
  it('两个新域均为开发者专属、不进员工预设，也不混入可委派七项', () => {
    for (const domain of ['developer_overview', 'developer_audit']) {
      expect(DOMAIN_KEYS).toContain(domain);
      expect(DEVELOPER_ONLY_DOMAIN_KEYS).toContain(domain);
      expect(BUSINESS_DOMAIN_KEYS).not.toContain(domain);
      expect(PositionActionEntrySchema.safeParse({ domain, actions: ['read'] }).success).toBe(false);
    }
    expect([...DELEGATABLE_DEVELOPER_PERMISSIONS]).toHaveLength(7);
    expect([...DELEGATABLE_DEVELOPER_PERMISSIONS] as string[]).not.toContain('developer_overview.read');
    expect([...DELEGATABLE_DEVELOPER_PERMISSIONS] as string[]).not.toContain('developer_audit.read');
  });

  it('身份契约接受两个新只读 scope；admin-accounts DTO 只会额外返回严格的可操作性元数据', () => {
    const identity = {
      id: '00000000-0000-4000-8000-000000000001',
      name: '合成运维',
      scopes: ['api_integration.read', 'developer_overview.read', 'developer_audit.read'],
    };
    expect(AdminIdentitySchema.parse(identity)).toEqual(identity);

    const account = {
      id: '00000000-0000-4000-8000-000000000002',
      name: '合成账号',
      phone: '139****0002',
      status: 'active' as const,
      createdAt: '2026-12-29T10:00:00.000Z',
      version: 1,
      capabilities: {
        canViewPermissions: false,
        canManageStatus: true,
        canConfigureEmployeePasswordGrant: false,
      },
    };
    expect(AdminAccountSchema.parse(account)).toEqual(account);
    // 不允许把原始权限/主账号类型/手机号混进可操作性元数据。
    for (const extra of [
      { provisionedKind: 'main' },
      { isPrimary: true },
      { canUpdate: true },
      { permissions: [] },
      { phone: '13900000002' },
    ]) {
      expect(AdminAccountSchema.safeParse({ ...account, ...extra }).success).toBe(false);
    }
    expect(
      AdminAccountSchema.safeParse({
        ...account,
        capabilities: { ...account.capabilities, extra: true },
      }).success,
    ).toBe(false);
  });

  it('两条只读 GET 路由：developer 模块、AI forbid、sensitive-read、不要求 If-Match', () => {
    expect(
      [...DEVELOPER_OVERVIEW_ROUTES, ...DEVELOPER_AUDIT_ROUTES].map((route) => [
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
        'developer_overview.workbench.read',
        'GET',
        '/api/v1/developer/overview',
        'developer_overview',
        'read',
        'developer',
        'sensitive-read',
        false,
        'forbid',
      ],
      [
        'developer_audit.event.list',
        'GET',
        '/api/v1/developer/audit-logs',
        'developer_audit',
        'read',
        'developer',
        'sensitive-read',
        false,
        'forbid',
      ],
    ]);
    for (const route of [...DEVELOPER_OVERVIEW_ROUTES, ...DEVELOPER_AUDIT_ROUTES]) {
      expect(ROUTES).toContain(route);
      expect(route.scope).toBe(`${route.domain}.read`);
    }
    expect(DeveloperOverviewEmptyQuerySchema.parse({})).toEqual({});
    expect(DeveloperOverviewEmptyQuerySchema.safeParse({ path: '/etc/passwd' }).success).toBe(false);
  });
});

describe('运维工作台与部署摘要严格契约', () => {
  it('工作台仅返回必要聚合、服务状态与部署摘要，拒绝业务行/标识/额外字段', () => {
    expect(DeveloperOverviewSchema.parse(validOverview)).toEqual(validOverview);
    // 服务降级原因使用稳定有限枚举，不接受自由文本。
    for (const notice of [
      'DEPLOYMENT_ALERT_WARNING',
      'DEPLOYMENT_ALERT_CRITICAL',
      'DEPLOYMENT_LATEST_BACKUP_FAILED',
      'DEPLOYMENT_BACKUP_UNKNOWN',
    ]) {
      expect(OPS_SUMMARY_NOTICES).toContain(notice);
      const degraded = {
        ...validOverview,
        service: { ...validOverview.service, status: 'degraded' as const, notices: [notice] },
      };
      expect(DeveloperOverviewSchema.parse(degraded)).toEqual(degraded);
    }
    for (const extra of [
      { tenantId: '00000000-0000-4000-8000-000000000001' },
      { employeeId: '00000000-0000-4000-8000-000000000002' },
      { rows: [] },
      { phone: '13900000001' },
    ]) {
      expect(
        DeveloperOverviewSchema.safeParse({ ...validOverview, ...extra }).success,
        JSON.stringify(extra),
      ).toBe(false);
    }
    expect(
      DeveloperOverviewSchema.safeParse({
        ...validOverview,
        statistics: { ...validOverview.statistics, tenantCount: 1 },
      }).success,
    ).toBe(false);
    // 缺失/过期/错误摘要可使用 null 数据但状态必须显式。
    const missing = {
      ...validOverview,
      service: { ...validOverview.service, status: 'degraded' as const, notices: ['DEPLOYMENT_SUMMARY_MISSING'] },
      deployment: {
        status: 'missing' as const,
        capturedAt: null,
        releases: null,
        backups: null,
        alerts: null,
        notices: ['DEPLOYMENT_SUMMARY_MISSING'],
      },
    };
    expect(DeveloperOverviewSchema.parse(missing)).toEqual(missing);
    expect(
      DeveloperOverviewSchema.safeParse({
        ...validOverview,
        service: { ...validOverview.service, notices: ['FREE TEXT MESSAGE'] },
      }).success,
    ).toBe(false);
  });

  it('部署摘要文件 schema 严格有限：拒绝任意消息/路径/URL/日志/个人数据、未知枚举与超限条数', () => {
    const summary = {
      capturedAt: '2026-12-29T09:59:00.000Z',
      releases: [{ version: 'v1.0.0', releasedAt: '2026-12-29T09:00:00.000Z', commit: 'deadbeef' }],
      backups: [{ at: '2026-12-29T08:00:00.000Z', result: 'success' }],
      alerts: [{ code: 'backup_failed', level: 'critical' }],
    };
    expect(OpsSummaryFileSchema.parse(summary)).toEqual(summary);
    for (const extra of [
      { message: 'free text' },
      { path: '/srv/backup' },
      { url: 'https://example.invalid' },
      { rawLog: 'line' },
      { phone: '13900000001' },
    ]) {
      expect(
        OpsSummaryFileSchema.safeParse({ ...summary, ...extra }).success,
        JSON.stringify(extra),
      ).toBe(false);
    }
    expect(
      OpsSummaryFileSchema.safeParse({
        ...summary,
        releases: [{ ...summary.releases[0], commit: 'ABCDEFG' }],
      }).success,
    ).toBe(false);
    expect(
      OpsSummaryFileSchema.safeParse({
        ...summary,
        releases: [{ ...summary.releases[0], commit: 'deadbeefcafe1234' }],
      }).success,
    ).toBe(false);
    expect(
      OpsSummaryFileSchema.safeParse({
        ...summary,
        releases: [{ ...summary.releases[0], message: 'x' }],
      }).success,
    ).toBe(false);
    expect(
      OpsSummaryFileSchema.safeParse({
        ...summary,
        backups: [{ at: '2026-12-29T08:00:00.000Z', result: 'maybe' }],
      }).success,
    ).toBe(false);
    expect(
      OpsSummaryFileSchema.safeParse({
        ...summary,
        alerts: [{ code: 'free_text_alert', level: 'info' }],
      }).success,
    ).toBe(false);
    expect(
      OpsSummaryFileSchema.safeParse({
        ...summary,
        alerts: [{ code: 'backup_failed', level: 'info', message: 'x' }],
      }).success,
    ).toBe(false);
    expect(
      OpsSummaryFileSchema.safeParse({
        ...summary,
        releases: Array.from({ length: 11 }, () => summary.releases[0]),
      }).success,
    ).toBe(false);
  });
});

describe('运维审计白名单与脱敏契约', () => {
  it('动作/目标类型/摘要码为有限白名单，含真实运维动作与工作台，拒绝任意值', () => {
    for (const action of [
      'api_integration.admin_account.grant_scope',
      'developer_access.account.permissions.update',
      'developer_employee_password.employee.issue',
      'developer_employee_password.grant.update',
      'developer_employee_login.status.list',
      'developer_overview.workbench.read',
      'api_integration.admin_auth.mfa_setup',
      'api_integration.admin_auth.mfa_verify',
      'api_integration.admin_auth.mfa_recover',
      'api_integration.admin_auth.mfa_ack',
      'api_integration.admin_auth.mfa_cancel',
      'api_integration.admin_auth.mfa_regenerate',
      'api_integration.admin_auth.logout_all',
      'api_integration.admin_auth.security_events',
      'api_integration.admin_account.mfa_reset',
      'developer_audit.event.list',
    ]) {
      expect(OPS_AUDIT_ACTIONS).toContain(action);
    }
    expect(OPS_AUDIT_ACTIONS).not.toContain('platform.secret.event');
    expect(OPS_AUDIT_ACTIONS).not.toContain('employee.login');
    expect(OPS_AUDIT_TARGET_TYPES).toContain('admin_account');
    expect(OPS_AUDIT_TARGET_TYPES).toContain('employee');
    expect(OPS_AUDIT_TARGET_TYPES).toContain('other');
    expect(OPS_AUDIT_SUMMARY_CODES).toContain('employee_password_issued');
    expect(OPS_AUDIT_SUMMARY_CODES).toContain('overview_read');
    expect(OPS_AUDIT_SUMMARY_CODES).toContain('audit_read');
    expect(OPS_AUDIT_SUMMARY_CODES).toContain('auth_event');
    expect(OPS_AUDIT_SUMMARY_CODES).toContain('mfa_reset');
    expect(OPS_AUDIT_TARGET_TYPES).toContain('admin_account');
    expect(OPS_AUDIT_TARGET_TYPES).toContain('admin_session');
  });

  it('审计事件只含必要字段，严格拒绝原始 changes/actor_id/会话标识/IP/UA/reason/手机号/目标 id', () => {
    const event = {
      occurredAt: '2026-12-29T10:00:00.000Z',
      action: 'developer_employee_password.employee.issue',
      result: 'success' as const,
      operator: { kind: 'admin' as const, displayName: '合成主账号' },
      targetType: 'employee' as const,
      summaryCode: 'employee_password_issued' as const,
    };
    expect(DeveloperAuditEventSchema.parse(event)).toEqual(event);
    for (const extra of [
      { changes: { secret: 'raw' } },
      { rawChanges: 'raw' },
      { actorId: 'platform:00000000-0000-4000-8000-000000000001' },
      { credentialId: 'session-id' },
      { sessionId: 'session-id' },
      { ip: '203.0.113.1' },
      { userAgent: 'ua' },
      { reason: 'free reason' },
      { phone: '13900000001' },
      { objectId: '00000000-0000-4000-8000-000000000002' },
      { targetId: '00000000-0000-4000-8000-000000000002' },
    ]) {
      expect(
        DeveloperAuditEventSchema.safeParse({ ...event, ...extra }).success,
        JSON.stringify(extra),
      ).toBe(false);
    }
    expect(
      DeveloperAuditEventSchema.safeParse({
        ...event,
        operator: { ...event.operator, extra: true },
      }).success,
    ).toBe(false);
    expect(
      DeveloperAuditEventSchema.safeParse({ ...event, summaryCode: 'free text summary' }).success,
    ).toBe(false);
    expect(
      DeveloperAuditEventSchema.safeParse({ ...event, action: 'platform.secret.event' }).success,
    ).toBe(false);
  });

  it('MFA 认证动作与人工重置使用有限摘要和受控目标类型，拒绝任意新动作或摘要', () => {
    const authEvent = DeveloperAuditEventSchema.parse({
      occurredAt: '2026-12-29T10:00:00.000Z',
      action: 'api_integration.admin_auth.mfa_setup',
      result: 'success',
      operator: { kind: 'admin', displayName: '合成主账号' },
      targetType: 'admin_account',
      summaryCode: 'auth_event',
    });
    expect(authEvent.action).toBe('api_integration.admin_auth.mfa_setup');
    const resetEvent = DeveloperAuditEventSchema.parse({
      occurredAt: '2026-12-29T10:00:00.000Z',
      action: 'api_integration.admin_account.mfa_reset',
      result: 'success',
      operator: { kind: 'ops_cli', displayName: '运维 CLI' },
      targetType: 'admin_account',
      summaryCode: 'mfa_reset',
    });
    expect(resetEvent.summaryCode).toBe('mfa_reset');
    for (const action of [
      'api_integration.admin_auth.mfa_setup',
      'api_integration.admin_auth.mfa_verify',
      'api_integration.admin_auth.mfa_recover',
      'api_integration.admin_auth.mfa_ack',
      'api_integration.admin_auth.mfa_cancel',
      'api_integration.admin_auth.mfa_regenerate',
      'api_integration.admin_auth.logout_all',
      'api_integration.admin_auth.security_events',
      'api_integration.admin_account.mfa_reset',
    ]) {
      expect(
        DeveloperAuditEventSchema.safeParse({ ...authEvent, action }).success,
        action,
      ).toBe(true);
    }
    expect(
      DeveloperAuditEventSchema.safeParse({
        ...authEvent,
        action: 'api_integration.admin_auth.mfa_unknown',
      }).success,
    ).toBe(false);
    expect(
      DeveloperAuditEventSchema.safeParse({ ...resetEvent, summaryCode: 'mfa_reset_free' }).success,
    ).toBe(false);
  });

  it('审计查询沿用有界游标分页 + result 筛选，严格拒绝多余参数与非法 result', () => {
    expect(DeveloperAuditQuerySchema.parse({ limit: '2', cursor: 'abc', result: 'fail' })).toEqual({
      limit: 2,
      cursor: 'abc',
      result: 'fail',
    });
    for (const query of [
      { limit: 0 },
      { limit: 201 },
      { result: 'ok' },
      { result: 'success', extra: 'x' },
      { path: '/etc/passwd' },
    ]) {
      expect(
        DeveloperAuditQuerySchema.safeParse(query).success,
        JSON.stringify(query),
      ).toBe(false);
    }
    const page = {
      items: [
        {
          occurredAt: '2026-12-29T10:00:00.000Z',
          action: 'developer_overview.workbench.read',
          result: 'success',
          operator: { kind: 'ops_cli', displayName: '运维 CLI' },
          targetType: 'overview',
          summaryCode: 'overview_read',
        },
      ],
      nextCursor: null,
    };
    expect(DeveloperAuditEventPageSchema.parse(page)).toEqual(page);
    expect(
      DeveloperAuditEventPageSchema.safeParse({ ...page, items: [{ ...page.items[0], ip: '1.2.3.4' }] })
        .success,
    ).toBe(false);
  });
});
