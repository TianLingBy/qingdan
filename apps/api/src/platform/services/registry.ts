import { AppError } from '@qingdan/contracts';
import type { SqlClient } from '../db/client.js';

/**
 * 模块间调用通道（D70 / Issue #79）。
 *
 * 业务模块之间**只允许**经由这里的端口互相调用：
 *   - 端口是纯 TypeScript interface，调用方只 import 类型，不 import 对方 `repo*.ts` / `schema.ts`；
 *   - 调用方把**当前业务事务的 tx** 传进来 → 同事务、同回滚；
 *   - 端口实现**不得**自己开事务、不得 `withTenant`（租户上下文由调用方保证已 `set app.tenant_id`）；
 *   - 端口实现只做业务前置校验（批次存在、数量非负、来源单未结算过等），
 *     **不重复做 scope 判定**——权限仍由人类发起人的 scope 决定（D52）。
 *
 * 每个端口由实现方在 `register<Module>Services()` 里注册，`registerModules()` 统一调用。
 */

/** 库存调整命令（D70；由盘点/后续出入库单据发起）。 */
export interface StockAdjustmentCommand {
  readonly tenantId: string;
  readonly companyId: string;
  readonly batchId: string;
  /** 有符号数量变化：增加为正、减少为负（decimal 字符串，D54）。 */
  readonly delta: string;
  /** 来源单据类型，如 `stocktake` / `sales_order`。 */
  readonly sourceDocType: string;
  readonly sourceDocId: string;
  /** 经手人（人类发起人；AI 发起时是委托人，D52）。 */
  readonly handledBy: string;
  /** 需要核对账面可用量时传入（盘点审批）；锁批次后与当前可用量不一致则 409。 */
  readonly expectedAvailableQty?: string;
  /** B 单加工/撤销材料调整时，同步扣减/恢复该加工厂的批次持有量。 */
  readonly processorId?: string;
}

export interface StockAdjustmentReceipt {
  readonly inboundQty: string;
  readonly availableQty: string;
  /** 批次实物责任人快照，供调用方写审计留痕（F5 / #84）。 */
  readonly custodianId: string;
}

/** 新建库存批次命令（D5 锁价 / D16 取号 / D70 端口；由 A 单入库、B 单产出方发起，#136/#162）。 */
export interface CreateBatchCommand {
  readonly tenantId: string;
  readonly companyId: string;
  readonly productId: string;
  /** 入库数量（A 单按行数量 / B 单产出可售量），decimal 字符串（D54）。 */
  readonly qty: string;
  /** 锁定单价：入库即锁，不随采购价变动（D5）。 */
  readonly lockedUnitCost: string;
  /** 保管人（库存批次责任人，F5）；B 单完成时不传则继承 handler_id，由调用方决定后传入。 */
  readonly custodianId: string;
  /** 来源单据类型：A 采购入库 / B 加工产出。 */
  readonly sourceDocType: 'A' | 'B';
  readonly sourceDocId: string;
  /** 经手人（人类发起人；AI 发起时是委托人，D52）——inventory_flow.handled_by NOT NULL。 */
  readonly handledBy: string;
}

export interface CreateBatchReceipt {
  readonly batchId: string;
  /** 系统取号结果，形如 PB-0001-20261110-0001（D16 变体，platform/numbering 的 takeBatchNo）。 */
  readonly batchNo: string;
  readonly availableQty: string;
  readonly custodianId: string;
}

/** 新建“在途批次”：A 单发货 / B 单 finished 发货使用，入库量先全部计入在途。 */
export interface CreateTransitBatchCommand extends CreateBatchCommand {
  /** 货直发加工厂时记录实际持有人；回仓 / 回本公司时为 null。 */
  readonly heldByProcessorId?: string | null;
}

/** 单据对库存批次的待执行占用行。 */
export interface StockReservationLine {
  readonly batchId: string;
  /** 正 decimal 字符串。 */
  readonly qty: string;
}

