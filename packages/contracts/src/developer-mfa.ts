import { z } from 'zod';
import { AdminIdentitySchema } from './admin-accounts.js';
import { DeveloperTotpCodeSchema } from './http.js';
import { defineRoute, type RouteDef } from './registry.js';

export {
  DEVELOPER_AUTH_NEXT_STATUSES,
  DeveloperMfaNextSchema,
  DeveloperMfaNextStatusSchema,
  type DeveloperMfaNext,
  type DeveloperMfaNextStatus,
} from './admin-accounts.js';
export {
  DEVELOPER_STEP_UP_HEADER_SCHEMA,
  DEVELOPER_TOTP_HEADER,
  DeveloperTotpCodeSchema,
  DeveloperTotpHeaderSchema,
} from './http.js';

/**
 * #659 公网运维双重验证（阶段 1：契约）。
 *
 * - 密码登录与强改只返回下一步（password_change_required / enrollment_required / totp_required），
 *   不在密码或强改响应中返回身份或签发会话；
 * - 测试 `DeveloperMfaNextSchema` 拒绝 `{status:'ok'}` 与未知字段；
 * - 认证步骤沿用 developer 模块、独立 Cookie，不使用员工会话/bearer；
 * - 动态码固定 6 位（允许前导零），挑战 5 分钟、连续 5 次失败失效、恢复码每批 10 个；
 * - 所有恢复码/绑定材料只允许在对应一次性响应中返回，响应对象严格禁止附加身份字段。
 */

export const DEVELOPER_MFA_TOTP_DIGITS = 6;
export const DEVELOPER_MFA_TOTP_PERIOD_SECONDS = 30;
export const DEVELOPER_MFA_TOTP_WINDOW_STEPS = 1;
export const DEVELOPER_MFA_CHALLENGE_TTL_SECONDS = 300;
export const DEVELOPER_MFA_MAX_CONSECUTIVE_FAILURES = 5;
export const DEVELOPER_MFA_RECOVERY_CODE_COUNT = 10;
export const DEVELOPER_MFA_SECURITY_EVENT_LIMIT = 20;

export const DEVELOPER_MFA_SECURITY_EVENT_CATEGORIES = [
  'login_failure_burst',
  'new_device_login',
  'recovery_code_used',
  'factor_rebound',
  'recovery_codes_regenerated',
  'all_sessions_revoked',
] as const;
export type DeveloperMfaSecurityEventCategory =
  (typeof DEVELOPER_MFA_SECURITY_EVENT_CATEGORIES)[number];

