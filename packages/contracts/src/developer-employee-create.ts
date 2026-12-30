import { z } from 'zod';
import { defineRoute, type RouteDef } from './registry.js';
import { DeveloperCustomerEmployeeSchema, type DeveloperCustomerEmployee } from './developer-customers.js';
import { DEVELOPER_STEP_UP_REQUEST_HEADERS } from './http.js';

/**
 * 开发者后台在「指定轻单客户（tenant）」下新建普通员工（#600 B3b）。
 *
 * 与 B3a「新开客户」不同，这里不是开户：目标租户已存在，只新增一个普通员工账号。
 *
 * 边界（别在这里「顺手加字段」）：
 * - 目标 `tenantId` 只从路径拿，请求体不接收，`.strict()` 让多传即失败；
 * - 不接收 `employeeNo`（D48：服务端按租户发放 6 位工号）、不接收 `isOwner`
 *   （新建默认普通员工，老板标识属于另一条单列设计）、不接收任何权限/角色字段；
 * - `companyIds` / `positionIds` 都必须是该租户内既有实体；服务端逐条按
 *   `tenant_id` 校验，跨户引用按 404 拒绝，不做隐式迁移或自动建档；
 * - 手机号只在请求体出现，响应与审计都只回掩码。
 */
export const DeveloperCustomerEmployeeCreateInputSchema = z
  .object({
    name: z.string().trim().min(1).max(64),
    /** 测试/真实号码都只在服务端使用；11 位、以 1 开头（与 employee.phone CHECK 一致）。 */
    phone: z.string().regex(/^1[0-9]{10}$/),
    /** 该客户内既有公司；至少 1 个（D15 数据可见范围）。 */
    companyIds: z.array(z.string().uuid()).min(1),
    /** 该客户内既有岗位；至少 1 个（D4 一人多岗）。 */
    positionIds: z.array(z.string().uuid()).min(1),
  })
  .strict();
export type DeveloperCustomerEmployeeCreateInput = z.infer<
  typeof DeveloperCustomerEmployeeCreateInputSchema
>;

/** 新建成功回实体：复用目录员工实体，含 `isOwner=false`、`version` 与掩码手机号。 */
export const DeveloperCustomerEmployeeCreatedSchema = DeveloperCustomerEmployeeSchema;
export type DeveloperCustomerEmployeeCreated = DeveloperCustomerEmployee;

/** 新建表单的候选公司/岗位：只回 id 与名称，不携带权限、金额或业务字段。 */
const DeveloperEmployeeOptionSchema = z
  .object({
    id: z.string().uuid(),
    name: z.string().min(1).max(64),
  })
  .strict();

export const DeveloperCustomerEmployeeOptionsSchema = z
  .object({
    companies: z.array(DeveloperEmployeeOptionSchema),
    positions: z.array(DeveloperEmployeeOptionSchema),
  })
  .strict();
export type DeveloperCustomerEmployeeOptions = z.infer<
  typeof DeveloperCustomerEmployeeOptionsSchema
>;

const developerEmployeeRoute = {
  module: 'developer' as const,
  domain: 'developer_customer_accounts' as const,
  // 账号管理属敏感写；AI 一律禁止（D52① / D108）。
  ai: { policy: 'forbid' as const },
};

/**
 * #600 W3：在指定客户下新建普通员工 + 提供新建表单的合法候选。
 *
 * - 非公开：真实开发者会话 + 独立域 `developer_customer_accounts.create`；
 * - 新建不接收 isOwner / employeeNo / tenantId / 权限点；工号由 D48 服务端发放；
 * - 新记录没有 If-Match（201 回真实 version 与 ETag），个人状态 PATCH 才强制 If-Match；
 * - 候选接口与新建同一授权点，只回实际可选的启用公司/岗位 id+name，
 *   不放宽到业务数据域；无候选时前端必须禁提交并说明原因。
 */
export const DEVELOPER_EMPLOYEE_CREATE_ROUTES: readonly RouteDef[] = [
  defineRoute({
    ...developerEmployeeRoute,
    operationId: 'developer_customer_accounts.employee.create',
    method: 'POST',
    path: '/api/v1/developer/customers/{tenantId}/employees',
    action: 'create',
    summary: '指定轻单客户下新建普通员工（默认非所有者；D48 服务端发工号；独立 create 授予）',
    audit: { kind: 'write' },
    request: {
      body: DeveloperCustomerEmployeeCreateInputSchema,
      headers: DEVELOPER_STEP_UP_REQUEST_HEADERS,
    },
    response: { status: 201, schema: DeveloperCustomerEmployeeCreatedSchema },
  }),
  defineRoute({
    ...developerEmployeeRoute,
    operationId: 'developer_customer_accounts.employee.options',
    method: 'GET',
    path: '/api/v1/developer/customers/{tenantId}/employee-options',
    action: 'create',
    summary: '新建员工表单的合法候选：该客户内启用公司与岗位（需 create 授予，只回 id/name）',
    audit: { kind: 'sensitive-read' },
    response: { status: 200, schema: DeveloperCustomerEmployeeOptionsSchema },
  }),
];
