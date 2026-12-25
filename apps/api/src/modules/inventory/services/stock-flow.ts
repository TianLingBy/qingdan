import { AppError } from '@qingdan/contracts';
import { v7 as uuidv7 } from 'uuid';
import type { SqlClient } from '../../../platform/db/client.js';
import { takeBatchNo } from '../../../platform/numbering/service.js';
import type {
  CreateBatchCommand,
  CreateBatchReceipt,
  CreateTransitBatchCommand,
  StockBatchConsumptionSnapshot,
  StockReservationCommand,
  StockReservationReceipt,
  StockTransitLineCommand,
  StockTransitSourceCommand,
} from '../../../platform/services/registry.js';

export type { CreateBatchCommand, CreateBatchReceipt, CreateTransitBatchCommand };
export type { StockBatchConsumptionSnapshot };

export interface StockBatchTransfer {
  readonly batchId: string;
  readonly qty?: string;
  /** 接收公司中对应的目标商品 id；只写接收公司自己的商品，避免批次在库存读路径消失。 */
  readonly productId: string;
}

export interface StockBatchTransferInput {
  readonly tenantId: string;
  readonly fromCompanyId: string;
  readonly toCompanyId: string;
  readonly transfers: readonly StockBatchTransfer[];
  /**
   * 产生本次拆批的 N 单 id（P1-02）。实际 N 收货必须传；不传时新批的
   * split_from_batch_id / split_order_id 都落 NULL（迁移要求两列同空）。
   */
  readonly orderId?: string;
}

const NON_NEGATIVE_TRANSFER_QTY_RE = /^\d{1,12}(\.\d{1,6})?$/;

interface TransferSourceBatchRow {
  id: string;
  batch_no: string;
  product_id: string;
  locked_unit_cost: string | number | null;
  inbound_qty: string | number;
  in_transit_qty: string | number;
  outbound_transit_qty: string | number;
  pending_execution_qty: string | number;
  custodian_id: string | null;
  held_by_processor_id: string | null;
}

/**
 * 内部交易收货拆批（D112 / P1-02）。
 *
 * 接收数量从原批的在途量和入库量同时扣减：原批号、归属公司和可用余量保持不变，
 * 接收公司得到一条数量等于本单收货量的新批次，批号按接收公司重新取号。新批通过
 * `split_from_batch_id` 指回原批、`split_order_id` 指回产生它的 N 单，因此同一原批
 * 上的多张在途单可以分别收货、分别追溯。
 *
 * 必须由调用方在业务事务内调用；任一步失败由事务整体回滚，不会留下半批。
 */
export async function transferBatches(
  tx: SqlClient,
  input: StockBatchTransferInput,
): Promise<void> {
  if (input.fromCompanyId === input.toCompanyId) {
    throw new AppError('VALIDATION_FAILED', '转司的发出公司与接收公司不能相同');
  }
  if (input.transfers.length === 0) {
    throw new AppError('VALIDATION_FAILED', '至少需要一条批次转司明细');
  }
  if (input.orderId !== undefined) assertUuid(input.orderId, 'orderId');
  const transferBatchIds = new Set(input.transfers.map((transfer) => transfer.batchId));
  if (transferBatchIds.size !== input.transfers.length) {
    throw new AppError('VALIDATION_FAILED', '同一库存批次不能在本次转司中重复出现', {
      reason: 'DUPLICATE_BATCH_TRANSFER',
    });
  }
  for (const transfer of input.transfers) {
    if (transfer.qty !== undefined && (!NON_NEGATIVE_TRANSFER_QTY_RE.test(transfer.qty) || transfer.qty === '0')) {
      throw new AppError('VALIDATION_FAILED', '转司数量必须是正 decimal 字符串', {
        batchId: transfer.batchId,
        qty: transfer.qty,
      });
    }
    assertUuid(transfer.productId, 'productId');
  }

  const company = await tx.query<{ status: string }>(
    `SELECT status
       FROM company
      WHERE tenant_id = $1
        AND id = $2::uuid`,
    [input.tenantId, input.toCompanyId],
  );
  if (company.rows.length === 0) {
    throw new AppError('NOT_FOUND', '接收公司不存在', { companyId: input.toCompanyId });
  }
  if (company.rows[0]?.status !== '启用') {
    throw new AppError('VALIDATION_FAILED', '接收公司已停用，不能接收内部交易批次', {
      companyId: input.toCompanyId,
      reason: 'INACTIVE_RECEIVING_COMPANY',
    });
  }

  // 先校验所有目标商品：必须属于接收公司、租户一致且未被合并。
  // 未通过时在锁批次/写任何行之前整单拒绝；商品归属不会按名称/编号猜测。
  const targetProductIds = [...new Set(input.transfers.map((transfer) => transfer.productId))];
  const targetProducts = await tx.query<{ id: string; merged_into_id: string | null }>(
    `SELECT id::text AS id, merged_into_id::text AS merged_into_id
       FROM product
      WHERE tenant_id = $1
        AND company_id = $2::uuid
        AND id = ANY($3::uuid[])`,
    [input.tenantId, input.toCompanyId, targetProductIds],
  );
  const targetProductById = new Map(targetProducts.rows.map((row) => [row.id, row]));
  for (const transfer of input.transfers) {
    const target = targetProductById.get(transfer.productId);
    if (!target) {
      throw new AppError('VALIDATION_FAILED', '目标商品不存在或不属于接收公司，请重新选择对应商品', {
        field: 'productMappings',
        reason: 'INVALID_TARGET_PRODUCT',
        productId: transfer.productId,
        companyId: input.toCompanyId,
        batchId: transfer.batchId,
      });
    }
    if (target.merged_into_id !== null) {
      throw new AppError('VALIDATION_FAILED', '目标商品已被合并，不能作为收货对应商品', {
        field: 'productMappings',
        reason: 'MERGED_TARGET_PRODUCT',
        productId: transfer.productId,
        mergedIntoId: target.merged_into_id,
        batchId: transfer.batchId,
      });
    }
  }

  const locked = await tx.query<TransferSourceBatchRow>(
    `SELECT id::text AS id,
            batch_no,
            product_id::text AS product_id,
            locked_unit_cost,
            trim_scale(inbound_qty) AS inbound_qty,
            trim_scale(in_transit_qty) AS in_transit_qty,
            trim_scale(outbound_transit_qty) AS outbound_transit_qty,
            trim_scale(pending_execution_qty) AS pending_execution_qty,
            custodian_id::text AS custodian_id,
            held_by_processor_id::text AS held_by_processor_id
       FROM inventory_batch
      WHERE tenant_id = $1
        AND company_id = $2::uuid
        AND id = ANY($3::uuid[])
      ORDER BY id
      FOR UPDATE`,
    [input.tenantId, input.fromCompanyId, [...transferBatchIds]],
  );
  if (locked.rows.length !== input.transfers.length) {
    throw new AppError('NOT_FOUND', '存在不存在或不属于发出公司的库存批次', {
      companyId: input.fromCompanyId,
    });
  }

  const lockedById = new Map(locked.rows.map((row) => [row.id, row]));
  const resolvedTransfers = input.transfers.map((transfer) => {
    const current = lockedById.get(transfer.batchId)!;
    return {
      batchId: transfer.batchId,
      productId: transfer.productId,
      qty: transfer.qty ?? String(current.outbound_transit_qty),
    };
  });
  for (const transfer of resolvedTransfers) {
    const current = lockedById.get(transfer.batchId)!;
    const guard = await tx.query<{ positive: boolean; enough: boolean }>(
      `SELECT $1::amount > 0 AS positive,
              $1::amount <= $2::amount AS enough`,
      [transfer.qty, current.outbound_transit_qty],
    );
    if (!guard.rows[0]?.positive) {
      throw new AppError('VALIDATION_FAILED', '转司数量必须大于 0', {
        batchId: transfer.batchId,
        qty: transfer.qty,
      });
    }
    if (!guard.rows[0]?.enough) {
      throw new AppError('VERSION_CONFLICT', '库存批次可转司的在途占用量不足，拒绝转司', {
        batchId: transfer.batchId,
        requestedQty: transfer.qty,
        inTransitQty: String(current.in_transit_qty),
        outboundTransitQty: String(current.outbound_transit_qty),
      });
    }
  }

  for (const transfer of resolvedTransfers) {
    const current = lockedById.get(transfer.batchId)!;
    // 原批只减「本单收货量」及其已发出占用：在途、出库占用与入库同减；
    // 余额（含原批待执行占用与其它在途占用）留在原批，不因本单收货被整批拒绝。
    const updated = await tx.query<{ id: string }>(
      `UPDATE inventory_batch
          SET in_transit_qty = in_transit_qty - $1::amount,
              outbound_transit_qty = outbound_transit_qty - $1::amount,
              inbound_qty = inbound_qty - $1::amount,
              version = version + 1
        WHERE id = $2::uuid
          AND tenant_id = $3
          AND company_id = $4::uuid
          AND in_transit_qty >= $1::amount
          AND outbound_transit_qty >= $1::amount
          AND inbound_qty >= $1::amount
        RETURNING id`,
      [transfer.qty, transfer.batchId, input.tenantId, input.fromCompanyId],
    );
    if (updated.rows.length === 0) {
      throw new AppError('VERSION_CONFLICT', '库存批次在途量不足，拒绝转司', {
        batchId: transfer.batchId,
        requestedQty: transfer.qty,
      });
    }

    const newBatchId = uuidv7();
    const newBatchNo = await takeBatchNo(tx, input.toCompanyId, new Date());
    const splitFromBatchId = input.orderId === undefined ? null : current.id;
    const splitOrderId = input.orderId ?? null;
    await tx.query(
      `INSERT INTO inventory_batch
         (id, tenant_id, company_id, product_id, batch_no, locked_unit_cost,
          inbound_qty, custodian_id, held_by_processor_id,
          split_from_batch_id, split_order_id)
       VALUES ($1::uuid, $2, $3::uuid, $4::uuid, $5, $6::amount,
               $7::amount, $8::uuid, NULL, $9::uuid, $10::uuid)`,
      [
        newBatchId,
        input.tenantId,
        input.toCompanyId,
        transfer.productId,
        newBatchNo,
        current.locked_unit_cost,
        transfer.qty,
        current.custodian_id,
        splitFromBatchId,
        splitOrderId,
      ],
    );
  }
}

export interface StockBatchInspectionQuery {
  readonly tenantId: string;
  readonly companyId: string;
  readonly batchIds: readonly string[];
}

