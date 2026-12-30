import { describe, expect, it } from 'vitest';
import { AdminIdentitySchema } from './admin-accounts.js';
import {
  DEVELOPER_MFA_CHALLENGE_TTL_SECONDS,
  DEVELOPER_MFA_MAX_CONSECUTIVE_FAILURES,
  DEVELOPER_MFA_RECOVERY_CODE_COUNT,
  DEVELOPER_MFA_ROUTES,
  DEVELOPER_MFA_SECURITY_EVENT_CATEGORIES,
  DEVELOPER_MFA_SECURITY_EVENT_LIMIT,
  DEVELOPER_MFA_TOTP_DIGITS,
  DEVELOPER_MFA_TOTP_PERIOD_SECONDS,
  DEVELOPER_MFA_TOTP_WINDOW_STEPS,
  DEVELOPER_TOTP_HEADER,
  DeveloperMfaAckInputSchema,
  DeveloperMfaAckOutputSchema,
  DeveloperMfaCancelOutputSchema,
  DeveloperMfaLogoutAllOutputSchema,
  DeveloperMfaNextSchema,
  DeveloperMfaRecoverInputSchema,
  DeveloperMfaRecoverOutputSchema,
  DeveloperMfaRecoveryCodesSchema,
  DeveloperMfaRegenerateInputSchema,
  DeveloperMfaRegenerateOutputSchema,
  DeveloperMfaSecurityEventSchema,
  DeveloperMfaSecurityEventsOutputSchema,
  DeveloperMfaSetupOutputSchema,
  DeveloperMfaVerifyInputSchema,
  DeveloperMfaVerifyOutputSchema,
  DeveloperRecoveryCodeBatchSchema,
  DeveloperRecoveryCodeSchema,
  DeveloperTotpCodeSchema,
  DeveloperTotpHeaderSchema,
} from './developer-mfa.js';
import { ROUTES } from './routes.js';
import { validateRegistry } from './registry.js';
import { buildOpenApiDocument } from './openapi.js';
import * as httpContract from './http.js';

const identity = {
  id: '11111111-1111-4111-8111-111111111111',
  name: '合成预置主账号',
  scopes: ['api_integration.read', 'developer_overview.read'],
};

const setup = {
  secret: 'JBSWY3DPEHPK3PXP',
  otpauthUri:
    'otpauth://totp/Qingdan:ops?secret=JBSWY3DPEHPK3PXP&issuer=Qingdan&algorithm=SHA1&digits=6&period=30',
};

function recoveryCodes(count = 10): string[] {
  return Array.from({ length: count }, (_, index) => `RECOVERY-${String(index + 1).padStart(4, '0')}`);
}

