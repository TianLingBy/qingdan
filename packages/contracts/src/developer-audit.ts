import { z } from 'zod';
import { defineRoute, type RouteDef } from './registry.js';
import { PageQuerySchema, pageSchema } from './pagination.js';

/**
 * #659 第四阶段：平台运维审计只读列表（脱敏投影）。
 *
 * - 独立 developer-only 域 `developer_audit.read`，不进员工预设；
 * - 仅平台运维事件（tenant_id IS NULL 且 actor_type='platform'），动作限定真实已知白名单；
 * - 只返回时间、受控动作、成功失败、可核验操作人显示名、目标类型与有限摘要码；
 * - 禁止原始 changes、原始 actor_id、会话标识、IP、UA、reason、手机号、目标 id 与任意自由文本。
 */
export const OPS_AUDIT_ACTIONS = [
  'api_integration.admin_auth.code',
  'api_integration.admin_auth.delivery',
  'api_integration.admin_auth.login',
  'api_integration.admin_auth.logout',
  'api_integration.admin_auth.me',
  'api_integration.admin_auth.password_options',
  'api_integration.admin_auth.password_login',
  'api_integration.admin_auth.password_change',
  'api_integration.admin_auth.mfa_setup',
  'api_integration.admin_auth.mfa_verify',
  'api_integration.admin_auth.mfa_recover',
  'api_integration.admin_auth.mfa_ack',
  'api_integration.admin_auth.mfa_cancel',
  'api_integration.admin_auth.mfa_regenerate',
  'api_integration.admin_auth.logout_all',
  'api_integration.admin_auth.security_events',
  'api_integration.admin_account.list',
  'api_integration.admin_account.create',
  'api_integration.admin_account.update',
  'api_integration.admin_account.bootstrap',
  'api_integration.admin_account.grant',
  'api_integration.admin_account.grant_scope',
  'api_integration.admin_account.designate_read_primary',
  'api_integration.admin_account.grant_business_company',
  'api_integration.admin_account.grant_dual_identity',
  'api_integration.admin_account.password_reset',
  'api_integration.admin_account.mfa_reset',
  'api_integration.admin_account.provision_disabled',
  'api_integration.admin_account.provision_ops',
  'developer_access.account.permissions.read',
  'developer_access.account.permissions.update',
  'developer_customer_accounts.directory.read',
  'developer_customer_accounts.employee.list',
  'developer_customer_accounts.employee.create',
  'developer_customer_accounts.employee.status',
  'developer_customer_accounts.employee.options',
  'developer_customer_accounts.employee.rename',
  'developer_customer_accounts.tenant.summary',
  'developer_customer_accounts.customer.create',
  'developer_tenants.customer.create',
  'developer_tenants.customer.status',
  'developer_tenants.customer.rename',
  'developer_tenants.customer.suspend',
  'developer_tenants.customer.resume',
  'developer_business.tenants',
  'developer_business.tenant',
  'developer_business.companies',
  'developer_business.company',
  'developer_business.clear',
  'developer_business.sales.list',
  'developer_business.sales.detail',
  'developer_business.purchase.list',
  'developer_business.purchase.detail',
  'developer_business.batches.list',
  'developer_business.batches.detail',
  'developer_employee_login.status.list',
  'developer_employee_login.record.list',
  'developer_employee_password.employee.issue',
  'developer_employee_password.grant.update',
  'developer_overview.workbench.read',
  'developer_audit.event.list',
] as const;
export type OpsAuditAction = (typeof OPS_AUDIT_ACTIONS)[number];

export const OPS_AUDIT_TARGET_TYPES = [
  'admin_account',
  'admin_session',
  'admin_login_code',
  'tenant',
  'employee',
  'company',
  'position',
  'developer_read_grant',
  'developer_dual_identity_grant',
  'developer_business',
  'overview',
  'audit_log',
  'http_request',
  'session',
  'other',
] as const;
export type OpsAuditTargetType = (typeof OPS_AUDIT_TARGET_TYPES)[number];

