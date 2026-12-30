import { z } from 'zod';
import { defineRoute, type RouteDef } from './registry.js';
import { DEVELOPER_STEP_UP_REQUEST_HEADERS } from './http.js';

/**
 * #659 第二阶段：运维授权独立域 developer_access 与预置子账号可委派权限。
 *
 * 边界：
 * - 只管理由受控运维显式预置且已停用的运维子账号；主账号、本人、developer_read_primary
 *   与既有普通账号不在后台管理范围内；
 * - 可委派白名单固定为 7 项既有运维权限，按规范顺序完整返回/写入；不包含
 *   `developer_access.*`（授权管理本身）、`developer_business.read`（D111 业务只读）、
 *   `api_integration.read`（会话基础能力）或任何员工权限；
 * - 权限集空数组允许用于撤权，但空集不能启用子账号；修改权限不自动启用；
 * - 响应只含账号 id、状态、强版本 ETag 与权限集，不含姓名、手机号或连接信息。
 */
export const DELEGATABLE_DEVELOPER_PERMISSIONS = [
  'api_integration.create',
  'api_integration.update',
  'developer_customer_accounts.read',
  'developer_customer_accounts.create',
  'developer_customer_accounts.update',
  'developer_tenants.create',
  'developer_tenants.update',
] as const;

export type DelegatableDeveloperPermission = (typeof DELEGATABLE_DEVELOPER_PERMISSIONS)[number];

const DelegatableDeveloperPermissionSchema = z.enum(
  DELEGATABLE_DEVELOPER_PERMISSIONS as unknown as [
    DelegatableDeveloperPermission,
    ...DelegatableDeveloperPermission[],
  ],
);

export const DeveloperDelegatablePermissionsSchema = z
  .array(DelegatableDeveloperPermissionSchema)
  .max(DELEGATABLE_DEVELOPER_PERMISSIONS.length)
  .refine((items) => new Set(items).size === items.length, {
    message: '不允许重复权限',
  });
export type DeveloperDelegatablePermissions = z.infer<
  typeof DeveloperDelegatablePermissionsSchema
>;

export const DeveloperAccountPermissionsSchema = z
  .object({
    accountId: z.string().uuid(),
    status: z.enum(['active', 'disabled']),
    version: z.number().int().positive(),
    permissions: DeveloperDelegatablePermissionsSchema,
    /** 独立的临时密码签发开关；不属于可委派七项，PATCH 七项不会改动它。 */
    canIssueEmployeePassword: z.boolean(),
  })
  .strict();
export type DeveloperAccountPermissions = z.infer<typeof DeveloperAccountPermissionsSchema>;

export const DeveloperAccountPermissionsUpdateInputSchema = z
  .object({
    permissions: DeveloperDelegatablePermissionsSchema,
  })
  .strict();
export type DeveloperAccountPermissionsUpdateInput = z.infer<
  typeof DeveloperAccountPermissionsUpdateInputSchema
>;

const ETagHeaderSchema = z.string().regex(/^"\d+"$/, 'ETag 必须是强版本 "\\"<version>\\""');

const developerAccessRoute = {
  module: 'developer' as const,
  domain: 'developer_access' as const,
  // 运维授权属敏感管理；AI 一律禁止（D52① / D108）。
  ai: { policy: 'forbid' as const },
};

export const DEVELOPER_ACCESS_ROUTES: readonly RouteDef[] = [
  defineRoute({
    ...developerAccessRoute,
    operationId: 'developer_access.account.permissions.read',
    method: 'GET',
    path: '/api/v1/admin-accounts/{id}/permissions',
    action: 'read',
    summary: '读取预置停用运维子账号的可委派权限集（最小字段、不含姓名手机号）',
    audit: { kind: 'sensitive-read' },
    response: {
      status: 200,
      schema: DeveloperAccountPermissionsSchema,
      headers: { ETag: ETagHeaderSchema },
    },
  }),
  defineRoute({
    ...developerAccessRoute,
    operationId: 'developer_access.account.permissions.update',
    method: 'PATCH',
    path: '/api/v1/admin-accounts/{id}/permissions',
    action: 'update',
    summary:
      '按完整权限集修改预置停用运维子账号的可委派权限（强 If-Match；逐项审计；不自动启用）',
    audit: { kind: 'write' },
    requiresIfMatch: true,
    request: {
      body: DeveloperAccountPermissionsUpdateInputSchema,
      headers: DEVELOPER_STEP_UP_REQUEST_HEADERS,
    },
    response: {
      status: 200,
      schema: DeveloperAccountPermissionsSchema,
      headers: { ETag: ETagHeaderSchema },
    },
  }),
];