export async function inspectBatches(
  tx: SqlClient,
  query: StockBatchInspectionQuery,
): Promise<readonly StockBatchConsumptionSnapshot[]> {
  if (query.batchIds.length === 0) return [];

  const result = await tx.query<{
    id: string;
    batch_no: string;
    available_qty: string | number;
    locked_unit_cost: string | number;
  }>(
    `SELECT id::text AS id,
            batch_no,
            trim_scale(available_qty) AS available_qty,
            trim_scale(locked_unit_cost) AS locked_unit_cost
       FROM inventory_batch
      WHERE tenant_id = $1
        AND company_id = $2::uuid
        AND id = ANY($3::uuid[])`,
    [query.tenantId, query.companyId, query.batchIds],
  );

  if (result.rows.length !== query.batchIds.length) {
    throw new AppError('NOT_FOUND', '存在不存在或不属于该公司的库存批次', {
      batchIds: query.batchIds,
      companyId: query.companyId,
    });
  }

  const rowsById = new Map(result.rows.map((row) => [row.id, row]));
  return query.batchIds.map((batchId) => {
    const row = rowsById.get(batchId);
    if (!row) {
      throw new AppError('NOT_FOUND', '库存批次不存在或不属于该公司', { batchId });
    }
    return {
      batchId: row.id,
      batchNo: row.batch_no,
      availableQty: String(row.available_qty),
      lockedUnitCost: String(row.locked_unit_cost),
    };
  });
}

/**
 * 库存写入服务（D38 / D41 / D47 / D67）。
 *
 * **全仓唯一允许修改批次数量的库存服务函数**：任何单据（本期为盘点 I）都必须在
 * 自己业务事务内调用本函数调整批次，并同时追加库存流水；不得在模块 repo / 路由
 * 里直接 `UPDATE inventory_batch`（Issue #48 §2 / D67）。
 *
 * 盘盈 / 盘亏一律走「调整 inbound_qty + 追加冲正流水」：
 *   - 盘盈 delta > 0：inbound_qty += delta，available_qty 同步增加；
 *   - 盘亏 delta < 0：inbound_qty += delta（即减去 |delta|），若调整后
 *     available_qty 会变负，则拒绝审批并说明（D38 可用量不得为负）；
 *   - 批次与历史流水一行都不删、不改（D47）。
 *
 * 事务前提：调用方已设置 `app.tenant_id`；本函数全程使用调用方传入的 tx。
 */

export interface StockAdjustmentInput {
  readonly tenantId: string;
  readonly companyId: string;
  readonly batchId: string;
  /** 有符号数量变化：盘盈为正、盘亏为负（decimal 字符串，D54）。 */
  readonly delta: string;
  /** 来源单据类型：盘点固定 `stocktake`；也用于把校验失败文案说成对应业务动作（#269）。 */
  readonly sourceDocType: string;
  readonly sourceDocId: string;
  /** 经手人（盘点为审批人 employee id）。 */
  readonly handledBy: string;
  /** 盘点审批：建单时页面对应的账面可用量；锁批次后若当前可用量已变化则拒绝。 */
  readonly expectedAvailableQty?: string;
  /** B 单加工/撤销调整材料时，同步扣减/恢复该加工厂在此批次的持有量（无明细时不动）。 */
  readonly processorId?: string;
}

export interface StockAdjustmentResult {
  readonly inboundQty: string;
  readonly availableQty: string;
  /** 批次实物责任人快照，供调用方写审计留痕（F5 / #84）。 */
  readonly custodianId: string;
}

interface GuardRow {
  nonzero: boolean;
  inbound_ok: boolean;
  available_ok: boolean;
}

interface BatchRow {
  inbound_qty: string | number;
  available_qty: string | number;
  custodian_id: string | null;
}

interface LockedBatchRow extends BatchRow {
  batch_no: string;
}

interface NewBatchRow {
  available_qty: string | number;
  custodian_id: string;
}

interface ReservationBatchRow {
  id: string;
  batch_no: string;
  pending_execution_qty: string | number;
  available_qty: string | number;
  in_transit_qty: string | number;
  outbound_transit_qty: string | number;
}

interface TransitBatchRow {
  id: string;
  batch_no: string;
  inbound_qty: string | number;
  in_transit_qty: string | number;
  outbound_transit_qty: string | number;
  pending_execution_qty: string | number;
  held_by_processor_id: string | null;
}

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const NON_NEGATIVE_DECIMAL_RE = /^\d{1,12}(\.\d{1,6})?$/;

/**
 * 可用量不足时的业务动作文案（#269）。
 *
 * 同一条库存守卫被销售完成（E）、加工领料（B）、盘点审批（stocktake）共用；
 * 调用方本来就把来源单据类型传进来了，这里只按它选动作措辞，不改校验逻辑、
 * 错误码（VERSION_CONFLICT）或 HTTP 状态码。无法识别来源时用中性文案。
 * 盘点保留原句尾的「拒绝审批」；其余动作没有审批环节，只说动作与批次。
 */
function insufficientAvailableMessage(
  sourceDocType: string,
  batchNo: string,
): string {
  const batch = `（批次 ${batchNo}）`;
  switch (sourceDocType) {
    case 'E':
      return `销售出库后批次可用量将为负${batch}`;
    case 'B':
      return `加工领料后批次可用量将为负${batch}`;
    case 'stocktake':
      return `盘亏调整后可用量将为负${batch}，拒绝审批`;
    default:
      return `该操作会使批次可用量变为负数${batch}`;
  }
}

/** 完成前释放建单占用失败时，同样按来源单据给员工可执行的动作文案（#269 / #286）。 */
function insufficientPendingMessage(
  sourceDocType: string,
  batchNo: string,
): string {
  const batch = `（批次 ${batchNo}）`;
  switch (sourceDocType) {
    case 'E':
      return `销售出库前待执行占用不足${batch}`;
    case 'B':
      return `加工领料前待执行占用不足${batch}`;
    case 'S':
      return `供应商退货出库前待执行占用不足${batch}`;
    default:
      return `待执行占用不足，无法执行该操作${batch}`;
  }
}

function assertUuid(value: string, field: string): void {
  if (!UUID_RE.test(value)) {
    throw new AppError('VALIDATION_FAILED', `${field} 必须是合法 uuid`, {
      field,
    });
  }
}

async function applyPendingReservationChange(
  tx: SqlClient,
  input: StockReservationCommand,
  direction: 'reserve' | 'release',
): Promise<StockReservationReceipt> {
  assertUuid(input.tenantId, 'tenantId');
  assertUuid(input.companyId, 'companyId');
  assertUuid(input.sourceDocId, 'sourceDocId');
  assertUuid(input.handledBy, 'handledBy');
  if (input.lines.length === 0) {
    throw new AppError('VALIDATION_FAILED', '库存占用至少需要一条批次明细', {
      sourceDocType: input.sourceDocType,
      sourceDocId: input.sourceDocId,
    });
  }

  const totals = new Map<string, string>();
  for (const line of input.lines) {
    assertUuid(line.batchId, 'batchId');
    if (!NON_NEGATIVE_DECIMAL_RE.test(line.qty)) {
      throw new AppError('VALIDATION_FAILED', '占用数量必须是非负 decimal 字符串', {
        batchId: line.batchId,
        qty: line.qty,
      });
    }
    const added = await tx.query<{ qty: string | number; positive: boolean }>(
      `SELECT trim_scale($1::amount + $2::amount) AS qty,
              ($1::amount + $2::amount > 0) AS positive`,
      [totals.get(line.batchId) ?? '0', line.qty],
    );
    const row = added.rows[0];
    if (!row?.positive) {
      throw new AppError('VALIDATION_FAILED', '占用数量必须大于 0', {
        batchId: line.batchId,
        qty: line.qty,
      });
    }
    totals.set(line.batchId, String(row.qty));
  }

  const entries = [...totals.entries()].sort(([left], [right]) =>
    left.localeCompare(right),
  );
  const locked = await tx.query<ReservationBatchRow>(
    `SELECT id::text AS id,
            batch_no,
            trim_scale(pending_execution_qty) AS pending_execution_qty,
            trim_scale(available_qty) AS available_qty,
            trim_scale(in_transit_qty) AS in_transit_qty,
            trim_scale(outbound_transit_qty) AS outbound_transit_qty
       FROM inventory_batch
      WHERE tenant_id = $1
        AND company_id = $2::uuid
        AND id = ANY($3::uuid[])
      ORDER BY id
      FOR UPDATE`,
    [input.tenantId, input.companyId, entries.map(([batchId]) => batchId)],
  );
  if (locked.rows.length !== entries.length) {
    const found = new Set(locked.rows.map((row) => row.id));
    throw new AppError('NOT_FOUND', '存在不存在或不属于该公司的库存批次', {
      batchIds: entries.map(([batchId]) => batchId).filter((id) => !found.has(id)),
      companyId: input.companyId,
    });
  }

  const rowsById = new Map(locked.rows.map((row) => [row.id, row]));
  const receipt: StockReservationReceipt['lines'][number][] = [];
  for (const [batchId, qty] of entries) {
    const current = rowsById.get(batchId);
    if (!current) {
      throw new AppError('NOT_FOUND', '库存批次不存在', { batchId });
    }
    const guard = await tx.query<{
      qty_positive: boolean;
      available_enough: boolean;
      pending_enough: boolean;
    }>(
      `SELECT ($1::amount > 0) AS qty_positive,
              ($1::amount <= GREATEST(
                $2::amount
                + GREATEST(
                    GREATEST($3::amount - $5::amount, 0::amount) - $4::amount,
                    0::amount
                  ),
                0::amount
              )) AS available_enough,
              ($1::amount <= $4::amount) AS pending_enough`,
      [
        qty,
        current.available_qty,
        current.in_transit_qty,
        current.pending_execution_qty,
        current.outbound_transit_qty,
      ],
    );
    const checks = guard.rows[0];
    if (!checks?.qty_positive) {
      throw new AppError('VALIDATION_FAILED', '占用数量必须大于 0', {
        batchId,
        qty,
      });
    }
    if (direction === 'reserve' && !checks.available_enough) {
      throw new AppError('VERSION_CONFLICT', '库存批次可用量不足（含在途），无法建单占用', {
        reason: 'insufficient_available_qty',
        sourceDocType: input.sourceDocType,
        sourceDocId: input.sourceDocId,
        batchId,
        batchNo: current.batch_no,
        requestedQty: qty,
        availableQty: String(current.available_qty),
        inTransitQty: String(current.in_transit_qty),
        outboundTransitQty: String(current.outbound_transit_qty),
      });
    }
    if (direction === 'release' && !checks.pending_enough) {
      throw new AppError(
        'VERSION_CONFLICT',
        insufficientPendingMessage(input.sourceDocType, current.batch_no),
        {
        reason: 'insufficient_pending_reservation',
        sourceDocType: input.sourceDocType,
        sourceDocId: input.sourceDocId,
        batchId,
        batchNo: current.batch_no,
        requestedQty: qty,
        pendingExecutionQty: String(current.pending_execution_qty),
        },
      );
    }

    const updated = await tx.query<{
      pending_execution_qty: string | number;
      available_qty: string | number;
    }>(
      direction === 'reserve'
        ? `UPDATE inventory_batch
              SET pending_execution_qty = pending_execution_qty + $1::amount,
                  version = version + 1
            WHERE id = $2::uuid
              AND tenant_id = $3
              AND company_id = $4::uuid
            RETURNING trim_scale(pending_execution_qty) AS pending_execution_qty,
                      trim_scale(available_qty) AS available_qty`
        : `UPDATE inventory_batch
              SET pending_execution_qty = pending_execution_qty - $1::amount,
                  version = version + 1
            WHERE id = $2::uuid
              AND tenant_id = $3
              AND company_id = $4::uuid
              AND pending_execution_qty >= $1::amount
            RETURNING trim_scale(pending_execution_qty) AS pending_execution_qty,
                      trim_scale(available_qty) AS available_qty`,
      [qty, batchId, input.tenantId, input.companyId],
    );
    const next = updated.rows[0];
    if (!next) {
      throw new AppError('VERSION_CONFLICT', '库存待执行占用并发更新失败', {
        reason: 'concurrent_pending_change',
        sourceDocType: input.sourceDocType,
        sourceDocId: input.sourceDocId,
        batchId,
        requestedQty: qty,
      });
    }
    receipt.push({
      batchId,
      qty,
      pendingAfter: String(next.pending_execution_qty),
      availableAfter: String(next.available_qty),
    });
  }

  return { lines: receipt };
}