export const OPS_AUDIT_SUMMARY_CODES = [
  'account_bootstrapped',
  'account_created',
  'account_updated',
  'account_listed',
  'grant_changed',
  'scope_grant_changed',
  'primary_designated',
  'company_grant_changed',
  'dual_identity_granted',
  'password_reset',
  'mfa_reset',
  'accounts_provisioned',
  'auth_event',
  'permission_snapshot_read',
  'permission_snapshot_updated',
  'customer_directory_read',
  'customer_employee_read',
  'customer_employee_created',
  'customer_employee_status_changed',
  'customer_employee_renamed',
  'customer_employee_options_read',
  'tenant_created',
  'tenant_status_changed',
  'tenant_renamed',
  'employee_login_status_read',
  'employee_login_records_read',
  'employee_password_issued',
  'employee_password_grant_updated',
  'business_read',
  'overview_read',
  'audit_read',
  'other_operation',
] as const;
export type OpsAuditSummaryCode = (typeof OPS_AUDIT_SUMMARY_CODES)[number];

export const OpsAuditActionSchema = z.enum(OPS_AUDIT_ACTIONS as unknown as [OpsAuditAction, ...OpsAuditAction[]]);
export const OpsAuditTargetTypeSchema = z.enum(
  OPS_AUDIT_TARGET_TYPES as unknown as [OpsAuditTargetType, ...OpsAuditTargetType[]],
);
export const OpsAuditSummaryCodeSchema = z.enum(
  OPS_AUDIT_SUMMARY_CODES as unknown as [OpsAuditSummaryCode, ...OpsAuditSummaryCode[]],
);
export const OpsAuditOperatorKindSchema = z.enum(['admin', 'ops_cli', 'unknown']);

export const DeveloperAuditOperatorSchema = z
  .object({
    kind: OpsAuditOperatorKindSchema,
    displayName: z.string().min(1).max(64),
  })
  .strict();
export type DeveloperAuditOperator = z.infer<typeof DeveloperAuditOperatorSchema>;

export const DeveloperAuditEventSchema = z
  .object({
    occurredAt: z.string().datetime(),
    action: OpsAuditActionSchema,
    result: z.enum(['success', 'fail']),
    operator: DeveloperAuditOperatorSchema,
    targetType: OpsAuditTargetTypeSchema,
    summaryCode: OpsAuditSummaryCodeSchema,
  })
  .strict();
export type DeveloperAuditEvent = z.infer<typeof DeveloperAuditEventSchema>;

export const DeveloperAuditEventPageSchema = pageSchema(DeveloperAuditEventSchema);
export type DeveloperAuditEventPage = z.infer<typeof DeveloperAuditEventPageSchema>;

export const DeveloperAuditQuerySchema = PageQuerySchema.extend({
  result: z.enum(['success', 'fail']).optional(),
}).strict();
export type DeveloperAuditQuery = z.infer<typeof DeveloperAuditQuerySchema>;

const developerAuditRoute = {
  module: 'developer' as const,
  domain: 'developer_audit' as const,
  // 审计列表属敏感读，且访问本身必须审计；AI 一律禁止（D52① / D108）。
  ai: { policy: 'forbid' as const },
};

export const DEVELOPER_AUDIT_ROUTES: readonly RouteDef[] = [
  defineRoute({
    ...developerAuditRoute,
    operationId: 'developer_audit.event.list',
    method: 'GET',
    path: '/api/v1/developer/audit-logs',
    action: 'read',
    summary: '平台运维审计列表（时间倒序有界游标分页、result 筛选、白名单动作、脱敏投影、访问亦审计）',
    audit: { kind: 'sensitive-read' },
    request: { query: DeveloperAuditQuerySchema },
    response: { status: 200, schema: DeveloperAuditEventPageSchema },
  }),
];
