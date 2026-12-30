import { z } from 'zod';
import { defineRoute, type RouteDef } from './registry.js';
import { DeveloperAccountPermissionsSchema } from './developer-access.js';
import { DEVELOPER_STEP_UP_REQUEST_HEADERS } from './http.js';

/**
 * #659 第三阶段 B：普通员工单人 24 小时临时密码签发与主账号逐人开关。
 *
 * 边界：
 * - 独立 developer-only 功能点 `developer_employee_password.update`，不进入员工预设，
 *   也不在可委派七项内；只能由受控 CLI 预置授予主账号，随后由唯一预置主账号本人对
 *   单个已停用预置子账号用独立开关设置；
 * - 签发只接受确认标志 `{confirm:true}` 与强 If-Match（员工强版本）；禁止客户端传密码、
 *   有效期、手机号、批量目标；固定 24 小时、安全随机生成、首登强改、只在本次响应交付；
 * - 成功响应严格最小字段，不含哈希/手机号/IP/UA/会话标识；服务端 no-store。
 */
export const DeveloperEmployeePasswordGrantInputSchema = z
  .object({
    granted: z.boolean(),
  })
  .strict();
export type DeveloperEmployeePasswordGrantInput = z.infer<
  typeof DeveloperEmployeePasswordGrantInputSchema
>;

export const DeveloperEmployeePasswordIssueInputSchema = z
  .object({
    confirm: z.literal(true),
  })
  .strict();
export type DeveloperEmployeePasswordIssueInput = z.infer<
  typeof DeveloperEmployeePasswordIssueInputSchema
>;

export const DeveloperEmployeePasswordIssuedSchema = z
  .object({
    tenantId: z.string().uuid(),
    employeeId: z.string().uuid(),
    /** 签发后员工新的强版本（下一次 If-Match 依据）。 */
    version: z.number().int().positive(),
    /** 仅在本次响应交付一次的临时密码（固定 24 小时、首登必须修改）。 */
    temporaryPassword: z.string().min(8).max(128),
    expiresAt: z.string().datetime(),
  })
  .strict();
export type DeveloperEmployeePasswordIssued = z.infer<
  typeof DeveloperEmployeePasswordIssuedSchema
>;

const ETagHeaderSchema = z.string().regex(/^"\d+"$/, 'ETag 必须是强版本 "\\"<version>\\""');

const developerEmployeePasswordRoute = {
  module: 'developer' as const,
  domain: 'developer_employee_password' as const,
  // 临时密码签发与授权开关属敏感写，AI 一律禁止（D52① / D108）。
  ai: { policy: 'forbid' as const },
};

export const DEVELOPER_EMPLOYEE_PASSWORD_ROUTES: readonly RouteDef[] = [
  defineRoute({
    ...developerEmployeePasswordRoute,
    operationId: 'developer_employee_password.grant.update',
    method: 'PATCH',
    path: '/api/v1/admin-accounts/{id}/employee-password-grant',
    action: 'update',
    summary:
      '唯一预置主账号本人对单个已停用预置子账号设置临时密码签发开关（独立布尔；强 If-Match；不改七项权限）',
    audit: { kind: 'write' },
    requiresIfMatch: true,
    request: {
      body: DeveloperEmployeePasswordGrantInputSchema,
      headers: DEVELOPER_STEP_UP_REQUEST_HEADERS,
    },
    response: {
      status: 200,
      schema: DeveloperAccountPermissionsSchema,
      headers: { ETag: ETagHeaderSchema },
    },
  }),
  defineRoute({
    ...developerEmployeePasswordRoute,
    operationId: 'developer_employee_password.employee.issue',
    method: 'POST',
    path: '/api/v1/developer/customers/{tenantId}/employees/{employeeId}/temporary-password',
    action: 'update',
    summary:
      '对指定客户内单个普通在职员工签发 24 小时临时密码（仅确认标志 + 强 If-Match；首登强改；仅本次响应交付）',
    audit: { kind: 'write' },
    requiresIfMatch: true,
    request: {
      body: DeveloperEmployeePasswordIssueInputSchema,
      headers: DEVELOPER_STEP_UP_REQUEST_HEADERS,
    },
    response: {
      status: 200,
      schema: DeveloperEmployeePasswordIssuedSchema,
      headers: { ETag: ETagHeaderSchema },
    },
  }),
];
