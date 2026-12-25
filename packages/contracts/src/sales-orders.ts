import { z } from 'zod';
import { defineRoute, type RouteDef } from './registry.js';
import { PageQuerySchema, PageableSchema, pagedResultSchema } from './pagination.js';
import { SalesReceiptSchema } from './sales-receipts.js';
import { CustomerDraftSchema } from './masterdata-draft.js';

/**
 * 销售单 E 契约（契约第一批 §3.3 / §5.1 / §5.2 / §10，第一批第一切）。
 *
 * 口径约束（别在这里「顺手加字段」）：
 * - **金额与数量一律 decimal 字符串**（D54 `numeric(18,6)`），不用 `number`，避免浮点误差；
 * - **单号由服务端按 D16 生成**，创建入参不接收 `orderNo`；
 * - **公司隔离**（D15）：销售单归属某一个公司，跨公司不可见；
 * - **只能引用本公司批次**（D22）：商品明细的 `batchIds` 至少 1 个，由实现侧校验归属；
 * - **E 单费用行金额必须 ≥ 0**（D39）：负数费用行会绕过破下限审批，schema 层直接拒绝；
 * - **状态直接复用** `documents.ts` 的 `HEADER_STATES`（进行中 / 已完成 / 已取消，§10），
 *   不另造英文枚举（D54 §9-6）；
 * - **取消规则复用** `documents.ts` 的 `canCancel` / `assertCancelable`（D21），
 *   本文件不重写一套级联判断；
 * - **金额可见性（D27 / D79）**：无 `sales.view_price` 时，列表与详情里的金额字段
 *   （`totalAmount`、`lines[].unitPrice|amount`、`fees[].unitPrice|amount`、
 *   `receipts[].amount`、`receiptBalance`）**返回 null**——字段保留、不出 0、不 403；
 *   有看价权限的详情读取会写一条 `amount.detail` 审计（D51 ①）；
 * - 写操作必记审计（D51）；普通读不记（D54 ②），看价详情读例外（D78 / D79）。
 *
 * 本批明确不做（等后续批次）：
 * - **收款记录端点不在本文件**：见 `sales-receipts.ts`（§6，D24/D34/D40）；
 * - **不做改价下限审批的独立端点**：破下限需走 platform 审批（D20），审批端点后续补；
 *   本批不在契约里发明任何审批 / `priceFloor` 字段。
 */

/** decimal 字符串（D54 `numeric(18,6)`：最多 12 位整数 + 6 位小数，可负）。 */
const DecimalString = z
  .string()
  .regex(/^-?\d{1,12}(\.\d{1,6})?$/, '必须是 decimal 字符串（最多 6 位小数，D54）');

/** 非负 decimal 字符串：数量 / 单价 / 金额（D54 `numeric(18,6)`）。 */
const NonNegativeDecimal = z
  .string()
  .regex(/^\d{1,12}(\.\d{1,6})?$/, '必须是 decimal 字符串（非负、最多 6 位小数）');

/**
 * 单头状态（D94 ③）：进行中 → 已发货 → 已完成，另有已取消，「在途可跳过」。
 *
 * **不再复用 `documents.ts` 的 `HEADER_STATES`**：那个三态还被退货单（R/S）、盘点等共用；
 * E 单的「已发货」只在本地扩一态（D85 之后出库 = `ship`，签收完成才是 `complete`）。
 */
export const SALES_ORDER_STATES = ['进行中', '已发货', '已完成', '已取消'] as const;
export type SalesOrderStatus = (typeof SALES_ORDER_STATES)[number];
export const SalesOrderStatusSchema = z.enum(SALES_ORDER_STATES);

/**
 * 商品明细（§5.1）：E 单单价为售价；一行可引多个批次（D22 本公司批次）。
 * `amount = qty × unitPrice` 由实现侧计算并落库，契约层只校验类型。
 */