export function reservePendingReservations(
  tx: SqlClient,
  input: StockReservationCommand,
): Promise<StockReservationReceipt> {
  return applyPendingReservationChange(tx, input, 'reserve');
}

export function releasePendingReservations(
  tx: SqlClient,
  input: StockReservationCommand,
): Promise<StockReservationReceipt> {
  return applyPendingReservationChange(tx, input, 'release');
}

/**
 * 新建一个入库批次，并在同一事务追加一条正数库存流水（#136 / #137）。
 *
 * - 商品必须属于命令指定的租户与公司；
 * - 保管人必须属于同一租户；
 * - 数量必须大于 0，锁定单价允许为 0；
 * - 批次与流水任一写入失败时，由调用方事务整体回滚。
 */
export async function createBatch(
  tx: SqlClient,
  command: CreateBatchCommand,
): Promise<CreateBatchReceipt> {
  assertUuid(command.tenantId, 'tenantId');
  assertUuid(command.companyId, 'companyId');
  assertUuid(command.productId, 'productId');
  assertUuid(command.custodianId, 'custodianId');
  assertUuid(command.handledBy, 'handledBy');
  assertUuid(command.sourceDocId, 'sourceDocId');
  if (!NON_NEGATIVE_DECIMAL_RE.test(command.qty)) {
    throw new AppError('VALIDATION_FAILED', 'qty 必须是非负 decimal 字符串', {
      field: 'qty',
    });
  }
  if (!NON_NEGATIVE_DECIMAL_RE.test(command.lockedUnitCost)) {
    throw new AppError(
      'VALIDATION_FAILED',
      'lockedUnitCost 必须是非负 decimal 字符串',
      {
        field: 'lockedUnitCost',
      },
    );
  }

  const numericGuard = await tx.query<{
    qty_positive: boolean;
    cost_nonnegative: boolean;
  }>(
    `SELECT ($1::amount > 0) AS qty_positive,
            ($2::amount >= 0) AS cost_nonnegative`,
    [command.qty, command.lockedUnitCost],
  );
  const guard = numericGuard.rows[0];
  if (!guard?.qty_positive) {
    throw new AppError('VALIDATION_FAILED', '入库数量必须大于 0', {
      field: 'qty',
      qty: command.qty,
    });
  }
  if (!guard.cost_nonnegative) {
    throw new AppError('VALIDATION_FAILED', '锁定单价不能为负数', {
      field: 'lockedUnitCost',
      lockedUnitCost: command.lockedUnitCost,
    });
  }

  const product = await tx.query(
    `SELECT 1
       FROM product
      WHERE id = $1::uuid
        AND tenant_id = $2
        AND company_id = $3::uuid`,
    [command.productId, command.tenantId, command.companyId],
  );
  if (product.rows.length === 0) {
    throw new AppError('VALIDATION_FAILED', '商品不存在或不属于该批次公司', {
      productId: command.productId,
      companyId: command.companyId,
    });
  }

  const custodian = await tx.query(
    `SELECT 1 FROM employee WHERE id = $1::uuid AND tenant_id = $2`,
    [command.custodianId, command.tenantId],
  );
  if (custodian.rows.length === 0) {
    throw new AppError('VALIDATION_FAILED', '保管人不存在', {
      custodianId: command.custodianId,
    });
  }

  const batchId = uuidv7();
  const batchNo = await takeBatchNo(tx, command.companyId, new Date());
  const inserted = await tx.query<NewBatchRow>(
    `INSERT INTO inventory_batch
       (id, tenant_id, company_id, product_id, batch_no, locked_unit_cost,
        inbound_qty, custodian_id)
     VALUES ($1::uuid, $2, $3::uuid, $4::uuid, $5, $6::amount, $7::amount, $8::uuid)
     RETURNING trim_scale(available_qty) AS available_qty, custodian_id`,
    [
      batchId,
      command.tenantId,
      command.companyId,
      command.productId,
      batchNo,
      command.lockedUnitCost,
      command.qty,
      command.custodianId,
    ],
  );
  const batch = inserted.rows[0];
  if (!batch) {
    throw new AppError('INTERNAL_ERROR', '入库批次创建后读取失败', { batchId });
  }

  await tx.query(
    `INSERT INTO inventory_flow
       (id, tenant_id, company_id, batch_id, delta,
        source_doc_type, source_doc_id, handled_by)
     VALUES ($1::uuid, $2, $3::uuid, $4::uuid, $5::amount, $6, $7::uuid, $8::uuid)`,
    [
      uuidv7(),
      command.tenantId,
      command.companyId,
      batchId,
      command.qty,
      command.sourceDocType,
      command.sourceDocId,
      command.handledBy,
    ],
  );

  return {
    batchId,
    batchNo,
    availableQty: String(batch.available_qty),
    custodianId: batch.custodian_id,
  };
}

async function assertHeldProcessor(
  tx: SqlClient,
  tenantId: string,
  companyId: string,
  processorId: string | null | undefined,
): Promise<void> {
  if (processorId === null || processorId === undefined) return;
  assertUuid(processorId, 'heldByProcessorId');
  const result = await tx.query(
    `SELECT 1
       FROM processor
      WHERE id = $1::uuid
        AND tenant_id = $2
        AND company_id = $3::uuid`,
    [processorId, tenantId, companyId],
  );
  if (result.rows.length === 0) {
    throw new AppError('VALIDATION_FAILED', '加工厂不存在或不属于该批次公司', {
      processorId,
      companyId,
    });
  }
}

interface ProcessorHoldingChange {
  readonly tenantId: string;
  readonly companyId: string;
  readonly batchId: string;
  readonly processorId: string;
  readonly qty: string;
}

/** 增加某加工厂在本批次的持有量（同一批次可分别持有多家）。 */
async function increaseProcessorHolding(
  tx: SqlClient,
  input: ProcessorHoldingChange,
): Promise<void> {
  assertUuid(input.batchId, 'batchId');
  assertUuid(input.processorId, 'processorId');
  await tx.query(
    `INSERT INTO inventory_batch_processor_holding
       (tenant_id, company_id, batch_id, processor_id, qty)
     VALUES ($1, $2::uuid, $3::uuid, $4::uuid, $5::amount)
     ON CONFLICT (tenant_id, company_id, batch_id, processor_id)
     DO UPDATE SET qty = inventory_batch_processor_holding.qty + EXCLUDED.qty`,
    [
      input.tenantId,
      input.companyId,
      input.batchId,
      input.processorId,
      input.qty,
    ],
  );
}

type HoldingSourceDocType = 'A' | 'B';

interface ProcessorHoldingSourceRef {
  readonly tenantId: string;
  readonly companyId: string;
  readonly batchId: string;
  readonly processorId: string;
  readonly sourceDocType: HoldingSourceDocType;
  readonly sourceDocId: string;
}

interface ProcessorHoldingSourceKey extends ProcessorHoldingSourceRef {
  readonly qty: string;
}

interface HoldingSourceRow {
  readonly qty: string;
  readonly consumed_qty: string;
  readonly held_qty: string;
}

async function lockHoldingSource(
  tx: SqlClient,
  key: ProcessorHoldingSourceRef,
): Promise<HoldingSourceRow | null> {
  assertUuid(key.batchId, 'batchId');
  assertUuid(key.processorId, 'processorId');
  assertUuid(key.sourceDocId, 'sourceDocId');
  const result = await tx.query<HoldingSourceRow>(
    `SELECT trim_scale(qty) AS qty,
            trim_scale(consumed_qty) AS consumed_qty,
            trim_scale(qty - consumed_qty) AS held_qty
       FROM inventory_batch_processor_holding_source
      WHERE tenant_id = $1
        AND company_id = $2::uuid
        AND batch_id = $3::uuid
        AND processor_id = $4::uuid
        AND source_doc_type = $5
        AND source_doc_id = $6::uuid
      FOR UPDATE`,
    [
      key.tenantId,
      key.companyId,
      key.batchId,
      key.processorId,
      key.sourceDocType,
      key.sourceDocId,
    ],
  );
  return result.rows[0] ?? null;
}

async function decreaseProcessorHoldingExact(
  tx: SqlClient,
  input: ProcessorHoldingChange,
): Promise<void> {
  assertUuid(input.batchId, 'batchId');
  assertUuid(input.processorId, 'processorId');
  const existing = await tx.query<{ qty: string }>(
    `SELECT trim_scale(qty) AS qty
       FROM inventory_batch_processor_holding
      WHERE tenant_id = $1
        AND company_id = $2::uuid
        AND batch_id = $3::uuid
        AND processor_id = $4::uuid
      FOR UPDATE`,
    [input.tenantId, input.companyId, input.batchId, input.processorId],
  );
  const row = existing.rows[0];
  if (!row) {
    throw new AppError('VERSION_CONFLICT', '加工厂持有量不足，无法扣减', {
      reason: 'INSUFFICIENT_PROCESSOR_HOLDING',
      batchId: input.batchId,
      processorId: input.processorId,
      requestedQty: input.qty,
      holdingQty: '0',
    });
  }
  const enough = await tx.query<{ enough: boolean }>(
    `SELECT $1::amount <= $2::amount AS enough`,
    [input.qty, row.qty],
  );
  if (!enough.rows[0]?.enough) {
    throw new AppError('VERSION_CONFLICT', '加工厂持有量不足，无法扣减', {
      reason: 'INSUFFICIENT_PROCESSOR_HOLDING',
      batchId: input.batchId,
      processorId: input.processorId,
      requestedQty: input.qty,
      holdingQty: String(row.qty),
    });
  }
  await tx.query(
    `UPDATE inventory_batch_processor_holding
        SET qty = qty - $5::amount
      WHERE tenant_id = $1
        AND company_id = $2::uuid
        AND batch_id = $3::uuid
        AND processor_id = $4::uuid`,
    [
      input.tenantId,
      input.companyId,
      input.batchId,
      input.processorId,
      input.qty,
    ],
  );
}