/** 待执行占用 / 释放命令（E / B / S 建单与取消）。 */
export interface StockReservationCommand {
  readonly tenantId: string;
  readonly companyId: string;
  readonly sourceDocType: 'E' | 'B' | 'S';
  readonly sourceDocId: string;
  readonly handledBy: string;
  readonly lines: readonly StockReservationLine[];
}

export interface StockReservationReceiptLine {
  readonly batchId: string;
  readonly qty: string;
  readonly pendingAfter: string;
  readonly availableAfter: string;
}

export interface StockReservationReceipt {
  readonly lines: readonly StockReservationReceiptLine[];
}

/** 在途批次的状态变更命令（不改库存流水，只改变在途数量或持有人）。 */
export interface StockTransitLineCommand {
  readonly tenantId: string;
  readonly companyId: string;
  readonly sourceDocType: 'A' | 'B';
  readonly sourceDocId: string;
  readonly handledBy: string;
  readonly lines: readonly StockReservationLine[];
  /** 加工厂持有 / 释放时使用；null 表示清空持有人。 */
  readonly heldByProcessorId?: string | null;
  /** B 材料撤销发货：释放 heldByProcessorId 对应的加工厂持有量。 */
  readonly releaseProcessorHolding?: boolean;
}

/** 按来源单据处理整批 A 单在途批次（到货 / 撤销发货）。 */
export interface StockTransitSourceCommand {
  readonly tenantId: string;
  readonly companyId: string;
  readonly sourceDocType: 'A';
  readonly sourceDocId: string;
  readonly handledBy: string;
}

/** 到厂后改 B 单：按新加工厂与材料行核对/释放/迁移本单实际持有。 */
export interface StockOrderHoldingReconcileCommand {
  readonly tenantId: string;
  readonly companyId: string;
  readonly sourceDocId: string;
  readonly processorId: string;
  readonly lines: readonly StockReservationLine[];
}

/** 取消 B 单：释放本单全部实际到厂持有。 */
export interface StockOrderHoldingReleaseCommand {
  readonly tenantId: string;
  readonly companyId: string;
  readonly sourceDocId: string;
}

/** 库存写入端口：由 inventory 实现，内部就是 `inventory/services/stock-flow.ts`。 */
export interface StockFlowPort {
  applyAdjustment(tx: SqlClient, command: StockAdjustmentCommand): Promise<StockAdjustmentReceipt>;
  /** 新建入库批次（只签名；接线归 #137，A 单入库 / B 单产出调用）。 */
  createBatch(tx: SqlClient, command: CreateBatchCommand): Promise<CreateBatchReceipt>;
  /** 新建在途批次（A 发货 / B finished 发货）。 */
  createTransitBatch(
    tx: SqlClient,
    command: CreateTransitBatchCommand,
  ): Promise<CreateBatchReceipt>;
  /** 在途 → 可用（到货确认）；不改写流水。 */
  receiveTransit(tx: SqlClient, command: StockTransitLineCommand): Promise<void>;
  /** 待执行占用 → 在途量（B 材料发货）；不新增流水。 */
  movePendingToTransit(tx: SqlClient, command: StockTransitLineCommand): Promise<void>;
  /** 在途量 → 待执行占用（B 材料到货 / 撤销发货）；不新增流水。 */
  moveTransitToPending(tx: SqlClient, command: StockTransitLineCommand): Promise<void>;
  /** 撤销指定在途批次：入库量与在途量同时冲回，并追加负数流水。 */
  revokeTransitBatch(tx: SqlClient, command: StockTransitLineCommand): Promise<void>;
  /** 撤销整组 A 单在途批次：入库量与在途量同时冲回，并追加负数流水。 */
  revokeTransitBySource(
    tx: SqlClient,
    command: StockTransitSourceCommand,
  ): Promise<void>;
  /** A 单全部到货：把来源单据创建的批次从在途转可用。 */
  receiveTransitBySource(
    tx: SqlClient,
    command: StockTransitSourceCommand,
  ): Promise<void>;
  /** 建单占用待执行量；不改善物流水。 */
  reservePending(
    tx: SqlClient,
    command: StockReservationCommand,
  ): Promise<StockReservationReceipt>;
  /** 取消时释放待执行量；不改善物流水。 */
  releasePending(
    tx: SqlClient,
    command: StockReservationCommand,
  ): Promise<StockReservationReceipt>;
  /** 到厂后改 B 单：按新厂/新材料释放或迁移本单实际持有。 */
  reconcileOrderProcessorHolding(
    tx: SqlClient,
    command: StockOrderHoldingReconcileCommand,
  ): Promise<void>;
  /** 取消 B 单：释放本单实际到厂持有。 */
  releaseOrderProcessorHolding(
    tx: SqlClient,
    command: StockOrderHoldingReleaseCommand,
  ): Promise<void>;
}

