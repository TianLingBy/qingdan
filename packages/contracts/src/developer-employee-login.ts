import { z } from 'zod';
import { defineRoute, type RouteDef } from './registry.js';
import { pageSchema, MAX_PAGE_LIMIT } from './pagination.js';
import {
  CustomerEmployeeStatusSchema,
  DeveloperCustomerEmployeeListQuerySchema,
  MaskedPhoneSchema,
} from './developer-customers.js';

/**
 * #659 第三阶段：员工登录状态与最近真实成功登录记录读取（只读）。
 *
 * 边界：
 * - 独立 developer-only 功能点 `developer_employee_login.read`，且还必须同时具备
 *   `developer_customer_accounts.read`；不进入员工预设/权限面，不在可委派七项内；
 * - 只按指定租户路径读取本户员工，不跨户、不做全表/按员工 N+1；
 * - 状态与记录字段严格最小投影：不含明文手机号、密码/哈希、IP、UA、会话标识、
 *   原始变更详情；敏感响应由服务端 no-store；
 * - 密码状态与成功登录分开：登录依据只认真实员工 session 的 issued_at（含已撤销/过期）；
 *   临时密码校验通过但 must_change 未发会话不算登录，改密成功发会话算；
 * - 历史记录只回签发时间与必要会话状态（active / revoked / expired），不返回会话 id。
 */

export const EmployeeLoginPasswordStateSchema = z.enum([
  'not_set',
  'temporary_pending_change',
  'temporary_expired',
  'changed',
]);
export type EmployeeLoginPasswordState = z.infer<typeof EmployeeLoginPasswordStateSchema>;

export const DeveloperEmployeeLoginStatusSchema = z
  .object({
    /** 员工标识。 */
    id: z.string().uuid(),
    tenantId: z.string().uuid(),
    name: z.string().min(1).max(64),
    /** 手机号只回掩码，明文不出服务端。 */
    phoneMasked: MaskedPhoneSchema,
    /** 员工个人状态（在职 / 停用），不是租户状态。 */
    status: CustomerEmployeeStatusSchema,
    isOwner: z.boolean(),
    /** 员工强版本（If-Match 口径，只读回显）。 */
    version: z.number().int().positive(),
    passwordState: EmployeeLoginPasswordStateSchema,
    /** 临时密码有效期；未设置或已改密为 null。 */
    passwordExpiresAt: z.string().datetime().nullable(),
    hasSuccessfulLogin: z.boolean(),
    lastSuccessfulLoginAt: z.string().datetime().nullable(),
    /** 最近实际访问时间（仅真实 last_seen_at 记录；未访问为 null，不推断在线）。 */
    lastSeenAt: z.string().datetime().nullable(),
  })
  .strict();
export type DeveloperEmployeeLoginStatus = z.infer<typeof DeveloperEmployeeLoginStatusSchema>;

export const DeveloperEmployeeLoginStatusPageSchema = pageSchema(DeveloperEmployeeLoginStatusSchema);
export type DeveloperEmployeeLoginStatusPage = z.infer<
  typeof DeveloperEmployeeLoginStatusPageSchema
>;

/** 列表筛选/分页沿用客户员工目录同一规则（limit/cursor/keyword）。 */
export const DeveloperEmployeeLoginStatusQuerySchema = DeveloperCustomerEmployeeListQuerySchema;
export type DeveloperEmployeeLoginStatusQuery = z.infer<
  typeof DeveloperEmployeeLoginStatusQuerySchema
>;

/** 历史记录查询只接受有界 limit（不接受 cursor，避免游标携带/暴露会话标识）。 */
export const DeveloperEmployeeLoginRecordsQuerySchema = z
  .object({
    limit: z.coerce.number().int().positive().max(MAX_PAGE_LIMIT).optional(),
  })
  .strict();
export type DeveloperEmployeeLoginRecordsQuery = z.infer<
  typeof DeveloperEmployeeLoginRecordsQuerySchema
>;

export const DeveloperEmployeeLoginRecordStatusSchema = z.enum(['active', 'revoked', 'expired']);
export type DeveloperEmployeeLoginRecordStatus = z.infer<
  typeof DeveloperEmployeeLoginRecordStatusSchema
>;

export const DeveloperEmployeeLoginRecordSchema = z
  .object({
    issuedAt: z.string().datetime(),
    status: DeveloperEmployeeLoginRecordStatusSchema,
  })
  .strict();
export type DeveloperEmployeeLoginRecord = z.infer<typeof DeveloperEmployeeLoginRecordSchema>;

export const DeveloperEmployeeLoginRecordListSchema = z
  .object({
    items: z.array(DeveloperEmployeeLoginRecordSchema),
  })
  .strict();
export type DeveloperEmployeeLoginRecordList = z.infer<
  typeof DeveloperEmployeeLoginRecordListSchema
>;

const developerEmployeeLoginRoute = {
  module: 'developer' as const,
  domain: 'developer_employee_login' as const,
  // 员工登录与账号状态属敏感读；AI 一律禁止（D52① / D108）。
  ai: { policy: 'forbid' as const },
};

export const DEVELOPER_EMPLOYEE_LOGIN_ROUTES: readonly RouteDef[] = [
  defineRoute({
    ...developerEmployeeLoginRoute,
    operationId: 'developer_employee_login.status.list',
    method: 'GET',
    path: '/api/v1/developer/customers/{tenantId}/employee-login-statuses',
    action: 'read',
    summary:
      '按指定客户分页列出员工登录与密码状态（双授权：developer_employee_login.read + developer_customer_accounts.read；最小脱敏字段）',
    audit: { kind: 'sensitive-read' },
    request: { query: DeveloperEmployeeLoginStatusQuerySchema },
    response: { status: 200, schema: DeveloperEmployeeLoginStatusPageSchema },
  }),
  defineRoute({
    ...developerEmployeeLoginRoute,
    operationId: 'developer_employee_login.record.list',
    method: 'GET',
    path: '/api/v1/developer/customers/{tenantId}/employees/{employeeId}/login-records',
    action: 'read',
    summary:
      '按单一员工查看最近实际成功登录记录（只回签发时间与会话状态；不含会话标识、IP、UA、密码或哈希）',
    audit: { kind: 'sensitive-read' },
    request: { query: DeveloperEmployeeLoginRecordsQuerySchema },
    response: { status: 200, schema: DeveloperEmployeeLoginRecordListSchema },
  }),
];