/** 按来源单新增/累加持有，并同步聚合持有量。 */
async function addProcessorHoldingForSource(
  tx: SqlClient,
  key: ProcessorHoldingSourceKey,
): Promise<void> {
  // 先确保聚合行存在，来源表复合外键才能挂上；失败由同一事务整体回滚。
  await increaseProcessorHolding(tx, key);
  await tx.query(
    `INSERT INTO inventory_batch_processor_holding_source
       (tenant_id, company_id, batch_id, processor_id, source_doc_type, source_doc_id, qty, consumed_qty)
     VALUES ($1, $2::uuid, $3::uuid, $4::uuid, $5, $6::uuid, $7::amount, 0)
     ON CONFLICT (tenant_id, company_id, batch_id, processor_id, source_doc_type, source_doc_id)
     DO UPDATE SET qty = inventory_batch_processor_holding_source.qty + EXCLUDED.qty`,
    [
      key.tenantId,
      key.companyId,
      key.batchId,
      key.processorId,
      key.sourceDocType,
      key.sourceDocId,
      key.qty,
    ],
  );
  await syncLegacyProcessorHolder(tx, {
    tenantId: key.tenantId,
    companyId: key.companyId,
    batchId: key.batchId,
  });
}

/** 只释放某来源单自己的持有；不足直接冲突，不扣其他单/其他来源。 */
async function releaseProcessorHoldingForSource(
  tx: SqlClient,
  key: ProcessorHoldingSourceKey,
): Promise<void> {
  const source = await lockHoldingSource(tx, key);
  if (!source) {
    throw new AppError('VERSION_CONFLICT', '加工厂持有来源记录不存在，无法释放', {
      reason: 'PROCESSOR_HOLDING_SOURCE_MISSING',
      batchId: key.batchId,
      processorId: key.processorId,
      sourceDocType: key.sourceDocType,
      sourceDocId: key.sourceDocId,
    });
  }
  const enough = await tx.query<{ enough: boolean }>(
    `SELECT $1::amount <= $2::amount AS enough`,
    [key.qty, source.held_qty],
  );
  if (!enough.rows[0]?.enough) {
    throw new AppError('VERSION_CONFLICT', '加工厂持有量不足，无法扣减', {
      reason: 'INSUFFICIENT_PROCESSOR_HOLDING',
      batchId: key.batchId,
      processorId: key.processorId,
      sourceDocType: key.sourceDocType,
      sourceDocId: key.sourceDocId,
      requestedQty: key.qty,
      holdingQty: String(source.held_qty),
    });
  }
  await decreaseProcessorHoldingExact(tx, key);
  if (/^0(?:\.0+)?$/.test(source.consumed_qty)) {
    const deleted = await tx.query(
      `DELETE FROM inventory_batch_processor_holding_source
        WHERE tenant_id = $1
          AND company_id = $2::uuid
          AND batch_id = $3::uuid
          AND processor_id = $4::uuid
          AND source_doc_type = $5
          AND source_doc_id = $6::uuid
          AND qty = $7::amount
          AND consumed_qty = 0::amount`,
      [
        key.tenantId,
        key.companyId,
        key.batchId,
        key.processorId,
        key.sourceDocType,
        key.sourceDocId,
        key.qty,
      ],
    );
    if (deleted.rows.length === 0) {
      await tx.query(
        `UPDATE inventory_batch_processor_holding_source
            SET qty = qty - $7::amount
          WHERE tenant_id = $1
            AND company_id = $2::uuid
            AND batch_id = $3::uuid
            AND processor_id = $4::uuid
            AND source_doc_type = $5
            AND source_doc_id = $6::uuid`,
        [
          key.tenantId,
          key.companyId,
          key.batchId,
          key.processorId,
          key.sourceDocType,
          key.sourceDocId,
          key.qty,
        ],
      );
    }
  } else {
    await tx.query(
      `UPDATE inventory_batch_processor_holding_source
          SET qty = qty - $7::amount
        WHERE tenant_id = $1
          AND company_id = $2::uuid
          AND batch_id = $3::uuid
          AND processor_id = $4::uuid
          AND source_doc_type = $5
          AND source_doc_id = $6::uuid`,
      [
        key.tenantId,
        key.companyId,
        key.batchId,
        key.processorId,
        key.sourceDocType,
        key.sourceDocId,
        key.qty,
      ],
    );
  }
  await syncLegacyProcessorHolder(tx, {
    tenantId: key.tenantId,
    companyId: key.companyId,
    batchId: key.batchId,
  });
}

/**
 * 完成/成品发运扣减加工厂持有：
 *   1. 先扣本单自己的 B 来源持有；
 *   2. 同厂剩余部分再扣 A 单采购直发持有，并记消费归因；
 *   3. 仍不足的部分只能使用批次「未持有且未被占用」的余量，
 *      不能动其他加工厂或已被其他单占用的库存，否则在执行任何扣减前拒绝。
 */
async function consumeProcessorHoldingForSource(
  tx: SqlClient,
  key: ProcessorHoldingSourceRef,
  maxQty: string,
  availableBeforeQty: string,
): Promise<void> {
  const zero = (value: string) => /^0(?:\.0+)?$/.test(value);
  const minAmount = async (left: string, right: string): Promise<string> => {
    const result = await tx.query<{ value: string }>(
      `SELECT trim_scale(LEAST($1::amount, $2::amount)) AS value`,
      [left, right],
    );
    return String(result.rows[0]?.value ?? '0');
  };

  const source = await lockHoldingSource(tx, key);
  let ownConsume = '0';
  if (source && !zero(source.held_qty)) {
    ownConsume = await minAmount(source.held_qty, maxQty);
  }
  let remaining = subtractDecimalText(maxQty, ownConsume);
  const directPlans: { sourceDocId: string; qty: string }[] = [];
  if (key.sourceDocType === 'B' && !zero(remaining)) {
    const directRows = await tx.query<{
      source_doc_id: string;
      held_qty: string;
    }>(
      `SELECT source_doc_id::text AS source_doc_id,
              trim_scale(qty - consumed_qty) AS held_qty
         FROM inventory_batch_processor_holding_source
        WHERE tenant_id = $1
          AND company_id = $2::uuid
          AND batch_id = $3::uuid
          AND processor_id = $4::uuid
          AND source_doc_type = 'A'
          AND qty > consumed_qty
        ORDER BY source_doc_id
        FOR UPDATE`,
      [key.tenantId, key.companyId, key.batchId, key.processorId],
    );
    for (const row of directRows.rows) {
      if (zero(remaining)) break;
      const plannedQty = await minAmount(row.held_qty, remaining);
      if (zero(plannedQty)) continue;
      directPlans.push({ sourceDocId: row.source_doc_id, qty: plannedQty });
      remaining = subtractDecimalText(remaining, plannedQty);
    }
  }

  if (key.sourceDocType === 'B' && !zero(remaining)) {
    // 可用量已经扣过在途（outbound / incoming）和有效 pending，不能把同一份持有再扣一次。
    // 只把真实落在可用量里的持有算作占用：
    //   * A 直发持有：尚未到货的 incoming 部分已在在途里扣过，其余（已到厂）占可用量；
    //   * B 持有：本单刚释放自己的 pending，仍在本单手里的 B 持有算占用；
    //     其他 B 单持有由 outbound 或实际扣减的 pending 覆盖，超出覆盖的部分才算占用；
    //   * 无来源明细的历史持有保守按占用处理。
    const ownB = key.sourceDocType === 'B' && source ? source.held_qty : '0';
    const free = await tx.query<{ free_qty: string }>(
      `WITH state AS (
         SELECT trim_scale(b.in_transit_qty) AS in_transit_qty,
                trim_scale(b.outbound_transit_qty) AS outbound_transit_qty,
                trim_scale(b.pending_execution_qty) AS pending_execution_qty,
                COALESCE((
                  SELECT SUM(h.qty)
                    FROM inventory_batch_processor_holding h
                   WHERE h.tenant_id = $1
                     AND h.company_id = $2::uuid
                     AND h.batch_id = $3::uuid
                ), 0::amount) AS total_held,
                COALESCE((
                  SELECT SUM(s.qty - s.consumed_qty)
                    FROM inventory_batch_processor_holding_source s
                   WHERE s.tenant_id = $1
                     AND s.company_id = $2::uuid
                     AND s.batch_id = $3::uuid
                     AND s.source_doc_type = 'A'
                ), 0::amount) AS a_held,
                COALESCE((
                  SELECT SUM(s.qty - s.consumed_qty)
                    FROM inventory_batch_processor_holding_source s
                   WHERE s.tenant_id = $1
                     AND s.company_id = $2::uuid
                     AND s.batch_id = $3::uuid
                     AND s.source_doc_type = 'B'
                ), 0::amount) AS b_held
           FROM inventory_batch b
          WHERE b.tenant_id = $1
            AND b.company_id = $2::uuid
            AND b.id = $3::uuid
       ),
       calc AS (
         SELECT GREATEST(in_transit_qty - outbound_transit_qty, 0::amount) AS incoming,
                GREATEST(
                  pending_execution_qty
                  - GREATEST(in_transit_qty - outbound_transit_qty, 0::amount),
                  0::amount
                ) AS pending_excluded,
                GREATEST(total_held - a_held - b_held, 0::amount) AS legacy,
                GREATEST(
                  a_held - GREATEST(in_transit_qty - outbound_transit_qty, 0::amount),
                  0::amount
                ) AS a_overlap,
                LEAST(GREATEST($4::amount, 0::amount), GREATEST(b_held, 0::amount)) AS own_b,
                b_held,
                outbound_transit_qty
           FROM state
       ),
       final AS (
         SELECT a_overlap,
                own_b,
                legacy,
                GREATEST(b_held - own_b - outbound_transit_qty - pending_excluded, 0::amount)
                  AS b_other_overlap
           FROM calc
       )
       SELECT trim_scale(
                GREATEST(
                  $5::amount - (a_overlap + own_b + b_other_overlap + legacy),
                  0::amount
                )
              ) AS free_qty
         FROM final`,
      [
        key.tenantId,
        key.companyId,
        key.batchId,
        ownB,
        availableBeforeQty,
      ],
    );
    const uncovered = remaining;
    const enough = await tx.query<{ enough: boolean }>(
      `SELECT $1::amount <= $2::amount AS enough`,
      [uncovered, String(free.rows[0]?.free_qty ?? '0')],
    );
    if (!enough.rows[0]?.enough) {
      throw new AppError(
        'STATE_CONFLICT',
        '该批次可消耗的未持有库存不足，不能消耗其他加工厂持有或已被占用的库存',
        {
          reason: 'INSUFFICIENT_UNHELD_INVENTORY',
          batchId: key.batchId,
          processorId: key.processorId,
          sourceDocId: key.sourceDocId,
          requestedQty: maxQty,
          uncoveredQty: uncovered,
          freeQty: String(free.rows[0]?.free_qty ?? '0'),
        },
      );
    }
  }

  let changed = false;
  if (!zero(ownConsume)) {
    await decreaseProcessorHoldingExact(tx, { ...key, qty: ownConsume });
    await tx.query(
      `UPDATE inventory_batch_processor_holding_source
          SET consumed_qty = consumed_qty + $6::amount
        WHERE tenant_id = $1
          AND company_id = $2::uuid
          AND batch_id = $3::uuid
          AND processor_id = $4::uuid
          AND source_doc_type = $5
          AND source_doc_id = $7::uuid`,
      [
        key.tenantId,
        key.companyId,
        key.batchId,
        key.processorId,
        key.sourceDocType,
        ownConsume,
        key.sourceDocId,
      ],
    );
    changed = true;
  }
  for (const direct of directPlans) {
    const directKey: ProcessorHoldingSourceRef = {
      ...key,
      sourceDocType: 'A',
      sourceDocId: direct.sourceDocId,
    };
    await decreaseProcessorHoldingExact(tx, { ...directKey, qty: direct.qty });
    await tx.query(
      `UPDATE inventory_batch_processor_holding_source
          SET consumed_qty = consumed_qty + $6::amount
        WHERE tenant_id = $1
          AND company_id = $2::uuid
          AND batch_id = $3::uuid
          AND processor_id = $4::uuid
          AND source_doc_type = $5
          AND source_doc_id = $7::uuid`,
      [
        key.tenantId,
        key.companyId,
        key.batchId,
        key.processorId,
        'A',
        direct.qty,
        direct.sourceDocId,
      ],
    );
    await tx.query(
      `INSERT INTO inventory_batch_processor_holding_consumption
         (tenant_id, company_id, batch_id, processor_id,
          source_doc_type, source_doc_id, consumer_doc_type, consumer_doc_id, qty)
       VALUES ($1, $2::uuid, $3::uuid, $4::uuid, 'A', $5::uuid, $6, $7::uuid, $8::amount)
       ON CONFLICT (tenant_id, company_id, batch_id, processor_id,
                    source_doc_type, source_doc_id, consumer_doc_type, consumer_doc_id)
       DO UPDATE SET qty = inventory_batch_processor_holding_consumption.qty + EXCLUDED.qty`,
      [
        key.tenantId,
        key.companyId,
        key.batchId,
        key.processorId,
        direct.sourceDocId,
        key.sourceDocType,
        key.sourceDocId,
        direct.qty,
      ],
    );
    changed = true;
  }
  if (changed) {
    await syncLegacyProcessorHolder(tx, {
      tenantId: key.tenantId,
      companyId: key.companyId,
      batchId: key.batchId,
    });
  }
}