/** C 结算单草稿命令（D19 / D70；由 E / N 单完成方发起）。 */
export interface SettlementDraftCommand {
  readonly tenantId: string;
  readonly companyId: string;
  readonly sourceDocType: 'E' | 'N';
  readonly sourceDocId: string;
  /** 金额由来源模块自己算好传入——settlement 不读来源表（D70 / D19）。 */
  readonly totalSaleAmount: string;
  readonly totalCostAmount: string;
  readonly relatedLossAmount?: string;
  readonly commissionRateSnapshot: string;
  readonly commissionAmount: string;
  /**
   * 提成归属人（来源单负责人，D77 ②）。草稿期只记「是谁」，比例在确认结算时按
   * `commission_rate` 配置解析并快照——来源模块不读提成配置，settlement 不读来源表。
   */
  readonly commissionOwnerId?: string | null;
  /** 人类发起人（AI 发起时是委托人）。 */
  readonly createdBy: string;
  readonly requestId?: string | null;
}

export interface SettlementDraftReceipt {
  readonly id: string;
  readonly orderNo: string;
  readonly version: number;
  /** 实现方写入的审计 outbox id；调用方提交后自行 `flushAuditOutbox`（D70 ④）。 */
  readonly auditId: string;
}

/** 结算草稿端口：由 settlement 实现。 */
export interface SettlementDraftPort {
  createDraft(tx: SqlClient, command: SettlementDraftCommand): Promise<SettlementDraftReceipt>;
}

/** 员工归属查询（D70 / D80）：调用方不直读 platform 的 `employee_company_position`。 */
export interface EmployeeMembershipQuery {
  readonly tenantId: string;
  readonly companyId: string;
  readonly employeeId: string;
}

/** 员工目录端口：由 platform 实现（员工表归 platform）。 */
export interface EmployeeDirectoryPort {
  /** 该员工在指定公司是否有岗位记录（`employee_company_position` 存在即算，D65）。 */
  belongsToCompany(tx: SqlClient, query: EmployeeMembershipQuery): Promise<boolean>;
}

/** 公司订阅查询（一期只读，不拦请求；D1/D12：到期只提示续费）。 */
export interface BillingEntitlementQuery {
  readonly companyId: string;
}

/** 订阅快照：`expiresAt = null` 表示永久。 */
export interface BillingEntitlement {
  readonly plan: string;
  readonly expiresAt: string | null;
  readonly expired: boolean;
  readonly dueSoon: boolean;
}

/** 订阅端口：由 platform 实现（company 表的 plan / expires_at / status）。 */
export interface BillingEntitlementPort {
  getEntitlement(tx: SqlClient, query: BillingEntitlementQuery): Promise<BillingEntitlement>;
}

/** 支付回调查单入参：只按公司 + E 单单号定位，不解析单号前缀。 */
export interface FindSalesOrderByNoInput {
  readonly companyId: string;
  readonly orderNo: string;
}

/**
 * 发起收款查单入参：发起侧手里只有销售单 id（路径参数），没有单号。
 *
 * `companyIds` 而不是单个 companyId：调用者只知道自己可见的公司集合，
 * 由 sales 侧把「这张单是否在我可访问的公司内」一并判掉——支付模块不该为了
 * 猜公司去读 `company` 表之外的销售数据。
 */