export const SalesOrderLineSchema = z.object({
  productId: z.string().uuid(),
  /** 一行可引多批次，但至少 1 个（§5.1 / §11-1 拟定必填）。 */
  batchIds: z.array(z.string().uuid()).min(1, '商品明细至少引用 1 个批次（D22）'),
  qty: NonNegativeDecimal,
  unitPrice: NonNegativeDecimal,
  amount: NonNegativeDecimal,
});
export type SalesOrderLine = z.infer<typeof SalesOrderLineSchema>;

/** 实体视图：无 `sales.view_price` 时金额为 null（D79）；入参仍用上面的非空 schema。 */
export const SalesOrderLineViewSchema = SalesOrderLineSchema.extend({
  unitPrice: NonNegativeDecimal.nullable(),
  amount: NonNegativeDecimal.nullable(),
});

/**
 * 费用明细（§5.2）：运费 / 杂费 / 加工费等。
 * **E 单费用行金额必须 ≥ 0（D39）**——负数会绕过破下限审批，故在 schema 层用 refine 拒绝。
 */
const salesFeeFields = {
  feeName: z.string().min(1).max(64),
  qty: NonNegativeDecimal,
  unitPrice: NonNegativeDecimal,
  amount: DecimalString,
  /** 备注可空（§5.2；A 单负数费用才条件必填，E 单无此要求）。 */
  remark: z.string().max(255).nullable(),
};

const E_FEE_NON_NEGATIVE = {
  message: 'E 单费用行金额必须 ≥ 0（D39，禁止用负数费用行绕过破下限审批）',
} as const;

export const SalesOrderFeeSchema = z
  .object(salesFeeFields)
  .refine((value) => Number(value.amount) >= 0, E_FEE_NON_NEGATIVE);
export type SalesOrderFee = z.infer<typeof SalesOrderFeeSchema>;

/** 实体视图：金额可为 null（D79）；null 表示无看价权限，跳过符号校验。 */
export const SalesOrderFeeViewSchema = z
  .object({
    ...salesFeeFields,
    unitPrice: NonNegativeDecimal.nullable(),
    amount: DecimalString.nullable(),
  })
  .refine((value) => value.amount === null || Number(value.amount) >= 0, E_FEE_NON_NEGATIVE);

/** 创建入参里的费用行：`remark` 可省略（响应实体仍回 `null`）。 */
const SalesOrderFeeInputSchema = z
  .object({
    ...salesFeeFields,
    remark: z.string().max(255).nullable().optional(),
  })
  .refine((value) => Number(value.amount) >= 0, E_FEE_NON_NEGATIVE);

/** 销售单实体（§3.3）：`customerName` 为只读回显，单号服务端生成（D16）。 */
export const SalesOrderSchema = z.object({
  id: z.string(),
  tenantId: z.string(),
  /** 公司隔离（D15）：销售单归属某一个公司，跨公司不可见。 */
  companyId: z.string(),
  /** 单号（服务端按 D16 生成，格式 `E-<公司码4>-<日期8>-<流水4>`）。 */
  orderNo: z.string(),
  customerId: z.string(),
  /** 客户名只读回显，避免列表二次查询。 */
  customerName: z.string(),
  /**
   * 本次下单的对接人（#306）：可空——历史单、未指定对接人的单都没有。
   * 对接人删除是「软停用」而非物理删，所以这里的历史引用永远读得到。
   */
  customerContactId: z.string().nullable().optional(),
  /** 对接人姓名只读回显：软停用后仍回名字，历史单靠它认「这次是谁来下的单」。 */
  customerContactName: z.string().nullable().optional(),
  status: SalesOrderStatusSchema,
  /** 经手人（负责人）；无权查看负责人（非老板/经理）时服务端返回 null（Issue #227）。 */
  handlerId: z.string().nullable(),
  lines: z.array(SalesOrderLineViewSchema),
  fees: z.array(SalesOrderFeeViewSchema),
  /** 单据总金额，decimal 字符串（D54）；**无 `sales.view_price` 时为 null**（D79）。 */
  totalAmount: NonNegativeDecimal.nullable(),
  /** 乐观锁版本：写接口用强 ETag `"<version>"`（D60③ 同款）。 */
  version: z.number().int(),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
});
export type SalesOrder = z.infer<typeof SalesOrderSchema>;

