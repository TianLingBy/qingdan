import { z } from 'zod';
import { defineRoute, type RouteDef } from './registry.js';
import { PageQuerySchema, pageSchema } from './pagination.js';
import { DEVELOPER_STEP_UP_REQUEST_HEADERS } from './http.js';

/**
 * #600 B1：开发者「客户账号」契约（只有输入输出 schema；路由与正式授权点留 B2，
 * 本文件不定义任何端点，避免在 B1 落下无鉴权入口）。
 *
 * 被管理对象是**开通轻单的客户（tenant）**，不是客户自己维护的业务往来单位 customer：
 * 这里不引用 customer 域、表、标识或权限，也不出现 `customerId` / `customerNo` 等业务字段。
 *
 * 口径约束（别在这里「顺手加字段」）：
 * - **目录每项直接表示一个 tenant**：`tenantId`、名称、整户状态、版本、`owners` 全量数组；
 *   没有 tenant → customers[] 的嵌套层级；
 * - **所有者不折成一人**：`owners` 全量返回，多个都展示，无主账号时是空数组 `[]`；
 *   所有者来自租户内 `employee.is_owner = true` 的员工（D1/D15 老板标识），
 *   不是由平台运维指定（受控运维只适用于开发者主账号，与本契约无关）；
 * - **只回账号元数据**：手机号只回掩码（`138****8000`），明文号码不出服务端；
 *   订单、库存等业务数据不属于本契约，`.strict()` 让误加的字段直接校验失败；
 * - **搜索 + 有界分页**：分页复用引擎游标，`limit` 上限 200（见 `pagination.ts`）。
 *
 * 迁移对照（0001_platform_core.sql / 0002_platform_m1.sql）：
 * - `tenant.name` / `tenant.status` NOT NULL，`status` 值域是 `启用 / 停用`；
 * - `employee.name` / `phone` / `status` / `is_owner` / `version` 均 NOT NULL，
 *   `status` 值域是 `在职 / 停用`；本契约包含的字段没有可空列；
 * - `tenant` 表当前**没有** `version` 列。B3 的整户暂停/恢复要求版本与审计，
 *   故契约先行要求 `version`，迁移须在 B3/B4 补列后才可落地——本单不宣称数据库已完成。
 */

/** 整户状态：对齐 `tenant.status` 的数据库值域。 */
export const TenantStatusSchema = z.enum(['启用', '停用']);
export type TenantStatus = z.infer<typeof TenantStatusSchema>;

/** 员工个人状态：对齐 `employee.status` 的数据库值域（整户暂停不改个人状态）。 */
export const CustomerEmployeeStatusSchema = z.enum(['在职', '停用']);
export type CustomerEmployeeStatus = z.infer<typeof CustomerEmployeeStatusSchema>;

/** 手机号掩码：11 位手机号保留前 3 位与后 4 位，中间固定 4 个星号。 */
export const MaskedPhoneSchema = z
  .string()
  .regex(/^1\d{2}\*{4}\d{4}$/, '手机号只接受掩码形式（如 138****8000）');

/**
 * 租户所有者（主账号）：`employee.is_owner = true` 的员工，目录里只展示身份元数据。
 * 注意这是数组元素——一个租户可以有多个所有者，也可能一个都没有。
 * `status` 是员工个人状态，不是整户状态。
 */
export const DeveloperCustomerOwnerSchema = z
  .object({
    /** 所有者员工 ID。 */
    id: z.string().uuid(),
    name: z.string().min(1).max(64),
    phoneMasked: MaskedPhoneSchema,
    status: CustomerEmployeeStatusSchema,
  })
  .strict();
export type DeveloperCustomerOwner = z.infer<typeof DeveloperCustomerOwnerSchema>;

/**
 * 目录中的一个租户：`owners` 为空数组表示无主账号。
 * 不包含业务客户字段（customerId / customerNo / 账期等），混入即校验失败。
 */