export interface FindSalesOrderByIdInput {
  readonly companyIds: readonly string[];
  readonly orderId: string;
}

/** 支付回调可用的销售单快照：金额均为 decimal 字符串（D54）。 */
export interface SalesOrderForPayment {
  readonly id: string;
  readonly tenantId: string;
  readonly companyId: string;
  readonly status: string;
  readonly totalAmount: string;
  /** 已收款合计（含退款负数行），由 sales 侧 SQL 聚合。 */
  readonly receivedAmount: string;
}

/** 由支付回调生成一笔收款记录的命令。 */
export interface SalesReceiptFromPaymentCommand {
  readonly tenantId: string;
  readonly companyId: string;
  readonly orderId: string;
  readonly amount: string;
  readonly channel: 'wechat' | 'alipay';
  readonly transactionId: string;
  /** 来源渠道 / 第三方交易号等留痕信息。 */
  readonly remark: string;
}

export interface SalesReceiptFromPaymentResult {
  readonly receiptId: string;
}

/**
 * 收款写入端口：由 sales 实现（D70 / #101）。
 *
 * 支付模块不直读 `sales_order` / `sales_receipt`；金额校验所需的余额也由本端口聚合。
 */
export interface SalesReceiptPort {
  findOrderByNo(
    tx: SqlClient,
    input: FindSalesOrderByNoInput,
  ): Promise<SalesOrderForPayment | null>;
  /** 发起收款用：按销售单 id 定位（同样由 sales 侧校验公司可见性）。 */
  findOrderById(
    tx: SqlClient,
    input: FindSalesOrderByIdInput,
  ): Promise<SalesOrderForPayment | null>;
  /** 写收款行 + 审计（同事务）；收款写入复用 sales 既有 path。 */
  createReceiptFromPayment(
    tx: SqlClient,
    command: SalesReceiptFromPaymentCommand,
  ): Promise<SalesReceiptFromPaymentResult>;
}

/**
 * 成本更正的下游引用聚合端口（Issue #163 / D70）。
 *
 * inventory 不得直读 processing / sales / settlement 的表：各模块只注册**只读**来源，
 * 由 platform 的 `downstreamReferencePort()` 聚合，inventory 只调端口。
 */
export interface DownstreamReferenceQuery {
  readonly tenantId: string;
  readonly companyId: string;
  readonly batchId: string;
}

/** 一条下游引用事实：哪个模块、哪种单据、哪个 id、判定时状态。 */
export interface DownstreamReferenceFact {
  readonly module: string;
  readonly docType: string;
  readonly docId: string;
  readonly status: string;
}

/** 各模块自建的单据引用来源（processing / sales 各实现一份，只读 SELECT）。 */
export interface DownstreamReferenceSource {
  readonly module: string;
  findBatchReferences(
    tx: SqlClient,
    query: DownstreamReferenceQuery,
  ): Promise<ReadonlyArray<Omit<DownstreamReferenceFact, 'module'>>>;
}

/** 结算状态查询：按来源单（E / N）判断是否已进入结算。 */
export interface SettlementStatusQuery {
  readonly tenantId: string;
  readonly companyId: string;
  readonly sourceDocs: ReadonlyArray<{ readonly docType: string; readonly docId: string }>;
}

export interface SettlementStatusFact {
  readonly docType: string;
  readonly docId: string;
  /** `settlement_order.status`：待确认 / 已结算。 */
  readonly status: string;
}

/** settlement 自建的结算状态来源（只读 SELECT）。 */
export interface SettlementStatusSource {
  findSettlements(
    tx: SqlClient,
    query: SettlementStatusQuery,
  ): Promise<ReadonlyArray<SettlementStatusFact>>;
}

/**
 * 判定结果：
 * - `referenced` = 是否存在下游引用（任一条单据，未取消）；
 * - `settled` = 是否存在对应的结算单（进入结算即锁定成本）。
 */
export interface DownstreamReferenceResult {
  readonly referenced: boolean;
  readonly settled: boolean;
  readonly references: ReadonlyArray<DownstreamReferenceFact>;
}