/** 成品发货撤销：只恢复本单此前实际消耗的 B 来源与 A 直发持有，未发过的料不凭空加回。 */
async function restoreConsumedHoldingForSource(
  tx: SqlClient,
  key: ProcessorHoldingSourceRef,
): Promise<void> {
  const zero = (value: string) => /^0(?:\.0+)?$/.test(value);
  let restored = false;
  const source = await lockHoldingSource(tx, key);
  if (source && !zero(source.consumed_qty)) {
    await increaseProcessorHolding(tx, { ...key, qty: source.consumed_qty });
    await tx.query(
      `UPDATE inventory_batch_processor_holding_source
          SET consumed_qty = 0::amount
        WHERE tenant_id = $1
          AND company_id = $2::uuid
          AND batch_id = $3::uuid
          AND processor_id = $4::uuid
          AND source_doc_type = $5
          AND source_doc_id = $6::uuid`,
      [
        key.tenantId,
        key.companyId,
        key.batchId,
        key.processorId,
        key.sourceDocType,
        key.sourceDocId,
      ],
    );
    restored = true;
  }
  if (key.sourceDocType === 'B') {
    const consumptions = await tx.query<{
      source_doc_id: string;
      qty: string;
    }>(
      `SELECT source_doc_id::text AS source_doc_id,
              trim_scale(qty) AS qty
         FROM inventory_batch_processor_holding_consumption
        WHERE tenant_id = $1
          AND company_id = $2::uuid
          AND batch_id = $3::uuid
          AND processor_id = $4::uuid
          AND source_doc_type = 'A'
          AND consumer_doc_type = $5
          AND consumer_doc_id = $6::uuid
        ORDER BY source_doc_id
        FOR UPDATE`,
      [
        key.tenantId,
        key.companyId,
        key.batchId,
        key.processorId,
        key.sourceDocType,
        key.sourceDocId,
      ],
    );
    for (const row of consumptions.rows) {
      const directKey: ProcessorHoldingSourceRef = {
        ...key,
        sourceDocType: 'A',
        sourceDocId: row.source_doc_id,
      };
      const directSource = await lockHoldingSource(tx, directKey);
      if (!directSource) {
        throw new AppError('INTERNAL_ERROR', '加工厂持有消耗对应的来源记录不存在，无法恢复', {
          batchId: key.batchId,
          processorId: key.processorId,
          sourceDocId: row.source_doc_id,
          consumerDocId: key.sourceDocId,
        });
      }
      const updated = await tx.query(
        `UPDATE inventory_batch_processor_holding_source
            SET consumed_qty = consumed_qty - $6::amount
          WHERE tenant_id = $1
            AND company_id = $2::uuid
            AND batch_id = $3::uuid
            AND processor_id = $4::uuid
            AND source_doc_type = $5
            AND source_doc_id = $7::uuid
            AND consumed_qty >= $6::amount
          RETURNING 1`,
        [
          key.tenantId,
          key.companyId,
          key.batchId,
          key.processorId,
          'A',
          row.qty,
          row.source_doc_id,
        ],
      );
      if (updated.rows.length === 0) {
        throw new AppError('INTERNAL_ERROR', '加工厂持有已消耗数量不足，无法恢复', {
          batchId: key.batchId,
          processorId: key.processorId,
          sourceDocId: row.source_doc_id,
          consumerDocId: key.sourceDocId,
          qty: row.qty,
        });
      }
      await increaseProcessorHolding(tx, {
        tenantId: key.tenantId,
        companyId: key.companyId,
        batchId: key.batchId,
        processorId: key.processorId,
        qty: row.qty,
      });
      await tx.query(
        `DELETE FROM inventory_batch_processor_holding_consumption
          WHERE tenant_id = $1
            AND company_id = $2::uuid
            AND batch_id = $3::uuid
            AND processor_id = $4::uuid
            AND source_doc_type = 'A'
            AND source_doc_id = $5::uuid
            AND consumer_doc_type = $6
            AND consumer_doc_id = $7::uuid`,
        [
          key.tenantId,
          key.companyId,
          key.batchId,
          key.processorId,
          row.source_doc_id,
          key.sourceDocType,
          key.sourceDocId,
        ],
      );
      restored = true;
    }
  }
  if (restored) {
    await syncLegacyProcessorHolder(tx, {
      tenantId: key.tenantId,
      companyId: key.companyId,
      batchId: key.batchId,
    });
  }
}

/**
 * 到厂后改单：按新加工单的材料批次/加工厂，核对本单的实际持有。
 *   - 不再使用的旧批次：释放本单全部持有，不留给别的单；
 *   - 数量调小：仅释放多出的本单持有；
 *   - 换加工厂：本单仍持有的部分迁移到新厂，旧厂归零；
 *   - 新加的批次尚无到厂持有，等实际发料才记。
 */
export async function reconcileOrderProcessorHolding(
  tx: SqlClient,
  command: {
    readonly tenantId: string;
    readonly companyId: string;
    readonly sourceDocId: string;
    readonly processorId: string;
    readonly lines: readonly { readonly batchId: string; readonly qty: string }[];
  },
): Promise<void> {
  assertUuid(command.sourceDocId, 'sourceDocId');
  assertUuid(command.processorId, 'processorId');
  const desired = new Map<string, string>();
  for (const line of command.lines) {
    assertUuid(line.batchId, 'batchId');
    const existing = desired.get(line.batchId);
    desired.set(
      line.batchId,
      existing === undefined ? line.qty : addDecimalText(existing, line.qty),
    );
  }
  const rows = await tx.query<{
    batch_id: string;
    processor_id: string;
    qty: string;
    consumed_qty: string;
    held_qty: string;
  }>(
    `SELECT batch_id::text AS batch_id,
            processor_id::text AS processor_id,
            trim_scale(qty) AS qty,
            trim_scale(consumed_qty) AS consumed_qty,
            trim_scale(qty - consumed_qty) AS held_qty
       FROM inventory_batch_processor_holding_source
      WHERE tenant_id = $1
        AND company_id = $2::uuid
        AND source_doc_type = 'B'
        AND source_doc_id = $3::uuid
      ORDER BY batch_id, processor_id
      FOR UPDATE`,
    [command.tenantId, command.companyId, command.sourceDocId],
  );
  const affectedBatches = new Set<string>();
  const isZero = (value: string) => /^0(?:\.0+)?$/.test(value);
  for (const row of rows.rows) {
    const targetQty = desired.get(row.batch_id) ?? '0';
    const cap = await tx.query<{ keep_qty: string; release_qty: string }>(
      `SELECT trim_scale(LEAST($1::amount, $2::amount)) AS keep_qty,
              trim_scale(GREATEST($1::amount - $2::amount, 0::amount)) AS release_qty`,
      [row.held_qty, targetQty],
    );
    const keepQty = String(cap.rows[0]?.keep_qty ?? '0');
    const releaseQty = String(cap.rows[0]?.release_qty ?? '0');
    const oldProcessor = row.processor_id;
    let remainingHeld = row.held_qty;

    if (!isZero(releaseQty)) {
      await decreaseProcessorHoldingExact(tx, {
        tenantId: command.tenantId,
        companyId: command.companyId,
        batchId: row.batch_id,
        processorId: oldProcessor,
        qty: releaseQty,
      });
      const updated = await tx.query<{ qty: string; consumed_qty: string }>(
        `UPDATE inventory_batch_processor_holding_source
            SET qty = qty - $6::amount
          WHERE tenant_id = $1
            AND company_id = $2::uuid
            AND batch_id = $3::uuid
            AND processor_id = $4::uuid
            AND source_doc_type = 'B'
            AND source_doc_id = $5::uuid
          RETURNING trim_scale(qty) AS qty, trim_scale(consumed_qty) AS consumed_qty`,
        [
          command.tenantId,
          command.companyId,
          row.batch_id,
          oldProcessor,
          command.sourceDocId,
          releaseQty,
        ],
      );
      const next = updated.rows[0];
      if (next && isZero(next.qty) && isZero(next.consumed_qty)) {
        await tx.query(
          `DELETE FROM inventory_batch_processor_holding_source
            WHERE tenant_id = $1
              AND company_id = $2::uuid
              AND batch_id = $3::uuid
              AND processor_id = $4::uuid
              AND source_doc_type = 'B'
              AND source_doc_id = $5::uuid`,
          [
            command.tenantId,
            command.companyId,
            row.batch_id,
            oldProcessor,
            command.sourceDocId,
          ],
        );
      }
      remainingHeld = keepQty;
      affectedBatches.add(row.batch_id);
    }

    if (!isZero(remainingHeld) && oldProcessor !== command.processorId) {
      await increaseProcessorHolding(tx, {
        tenantId: command.tenantId,
        companyId: command.companyId,
        batchId: row.batch_id,
        processorId: command.processorId,
        qty: remainingHeld,
      });
      await tx.query(
        `UPDATE inventory_batch_processor_holding_source
            SET processor_id = $6::uuid
          WHERE tenant_id = $1
            AND company_id = $2::uuid
            AND batch_id = $3::uuid
            AND processor_id = $4::uuid
            AND source_doc_type = 'B'
            AND source_doc_id = $5::uuid`,
        [
          command.tenantId,
          command.companyId,
          row.batch_id,
          oldProcessor,
          command.sourceDocId,
          command.processorId,
        ],
      );
      await decreaseProcessorHoldingExact(tx, {
        tenantId: command.tenantId,
        companyId: command.companyId,
        batchId: row.batch_id,
        processorId: oldProcessor,
        qty: remainingHeld,
      });
      affectedBatches.add(row.batch_id);
    }
  }
  for (const batchId of affectedBatches) {
    await syncLegacyProcessorHolder(tx, {
      tenantId: command.tenantId,
      companyId: command.companyId,
      batchId,
    });
  }
}

