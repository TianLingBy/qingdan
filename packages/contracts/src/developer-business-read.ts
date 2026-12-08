import { z } from 'zod';
import { defineRoute, type RouteDef } from './registry.js';

/**
 * #605 / #612 唯一开发者主账号的业务只读契约（D111）。
 *
 * 交付边界（这是契约，不是已上线能力）：
 * - **只服务唯一受控主账号**：先选客户、再选该客户内一家已授权公司，只读销售单 / 采购单 /
 *   库存批次的列表与详情。普通开发者不会因此拿到业务权限，也不进任何员工岗位预设。
 * - **独立开发者域**：全部 11 条端点只要求 `developer_business.read`，不借用
 *   `sales.read` / `purchase.read` / `inventory_qty.read`，更不分配 `read_all` /
 *   `view_price` / `view_handler`。选户 / 选公司 / 清除只改平台会话上的选择状态，
 *   不是业务写操作，因此同样不需要业务写权限。
 * - **选择不是授权**：`selectionId` 是服务端签发的会话选择标识；服务端必须把它与当前
 *   有效开发者会话、目标客户、获准公司绑定校验，客户端提交的 ID 本身不构成授权。
 *   切换客户即清除原公司；清除 / 登出 / 撤权后旧选择不得再生效。
 * - **白名单输出模型**：本文件只定义开发者只读字段（单号、状态、行号、数量、可用 / 剩余
 *   数量），不序列化员工详情，也不携带金额、单价、成本、毛利、经手人、联系人、备注、
 *   附件、派生统计。所有对象 `.strict()`，多一个字段即校验失败。
 * - **审计**：六类业务 GET 是敏感读（`sensitive-read`，必记）；选户 / 选公司 / 清除是
 *   会话状态写（`write`，必记），审计只记真实开发者、目标客户 / 公司与结果，不记业务
 *   正文、搜索词、令牌。AI 一律禁止（D52① / D108）。
 * - **分页**：列表用 `after`（上一页最后一条业务 id，UUID）+ `limit`（1..100），详情
 *   明确禁止 `after` / `limit`，避免把详情当列表探针。
 */

/** 数量 / 可用量 / 剩余量：`numeric(18,6)` 的十进制字符串，非负、最多 6 位小数。 */
const DecimalQuantitySchema = z
  .string()
  .regex(/^\d{1,12}(\.\d{1,6})?$/, '必须是 decimal 字符串（非负、最多 6 位小数）');

/** 选项（客户 / 公司）只回 id 与名称。 */
export const DeveloperBusinessOptionSchema = z
  .object({
    id: z.string().uuid(),
    name: z.string().min(1).max(64),
  })
  .strict();
export type DeveloperBusinessOption = z.infer<typeof DeveloperBusinessOptionSchema>;

/** 选择页选项：不分页，天然来自授权记录，不从全库枚举。 */
export const DeveloperBusinessOptionsSchema = z
  .object({ items: z.array(DeveloperBusinessOptionSchema) })
  .strict();
export type DeveloperBusinessOptions = z.infer<typeof DeveloperBusinessOptionsSchema>;

/**
 * 平台会话上的当前选择。
 * - 选客户后 `companyId` 为 `null`（原公司已被清除）；
 * - 选公司后 `companyId` 非空；
 * - `selectionId` 由服务端返回，后续请求原样带回。
 */
export const DeveloperBusinessSelectionSchema = z
  .object({
    selectionId: z.string().uuid(),
    tenantId: z.string().uuid(),
    companyId: z.string().uuid().nullable(),
  })
  .strict();
export type DeveloperBusinessSelection = z.infer<typeof DeveloperBusinessSelectionSchema>;

/** 清除选择：只回 `ok: true`，不回旧选择内容。 */
export const DeveloperBusinessClearResultSchema = z.object({ ok: z.literal(true) }).strict();
export type DeveloperBusinessClearResult = z.infer<typeof DeveloperBusinessClearResultSchema>;

/** 选客户：首次选择可省略 `selectionId`；带旧 `selectionId` 时切换并清除原公司。 */
export const DeveloperBusinessTenantSelectInputSchema = z
  .object({
    tenantId: z.string().uuid(),
    selectionId: z.string().uuid().optional(),
  })
  .strict();
export type DeveloperBusinessTenantSelectInput = z.infer<
  typeof DeveloperBusinessTenantSelectInputSchema
>;

/** 选公司：必须同时带客户与当前选择标识，防止拿旧选择跨客户复用。 */
export const DeveloperBusinessCompanySelectInputSchema = z
  .object({
    tenantId: z.string().uuid(),
    companyId: z.string().uuid(),
    selectionId: z.string().uuid(),
  })
  .strict();
export type DeveloperBusinessCompanySelectInput = z.infer<
  typeof DeveloperBusinessCompanySelectInputSchema
>;

/** 清除选择：必须带当前选择标识。 */
export const DeveloperBusinessClearInputSchema = z
  .object({ selectionId: z.string().uuid() })
  .strict();