export interface DownstreamReferencePort {
  inspectBatch(tx: SqlClient, query: DownstreamReferenceQuery): Promise<DownstreamReferenceResult>;
}

/**
 * 期间聚合查询（D70 / D43）：利润报表不直读 settlement / processing 的表，
 * 只按「租户 + 公司集合 + 期间」向两个只读来源取聚合结果。
 */
export interface ProfitAggregateQuery {
  readonly tenantId: string;
  readonly companyIds: readonly string[];
  /** `YYYY-MM-DD`，含当日。 */
  readonly periodStart: string;
  readonly periodEnd: string;
}

/** 已结算 C 单的期间毛利聚合（金额为 decimal 字符串，D54）。 */
export interface SettlementProfitAggregate {
  readonly grossProfit: string;
  readonly netProfit: string;
  /** 参与汇总的已结算 C 单数。 */
  readonly settledOrderCount: number;
}

/** settlement 自建的只读聚合来源（只读 SELECT，不重复做 scope 判定）。 */
export interface SettlementProfitAggregateSource {
  aggregateSettledProfit(
    tx: SqlClient,
    query: ProfitAggregateQuery,
  ): Promise<SettlementProfitAggregate>;
}

/** B 单全损耗期间聚合（金额为 decimal 字符串，D54）。 */
export interface ProcessingLossAggregate {
  readonly lossAmount: string;
  readonly partialLossAmount: string;
  readonly orders: ReadonlyArray<{
    readonly processingOrderId: string;
    readonly processingOrderNo: string;
    readonly lossAmount: string;
    readonly lossType: 'full' | 'partial';
    readonly attributed: boolean;
  }>;
}

/** processing 自建的只读聚合来源（只读 SELECT，不重复做 scope 判定）。 */
export interface ProcessingLossAggregateSource {
  aggregateFullLoss(tx: SqlClient, query: ProfitAggregateQuery): Promise<ProcessingLossAggregate>;
}

/** 产物目录（masterdata 实现）：打印取商品名用，禁止 sales 直读 product 表（D70）。 */
export interface ProductDirectoryPort {
  lookupProducts(
    tx: SqlClient,
    query: { tenantId: string; productIds: readonly string[] },
  ): Promise<readonly ProductSummary[]>;
}

export interface ProductSummary {
  readonly id: string;
  readonly productNo: string | null;
  readonly name: string;
  readonly unit: string;
}

/** 批次目录（inventory 实现）：打印取批次号用（sales 不得直读 inventory_batch）。 */
export interface BatchDirectoryPort {
  lookupBatchNos(
    tx: SqlClient,
    query: { tenantId: string; batchIds: readonly string[] },
  ): Promise<readonly BatchSummary[]>;
  /**
   * 批次来源单据（D94 ③）：E 单签收时按批次反查 A/B 单是否到货。
   * 来源取自建批流水（`inventory_flow` 该批次首条正数流水），sales 不直读库存表。
   */
  lookupBatchSources(
    tx: SqlClient,
    query: {
      readonly tenantId: string;
      readonly companyId: string;
      readonly batchIds: readonly string[];
    },
  ): Promise<readonly BatchSourceSummary[]>;
}

export interface BatchSummary {
  readonly id: string;
  readonly batchNo: string;
}

/** 批次建批来源（D94 ③）：`source_doc_type` 为各单据模块登记的类型（A / B / N …）。 */
export interface BatchSourceSummary {
  readonly batchId: string;
  readonly sourceDocType: string;
  readonly sourceDocId: string;
}

/** 来源单据状态查询（D94 ③：E 单签收按批次反查 A / B 单是否已完成）。 */
export interface SourceOrderStatusDoc {
  readonly type: 'A' | 'B';
  readonly id: string;
}

export interface SourceOrderStatusFact {
  readonly type: 'A' | 'B';
  readonly id: string;
  /** 单号：错误信息必须指名是哪张单没到货。 */
  readonly orderNo: string;
  readonly status: string;
}