/**
 * 「是否可取消」口径（D21）：在通用 `canCancel` 的三种原因上，E 单额外要求
 * 收款余额必须先退到 0（`has_receipt_balance`），否则取消后余额会挂在已取消单上。
 * 由实现侧推导后回给前端，前端直接渲染，不自行重算。
 */
export const SALES_ORDER_CANCEL_REASONS = [
  'already_completed',
  'already_cancelled',
  'has_downstream',
  'has_receipt_balance',
] as const;
export const SalesOrderCancelableSchema = z.object({
  allowed: z.boolean(),
  reason: z.enum(SALES_ORDER_CANCEL_REASONS).nullable(),
});
export type SalesOrderCancelable = z.infer<typeof SalesOrderCancelableSchema>;

/**
 * 销售单详情（§3.3）：在列表实体上补收款记录块与取消判定。
 * - `receipts` 为收款台账（§6，退款是负数行，D24/D34/D40）；
 * - `receiptBalance` = 收款合计 − 退款合计，**服务端计算值，客户端不传**（D34）；
 * - `cancelable` 由 `canCancel` 推导（D21）。
 */
export const SalesOrderDetailSchema = SalesOrderSchema.extend({
  receipts: z.array(SalesReceiptSchema),
  /** 块内余额（D34）：收款合计 − 退款合计；计算值，客户端不传。 */
  receiptBalance: DecimalString.nullable(),
  cancelable: SalesOrderCancelableSchema,
});
export type SalesOrderDetail = z.infer<typeof SalesOrderDetailSchema>;

/**
 * 销售单列表与导出的公共筛选条件。
 * 单独抽出来是因为导出**不能**带页码参数：导出一次取全量（上限 5000 行），
 * 接受 `pageSize` 会被静默截断成一小段 CSV，比报错更难查。
 */
const SalesOrderFilterFields = {
  companyId: z.string().uuid().optional(),
  customerId: z.string().uuid().optional(),
  /**
   * 按下单时记的对接人筛（#368）。
   *
   * 老单据（2026-11 之前）的 `customer_contact_id` 是 NULL，`= $n` 不会命中它们 ——
   * 这是要的：用户点「王经理」时，不该看到当年根本没记对接人的单。
   * 想看「所有单」就不传这个参数，别用「空对接人」去表达「全部」。
   */
  customerContactId: z.string().uuid().optional(),
  /**
   * 看谁的（D106）。不传时**按权限走**：有 `sales.read_all` 就看全部，没有就只看自己经手的。
   *
   * `mine` 只返回 `handler_id` 是我的；`all` 要求 `sales.read_all`，没有就 403。
   *
   * 为什么不传时默认给全部、让前端自己上传 `mine`：那样前端漏传一次就等于全员互相能看单，
   * 而「默认最小」的错法只是少看几张 —— 用户当场就会发现并去勾权限。两害相权取轻。
   */
  scope: z.enum(['mine', 'all']).optional(),
  status: SalesOrderStatusSchema.optional(),
  keyword: z.string().min(1).max(64).optional(),
};

/**
 * 销售单列表查询：公司 / 客户 / 状态 / 关键字（单号或客户名），游标分页。
 * 公司隔离（D15）由服务端按调用者可见公司集合再收口。
 */
export const SalesOrderListQuerySchema = PageQuerySchema.extend({
  ...SalesOrderFilterFields,
  /** 页码模式（D95）：三个列表试点之一，故这四个参数在这里而不是基类上。 */
  ...PageableSchema,
  /** 排序白名单（D95）：只收单头真实存在的列，未登记的一律 422，绝不拼进 SQL。 */
  sort: z.enum(['orderNo', 'totalAmount', 'createdAt']).optional(),
});