export type DeveloperBusinessClearInput = z.infer<typeof DeveloperBusinessClearInputSchema>;

/** 公司选项：只能在已选客户内查，故必须带 `tenantId` 与 `selectionId`。 */
export const DeveloperBusinessCompaniesQuerySchema = z
  .object({
    tenantId: z.string().uuid(),
    selectionId: z.string().uuid(),
  })
  .strict();
export type DeveloperBusinessCompaniesQuery = z.infer<typeof DeveloperBusinessCompaniesQuerySchema>;

/** 业务列表：客户 + 公司 + 选择三者齐全；`after` 是上一页最后一条业务 id。 */
export const DeveloperBusinessListQuerySchema = z
  .object({
    tenantId: z.string().uuid(),
    companyId: z.string().uuid(),
    selectionId: z.string().uuid(),
    after: z.string().uuid().optional(),
    limit: z.coerce.number().int().min(1).max(100).optional(),
  })
  .strict();
export type DeveloperBusinessListQuery = z.infer<typeof DeveloperBusinessListQuerySchema>;

/** 业务详情：只允许定位字段，明确禁止 `after` / `limit`（`.strict()` 直接拒绝）。 */
export const DeveloperBusinessDetailQuerySchema = z
  .object({
    tenantId: z.string().uuid(),
    companyId: z.string().uuid(),
    selectionId: z.string().uuid(),
  })
  .strict();
export type DeveloperBusinessDetailQuery = z.infer<typeof DeveloperBusinessDetailQuerySchema>;

/** 销售单 / 采购单列表项：只有 id、单号、状态，没有金额、经手人、联系人。 */
export const DeveloperBusinessOrderListItemSchema = z
  .object({
    id: z.string().uuid(),
    number: z.string().min(1).max(64),
    status: z.string().min(1).max(16),
  })
  .strict();
export type DeveloperBusinessOrderListItem = z.infer<typeof DeveloperBusinessOrderListItemSchema>;

export const DeveloperBusinessOrderListSchema = z
  .object({ items: z.array(DeveloperBusinessOrderListItemSchema) })
  .strict();
export type DeveloperBusinessOrderList = z.infer<typeof DeveloperBusinessOrderListSchema>;

/** 明细行：只有行号与数量，没有单价 / 金额 / 商品名 / 批次。 */
export const DeveloperBusinessOrderLineSchema = z
  .object({
    lineNo: z.number().int().positive(),
    quantity: DecimalQuantitySchema,
  })
  .strict();
export type DeveloperBusinessOrderLine = z.infer<typeof DeveloperBusinessOrderLineSchema>;

export const DeveloperBusinessOrderDetailSchema = z
  .object({
    id: z.string().uuid(),
    number: z.string().min(1).max(64),
    status: z.string().min(1).max(16),
    lines: z.array(DeveloperBusinessOrderLineSchema),
  })
  .strict();
export type DeveloperBusinessOrderDetail = z.infer<typeof DeveloperBusinessOrderDetailSchema>;

/** 库存批次列表项：只有批次 id、批次号、可用数量。 */
export const DeveloperBusinessBatchListItemSchema = z
  .object({
    id: z.string().uuid(),
    number: z.string().min(1).max(64),
    availableQty: DecimalQuantitySchema,
  })
  .strict();
export type DeveloperBusinessBatchListItem = z.infer<typeof DeveloperBusinessBatchListItemSchema>;

export const DeveloperBusinessBatchListSchema = z
  .object({ items: z.array(DeveloperBusinessBatchListItemSchema) })
  .strict();
export type DeveloperBusinessBatchList = z.infer<typeof DeveloperBusinessBatchListSchema>;

/** 库存批次详情：可用量与剩余量；不含锁价成本、商品名、保管人、占用来源。 */
export const DeveloperBusinessBatchDetailSchema = z
  .object({
    id: z.string().uuid(),
    number: z.string().min(1).max(64),
    availableQty: DecimalQuantitySchema,
    remainingQty: DecimalQuantitySchema,
  })
  .strict();
export type DeveloperBusinessBatchDetail = z.infer<typeof DeveloperBusinessBatchDetailSchema>;

const developerBusinessRoute = {
  module: 'developer' as const,
  domain: 'developer_business' as const,
  // 开发者业务只读对所有主体（含 AI）关闭：唯一主账号也只在人工操作下使用。
  ai: { policy: 'forbid' as const },
};

/**
 * #605 / #612 开发者业务只读端点（11 条）。
 *
 * 选户 / 选公司 / 清除是**会话状态写**，不是业务写：它们只改平台会话上的选择，
 * 权限仍只要求 `developer_business.read`（D111），审计按会话状态写记 `write`。
 */