export interface SourceOrderStatusQuery {
  readonly tenantId: string;
  /** 公司隔离（D15）：来源单必须与销售单同公司。 */
  readonly companyId: string;
  readonly docs: readonly SourceOrderStatusDoc[];
}

/**
 * 单个模块（purchase / processing）的只读来源单状态实现。
 *
 * `docType` 由实现方声明（A = 采购单、B = 加工单），调用方只按类型分发。
 */
export interface SourceOrderStatusSource {
  readonly docType: 'A' | 'B';
  lookupStatuses(
    tx: SqlClient,
    query: SourceOrderStatusQuery,
  ): Promise<readonly SourceOrderStatusFact[]>;
}

/** 来源单状态聚合端口（D70）：由 purchase / processing 各自注册，本文件只做分发。 */
export interface SourceOrderStatusPort {
  lookupStatuses(
    tx: SqlClient,
    query: SourceOrderStatusQuery,
  ): Promise<readonly SourceOrderStatusFact[]>;
}

/** B 单完成使用的库存批次成本/可用量只读端口（D70 / #194）。 */
export interface StockBatchInspectionPort {
  inspectBatches(
    tx: SqlClient,
    query: {
      readonly tenantId: string;
      readonly companyId: string;
      readonly batchIds: readonly string[];
    },
  ): Promise<readonly StockBatchConsumptionSnapshot[]>;
}

export interface StockBatchConsumptionSnapshot {
  readonly batchId: string;
  readonly batchNo: string;
  readonly availableQty: string;
  readonly lockedUnitCost: string;
}

export interface StockBatchTransfer {
  readonly batchId: string;
  /** Omit to transfer the batch's full current in-transit quantity. */
  readonly qty?: string;
  /**
   * 接收公司中与源批次商品对应的目标商品 id（D15 商品归属单公司）。
   * 必须显式给出：实现方校验目标商品属于接收公司且未被合并，绝不静默复用源商品。
   */
  readonly productId: string;
}

/**
 * N 单到货确认使用的库存批次转司端口（D22 / D31 / #196 / P1-02）。
 *
 * P1-02 起，收货按数量拆批：余量留在原批（保留原批号），接收公司为收货数量
 * 新建可追溯批次。`orderId` 是产生本次拆批的 N 单，实现方把它写到新批的
 * `split_order_id`；整批转司（如非拆批历史路径）可不传。
 */
export interface StockBatchTransferPort {
  transferBatches(
    tx: SqlClient,
    command: {
      readonly tenantId: string;
      readonly fromCompanyId: string;
      readonly toCompanyId: string;
      readonly transfers: readonly StockBatchTransfer[];
      /** 产生本次拆批的 N 单 id（P1-02）；实际 N 收货必须传当前单 id。 */
      readonly orderId?: string;
    },
  ): Promise<void>;
}

export interface ServiceRegistry {
  readonly stockFlow?: StockFlowPort;
  readonly settlementDraft?: SettlementDraftPort;
  readonly employeeDirectory?: EmployeeDirectoryPort;
  readonly salesReceipt?: SalesReceiptPort;
  readonly billingEntitlement?: BillingEntitlementPort;
  readonly processingReferences?: DownstreamReferenceSource;
  readonly refreshOpenSalesCostFloors?: (tx: SqlClient, query: DownstreamReferenceQuery) => Promise<void>;
  readonly salesReferences?: DownstreamReferenceSource;
  readonly internalTradeReferences?: DownstreamReferenceSource;
  readonly settlementStatus?: SettlementStatusSource;
  readonly settlementProfitAggregate?: SettlementProfitAggregateSource;
  readonly processingLossAggregate?: ProcessingLossAggregateSource;
  readonly productDirectory?: ProductDirectoryPort;
  readonly batchDirectory?: BatchDirectoryPort;
  readonly stockBatchInspection?: StockBatchInspectionPort;
  readonly stockBatchTransfer?: StockBatchTransferPort;
  /** D94 ③：E 单签收反查来源单，purchase / processing 各注册一个只读来源。 */
  readonly purchaseSourceOrders?: SourceOrderStatusSource;
  readonly processingSourceOrders?: SourceOrderStatusSource;
}