/** 取消未完成加工单：释放本单全部实际持有，避免遗留到厂残持。 */
export async function releaseOrderProcessorHolding(
  tx: SqlClient,
  command: {
    readonly tenantId: string;
    readonly companyId: string;
    readonly sourceDocId: string;
  },
): Promise<void> {
  assertUuid(command.sourceDocId, 'sourceDocId');
  const rows = await tx.query<{
    batch_id: string;
    processor_id: string;
    qty: string;
    consumed_qty: string;
    held_qty: string;
  }>(
    `SELECT batch_id::text AS batch_id,
            processor_id::text AS processor_id,
            trim_scale(qty) AS qty,
            trim_scale(consumed_qty) AS consumed_qty,
            trim_scale(qty - consumed_qty) AS held_qty
       FROM inventory_batch_processor_holding_source
      WHERE tenant_id = $1
        AND company_id = $2::uuid
        AND source_doc_type = 'B'
        AND source_doc_id = $3::uuid
      ORDER BY batch_id, processor_id
      FOR UPDATE`,
    [command.tenantId, command.companyId, command.sourceDocId],
  );
  const isZero = (value: string) => /^0(?:\.0+)?$/.test(value);
  const affectedBatches = new Set<string>();
  for (const row of rows.rows) {
    if (isZero(row.held_qty)) continue;
    await decreaseProcessorHoldingExact(tx, {
      tenantId: command.tenantId,
      companyId: command.companyId,
      batchId: row.batch_id,
      processorId: row.processor_id,
      qty: row.held_qty,
    });
    if (isZero(row.consumed_qty)) {
      await tx.query(
        `DELETE FROM inventory_batch_processor_holding_source
          WHERE tenant_id = $1
            AND company_id = $2::uuid
            AND batch_id = $3::uuid
            AND processor_id = $4::uuid
            AND source_doc_type = 'B'
            AND source_doc_id = $5::uuid`,
        [
          command.tenantId,
          command.companyId,
          row.batch_id,
          row.processor_id,
          command.sourceDocId,
        ],
      );
    } else {
      await tx.query(
        `UPDATE inventory_batch_processor_holding_source
            SET qty = qty - $6::amount
          WHERE tenant_id = $1
            AND company_id = $2::uuid
            AND batch_id = $3::uuid
            AND processor_id = $4::uuid
            AND source_doc_type = 'B'
            AND source_doc_id = $5::uuid`,
        [
          command.tenantId,
          command.companyId,
          row.batch_id,
          row.processor_id,
          command.sourceDocId,
          row.held_qty,
        ],
      );
    }
    affectedBatches.add(row.batch_id);
  }
  for (const batchId of affectedBatches) {
    await syncLegacyProcessorHolder(tx, {
      tenantId: command.tenantId,
      companyId: command.companyId,
      batchId,
    });
  }
}

/**
 * 同步旧单列 held_by_processor_id：唯一正持有者写入，多持有者或全为 0 清空。
 * 没有持有明细的历史批次：给了 fallback 按 fallback 处理；没给则保持原值，不猜归属。
 */
async function syncLegacyProcessorHolder(
  tx: SqlClient,
  input: {
    readonly tenantId: string;
    readonly companyId: string;
    readonly batchId: string;
    readonly fallback?: string | null;
  },
): Promise<void> {
  const holdings = await tx.query<{
    total: number;
    positive: number;
    processor_id: string | null;
  }>(
    `SELECT count(*)::int AS total,
            count(*) FILTER (WHERE qty > 0::amount)::int AS positive,
            min(processor_id::text) FILTER (WHERE qty > 0::amount) AS processor_id
       FROM inventory_batch_processor_holding
      WHERE tenant_id = $1
        AND company_id = $2::uuid
        AND batch_id = $3::uuid`,
    [input.tenantId, input.companyId, input.batchId],
  );
  const stats = holdings.rows[0];
  let holder: string | null;
  if (stats && stats.total > 0) {
    holder = stats.positive === 1 ? stats.processor_id : null;
  } else if (input.fallback !== undefined) {
    holder = input.fallback;
  } else {
    return;
  }
  await tx.query(
    `UPDATE inventory_batch
        SET held_by_processor_id = $4::uuid
      WHERE id = $1::uuid
        AND tenant_id = $2
        AND company_id = $3::uuid`,
    [input.batchId, input.tenantId, input.companyId, holder],
  );
}

/**
 * 新建在途批次：先按普通入库批次落 inbound_qty + 正流水，再把同一批货
 * 全量计入 in_transit_qty。两步在同一事务，失败整体回滚。
 */
export async function createTransitBatch(
  tx: SqlClient,
  command: CreateTransitBatchCommand,
): Promise<CreateBatchReceipt> {
  await assertHeldProcessor(tx, command.tenantId, command.companyId, command.heldByProcessorId);
  const created = await createBatch(tx, command);
  const updated = await tx.query<{ available_qty: string | number }>(
    `UPDATE inventory_batch
        SET in_transit_qty = $1::amount,
            held_by_processor_id = $2::uuid,
            version = version + 1
      WHERE id = $3::uuid
        AND tenant_id = $4
        AND company_id = $5::uuid
        AND in_transit_qty = 0
        AND pending_execution_qty = 0
      RETURNING trim_scale(available_qty) AS available_qty`,
    [
      command.qty,
      command.heldByProcessorId ?? null,
      created.batchId,
      command.tenantId,
      command.companyId,
    ],
  );
  const row = updated.rows[0];
  if (!row) {
    throw new AppError('VERSION_CONFLICT', '在途批次并发更新失败', {
      batchId: created.batchId,
    });
  }
  if (command.heldByProcessorId) {
    await addProcessorHoldingForSource(tx, {
      tenantId: command.tenantId,
      companyId: command.companyId,
      batchId: created.batchId,
      processorId: command.heldByProcessorId,
      sourceDocType: command.sourceDocType,
      sourceDocId: command.sourceDocId,
      qty: command.qty,
    });
  }
  return { ...created, availableQty: String(row.available_qty) };
}

async function lockTransitBatches(
  tx: SqlClient,
  command: StockTransitLineCommand,
  quantities: ReadonlyMap<string, string>,
): Promise<Map<string, TransitBatchRow>> {
  const entries = [...quantities.keys()].sort((left, right) => left.localeCompare(right));
  const locked = await tx.query<TransitBatchRow>(
    `SELECT id::text AS id,
            batch_no,
            trim_scale(inbound_qty) AS inbound_qty,
            trim_scale(in_transit_qty) AS in_transit_qty,
            trim_scale(outbound_transit_qty) AS outbound_transit_qty,
            trim_scale(pending_execution_qty) AS pending_execution_qty,
            held_by_processor_id::text AS held_by_processor_id
       FROM inventory_batch
      WHERE tenant_id = $1
        AND company_id = $2::uuid
        AND id = ANY($3::uuid[])
      ORDER BY id
      FOR UPDATE`,
    [command.tenantId, command.companyId, entries],
  );
  if (locked.rows.length !== entries.length) {
    throw new AppError('NOT_FOUND', '存在不存在或不属于该公司的库存批次', {
      batchIds: entries,
      companyId: command.companyId,
    });
  }
  return new Map(locked.rows.map((row) => [row.id, row]));
}

function aggregateTransitLines(
  command: StockTransitLineCommand,
): Map<string, string> {
  if (command.lines.length === 0) {
    throw new AppError('VALIDATION_FAILED', '在途操作至少需要一条批次明细', {
      sourceDocType: command.sourceDocType,
      sourceDocId: command.sourceDocId,
    });
  }
  const totals = new Map<string, string>();
  for (const line of command.lines) {
    assertUuid(line.batchId, 'batchId');
    if (!NON_NEGATIVE_DECIMAL_RE.test(line.qty) || /^0(?:\.0+)?$/.test(line.qty)) {
      throw new AppError('VALIDATION_FAILED', '在途数量必须是正 decimal 字符串', {
        batchId: line.batchId,
        qty: line.qty,
      });
    }
    const current = totals.get(line.batchId);
    totals.set(line.batchId, current === undefined ? line.qty : addDecimalText(current, line.qty));
  }
  return totals;
}

function addDecimalText(left: string, right: string): string {
  const scale = 1_000_000n;
  const toMicro = (value: string): bigint => {
    const [whole, fraction = ''] = value.split('.');
    return BigInt(whole ?? '0') * scale + BigInt(fraction.padEnd(6, '0').slice(0, 6));
  };
  const total = toMicro(left) + toMicro(right);
  const whole = total / scale;
  const fraction = (total % scale).toString().padStart(6, '0').replace(/0+$/, '');
  return fraction.length === 0 ? String(whole) : `${whole}.${fraction}`;
}

function subtractDecimalText(left: string, right: string): string {
  const scale = 1_000_000n;
  const toMicro = (value: string): bigint => {
    const [whole, fraction = ''] = value.split('.');
    return BigInt(whole ?? '0') * scale + BigInt(fraction.padEnd(6, '0').slice(0, 6));
  };
  const diff = toMicro(left) - toMicro(right);
  const sign = diff < 0n ? '-' : '';
  const abs = diff < 0n ? -diff : diff;
  const whole = abs / scale;
  const fraction = (abs % scale).toString().padStart(6, '0').replace(/0+$/, '');
  return fraction.length === 0 ? `${sign}${whole}` : `${sign}${whole}.${fraction}`;
}