export const DeveloperCustomerTenantSchema = z
  .object({
    tenantId: z.string().uuid(),
    name: z.string().min(1).max(64),
    status: TenantStatusSchema,
    /** 乐观锁版本：B3 整户暂停/恢复的 If-Match 依据（迁移须先补 tenant.version 列）。 */
    version: z.number().int().positive(),
    owners: z.array(DeveloperCustomerOwnerSchema),
  })
  .strict();
export type DeveloperCustomerTenant = z.infer<typeof DeveloperCustomerTenantSchema>;

/**
 * 目录查询：`keyword` 按租户名称搜索（去空白后不得为空）；
 * 分页沿用游标 `limit`，上限 200，越界直接校验失败而不是静默截断。
 */
export const DeveloperCustomerDirectoryQuerySchema = PageQuerySchema.extend({
  keyword: z.string().trim().min(1).max(64).optional(),
}).strict();
export type DeveloperCustomerDirectoryQuery = z.infer<typeof DeveloperCustomerDirectoryQuerySchema>;

export const DeveloperCustomerDirectoryPageSchema = pageSchema(DeveloperCustomerTenantSchema);
export type DeveloperCustomerDirectoryPage = z.infer<typeof DeveloperCustomerDirectoryPageSchema>;

/**
 * 租户内员工：保留归属（`tenantId`）、`isOwner`、个人状态与乐观锁版本。
 * 归属只用租户标识，没有业务 customerId（移动/换绑不在本单能力内）。
 * 整户暂停是租户级动作，不改变这里的个人 `status`（两个状态在契约层不混用）。
 */
export const DeveloperCustomerEmployeeSchema = z
  .object({
    id: z.string().uuid(),
    tenantId: z.string().uuid(),
    name: z.string().min(1).max(64),
    phoneMasked: MaskedPhoneSchema,
    status: CustomerEmployeeStatusSchema,
    /** 对齐 `employee.is_owner`：老板标识，不是开发者主账号的授权标记。 */
    isOwner: z.boolean(),
    /** 乐观锁版本：写接口用强 ETag `"<version>"`。 */
    version: z.number().int().positive(),
  })
  .strict();
export type DeveloperCustomerEmployee = z.infer<typeof DeveloperCustomerEmployeeSchema>;

/** 租户内员工查询：与目录同口径的搜索 + 有界分页。 */
export const DeveloperCustomerEmployeeListQuerySchema = PageQuerySchema.extend({
  keyword: z.string().trim().min(1).max(64).optional(),
}).strict();
export type DeveloperCustomerEmployeeListQuery = z.infer<typeof DeveloperCustomerEmployeeListQuerySchema>;

export const DeveloperCustomerEmployeePageSchema = pageSchema(DeveloperCustomerEmployeeSchema);
export type DeveloperCustomerEmployeePage = z.infer<typeof DeveloperCustomerEmployeePageSchema>;

/**
 * 个人账号启停入参：只能改“这一个员工”的个人状态。
 * 不接收 tenantId/employeeId（走路径）、不接收 isOwner/权限、不接收整户状态；
 * 并发版本走 HTTP If-Match，不在 body 里重复。
 */
export const DeveloperCustomerEmployeeStatusInputSchema = z
  .object({ status: CustomerEmployeeStatusSchema })
  .strict();
export type DeveloperCustomerEmployeeStatusInput = z.infer<typeof DeveloperCustomerEmployeeStatusInputSchema>;

/**
 * 新开轻单客户：客户端只给名称与首位主账号信息；tenantId / employeeId / 工号 / isOwner / 权限
 * 一律服务端生成，`.strict()` 让客户端多传即失败。
 */
export const DeveloperCustomerCreateInputSchema = z
  .object({
    name: z.string().trim().min(1).max(64),
    ownerName: z.string().trim().min(1).max(64),
    /** 只在请求体里出现，响应与审计都只回掩码。 */
    phone: z.string().regex(/^1[0-9]{10}$/),
    /** 首家公司名（D16 公司码服务端发放）。 */
    companyName: z.string().trim().min(1).max(64),
  })
  .strict();
export type DeveloperCustomerCreateInput = z.infer<typeof DeveloperCustomerCreateInputSchema>;