let registry: ServiceRegistry = {};

/** 注册（可多次调用、按端口合并）；同一端口重复注册以后者为准。 */
export function registerServices(services: ServiceRegistry): void {
  registry = { ...registry, ...services };
}

/** 测试用：清空注册表。 */
export function resetServices(): void {
  registry = {};
}

export function stockFlowPort(): StockFlowPort {
  if (!registry.stockFlow) {
    throw new AppError('NOT_IMPLEMENTED', 'inventory 未注册 StockFlowPort（D70）', {
      port: 'StockFlowPort',
    });
  }
  return registry.stockFlow;
}

export function stockBatchInspectionPort(): StockBatchInspectionPort {
  if (!registry.stockBatchInspection) {
    throw new AppError('NOT_IMPLEMENTED', 'inventory 未注册 StockBatchInspectionPort（D70 / #194）', {
      port: 'StockBatchInspectionPort',
    });
  }
  return registry.stockBatchInspection;
}

export function stockBatchTransferPort(): StockBatchTransferPort {
  if (!registry.stockBatchTransfer) {
    throw new AppError('NOT_IMPLEMENTED', 'inventory 未注册 StockBatchTransferPort（D70 / #196）', {
      port: 'StockBatchTransferPort',
    });
  }
  return registry.stockBatchTransfer;
}

export function settlementDraftPort(): SettlementDraftPort {
  if (!registry.settlementDraft) {
    throw new AppError('NOT_IMPLEMENTED', 'settlement 未注册 SettlementDraftPort（D70）', {
      port: 'SettlementDraftPort',
    });
  }
  return registry.settlementDraft;
}

export function employeeDirectoryPort(): EmployeeDirectoryPort {
  if (!registry.employeeDirectory) {
    throw new AppError('NOT_IMPLEMENTED', 'platform 未注册 EmployeeDirectoryPort（D70 / D80）', {
      port: 'EmployeeDirectoryPort',
    });
  }
  return registry.employeeDirectory;
}

export function productDirectoryPort(): ProductDirectoryPort {
  if (!registry.productDirectory) {
    throw new AppError('NOT_IMPLEMENTED', 'masterdata 未注册 ProductDirectoryPort（D70）', {
      port: 'ProductDirectoryPort',
    });
  }
  return registry.productDirectory;
}

export function batchDirectoryPort(): BatchDirectoryPort {
  if (!registry.batchDirectory) {
    throw new AppError('NOT_IMPLEMENTED', 'inventory 未注册 BatchDirectoryPort（D70）', {
      port: 'BatchDirectoryPort',
    });
  }
  return registry.batchDirectory;
}

/**
 * 来源单状态聚合端口（D94 ③ / D70）。
 *
 * purchase 与 processing 各自只读自己的单头表，本端口按 `type` 分发；
 * 缺少某个来源实现时抛 NOT_IMPLEMENTED，绝不让「查不到」静默变成「已到货」。
 */
export function sourceOrderStatusPort(): SourceOrderStatusPort {
  const sources = [
    registry.purchaseSourceOrders,
    registry.processingSourceOrders,
  ].filter((source): source is SourceOrderStatusSource => source !== undefined);
  if (sources.length === 0) {
    throw new AppError('NOT_IMPLEMENTED', 'purchase / processing 未注册 SourceOrderStatusSource（D70）', {
      port: 'SourceOrderStatusPort',
    });
  }
  return {
    async lookupStatuses(tx, query) {
      if (query.docs.length === 0) return [];
      const collected = await Promise.all(
        sources.map(async (source) => {
          const docs = query.docs.filter((doc) => doc.type === source.docType);
          if (docs.length === 0) return [];
          return await source.lookupStatuses(tx, { ...query, docs });
        }),
      );
      return collected.flat();
    },
  };
}