describe('#659 公网双重验证契约', () => {
  it('流程常量冻结：6 位/30 秒/相邻一步/5 分钟/5 次/10 码/20 条', () => {
    expect(DEVELOPER_MFA_TOTP_DIGITS).toBe(6);
    expect(DEVELOPER_MFA_TOTP_PERIOD_SECONDS).toBe(30);
    expect(DEVELOPER_MFA_TOTP_WINDOW_STEPS).toBe(1);
    expect(DEVELOPER_MFA_CHALLENGE_TTL_SECONDS).toBe(300);
    expect(DEVELOPER_MFA_MAX_CONSECUTIVE_FAILURES).toBe(5);
    expect(DEVELOPER_MFA_RECOVERY_CODE_COUNT).toBe(10);
    expect(DEVELOPER_MFA_SECURITY_EVENT_LIMIT).toBe(20);
    expect(DEVELOPER_TOTP_HEADER).toBe('X-Developer-TOTP');
    expect(httpContract.HEADERS.developerTotp).toBe(DEVELOPER_TOTP_HEADER);
    expect(DeveloperMfaNextSchema).toBeDefined();
  });

  it('敏感写操作请求头元数据精确落在 11 个运维写操作，复用同一 6 位 schema', () => {
    const expected = [
      'api_integration.admin_account.create',
      'api_integration.admin_account.update',
      'developer_access.account.permissions.update',
      'developer_employee_password.grant.update',
      'developer_employee_password.employee.issue',
      'developer_customer_accounts.employee.create',
      'developer_customer_accounts.employee.status',
      'developer_customer_accounts.employee.rename',
      'developer_tenants.customer.create',
      'developer_tenants.customer.status',
      'developer_tenants.customer.rename',
    ].sort();
    const withHeaders = ROUTES.filter((route) => route.request?.headers !== undefined);
    expect(withHeaders.map((route) => route.operationId).sort()).toEqual(expected);
    expect(withHeaders).toHaveLength(11);
    for (const route of withHeaders) {
      expect(route.method).not.toBe('GET');
      expect(route.module).toBe('developer');
      const headers = route.request?.headers ?? {};
      expect(Object.keys(headers), route.operationId).toEqual([DEVELOPER_TOTP_HEADER]);
      const header = headers[DEVELOPER_TOTP_HEADER];
      expect(header?.required, route.operationId).toBe(true);
      expect(header?.schema, route.operationId).toBe(DeveloperTotpHeaderSchema);
      expect(header?.schema, route.operationId).toBe(httpContract.DeveloperTotpHeaderSchema);
      expect(header?.schema, route.operationId).toBe(DeveloperTotpCodeSchema);
      expect(header?.schema, route.operationId).toBe(httpContract.DeveloperTotpCodeSchema);
      expect(httpContract.DEVELOPER_STEP_UP_HEADER_SCHEMA).toBe(DeveloperTotpHeaderSchema);
      expect(DeveloperTotpHeaderSchema).toBe(DeveloperTotpCodeSchema);
      expect(header?.schema.safeParse('000123').success, route.operationId).toBe(true);
      expect(header?.schema.safeParse('12345').success, route.operationId).toBe(false);
      expect(header?.schema.safeParse('1234567').success, route.operationId).toBe(false);
      expect(header?.schema.safeParse('abcdef').success, route.operationId).toBe(false);
      expect(header?.schema.safeParse(123456).success, route.operationId).toBe(false);
    }
    const readOrNonSensitive = ROUTES.filter(
      (route) =>
        route.operationId.startsWith('api_integration.admin_auth.') ||
        route.operationId.startsWith('developer_employee_login.') ||
        route.operationId.startsWith('developer_overview.') ||
        route.operationId.startsWith('developer_audit.') ||
        route.operationId.startsWith('developer_business.') ||
        route.operationId === 'api_integration.admin_account.list' ||
        route.operationId === 'developer_access.account.permissions.read' ||
        route.operationId === 'developer_customer_accounts.directory.read' ||
        route.operationId === 'developer_customer_accounts.employee.list' ||
        route.operationId === 'developer_customer_accounts.tenant.summary' ||
        route.operationId === 'developer_customer_accounts.employee.options' ||
        route.domain === 'employee',
    );
    expect(readOrNonSensitive.length).toBeGreaterThan(0);
    for (const route of readOrNonSensitive) {
      expect(route.request?.headers, route.operationId).toBeUndefined();
    }
  });

  it('登记 8 条认证路由：仅 developer 模块、AI 禁止、认证前缀与匿名/会话边界准确', () => {
    const expected = [
      ['api_integration.admin_auth.mfa_setup', 'POST', '/api/v1/developer/auth/mfa/setup', true],
      ['api_integration.admin_auth.mfa_verify', 'POST', '/api/v1/developer/auth/mfa/verify', true],
      ['api_integration.admin_auth.mfa_recover', 'POST', '/api/v1/developer/auth/mfa/recover', true],
      ['api_integration.admin_auth.mfa_ack', 'POST', '/api/v1/developer/auth/mfa/ack', true],
      ['api_integration.admin_auth.mfa_cancel', 'POST', '/api/v1/developer/auth/mfa/cancel', true],
      ['api_integration.admin_auth.mfa_regenerate', 'POST', '/api/v1/developer/auth/mfa/regenerate', false],
      ['api_integration.admin_auth.logout_all', 'POST', '/api/v1/developer/auth/logout-all', false],
      ['api_integration.admin_auth.security_events', 'GET', '/api/v1/developer/auth/security-events', false],
    ] as const;
    expect(DEVELOPER_MFA_ROUTES).toHaveLength(expected.length);
    expect(DEVELOPER_MFA_ROUTES.map((r) => [r.operationId, r.method, r.path, r.publicAccess])).toEqual(
      expected.map((row) => [...row]),
    );
    for (const route of DEVELOPER_MFA_ROUTES) {
      expect(route.module).toBe('developer');
      expect(route.domain).toBe('api_integration');
      expect(route.scope).toBe('api_integration.read');
      expect(route.ai.policy).toBe('forbid');
      expect(route.response?.status).toBe(200);
      expect(route.response?.schema).toBeTruthy();
      if (route.method === 'POST') {
        expect(route.audit).toEqual({ kind: 'write', required: true });
      } else {
        expect(route.audit).toEqual({ kind: 'sensitive-read', required: true });
      }
      expect(ROUTES.find((item) => item.operationId === route.operationId)).toBe(route);
      const serialized = JSON.stringify(route);
      expect(serialized).not.toContain('/api/v1/auth/');
      expect(serialized).not.toContain('qingdan_session');
    }
    expect(validateRegistry(ROUTES)).toEqual([]);
  });

  it('OpenAPI 中匿名步骤不要求会话，会话内步骤只认 adminCookieAuth', () => {
    const doc = buildOpenApiDocument(ROUTES);
    for (const [operationId, , path, publicAccess] of [
      ['api_integration.admin_auth.mfa_setup', 'POST', '/api/v1/developer/auth/mfa/setup', true],
      ['api_integration.admin_auth.mfa_verify', 'POST', '/api/v1/developer/auth/mfa/verify', true],
      ['api_integration.admin_auth.mfa_recover', 'POST', '/api/v1/developer/auth/mfa/recover', true],
      ['api_integration.admin_auth.mfa_ack', 'POST', '/api/v1/developer/auth/mfa/ack', true],
      ['api_integration.admin_auth.mfa_cancel', 'POST', '/api/v1/developer/auth/mfa/cancel', true],
      ['api_integration.admin_auth.mfa_regenerate', 'POST', '/api/v1/developer/auth/mfa/regenerate', false],
      ['api_integration.admin_auth.logout_all', 'POST', '/api/v1/developer/auth/logout-all', false],
      ['api_integration.admin_auth.security_events', 'GET', '/api/v1/developer/auth/security-events', false],
    ] as const) {
      const method = operationId.includes('security_events') ? 'get' : 'post';
      const op = doc.paths[path]?.[method];
      expect(op, operationId).toBeTruthy();
      expect(op?.security).toEqual(publicAccess ? [] : [{ adminCookieAuth: [] }]);
    }
  });

  it('setup 只回绑定信息，未知字段/非 otpauth 拒绝；verify 只收 6 位动态码', () => {
    expect(DeveloperMfaSetupOutputSchema.parse(setup)).toEqual(setup);
    expect(DeveloperMfaSetupOutputSchema.safeParse({ ...setup, id: identity.id }).success).toBe(false);
    expect(DeveloperMfaSetupOutputSchema.safeParse({ ...setup, status: 'ok' }).success).toBe(false);
    expect(DeveloperMfaSetupOutputSchema.safeParse({ ...setup, otpauthUri: 'https://example.test' }).success).toBe(false);
    expect(DeveloperMfaSetupOutputSchema.safeParse({ ...setup, secret: 'not base32!' }).success).toBe(false);
    expect(DeveloperMfaVerifyInputSchema.parse({ code: '000123' })).toEqual({ code: '000123' });
    expect(DeveloperMfaVerifyInputSchema.safeParse({ code: '000123', phone: '13900000001' }).success).toBe(false);
    expect(DeveloperMfaVerifyInputSchema.safeParse({ code: '12345' }).success).toBe(false);
    expect(DeveloperMfaVerifyInputSchema.safeParse({ code: '1234567' }).success).toBe(false);
    expect(DeveloperMfaVerifyInputSchema.safeParse({ code: 123456 }).success).toBe(false);
  });

  it('动态码/请求头严格 6 位数字，保留前导零，拒绝数字类型与越界长度', () => {
    expect(DeveloperTotpCodeSchema.parse('000001')).toBe('000001');
    expect(DeveloperTotpHeaderSchema.parse('012345')).toBe('012345');
    for (const invalid of ['12345', '1234567', '12345a', ' 123456', '123 456', '１２３４５６', '']) {
      expect(DeveloperTotpCodeSchema.safeParse(invalid).success, invalid).toBe(false);
      expect(DeveloperTotpHeaderSchema.safeParse(invalid).success, invalid).toBe(false);
    }
    expect(DeveloperTotpCodeSchema.safeParse(123456).success).toBe(false);
    expect(DeveloperTotpHeaderSchema.safeParse(123456).success).toBe(false);
  });

  it('verify 返回已验证身份或 10 条一次性恢复码批次，批次不足/超出/重复均拒绝', () => {
    expect(DeveloperMfaVerifyOutputSchema.parse({ status: 'ok', ...identity })).toEqual({
      status: 'ok',
      ...identity,
    });
    expect(
      DeveloperMfaVerifyOutputSchema.parse({
        status: 'enrollment_ack_required',
        recoveryCodes: recoveryCodes(),
      }),
    ).toMatchObject({ status: 'enrollment_ack_required' });
    expect(
      DeveloperMfaVerifyOutputSchema.safeParse({
        status: 'ok',
        ...identity,
        recoveryCodes: recoveryCodes(),
      }).success,
    ).toBe(false);
    expect(
      DeveloperMfaVerifyOutputSchema.safeParse({
        status: 'enrollment_ack_required',
        recoveryCodes: recoveryCodes(9),
      }).success,
    ).toBe(false);
    expect(
      DeveloperMfaVerifyOutputSchema.safeParse({
        status: 'enrollment_ack_required',
        recoveryCodes: recoveryCodes(11),
      }).success,
    ).toBe(false);
    expect(
      DeveloperMfaVerifyOutputSchema.safeParse({
        status: 'enrollment_ack_required',
        recoveryCodes: [...recoveryCodes(9), recoveryCodes(1)[0]],
      }).success,
    ).toBe(false);
    expect(DeveloperMfaRecoveryCodesSchema.parse({ recoveryCodes: recoveryCodes() })).toEqual({
      recoveryCodes: recoveryCodes(),
    });
    expect(DeveloperRecoveryCodeBatchSchema.safeParse(recoveryCodes(10)).success).toBe(true);
    expect(DeveloperRecoveryCodeSchema.safeParse('SHORT').success).toBe(false);
  });

  it('recover 只收 recoveryCode 并固定返回 enrollment_required；ack 必须显式确认保存', () => {
    expect(DeveloperMfaRecoverInputSchema.parse({ recoveryCode: 'RECOVERY-0001' })).toEqual({
      recoveryCode: 'RECOVERY-0001',
    });
    expect(DeveloperMfaRecoverInputSchema.safeParse({ recoveryCode: 'RECOVERY-0001', code: '000123' }).success).toBe(false);
    expect(DeveloperMfaRecoverInputSchema.safeParse({ recoveryCode: 'short' }).success).toBe(false);
    expect(DeveloperMfaRecoverInputSchema.safeParse({ recoveryCode: 'bad_code!' }).success).toBe(false);
    expect(DeveloperMfaRecoverOutputSchema.parse({ status: 'enrollment_required' })).toEqual({
      status: 'enrollment_required',
    });
    expect(DeveloperMfaRecoverOutputSchema.safeParse({ status: 'totp_required' }).success).toBe(false);
    expect(DeveloperMfaAckInputSchema.parse({ confirmed: true })).toEqual({ confirmed: true });
    expect(DeveloperMfaAckInputSchema.safeParse({ confirmed: false }).success).toBe(false);
    expect(DeveloperMfaAckInputSchema.safeParse({ confirmed: true, extra: 1 }).success).toBe(false);
    expect(DeveloperMfaAckOutputSchema.parse({ status: 'ok', ...identity })).toEqual({
      status: 'ok',
      ...identity,
    });
    expect(DeveloperMfaAckOutputSchema.safeParse({ status: 'ok', ...identity, extra: 1 }).success).toBe(false);
  });

  it('regenerate 需挑战内密码与 6 位新动态码并返回新一批 10 码；cancel/logout-all 固定 ok', () => {
    expect(DeveloperMfaRegenerateInputSchema.parse({ password: 'new-password', code: '000123' })).toEqual({
      password: 'new-password',
      code: '000123',
    });
    expect(DeveloperMfaRegenerateInputSchema.safeParse({ password: 'new-password' }).success).toBe(false);
    expect(DeveloperMfaRegenerateInputSchema.safeParse({ password: 'new-password', code: '12345' }).success).toBe(false);
    expect(
      DeveloperMfaRegenerateInputSchema.safeParse({ password: 'new-password', code: '000123', extra: 1 }).success,
    ).toBe(false);
    expect(DeveloperMfaRegenerateOutputSchema.parse({ recoveryCodes: recoveryCodes() })).toEqual({
      recoveryCodes: recoveryCodes(),
    });
    expect(DeveloperMfaRegenerateOutputSchema.safeParse({ recoveryCodes: recoveryCodes(9) }).success).toBe(false);
    expect(DeveloperMfaCancelOutputSchema.parse({ ok: true })).toEqual({ ok: true });
    expect(DeveloperMfaCancelOutputSchema.safeParse({ ok: true, extra: 1 }).success).toBe(false);
    expect(DeveloperMfaLogoutAllOutputSchema.parse({ ok: true })).toEqual({ ok: true });
    expect(DeveloperMfaLogoutAllOutputSchema.safeParse({ ok: false }).success).toBe(false);
  });

  it('安全提醒仅当前账号固定类别+时间、最多 20 条且拒绝附加敏感字段', () => {
    expect(DEVELOPER_MFA_SECURITY_EVENT_CATEGORIES).toEqual([
      'login_failure_burst',
      'new_device_login',
      'recovery_code_used',
      'factor_rebound',
      'recovery_codes_regenerated',
      'all_sessions_revoked',
    ]);
    const at = '2026-12-30T08:00:00.000Z';
    expect(DeveloperMfaSecurityEventSchema.parse({ category: 'new_device_login', occurredAt: at })).toEqual({
      category: 'new_device_login',
      occurredAt: at,
    });
    expect(DeveloperMfaSecurityEventSchema.safeParse({ category: 'unknown', occurredAt: at }).success).toBe(false);
    expect(
      DeveloperMfaSecurityEventSchema.safeParse({ category: 'new_device_login', occurredAt: at, phone: '13900000001' }).success,
    ).toBe(false);
    expect(DeveloperMfaSecurityEventSchema.safeParse({ category: 'new_device_login', occurredAt: 'nope' }).success).toBe(false);
    const maxItems = Array.from({ length: 20 }, (_, index) => ({
      category: 'login_failure_burst' as const,
      occurredAt: new Date(Date.parse(at) + index * 1000).toISOString(),
    }));
    expect(DeveloperMfaSecurityEventsOutputSchema.parse({ items: maxItems }).items).toHaveLength(20);
    expect(DeveloperMfaSecurityEventsOutputSchema.safeParse({ items: [...maxItems, maxItems[0]] }).success).toBe(false);
    expect(DeveloperMfaSecurityEventsOutputSchema.safeParse({ items: maxItems, accountId: identity.id }).success).toBe(false);
  });

  it('仅新增开发者认证契约，不改变员工身份/登录路径', () => {
    expect(AdminIdentitySchema.parse(identity)).toEqual(identity);
    for (const route of DEVELOPER_MFA_ROUTES) {
      expect(route.path.startsWith('/api/v1/developer/auth/')).toBe(true);
      expect(route.domain).not.toBe('employee');
    }
  });
});