export const DeveloperCustomerCreatedSchema = z
  .object({
    tenantId: z.string().uuid(),
    name: z.string().min(1).max(64),
    status: TenantStatusSchema,
    version: z.number().int().positive(),
    company: z
      .object({
        id: z.string().uuid(),
        name: z.string().min(1).max(64),
        code: z.string().regex(/^[0-9]{4}$/),
      })
      .strict(),
    position: z.object({ id: z.string().uuid(), name: z.string().min(1).max(64) }).strict(),
    owner: z
      .object({
        id: z.string().uuid(),
        employeeNo: z.string().regex(/^[0-9]{6}$/),
        name: z.string().min(1).max(64),
        phoneMasked: MaskedPhoneSchema,
        status: CustomerEmployeeStatusSchema,
        version: z.number().int().positive(),
      })
      .strict(),
  })
  .strict();
export type DeveloperCustomerCreated = z.infer<typeof DeveloperCustomerCreatedSchema>;

/** 整户状态统计（确认框用；后端按 tenant 上下文真实计数，与目录分页无关）。 */
export const DeveloperTenantSummarySchema = z
  .object({
    tenantId: z.string().uuid(),
    version: z.number().int().positive(),
    totalEmployees: z.number().int().nonnegative(),
    activeEmployees: z.number().int().nonnegative(),
    disabledEmployees: z.number().int().nonnegative(),
  })
  .strict();
export type DeveloperTenantSummary = z.infer<typeof DeveloperTenantSummarySchema>;

export const DeveloperTenantStatusInputSchema = z.object({ status: TenantStatusSchema }).strict();
export type DeveloperTenantStatusInput = z.infer<typeof DeveloperTenantStatusInputSchema>;

export const DeveloperTenantStatusSchema = z
  .object({
    tenantId: z.string().uuid(),
    name: z.string().min(1).max(64),
    status: TenantStatusSchema,
    version: z.number().int().positive(),
  })
  .strict();
export type DeveloperTenantStatus = z.infer<typeof DeveloperTenantStatusSchema>;

/**
 * 改名入参：只允许一个 `name`（trim 后 1..64）；版本走强 If-Match，不在 body 里重复。
 * 客户改名会同步首位 owner 的姓名；普通员工改名只改那一名非 owner。
 */
export const DeveloperCustomerNameInputSchema = z
  .object({ name: z.string().trim().min(1).max(64) })
  .strict();
export type DeveloperCustomerNameInput = z.infer<typeof DeveloperCustomerNameInputSchema>;

/** 客户改名响应：只回 tenant 的姓名与版本（首位 owner 同事务改名，不单独回）。 */
export const DeveloperCustomerNameSchema = z
  .object({
    tenantId: z.string().uuid(),
    name: z.string().min(1).max(64),
    version: z.number().int().positive(),
  })
  .strict();
export type DeveloperCustomerName = z.infer<typeof DeveloperCustomerNameSchema>;

const developerCustomerRoute = {
  module: 'developer' as const,
  domain: 'developer_customer_accounts' as const,
  // 只读账号元数据同样属敏感读；AI 一律禁止（D52① / D108）。
  ai: { policy: 'forbid' as const },
};