export function salesReceiptPort(): SalesReceiptPort {
  if (!registry.salesReceipt) {
    throw new AppError('NOT_IMPLEMENTED', 'sales 未注册 SalesReceiptPort（D70 / #101）', {
      port: 'SalesReceiptPort',
    });
  }
  return registry.salesReceipt;
}

export function billingEntitlementPort(): BillingEntitlementPort {
  if (!registry.billingEntitlement) {
    throw new AppError('NOT_IMPLEMENTED', 'platform 未注册 BillingEntitlementPort（D70）', {
      port: 'BillingEntitlementPort',
    });
  }
  return registry.billingEntitlement;
}

/**
 * 下游引用聚合端口（Issue #163 / D70）。
 *
 * 各来源实现只读 SELECT，不接受 scope 判定；调用方保证已 `withTenant`。
 * 缺少任一必要来源时抛 NOT_IMPLEMENTED，**绝不**把「查不到」降级成「无引用」——
 * 那会让已结算批次被误判成 T1 直接改成本。
 */
export function salesCostFloorPort() {
  if (!registry.refreshOpenSalesCostFloors) throw new AppError('NOT_IMPLEMENTED', '销售成本回刷端口未注册');
  return registry.refreshOpenSalesCostFloors;
}

export function downstreamReferencePort(): DownstreamReferencePort {
  const sources = [
    registry.processingReferences,
    registry.salesReferences,
    registry.internalTradeReferences,
  ].filter(
    (source): source is DownstreamReferenceSource => source !== undefined,
  );
  if (sources.length === 0) {
    throw new AppError('NOT_IMPLEMENTED', '下游模块未注册 DownstreamReferenceSource（D70）', {
      port: 'DownstreamReferencePort',
    });
  }
  return {
    async inspectBatch(tx, query) {
      const collected = await Promise.all(
        sources.map(async (source) => {
          const facts = await source.findBatchReferences(tx, query);
          return facts.map((fact) => ({ ...fact, module: source.module }));
        }),
      );
      const references = collected.flat();
      const sourceDocs = references
        .filter((fact) => fact.docType === 'E' || fact.docType === 'N')
        .map((fact) => ({ docType: fact.docType, docId: fact.docId }));
      let settled = false;
      if (sourceDocs.length > 0) {
        if (!registry.settlementStatus) {
          throw new AppError(
            'NOT_IMPLEMENTED',
            'settlement 未注册 SettlementStatusSource（D70）',
            { port: 'SettlementStatusSource' },
          );
        }
        const settlements = await registry.settlementStatus.findSettlements(tx, {
          tenantId: query.tenantId,
          companyId: query.companyId,
          sourceDocs,
        });
        // 只有「已结算」才锁成本；「待确认」仍算未结算（T2 走审批），
        // 否则刚生成的结算草稿会把人挡在 T3 外面，连审批的机会都没有。
        settled = settlements.some((fact) => fact.status === '已结算');
      }
      return { referenced: references.length > 0, settled, references };
    },
  };
}

/**
 * 期间毛利聚合端口（D43 / D70 / Issue #164）。
 *
 * 缺来源时抛 NOT_IMPLEMENTED，**绝不**把「查不到」降级成 0——那会把「未接线」
 * 显示成「当期毛利为 0」。调用方保证已 `withTenant`。
 */
export function settlementProfitAggregatePort(): SettlementProfitAggregateSource {
  if (!registry.settlementProfitAggregate) {
    throw new AppError(
      'NOT_IMPLEMENTED',
      'settlement 未注册 SettlementProfitAggregateSource（D70 / D43）',
      { port: 'SettlementProfitAggregateSource' },
    );
  }
  return registry.settlementProfitAggregate;
}

/** 期间全损耗聚合端口（D43 / D70 / Issue #164）；同样不以 0 兜底。 */
export function processingLossAggregatePort(): ProcessingLossAggregateSource {
  if (!registry.processingLossAggregate) {
    throw new AppError(
      'NOT_IMPLEMENTED',
      'processing 未注册 ProcessingLossAggregateSource（D70 / D43）',
      { port: 'ProcessingLossAggregateSource' },
    );
  }
  return registry.processingLossAggregate;
}