export const DEVELOPER_BUSINESS_ROUTES: readonly RouteDef[] = [
  defineRoute({
    ...developerBusinessRoute,
    operationId: 'developer_business.tenants',
    method: 'GET',
    path: '/api/v1/developer/business/tenants',
    action: 'read',
    summary: '开发者主账号可选客户（来自授权记录，只回 id 与名称）',
    audit: { kind: 'sensitive-read' },
    // 选客户前没有任何查询参数；仍登记严格空对象，多传一个参数即拒绝。
    request: { query: z.object({}).strict() },
    response: { status: 200, schema: DeveloperBusinessOptionsSchema },
  }),
  defineRoute({
    ...developerBusinessRoute,
    operationId: 'developer_business.tenant',
    method: 'POST',
    path: '/api/v1/developer/business/tenant',
    action: 'read',
    summary: '选择客户（只改平台会话选择；切换即清除原公司）',
    audit: { kind: 'write' },
    request: { body: DeveloperBusinessTenantSelectInputSchema },
    response: { status: 200, schema: DeveloperBusinessSelectionSchema },
  }),
  defineRoute({
    ...developerBusinessRoute,
    operationId: 'developer_business.companies',
    method: 'GET',
    path: '/api/v1/developer/business/companies',
    action: 'read',
    summary: '已选客户内获准公司（只回 id 与名称，来自授权记录）',
    audit: { kind: 'sensitive-read' },
    request: { query: DeveloperBusinessCompaniesQuerySchema },
    response: { status: 200, schema: DeveloperBusinessOptionsSchema },
  }),
  defineRoute({
    ...developerBusinessRoute,
    operationId: 'developer_business.company',
    method: 'POST',
    path: '/api/v1/developer/business/company',
    action: 'read',
    summary: '选择公司（只改平台会话选择；客户与选择标识必须匹配）',
    audit: { kind: 'write' },
    request: { body: DeveloperBusinessCompanySelectInputSchema },
    response: { status: 200, schema: DeveloperBusinessSelectionSchema },
  }),
  defineRoute({
    ...developerBusinessRoute,
    operationId: 'developer_business.clear',
    method: 'POST',
    path: '/api/v1/developer/business/clear',
    action: 'read',
    summary: '清除平台会话上的选户 / 选公司（只回 ok）',
    audit: { kind: 'write' },
    request: { body: DeveloperBusinessClearInputSchema },
    response: { status: 200, schema: DeveloperBusinessClearResultSchema },
  }),
  defineRoute({
    ...developerBusinessRoute,
    operationId: 'developer_business.sales.list',
    method: 'GET',
    path: '/api/v1/developer/business/sales',
    action: 'read',
    summary: '已选公司的销售单列表（只回 id / 单号 / 状态）',
    audit: { kind: 'sensitive-read' },
    request: { query: DeveloperBusinessListQuerySchema },
    response: { status: 200, schema: DeveloperBusinessOrderListSchema },
  }),
  defineRoute({
    ...developerBusinessRoute,
    operationId: 'developer_business.sales.detail',
    method: 'GET',
    path: '/api/v1/developer/business/sales/{id}',
    action: 'read',
    summary: '销售单详情（单号 / 状态 / 行号与数量；不含价格、经手人、联系人）',
    audit: { kind: 'sensitive-read' },
    request: { query: DeveloperBusinessDetailQuerySchema },
    response: { status: 200, schema: DeveloperBusinessOrderDetailSchema },
  }),
  defineRoute({
    ...developerBusinessRoute,
    operationId: 'developer_business.purchase.list',
    method: 'GET',
    path: '/api/v1/developer/business/purchase',
    action: 'read',
    summary: '已选公司的采购单列表（只回 id / 单号 / 状态）',
    audit: { kind: 'sensitive-read' },
    request: { query: DeveloperBusinessListQuerySchema },
    response: { status: 200, schema: DeveloperBusinessOrderListSchema },
  }),
  defineRoute({
    ...developerBusinessRoute,
    operationId: 'developer_business.purchase.detail',
    method: 'GET',
    path: '/api/v1/developer/business/purchase/{id}',
    action: 'read',
    summary: '采购单详情（单号 / 状态 / 行号与数量；不含金额、成本、供应商联系人）',
    audit: { kind: 'sensitive-read' },
    request: { query: DeveloperBusinessDetailQuerySchema },
    response: { status: 200, schema: DeveloperBusinessOrderDetailSchema },
  }),
  defineRoute({
    ...developerBusinessRoute,
    operationId: 'developer_business.batches.list',
    method: 'GET',
    path: '/api/v1/developer/business/batches',
    action: 'read',
    summary: '已选公司的库存批次列表（只回 id / 批次号 / 可用数量）',
    audit: { kind: 'sensitive-read' },
    request: { query: DeveloperBusinessListQuerySchema },
    response: { status: 200, schema: DeveloperBusinessBatchListSchema },
  }),
  defineRoute({
    ...developerBusinessRoute,
    operationId: 'developer_business.batches.detail',
    method: 'GET',
    path: '/api/v1/developer/business/batches/{id}',
    action: 'read',
    summary: '库存批次详情（可用 / 剩余数量；不含锁价成本、商品名、保管人）',
    audit: { kind: 'sensitive-read' },
    request: { query: DeveloperBusinessDetailQuerySchema },
    response: { status: 200, schema: DeveloperBusinessBatchDetailSchema },
  }),
];