export const DeveloperMfaSetupOutputSchema = z
  .object({
    secret: z.string().min(16).max(128).regex(/^[A-Z2-7]+=*$/, '密钥必须是 Base32'),
    otpauthUri: z.string().regex(/^otpauth:\/\/totp\//, '绑定 URI 必须是 otpauth://totp/'),
  })
  .strict();
export type DeveloperMfaSetupOutput = z.infer<typeof DeveloperMfaSetupOutputSchema>;

export const DeveloperMfaVerifyInputSchema = z
  .object({
    code: DeveloperTotpCodeSchema,
  })
  .strict();
export type DeveloperMfaVerifyInput = z.infer<typeof DeveloperMfaVerifyInputSchema>;

export const DeveloperRecoveryCodeSchema = z
  .string()
  .min(8)
  .max(64)
  .regex(/^[A-Za-z0-9-]+$/, '恢复码格式不合法');
export const DeveloperRecoveryCodeBatchSchema = z
  .array(DeveloperRecoveryCodeSchema)
  .length(DEVELOPER_MFA_RECOVERY_CODE_COUNT)
  .refine(
    (codes) => new Set(codes).size === codes.length,
    '恢复码批次必须互不重复',
  );
export const DeveloperMfaRecoveryCodesSchema = z
  .object({
    recoveryCodes: DeveloperRecoveryCodeBatchSchema,
  })
  .strict();
export type DeveloperMfaRecoveryCodes = z.infer<typeof DeveloperMfaRecoveryCodesSchema>;

export const DeveloperMfaVerifiedIdentitySchema = AdminIdentitySchema.extend({
  status: z.literal('ok'),
}).strict();
export type DeveloperMfaVerifiedIdentity = z.infer<typeof DeveloperMfaVerifiedIdentitySchema>;

export const DeveloperMfaEnrollmentAckRequiredSchema = z
  .object({
    status: z.literal('enrollment_ack_required'),
    recoveryCodes: DeveloperRecoveryCodeBatchSchema,
  })
  .strict();

export const DeveloperMfaVerifyOutputSchema = z.discriminatedUnion('status', [
  DeveloperMfaVerifiedIdentitySchema,
  DeveloperMfaEnrollmentAckRequiredSchema,
]);
export type DeveloperMfaVerifyOutput = z.infer<typeof DeveloperMfaVerifyOutputSchema>;

export const DeveloperMfaRecoverInputSchema = z
  .object({
    recoveryCode: DeveloperRecoveryCodeSchema,
  })
  .strict();
export type DeveloperMfaRecoverInput = z.infer<typeof DeveloperMfaRecoverInputSchema>;

export const DeveloperMfaRecoverOutputSchema = z
  .object({
    status: z.literal('enrollment_required'),
  })
  .strict();
export type DeveloperMfaRecoverOutput = z.infer<typeof DeveloperMfaRecoverOutputSchema>;

export const DeveloperMfaAckInputSchema = z
  .object({
    confirmed: z.literal(true),
  })
  .strict();
export type DeveloperMfaAckInput = z.infer<typeof DeveloperMfaAckInputSchema>;
export const DeveloperMfaAckOutputSchema = DeveloperMfaVerifiedIdentitySchema;
export type DeveloperMfaAckOutput = z.infer<typeof DeveloperMfaAckOutputSchema>;

export const DeveloperMfaCancelOutputSchema = z
  .object({
    ok: z.literal(true),
  })
  .strict();
export type DeveloperMfaCancelOutput = z.infer<typeof DeveloperMfaCancelOutputSchema>;

export const DeveloperMfaRegenerateInputSchema = z
  .object({
    password: z.string().min(1).max(128),
    code: DeveloperTotpCodeSchema,
  })
  .strict();
export type DeveloperMfaRegenerateInput = z.infer<typeof DeveloperMfaRegenerateInputSchema>;
export const DeveloperMfaRegenerateOutputSchema = DeveloperMfaRecoveryCodesSchema;
export type DeveloperMfaRegenerateOutput = z.infer<typeof DeveloperMfaRegenerateOutputSchema>;

export const DeveloperMfaLogoutAllOutputSchema = z
  .object({
    ok: z.literal(true),
  })
  .strict();
export type DeveloperMfaLogoutAllOutput = z.infer<typeof DeveloperMfaLogoutAllOutputSchema>;

export const DeveloperMfaSecurityEventSchema = z
  .object({
    category: z.enum(DEVELOPER_MFA_SECURITY_EVENT_CATEGORIES),
    occurredAt: z.string().datetime(),
  })
  .strict();
export type DeveloperMfaSecurityEvent = z.infer<typeof DeveloperMfaSecurityEventSchema>;

export const DeveloperMfaSecurityEventsOutputSchema = z
  .object({
    items: z.array(DeveloperMfaSecurityEventSchema).max(DEVELOPER_MFA_SECURITY_EVENT_LIMIT),
  })
  .strict();
export type DeveloperMfaSecurityEventsOutput = z.infer<
  typeof DeveloperMfaSecurityEventsOutputSchema
>;

export const DeveloperMfaEmptyQuerySchema = z.object({}).strict();

const mfaRoute = {
  module: 'developer' as const,
  domain: 'api_integration' as const,
  ai: { policy: 'forbid' as const },
} as const;

const auth = '/api/v1/developer/auth';

export const DEVELOPER_MFA_ROUTES: readonly RouteDef[] = [
  defineRoute({
    ...mfaRoute,
    operationId: 'api_integration.admin_auth.mfa_setup',
    method: 'POST',
    path: auth + '/mfa/setup',
    action: 'read',
    publicAccess: true,
    audit: { kind: 'write' },
    summary: '运维双重验证：仅为当前挑战返回验证器绑定信息（不返回身份/会话/恢复码）',
    response: { status: 200, schema: DeveloperMfaSetupOutputSchema },
  }),
  defineRoute({
    ...mfaRoute,
    operationId: 'api_integration.admin_auth.mfa_verify',
    method: 'POST',
    path: auth + '/mfa/verify',
    action: 'read',
    publicAccess: true,
    audit: { kind: 'write' },
    summary: '运维双重验证：只收 6 位动态码，返回已验证身份或新绑定的一次性 10 个恢复码批次',
    request: { body: DeveloperMfaVerifyInputSchema },
    response: { status: 200, schema: DeveloperMfaVerifyOutputSchema },
  }),
  defineRoute({
    ...mfaRoute,
    operationId: 'api_integration.admin_auth.mfa_recover',
    method: 'POST',
    path: auth + '/mfa/recover',
    action: 'read',
    publicAccess: true,
    audit: { kind: 'write' },
    summary: '运维双重验证：正确密码挑战内提交未用恢复码，只消费一码并进入强制重新绑定',
    request: { body: DeveloperMfaRecoverInputSchema },
    response: { status: 200, schema: DeveloperMfaRecoverOutputSchema },
  }),
  defineRoute({
    ...mfaRoute,
    operationId: 'api_integration.admin_auth.mfa_ack',
    method: 'POST',
    path: auth + '/mfa/ack',
    action: 'read',
    publicAccess: true,
    audit: { kind: 'write' },
    summary: '运维双重验证：确认已离线保存 10 个恢复码后才完成新绑定登录',
    request: { body: DeveloperMfaAckInputSchema },
    response: { status: 200, schema: DeveloperMfaAckOutputSchema },
  }),
  defineRoute({
    ...mfaRoute,
    operationId: 'api_integration.admin_auth.mfa_cancel',
    method: 'POST',
    path: auth + '/mfa/cancel',
    action: 'read',
    publicAccess: true,
    audit: { kind: 'write' },
    summary: '运维双重验证：取消当前挑战并作废本轮绑定/登录材料',
    response: { status: 200, schema: DeveloperMfaCancelOutputSchema },
  }),
  defineRoute({
    ...mfaRoute,
    operationId: 'api_integration.admin_auth.mfa_regenerate',
    method: 'POST',
    path: auth + '/mfa/regenerate',
    action: 'read',
    audit: { kind: 'write' },
    summary: '运维双重验证：有效会话内凭密码与新 6 位动态码重新生成 10 个恢复码并整批废止旧码',
    request: { body: DeveloperMfaRegenerateInputSchema },
    response: { status: 200, schema: DeveloperMfaRegenerateOutputSchema },
  }),
  defineRoute({
    ...mfaRoute,
    operationId: 'api_integration.admin_auth.logout_all',
    method: 'POST',
    path: auth + '/logout-all',
    action: 'read',
    audit: { kind: 'write' },
    summary: '运维双重验证：有效会话内退出本人全部设备（不触碰员工会话）',
    response: { status: 200, schema: DeveloperMfaLogoutAllOutputSchema },
  }),
  defineRoute({
    ...mfaRoute,
    operationId: 'api_integration.admin_auth.security_events',
    method: 'GET',
    path: auth + '/security-events',
    action: 'read',
    audit: { kind: 'sensitive-read' },
    summary: '运维双重验证：仅当前账号的脱敏安全提醒（固定类别与时间，最多 20 条）',
    request: { query: DeveloperMfaEmptyQuerySchema },
    response: { status: 200, schema: DeveloperMfaSecurityEventsOutputSchema },
  }),
];