/** 轻单客户账号目录（B2b-2）：只读，必须持独立域 developer_customer_accounts.read。 */
export const DEVELOPER_CUSTOMER_ROUTES: readonly RouteDef[] = [
  defineRoute({
    ...developerCustomerRoute,
    operationId: 'developer_customer_accounts.directory.read',
    method: 'GET',
    path: '/api/v1/developer/customers',
    action: 'read',
    summary: '轻单客户账号目录（跨租户只读；按 tenant 分页，返回全部所有者与掩码手机号）',
    audit: { kind: 'sensitive-read' },
    request: { query: DeveloperCustomerDirectoryQuerySchema },
    response: { status: 200, schema: DeveloperCustomerDirectoryPageSchema },
  }),
  defineRoute({
    ...developerCustomerRoute,
    operationId: 'developer_customer_accounts.employee.list',
    method: 'GET',
    path: '/api/v1/developer/customers/{tenantId}/employees',
    action: 'read',
    summary: '指定轻单租户内的员工账号（强制 tenant_id；只回账号元数据与掩码手机号）',
    audit: { kind: 'sensitive-read' },
    request: { query: DeveloperCustomerEmployeeListQuerySchema },
    response: { status: 200, schema: DeveloperCustomerEmployeePageSchema },
  }),
  defineRoute({
    ...developerCustomerRoute,
    operationId: 'developer_customer_accounts.employee.status',
    method: 'PATCH',
    path: '/api/v1/developer/customers/{tenantId}/employees/{employeeId}/status',
    action: 'update',
    summary: '停用 / 恢复指定客户内的个人账号（独立 update 授予；强 If-Match；不复活旧凭证）',
    audit: { kind: 'write' },
    requiresIfMatch: true,
    request: {
      body: DeveloperCustomerEmployeeStatusInputSchema,
      headers: DEVELOPER_STEP_UP_REQUEST_HEADERS,
    },
    response: { status: 200, schema: DeveloperCustomerEmployeeSchema },
  }),
  defineRoute({
    ...developerCustomerRoute,
    operationId: 'developer_customer_accounts.tenant.summary',
    method: 'GET',
    path: '/api/v1/developer/customers/{tenantId}/status-summary',
    action: 'read',
    summary: '整户统计（总数/在职/原已单停，后端真实计数，供停用确认框）',
    audit: { kind: 'none' },
    response: { status: 200, schema: DeveloperTenantSummarySchema },
  }),
  defineRoute({
    ...developerCustomerRoute,
    operationId: 'developer_tenants.customer.status',
    method: 'PATCH',
    path: '/api/v1/developer/customers/{tenantId}/status',
    domain: 'developer_tenants',
    action: 'update',
    summary: '整户暂停/恢复（独立 update 授予；强 If-Match；全户撤销且不改个人状态）',
    audit: { kind: 'write' },
    requiresIfMatch: true,
    request: {
      body: DeveloperTenantStatusInputSchema,
      headers: DEVELOPER_STEP_UP_REQUEST_HEADERS,
    },
    response: { status: 200, schema: DeveloperTenantStatusSchema },
  }),
  defineRoute({
    ...developerCustomerRoute,
    operationId: 'developer_tenants.customer.create',
    method: 'POST',
    path: '/api/v1/developer/customers',
    domain: 'developer_tenants',
    action: 'create',
    summary: '新开轻单客户（tenant+首家公司+零权限岗位+首位 owner，一次事务；需专用写通道）',
    audit: { kind: 'write' },
    request: {
      body: DeveloperCustomerCreateInputSchema,
      headers: DEVELOPER_STEP_UP_REQUEST_HEADERS,
    },
    response: { status: 201, schema: DeveloperCustomerCreatedSchema },
  }),
  defineRoute({
    ...developerCustomerRoute,
    operationId: 'developer_tenants.customer.rename',
    method: 'PATCH',
    path: '/api/v1/developer/customers/{tenantId}/name',
    domain: 'developer_tenants',
    action: 'update',
    summary: '改客户姓名（与首位 owner 姓名同事务；沿用 developer_tenants.update；强 If-Match）',
    audit: { kind: 'write' },
    requiresIfMatch: true,
    request: {
      body: DeveloperCustomerNameInputSchema,
      headers: DEVELOPER_STEP_UP_REQUEST_HEADERS,
    },
    response: { status: 200, schema: DeveloperCustomerNameSchema },
  }),
  defineRoute({
    ...developerCustomerRoute,
    operationId: 'developer_customer_accounts.employee.rename',
    method: 'PATCH',
    path: '/api/v1/developer/customers/{tenantId}/employees/{employeeId}/name',
    action: 'update',
    summary: '改该户普通员工姓名（仅非 owner；沿用 developer_customer_accounts.update；强 If-Match）',
    audit: { kind: 'write' },
    requiresIfMatch: true,
    request: {
      body: DeveloperCustomerNameInputSchema,
      headers: DEVELOPER_STEP_UP_REQUEST_HEADERS,
    },
    response: { status: 200, schema: DeveloperCustomerEmployeeSchema },
  }),
];