/** 到货确认：在途量清零，可用量按生成列自然上升；占用关系保留。 */
export async function receiveTransit(
  tx: SqlClient,
  command: StockTransitLineCommand,
): Promise<void> {
  const quantities = aggregateTransitLines(command);
  const rows = await lockTransitBatches(tx, command, quantities);
  for (const [batchId, qty] of quantities) {
    const current = rows.get(batchId)!;
    const enough = await tx.query<{ enough: boolean }>(
      `SELECT $1::amount <= $2::amount AS enough`,
      [qty, current.in_transit_qty],
    );
    if (!enough.rows[0]?.enough) {
      throw new AppError('VERSION_CONFLICT', '库存批次在途量不足，无法确认到货', {
        reason: 'insufficient_in_transit_qty',
        batchId,
        batchNo: current.batch_no,
        requestedQty: qty,
        inTransitQty: String(current.in_transit_qty),
      });
    }
    await tx.query(
      `UPDATE inventory_batch
          SET in_transit_qty = in_transit_qty - $1::amount,
              outbound_transit_qty = LEAST(outbound_transit_qty, in_transit_qty - $1::amount),
              version = version + 1
        WHERE id = $2::uuid
          AND tenant_id = $3
          AND company_id = $4::uuid
          AND in_transit_qty >= $1::amount`,
      [qty, batchId, command.tenantId, command.companyId],
    );
  }
}

/** B 材料发货：待执行占用原地转成在途，不改变总可占范围。 */
export async function movePendingToTransit(
  tx: SqlClient,
  command: StockTransitLineCommand,
): Promise<void> {
  await assertHeldProcessor(
    tx,
    command.tenantId,
    command.companyId,
    command.heldByProcessorId,
  );
  const quantities = aggregateTransitLines(command);
  const rows = await lockTransitBatches(tx, command, quantities);
  // 同一张 B 单同一批次只要还有实际到厂持有，再次发料就是重复发同一份料：
  // 在写任何数量/持有/流水前整体拒绝，不累加、不产生半截副作用。
  if (command.heldByProcessorId && command.sourceDocType === 'B') {
    for (const batchId of quantities.keys()) {
      const existing = await tx.query<{
        processor_id: string;
        held_qty: string;
      }>(
        `SELECT processor_id::text AS processor_id,
                trim_scale(qty - consumed_qty) AS held_qty
           FROM inventory_batch_processor_holding_source
          WHERE tenant_id = $1
            AND company_id = $2::uuid
            AND batch_id = $3::uuid
            AND source_doc_type = 'B'
            AND source_doc_id = $4::uuid
            AND qty > consumed_qty
          ORDER BY processor_id
          FOR UPDATE`,
        [command.tenantId, command.companyId, batchId, command.sourceDocId],
      );
      if (existing.rows.length > 0) {
        throw new AppError(
          'STATE_CONFLICT',
          '该加工单的材料已到厂，不能重复发料',
          {
            reason: 'MATERIALS_ALREADY_AT_PROCESSOR',
            batchId,
            processorId: command.heldByProcessorId,
            sourceDocId: command.sourceDocId,
            holdingQty: existing.rows[0]?.held_qty,
            heldProcessors: existing.rows.map((row) => row.processor_id),
          },
        );
      }
      const current = rows.get(batchId)!;
      const held = await tx.query<{ held_qty: string }>(
        `SELECT trim_scale(COALESCE(SUM(qty), 0)) AS held_qty
           FROM inventory_batch_processor_holding
          WHERE tenant_id = $1
            AND company_id = $2::uuid
            AND batch_id = $3::uuid`,
        [command.tenantId, command.companyId, batchId],
      );
      const capacity = await tx.query<{ holding_qty: string; allowed: boolean }>(
        `SELECT $1::amount + $2::amount <= $3::amount AS allowed,
                trim_scale($1::amount) AS holding_qty`,
        [
          String(held.rows[0]?.held_qty ?? '0'),
          quantities.get(batchId)!,
          String(current.inbound_qty),
        ],
      );
      if (!capacity.rows[0]?.allowed) {
        throw new AppError(
          'STATE_CONFLICT',
          '该批次可发数量已被加工厂持有，不能重复记为新发料',
          {
            reason: 'MATERIALS_ALREADY_AT_PROCESSOR',
            batchId,
            processorId: command.heldByProcessorId,
            sourceDocId: command.sourceDocId,
            holdingQty: String(capacity.rows[0]?.holding_qty ?? '0'),
            inboundQty: String(current.inbound_qty),
            requestedQty: quantities.get(batchId)!,
          },
        );
      }
    }
  }
  for (const [batchId, qty] of quantities) {
    const current = rows.get(batchId)!;
    const enough = await tx.query<{ enough: boolean }>(
      `SELECT $1::amount <= $2::amount AS enough`,
      [qty, current.pending_execution_qty],
    );
    if (!enough.rows[0]?.enough) {
      throw new AppError('VERSION_CONFLICT', '库存批次待执行占用不足，无法转为在途', {
        reason: 'insufficient_pending_reservation',
        batchId,
        batchNo: current.batch_no,
        requestedQty: qty,
        pendingExecutionQty: String(current.pending_execution_qty),
      });
    }
    await tx.query(
      `UPDATE inventory_batch
          SET pending_execution_qty = pending_execution_qty - $1::amount,
              in_transit_qty = in_transit_qty + $1::amount,
              outbound_transit_qty = outbound_transit_qty + $1::amount,
              version = version + 1
        WHERE id = $2::uuid
          AND tenant_id = $3
          AND company_id = $4::uuid
          AND pending_execution_qty >= $1::amount`,
      [qty, batchId, command.tenantId, command.companyId],
    );
    if (command.heldByProcessorId) {
      await addProcessorHoldingForSource(tx, {
        tenantId: command.tenantId,
        companyId: command.companyId,
        batchId,
        processorId: command.heldByProcessorId,
        sourceDocType: command.sourceDocType,
        sourceDocId: command.sourceDocId,
        qty,
      });
    } else {
      await syncLegacyProcessorHolder(tx, {
        tenantId: command.tenantId,
        companyId: command.companyId,
        batchId,
        fallback: null,
      });
    }
  }
}

/** B 材料到货 / 撤销：在途转回待执行占用，后续 complete 仍沿用 D92 口径。 */
export async function moveTransitToPending(
  tx: SqlClient,
  command: StockTransitLineCommand,
): Promise<void> {
  await assertHeldProcessor(
    tx,
    command.tenantId,
    command.companyId,
    command.heldByProcessorId,
  );
  const quantities = aggregateTransitLines(command);
  const rows = await lockTransitBatches(tx, command, quantities);
  for (const [batchId, qty] of quantities) {
    const current = rows.get(batchId)!;
    const enough = await tx.query<{ enough: boolean; outbound_enough: boolean }>(
      `SELECT $1::amount <= $2::amount AS enough,
              $1::amount <= $3::amount AS outbound_enough`,
      [qty, current.in_transit_qty, current.outbound_transit_qty],
    );
    if (!enough.rows[0]?.enough) {
      throw new AppError('VERSION_CONFLICT', '库存批次在途量不足，无法转回待执行占用', {
        reason: 'insufficient_in_transit_qty',
        batchId,
        batchNo: current.batch_no,
        requestedQty: qty,
        inTransitQty: String(current.in_transit_qty),
      });
    }
    if (!enough.rows[0]?.outbound_enough) {
      throw new AppError('VERSION_CONFLICT', '库存批次可回退的发出占用量不足', {
        reason: 'insufficient_outbound_transit_qty',
        batchId,
        batchNo: current.batch_no,
        requestedQty: qty,
        inTransitQty: String(current.in_transit_qty),
        outboundTransitQty: String(current.outbound_transit_qty),
      });
    }
    await tx.query(
      `UPDATE inventory_batch
          SET in_transit_qty = in_transit_qty - $1::amount,
              outbound_transit_qty = outbound_transit_qty - $1::amount,
              pending_execution_qty = pending_execution_qty + $1::amount,
              version = version + 1
        WHERE id = $2::uuid
          AND tenant_id = $3
          AND company_id = $4::uuid
          AND in_transit_qty >= $1::amount
          AND outbound_transit_qty >= $1::amount`,
      [qty, batchId, command.tenantId, command.companyId],
    );
    if (command.releaseProcessorHolding && command.heldByProcessorId) {
      await releaseProcessorHoldingForSource(tx, {
        tenantId: command.tenantId,
        companyId: command.companyId,
        batchId,
        processorId: command.heldByProcessorId,
        sourceDocType: command.sourceDocType,
        sourceDocId: command.sourceDocId,
        qty,
      });
    }
    await syncLegacyProcessorHolder(tx, {
      tenantId: command.tenantId,
      companyId: command.companyId,
      batchId,
      fallback: command.releaseProcessorHolding
        ? null
        : (command.heldByProcessorId ?? null),
    });
  }
}

/** 撤销指定在途批次（B finished 发货撤销使用）。 */
export async function revokeTransitBatch(
  tx: SqlClient,
  command: StockTransitLineCommand,
): Promise<void> {
  const quantities = aggregateTransitLines(command);
  const rows = await lockTransitBatches(tx, command, quantities);
  for (const [batchId, qty] of quantities) {
    const current = rows.get(batchId)!;
    if (
      current.pending_execution_qty !== 0 &&
      current.pending_execution_qty !== '0'
    ) {
      throw new AppError('STATE_CONFLICT', '在途货已有下游占用，不能撤销发货', {
        reason: 'HAS_PENDING_OCCUPANCY',
        batchId,
        batchNo: current.batch_no,
        pendingExecutionQty: String(current.pending_execution_qty),
      });
    }
    const guard = await tx.query<{ enough: boolean; transit_enough: boolean }>(
      `SELECT $1::amount <= $2::amount AS enough,
              $1::amount <= $3::amount AS transit_enough`,
      [qty, current.inbound_qty, current.in_transit_qty],
    );
    if (!guard.rows[0]?.enough || !guard.rows[0]?.transit_enough) {
      throw new AppError('VERSION_CONFLICT', '撤销发货时批次数量不足', {
        batchId,
        requestedQty: qty,
        inboundQty: String(current.inbound_qty),
        inTransitQty: String(current.in_transit_qty),
      });
    }
    await tx.query(
      `UPDATE inventory_batch
          SET inbound_qty = inbound_qty - $1::amount,
              in_transit_qty = in_transit_qty - $1::amount,
              outbound_transit_qty = LEAST(outbound_transit_qty, in_transit_qty - $1::amount),
              held_by_processor_id = NULL,
              version = version + 1
        WHERE id = $2::uuid
          AND tenant_id = $3
          AND company_id = $4::uuid
          AND in_transit_qty >= $1::amount`,
      [qty, batchId, command.tenantId, command.companyId],
    );
    await tx.query(
      `DELETE FROM inventory_batch_processor_holding
        WHERE tenant_id = $1
          AND company_id = $2::uuid
          AND batch_id = $3::uuid`,
      [command.tenantId, command.companyId, batchId],
    );
    await tx.query(
      `INSERT INTO inventory_flow
         (id, tenant_id, company_id, batch_id, delta,
          source_doc_type, source_doc_id, handled_by)
       VALUES ($1::uuid, $2, $3::uuid, $4::uuid, $5::amount, $6, $7::uuid, $8::uuid)`,
      [
        uuidv7(),
        command.tenantId,
        command.companyId,
        batchId,
        `-${qty}`,
        command.sourceDocType,
        command.sourceDocId,
        command.handledBy,
      ],
    );
  }
}