/** 销售单导出查询：与列表同一套筛选，但**不含** page/pageSize/sort/order（见上）。 */
export const SalesOrderExportQuerySchema = PageQuerySchema.extend({
  ...SalesOrderFilterFields,
});

/**
 * 开单入参（§3.3）：
 * - **不接收单号**（服务端按 D16 生成）；
 * - 费用明细选填（§3.3），商品明细至少 1 行；
 * - 破下限需走 platform 审批（D20），本批不提供审批字段；
 * - `customerId` 与 `customerDraft` **二选一**（D100）：老客户选 id，新客户现场报个名字，
 *   服务端在同一事务里静默建档再引用它。两个都给 / 都不给由用例层报 422，
 *   错误里的 `details.field` 指回 `customerId`——前端据此把红框画在客户选择器上。
 */
export const SalesOrderCreateInputSchema = z.object({
  companyId: z.string().uuid(),
  customerId: z.string().uuid().optional(),
  /** 新客户草档（D100）：不传 `customerId` 时必填。归属公司取本单 `companyId`，前端不得指定。 */
  customerDraft: CustomerDraftSchema.optional(),
  /**
   * 下单对接人（#306）：选填。必须属于本单客户、同公司且状态「启用」，
   * 否则用例层报 422（`details.field` 指回 `customerContactId`）。
   */
  customerContactId: z.string().uuid().optional(),
  handlerId: z.string().uuid(),
  lines: z.array(SalesOrderLineSchema).min(1, '销售单至少 1 行商品明细'),
  fees: z.array(SalesOrderFeeInputSchema).optional(),
});
export type SalesOrderCreateInput = z.infer<typeof SalesOrderCreateInputSchema>;

/**
 * 修改入参：全字段可选、至少改一个。
 * **只有「进行中」的销售单可改**（服务端按 D4 状态机校验；状态不是入参）。
 * 破下限需走 platform 审批（D20），审批端点后续补。
 */
export const SalesOrderUpdateInputSchema = z
  .object({
    customerId: z.string().uuid().optional(),
    /** 换对接人（#306）：传 null 表示清空；校验口径同创建。 */
    customerContactId: z.string().uuid().nullable().optional(),
    handlerId: z.string().uuid().optional(),
    lines: z.array(SalesOrderLineSchema).min(1).optional(),
    fees: z.array(SalesOrderFeeInputSchema).optional(),
  })
  .refine((value) => Object.keys(value).length > 0, { message: '至少修改一个字段' });
export type SalesOrderUpdateInput = z.infer<typeof SalesOrderUpdateInputSchema>;

/**
 * sales 模块 E 销售单端点（7 条：5 条第一批 + D72 出库 + D94 签收完成）。
 *
 * 权限：`sales.read` / `.create` / `.update` / `.ship` / `.approve` / `.delete`（scope = domain.action，D44）。
 * 审计：写操作必记（D51）；普通读不记（D54 ②）。
 * AI：**开单属业务动作，默认禁止**（与既有写端点口径一致）；
 *     修改允许；**取消属危险动作，默认禁止且必须给原因**（D52① / D54 ⑥）。
 * 出库（D72 / D85）：`complete` 已改名为 `ship`——销售单没有「出货后再确认」这一步，
 * 扣库存 + 生成 C 单草稿就是出库本身；权限走 `sales.ship`，与 `sales.update` 分离。
 * AI 默认禁止（会锁定库存与结算额）。并发：update / ship / cancel 强制 If-Match 强 ETag。
 * 取消：规则复用 `documents.ts` 的 `assertCancelable`（D21：有下游不可取消，先取消下游）。
 */