async function transitBatchesBySource(
  tx: SqlClient,
  command: StockTransitSourceCommand,
): Promise<TransitBatchRow[]> {
  if (command.sourceDocType !== 'A') {
    throw new AppError('VALIDATION_FAILED', '仅采购单支持按来源整批处理在途批次');
  }
  const result = await tx.query<TransitBatchRow>(
    `SELECT b.id::text AS id,
            b.batch_no,
            trim_scale(b.inbound_qty) AS inbound_qty,
            trim_scale(b.in_transit_qty) AS in_transit_qty,
            trim_scale(b.outbound_transit_qty) AS outbound_transit_qty,
            trim_scale(b.pending_execution_qty) AS pending_execution_qty,
            b.held_by_processor_id::text AS held_by_processor_id
       FROM inventory_batch b
      WHERE b.tenant_id = $1
        AND b.company_id = $2::uuid
        AND EXISTS (
          SELECT 1
            FROM inventory_flow f
           WHERE f.tenant_id = b.tenant_id
             AND f.company_id = b.company_id
             AND f.batch_id = b.id
             AND f.source_doc_type = $3
             AND f.source_doc_id = $4::uuid
        )
      ORDER BY b.id
      FOR UPDATE`,
    [command.tenantId, command.companyId, command.sourceDocType, command.sourceDocId],
  );
  if (result.rows.length === 0) {
    throw new AppError('STATE_CONFLICT', '采购单没有可处理的在途批次', {
      reason: 'NO_TRANSIT_BATCHES',
      sourceDocId: command.sourceDocId,
    });
  }
  return result.rows;
}

/** A 单到货：来源单据创建的全部批次从在途转可用。 */
export async function receiveTransitBySource(
  tx: SqlClient,
  command: StockTransitSourceCommand,
): Promise<void> {
  const batches = await transitBatchesBySource(tx, command);
  await receiveTransit(tx, {
    ...command,
    lines: batches
      .filter((batch) => batch.in_transit_qty !== 0 && batch.in_transit_qty !== '0')
      .map((batch) => ({ batchId: batch.id, qty: String(batch.in_transit_qty) })),
  });
}

/** A 单撤销发货：尚有占用时拒绝；否则冲回 inbound/in_transit 并追加负数流水。 */
export async function revokeTransitBySource(
  tx: SqlClient,
  command: StockTransitSourceCommand,
): Promise<void> {
  const batches = await transitBatchesBySource(tx, command);
  for (const batch of batches) {
    if (batch.pending_execution_qty !== 0 && batch.pending_execution_qty !== '0') {
      throw new AppError('STATE_CONFLICT', '在途货已有下游占用，不能撤销发货', {
        reason: 'HAS_PENDING_OCCUPANCY',
        batchId: batch.id,
        batchNo: batch.batch_no,
        pendingExecutionQty: String(batch.pending_execution_qty),
      });
    }
    const qty = String(batch.in_transit_qty);
    if (qty === '0') continue;
    const guard = await tx.query<{ enough: boolean }>(
      `SELECT $1::amount <= $2::amount AS enough`,
      [qty, batch.inbound_qty],
    );
    if (!guard.rows[0]?.enough) {
      throw new AppError('VERSION_CONFLICT', '撤销发货时批次入库量不足', {
        batchId: batch.id,
        requestedQty: qty,
        inboundQty: String(batch.inbound_qty),
      });
    }
    await tx.query(
      `UPDATE inventory_batch
          SET inbound_qty = inbound_qty - $1::amount,
              in_transit_qty = in_transit_qty - $1::amount,
              outbound_transit_qty = LEAST(outbound_transit_qty, in_transit_qty - $1::amount),
              held_by_processor_id = NULL,
              version = version + 1
        WHERE id = $2::uuid
          AND tenant_id = $3
          AND company_id = $4::uuid
          AND in_transit_qty >= $1::amount`,
      [qty, batch.id, command.tenantId, command.companyId],
    );
    await tx.query(
      `DELETE FROM inventory_batch_processor_holding
        WHERE tenant_id = $1
          AND company_id = $2::uuid
          AND batch_id = $3::uuid`,
      [command.tenantId, command.companyId, batch.id],
    );
    await tx.query(
      `INSERT INTO inventory_flow
         (id, tenant_id, company_id, batch_id, delta,
          source_doc_type, source_doc_id, handled_by)
       VALUES ($1::uuid, $2, $3::uuid, $4::uuid, $5::amount, $6, $7::uuid, $8::uuid)`,
      [
        uuidv7(),
        command.tenantId,
        command.companyId,
        batch.id,
        `-${qty}`,
        command.sourceDocType,
        command.sourceDocId,
        command.handledBy,
      ],
    );
  }
}

/**
 * 调整批次数量并追加一条库存流水（同事务）。
 *
 * 先 `FOR UPDATE` 锁定批次，再按「入库量 / 可用量调整后均非负」校验；
 * 任何一条不满足都抛 409（VERSION_CONFLICT）并在 details 说明原因，事务整体回滚。
 * 可用量不足的文案按调用方传入的 sourceDocType 区分销售 / 加工 / 盘点（#269）。
 */
export async function applyStockAdjustment(
  tx: SqlClient,
  input: StockAdjustmentInput,
): Promise<StockAdjustmentResult> {
  const locked = await tx.query<LockedBatchRow>(
    `SELECT trim_scale(inbound_qty) AS inbound_qty,
            trim_scale(available_qty) AS available_qty,
            batch_no,
            custodian_id
       FROM inventory_batch
      WHERE id = $1::uuid
        AND tenant_id = $2
        AND company_id = $3::uuid
      FOR UPDATE`,
    [input.batchId, input.tenantId, input.companyId],
  );
  const current = locked.rows[0];
  if (!current) {
    throw new AppError('NOT_FOUND', '库存批次不存在', {
      batchId: input.batchId,
    });
  }
  if (current.custodian_id === null) {
    throw new AppError('INTERNAL_ERROR', '库存批次缺少保管人', {
      batchId: input.batchId,
      field: 'custodianId',
    });
  }
  if (input.expectedAvailableQty !== undefined) {
    const compared = await tx.query<{ matches: boolean }>(
      `SELECT $1::amount = $2::amount AS matches`,
      [String(current.available_qty), input.expectedAvailableQty],
    );
    if (!compared.rows[0]?.matches) {
      throw new AppError(
        'VERSION_CONFLICT',
        `盘点账面可用量已变化（账面 ${input.expectedAvailableQty}，当前 ${String(current.available_qty)}），请刷新后重新盘点（批次 ${current.batch_no}）`,
        {
          reason: 'STOCKTAKE_BOOK_QTY_CHANGED',
          batchId: input.batchId,
          batchNo: current.batch_no,
          bookQty: input.expectedAvailableQty,
          currentAvailableQty: String(current.available_qty),
        },
      );
    }
  }

  const guard = await tx.query<GuardRow>(
    `SELECT ($3::amount <> 0) AS nonzero,
            (($1::amount + $3::amount) >= 0) AS inbound_ok,
            (($2::amount + $3::amount) >= 0) AS available_ok`,
    [current.inbound_qty, current.available_qty, input.delta],
  );
  const checks = guard.rows[0];
  if (!checks || !checks.nonzero) {
    throw new AppError('VALIDATION_FAILED', '库存调整量不能为 0', {
      batchId: input.batchId,
      delta: input.delta,
    });
  }
  if (!checks.inbound_ok) {
    throw new AppError('VERSION_CONFLICT', '库存调整后入库量将为负，拒绝审批', {
      reason: 'negative_inbound_qty',
      batchId: input.batchId,
      inboundQty: String(current.inbound_qty),
      delta: input.delta,
    });
  }
  if (!checks.available_ok) {
    throw new AppError(
      'VERSION_CONFLICT',
      insufficientAvailableMessage(input.sourceDocType, current.batch_no),
      {
        reason: 'insufficient_available_qty',
        batchId: input.batchId,
        batchNo: current.batch_no,
        availableQty: String(current.available_qty),
        delta: input.delta,
      },
    );
  }

  const updated = await tx.query<BatchRow>(
    `UPDATE inventory_batch
        SET inbound_qty = inbound_qty + $4::amount,
            version = version + 1
      WHERE id = $1::uuid
        AND tenant_id = $2
        AND company_id = $3::uuid
      RETURNING trim_scale(inbound_qty) AS inbound_qty,
                trim_scale(available_qty) AS available_qty,
                custodian_id`,
    [input.batchId, input.tenantId, input.companyId, input.delta],
  );
  const next = updated.rows[0];
  if (!next) {
    throw new AppError('INTERNAL_ERROR', '库存批次调整后读取失败', {
      batchId: input.batchId,
    });
  }
  if (next.custodian_id === null) {
    throw new AppError('INTERNAL_ERROR', '库存批次调整后缺少保管人', {
      batchId: input.batchId,
      field: 'custodianId',
    });
  }

  if (input.processorId !== undefined) {
    assertUuid(input.processorId, 'processorId');
    if (input.sourceDocType !== 'A' && input.sourceDocType !== 'B') {
      throw new AppError('INTERNAL_ERROR', '加工厂持有调整必须带 A/B 来源单据', {
        sourceDocType: input.sourceDocType,
      });
    }
    const deltaInfo = await tx.query<{ negative: boolean; abs_qty: string }>(
      `SELECT ($1::amount < 0) AS negative,
              trim_scale(ABS($1::amount)) AS abs_qty`,
      [input.delta],
    );
    const info = deltaInfo.rows[0];
    const key: ProcessorHoldingSourceRef = {
      tenantId: input.tenantId,
      companyId: input.companyId,
      batchId: input.batchId,
      processorId: input.processorId,
      sourceDocType: input.sourceDocType,
      sourceDocId: input.sourceDocId,
    };
    if (info?.negative) {
      await consumeProcessorHoldingForSource(
        tx,
        key,
        info.abs_qty,
        String(current.available_qty),
      );
    } else {
      await restoreConsumedHoldingForSource(tx, key);
    }
  }

  // 流水只追加（D47）；delta 与盘点单 diffQty 一致，来源指向盘点单。
  await tx.query(
    `INSERT INTO inventory_flow
       (id, tenant_id, company_id, batch_id, delta,
        source_doc_type, source_doc_id, handled_by)
     VALUES ($1::uuid, $2, $3::uuid, $4::uuid, $5::amount, $6, $7::uuid, $8::uuid)`,
    [
      uuidv7(),
      input.tenantId,
      input.companyId,
      input.batchId,
      input.delta,
      input.sourceDocType,
      input.sourceDocId,
      input.handledBy,
    ],
  );

  return {
    inboundQty: String(next.inbound_qty),
    availableQty: String(next.available_qty),
    custodianId: next.custodian_id,
  };
}