export const SALES_ORDER_ROUTES: readonly RouteDef[] = [
  defineRoute({
    module: 'sales',
    operationId: 'sales.order.list.read',
    method: 'GET',
    path: '/api/v1/sales-orders',
    domain: 'sales',
    action: 'read',
    summary: '销售单列表（按公司/客户/状态/单号或客户名检索；普通读不记审计，D15；无看价权限时金额字段为 null，D79）',
    audit: { kind: 'none' },
    request: { query: SalesOrderListQuerySchema },
    response: { status: 200, schema: pagedResultSchema(SalesOrderSchema) },
  }),
  defineRoute({
    module: 'sales',
    operationId: 'sales.order.create',
    method: 'POST',
    path: '/api/v1/sales-orders',
    domain: 'sales',
    action: 'create',
    summary: '开销售单（单号服务端按 D16 生成；AI 默认禁止开单；破下限需走 platform 审批 D20）',
    audit: { kind: 'write' },
    ai: { policy: 'forbid' },
    request: { body: SalesOrderCreateInputSchema },
    response: { status: 201, schema: SalesOrderSchema },
  }),
  defineRoute({
    module: 'sales',
    operationId: 'sales.order.detail.read',
    method: 'GET',
    path: '/api/v1/sales-orders/{id}',
    domain: 'sales',
    action: 'read',
    summary:
      '销售单详情（内嵌收款记录 + 取消判定 cancelable；无看价权限时金额字段为 null；看过金额记 amount.detail，D21/D24/D79）',
    audit: { kind: 'none' },
    response: { status: 200, schema: SalesOrderDetailSchema },
  }),
  defineRoute({
    module: 'sales',
    operationId: 'sales.order.update',
    method: 'PATCH',
    path: '/api/v1/sales-orders/{id}',
    domain: 'sales',
    action: 'update',
    summary: '修改销售单（仅「进行中」可改；强 ETag If-Match；破下限需走 platform 审批 D20）',
    audit: { kind: 'write' },
    ai: { policy: 'allow' },
    requiresIfMatch: true,
    request: { body: SalesOrderUpdateInputSchema },
    response: { status: 200, schema: SalesOrderSchema },
  }),
  defineRoute({
    module: 'sales',
    operationId: 'sales.order.ship',
    method: 'POST',
    path: '/api/v1/sales-orders/{id}/ship',
    domain: 'sales',
    action: 'ship',
    summary:
      '销售出库（D72 扣减批次可用量 + 生成 C 单草稿，同事务；仅「进行中」可出库；权限 sales.ship，D85；AI 默认禁止）',
    audit: { kind: 'write' },
    ai: { policy: 'forbid', reasonRequired: true },
    requiresIfMatch: true,
    response: { status: 200, schema: SalesOrderSchema },
  }),
  defineRoute({
    module: 'sales',
    operationId: 'sales.order.complete',
    method: 'POST',
    path: '/api/v1/sales-orders/{id}/complete',
    domain: 'sales',
    action: 'approve',
    summary:
      '客户签收完成：已发货 → 已完成（D94 ③：按批次反查来源 A/B 单必须全部已完成，否则 409；D94 ④：签收走 approve，不是 ship）',
    audit: { kind: 'write' },
    ai: { policy: 'forbid', reasonRequired: true },
    requiresIfMatch: true,
    response: { status: 200, schema: SalesOrderSchema },
  }),
  defineRoute({
    module: 'sales',
    operationId: 'sales.order.cancel',
    method: 'POST',
    path: '/api/v1/sales-orders/{id}/cancel',
    domain: 'sales',
    action: 'delete',
    summary: '取消销售单（复用 assertCancelable：有下游不可取消、先取消下游；危险动作 AI 默认禁止）',
    audit: { kind: 'write' },
    ai: { policy: 'forbid', reasonRequired: true },
    requiresIfMatch: true,
    response: { status: 200, schema: SalesOrderSchema },
  }),
];
