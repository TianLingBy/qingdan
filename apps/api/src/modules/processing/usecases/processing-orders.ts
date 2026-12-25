import {
  AppError,
  ProcessingOrderCompleteBodySchema,
  ProcessingOrderCreateInputSchema,
  ProcessingOrderListQuerySchema,
  ProcessingOrderShipInputSchema,
  ProcessingOrderUpdateInputSchema,
  allowsScope,
  assertCancelable,
  canCancel,
  clampLimit,
  decodeCursor,
  etagOf,
  type CursorPayload,
  type ProcessingOrder,
  type ProcessingOrderCreateInput,
  type ProcessingOrderDetail,
  type ProcessingOrderStatus,
  type ProcessingOrderUpdateInput,
  type ProcessingOrderShipInput,
  type ProcessingOrderCompleteResult,
  type ProcessingMaterialInput,
} from '@qingdan/contracts';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { v7 as uuidv7 } from 'uuid';
import { withAudit, type AuditEvent } from '../../../platform/audit/writer.js';
import type { Principal } from '../../../platform/auth/principal.js';
import { withTenant } from '../../../platform/auth/tenant-context.js';
import type { Database, SqlClient } from '../../../platform/db/client.js';
import { requestIdFor } from '../../../platform/http/request-id.js';
import { takeDocumentNo } from '../../../platform/numbering/service.js';
import {
  stockBatchInspectionPort,
  stockFlowPort,
  type StockReservationLine,
  type StockReservationReceiptLine,
} from '../../../platform/services/registry.js';
import * as repo from '../repo.js';
import {
  assertIdOrDraft,
  resolveMasterdataDraft,
} from '../../masterdata/usecases/autocreate.js';

/**
 * 加工单 B 用例（D15 / D16 / D21 / D39 / D47 / D51 / D52 / D54）。
 *
 * - 权限：`processing.read|create|update|delete`（scope = domain.action，D44）；
 * - 公司隔离（D15）：读改删由 repo 带可见公司集合，跨公司等同不存在；
 * - 单号（D16）：创建时在业务事务内取号，格式 `B-<公司码4>-<日期8>-<流水4>`；
 * - 数量 / 金额（D54）：一律 decimal 字符串；可售量由 SQL 计算；
 * - 审计（D51）：create / update / cancel 与业务同事务写；普通读不写；
 * - AI（D52①）：开单 / 修改 / 取消 / 完成一律拒绝 AI 直接执行；
 * - 取消（D21）：复用 `assertCancelable`，完成后不可取消，有下游先取消下游。
 */

const OBJECT_TYPE = 'processing_order';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type MutableAuditEvent = { -readonly [K in keyof AuditEvent]: AuditEvent[K] };

export interface ProcessingOrderContext {
  readonly database: Database | null;
  readonly request: FastifyRequest;
}

export interface ProcessingOrderWriteContext extends ProcessingOrderContext {
  readonly reply: FastifyReply;
}

interface ParsedListQuery {
  readonly companyId?: string;
  readonly processorId?: string;
  readonly processorContactId?: string;
  readonly status?: ProcessingOrderStatus;
  readonly keyword?: string;
  readonly cursor?: CursorPayload;
  readonly limit: number;
  /** 只看这个人经手的单（D106）。`undefined` = 不筛。 */
  readonly handlerId?: string;
}

function headerValue(request: FastifyRequest, name: string): string | undefined {
  const raw = request.headers[name.toLowerCase()];
  const value = Array.isArray(raw) ? raw[0] : raw;
  return typeof value === 'string' ? value : undefined;
}

function requirePrincipal(request: FastifyRequest): Principal {
  const principal = request.principal;
  if (!principal) throw new AppError('UNAUTHENTICATED');
  return principal;
}

function requireDatabase(
  ctx: ProcessingOrderContext,
  operationId: string,
): Database {
  const database = ctx.database;
  if (!database) {
    throw new AppError('NOT_IMPLEMENTED', `数据库未配置，${operationId} 不可用`, {
      operationId,
    });
  }
  return database;
}

function requireScope(
  principal: Principal,
  action: 'read' | 'create' | 'update' | 'delete' | 'approve' | 'ship',
): void {
  if (!allowsScope(principal.scope, 'processing', action)) {
    throw new AppError('FORBIDDEN', `缺少 processing.${action} 权限`);
  }
}

/**
 * D106：动作判权 = 有权限点 **或** 自己就是这张单的经手人。
 *
 * 「或负责人」这一半不需要额外配置：能开单说明预设里给了 create，那自己开的单
 * 就该能改、能发、能确认 —— 否则会出现「开得了单却推进不了」的死态（D106 之前
 * 加工单的发货、到货全靠老板，就是这个死态）。
 * 权限点那一半留给管理者：要把别人的单推到终态，走显式授权。
 */
function requireScopeOrHandler(
  principal: Principal,
  action: 'read' | 'create' | 'update' | 'delete' | 'approve' | 'ship',
  handlerId: string,
): void {
  if (allowsScope(principal.scope, 'processing', action)) return;
  if (handlerId === principal.actorId) return;
  throw new AppError('FORBIDDEN', `缺少 processing.${action} 权限，且这张单不是你的`);
}

/**
 * D106：列表的 `scope` 解析成 handlerId。
 *
 * 默认值按权限走而不是按参数 —— 前端漏传的后果应该是「少看几张」而不是「全员互看」。
 * 显式传 `all` 但没有 `processing.read_all` 直接 403。
 */
function resolveScopeHandlerId(
  principal: Principal,
  requested: 'mine' | 'all' | undefined,
): string | undefined {
  const canReadAll = allowsScope(principal.scope, 'processing', 'read_all');
  const scope = requested ?? (canReadAll ? 'all' : 'mine');
  if (scope === 'all' && !canReadAll) {
    throw new AppError('FORBIDDEN', '缺少 processing.read_all 权限，不能看全部单据');
  }
  return scope === 'mine' ? principal.actorId : undefined;
}

function parseCompleteInput(body: unknown) {
  const parsed = ProcessingOrderCompleteBodySchema.safeParse(body);
  if (!parsed.success) throw new AppError('VALIDATION_FAILED', '请求体不合法', { issues: issuesOf(parsed.error) });
  return parsed.data;
}

function parseShipInput(body: unknown): ProcessingOrderShipInput {
  const parsed = ProcessingOrderShipInputSchema.safeParse(body);
  if (!parsed.success) {
    throw new AppError('VALIDATION_FAILED', '请求体不合法', {
      issues: issuesOf(parsed.error),
    });
  }
  return parsed.data;
}

const SCALE = 1_000_000n;
function micros(value: string): bigint {
  const negative = value.startsWith('-');
  const body = negative ? value.slice(1) : value;
  const [whole, fraction = ''] = body.split('.');
  const scaled = BigInt(whole ?? '0') * SCALE + BigInt(fraction.padEnd(6, '0'));
  return negative ? -scaled : scaled;
}
function decimal(value: bigint): string {
  const negative = value < 0n;
  const abs = negative ? -value : value;
  const whole = abs / SCALE;
  const fraction = (abs % SCALE).toString().padStart(6, '0').replace(/0+$/, '');
  const text = fraction ? `${whole}.${fraction}` : `${whole}`;
  return negative ? `-${text}` : text;
}

/** 四舍五入（远离 0）到 6 位小数微单位：numerator / denominator 的结果就是微单位。 */
function roundDiv(numerator: bigint, denominator: bigint): bigint {
  const negative = (numerator < 0n) !== (denominator < 0n);
  const absNumerator = numerator < 0n ? -numerator : numerator;
  const absDenominator = denominator < 0n ? -denominator : denominator;
  const quotient = (2n * absNumerator + absDenominator) / (2n * absDenominator);
  return negative ? -quotient : quotient;
}

/** 合并后的材料行合计必须严格等于投入量；历史脏数据在完成/成品发运前也过同一道闸。 */
function assertMaterialTotalMatches(order: {
  readonly inputQty: string;
  readonly materialBatchIds: readonly ProcessingMaterialInput[];
}): void {
  const materialTotal = order.materialBatchIds.reduce(
    (sum, material) => sum + micros(material.qty),
    0n,
  );
  if (materialTotal !== micros(order.inputQty)) {
    throw new AppError('VALIDATION_FAILED', '加工单材料数量合计必须等于投入数量，请重新核对或换单', {
      reason: 'MATERIAL_QTY_MISMATCH',
      inputQty: order.inputQty,
      materialTotal: decimal(materialTotal),
    });
  }
}

function maskProcessingOrderAmounts<T extends ProcessingOrder>(
  order: T,
  canViewPrice: boolean,
): T {
  if (canViewPrice) return order;
  return {
    ...order,
    fees: order.fees.map((fee) => ({
      ...fee,
      unitPrice: null as unknown as string,
      amount: null as unknown as string,
    })),
  };
}

function maskProcessingOrderDetailAmounts(
  detail: ProcessingOrderDetail,
  canViewPrice: boolean,
): ProcessingOrderDetail {
  if (canViewPrice) return detail;
  return {
    ...maskProcessingOrderAmounts(detail, false),
    lossRecord:
      detail.lossRecord === null
        ? null
        : {
            ...detail.lossRecord,
            amount: null as unknown as string,
          },
  };
}

function maskProcessingCompleteResult(
  result: ProcessingOrderCompleteResult,
  canViewPrice: boolean,
): ProcessingOrderCompleteResult {
  if (canViewPrice || result.outputBatch === null) return result;
  return {
    ...result,
    outputBatch: {
      ...result.outputBatch,
      lockedUnitCost: null as unknown as string,
    },
  };
}

function requireReadAllOrHandler(
  principal: Principal,
  handlerId: string | null,
): void {
  if (allowsScope(principal.scope, 'processing', 'read_all')) return;
  if (handlerId === principal.actorId) return;
  throw new AppError('FORBIDDEN', '缺少 processing.read_all 权限，且这张单不是你的');
}

function processingReservationLines(
  materials: readonly ProcessingMaterialInput[],
): StockReservationLine[] {
  return materials.map((material) => ({
    batchId: material.batchId,
    qty: material.qty,
  }));
}

function assertCompanyVisible(principal: Principal, companyId: string): void {
  if (!principal.companyIds.includes(companyId)) {
    throw new AppError('FORBIDDEN', '调用者对该加工单所属公司无权限', { companyId });
  }
}

/** 契约里开单 / 修改 / 取消 / 完成均为 `ai.policy = forbid`。 */
function assertHumanCredential(principal: Principal, action: string): void {
  if (principal.actorType === 'ai') {
    throw new AppError('AI_ACTION_FORBIDDEN', `AI 不得直接${action}，需人类审批`);
  }
}

const REVOKE_REASON_MAX_LENGTH = 200;

/**
 * D94 ⑤ 规定撤销发货必须说明原因，不能只靠前端拦。
 *
 * `ai.reasonRequired` 的平台闸门只约束 AI 凭证；人工用 curl 仍可能绕过页面。
 * 撤销会把在途货退回进行中，并反向恢复库存/产出批次，所以原因必须与业务
 * 在同一事务前校验并写入审计。前端同样限制 1–200 字，这里保持一致。
 */
function requireRevokeReason(reason: string | null): string {
  const normalized = reason?.trim() ?? '';
  if (normalized === '') {
    throw new AppError(
      'VALIDATION_FAILED',
      '撤销加工发货必须提供 X-Reason',
      { header: 'X-Reason' },
    );
  }
  if (normalized.length > REVOKE_REASON_MAX_LENGTH) {
    throw new AppError(
      'VALIDATION_FAILED',
      `撤销加工发货原因不能超过 ${REVOKE_REASON_MAX_LENGTH} 字`,
      {
        header: 'X-Reason',
        maxLength: REVOKE_REASON_MAX_LENGTH,
        actualLength: normalized.length,
      },
    );
  }
  return normalized;
}

function issuesOf(
  error: { issues: readonly { path: PropertyKey[]; message: string }[] },
): unknown[] {
  return error.issues.map((issue) => ({
    path: issue.path.map(String).join('.'),
    message: issue.message,
  }));
}

function parseListQuery(
  request: FastifyRequest,
  principal: Principal,
): ParsedListQuery {
  const parsed = ProcessingOrderListQuerySchema.safeParse(request.query);
  if (!parsed.success) {
    throw new AppError('VALIDATION_FAILED', '查询参数不合法', {
      issues: issuesOf(parsed.error),
    });
  }
  let cursor: CursorPayload | undefined;
  if (parsed.data.cursor !== undefined) {
    cursor = decodeCursor(parsed.data.cursor);
    if (!UUID_RE.test(cursor.id)) {
      throw new AppError('VALIDATION_FAILED', 'cursor 内容不合法', { field: 'cursor' });
    }
  }
  return {
    companyId: parsed.data.companyId,
    processorId: parsed.data.processorId,
    processorContactId: parsed.data.processorContactId,
    status: parsed.data.status,
    keyword: parsed.data.keyword,
    cursor,
    limit: clampLimit(parsed.data.limit),
    handlerId: resolveScopeHandlerId(principal, parsed.data.scope),
  };
}

function parseOrderId(request: FastifyRequest): string {
  const params = request.params as { id?: unknown };
  const id = typeof params.id === 'string' ? params.id : '';
  if (!UUID_RE.test(id)) {
    throw new AppError('VALIDATION_FAILED', 'id 必须是合法 uuid', { field: 'id' });
  }
  return id;
}

function parseCreateInput(body: unknown): ProcessingOrderCreateInput {
  const parsed = ProcessingOrderCreateInputSchema.safeParse(body);
  if (!parsed.success) {
    throw new AppError('VALIDATION_FAILED', '请求体不合法', {
      issues: issuesOf(parsed.error),
    });
  }
  return parsed.data;
}

function parseUpdateInput(body: unknown): ProcessingOrderUpdateInput {
  const parsed = ProcessingOrderUpdateInputSchema.safeParse(body);
  if (!parsed.success) {
    throw new AppError('VALIDATION_FAILED', '请求体不合法', {
      issues: issuesOf(parsed.error),
    });
  }
  return parsed.data;
}

/**
 * 创建契约要求 B 单至少一行费用（§3.2 / D39）。
 * Update schema 为避免改动主线契约仍允许空数组；用例必须在触及明细前拒绝清空，
 * 否则一次 PATCH 就能把已有加工费 / 运杂费全部删掉。
 */
function assertFeesNotCleared(input: ProcessingOrderUpdateInput): void {
  if (input.fees !== undefined && input.fees.length === 0) {
    throw new AppError('VALIDATION_FAILED', 'B 单至少保留 1 行费用明细', {
      field: 'fees',
    });
  }
}

/** 强 ETag `"<version>"`；缺失 → 428，格式非法 → 409（与 purchase 一致）。 */
function parseIfMatchVersion(request: FastifyRequest): number {
  const raw = headerValue(request, 'if-match');
  if (raw === undefined || raw.trim() === '') {
    throw new AppError(
      'PRECONDITION_REQUIRED',
      '该操作必须携带 If-Match（强 ETag "<version>"）',
    );
  }
  const match = /^"([0-9]+)"$/.exec(raw.trim());
  if (!match) {
    throw new AppError(
      'VERSION_CONFLICT',
      'If-Match 格式不合法，应为强 ETag "<version>"',
      { ifMatch: raw },
    );
  }
  return Number(match[1]);
}

function repoContext(
  tx: SqlClient,
  principal: Principal,
): repo.ProcessingOrderRepoContext {
  return { tx, tenantId: principal.tenantId, companyIds: principal.companyIds };
}

function auditEventOf(
  request: FastifyRequest,
  principal: Principal,
  action: string,
  objectId: string | null,
  changeSummary: Record<string, unknown>,
): MutableAuditEvent {
  return {
    tenantId: principal.tenantId,
    companyId: null,
    actorType: principal.actorType,
    actorId: principal.actorId,
    credentialId: principal.credentialId,
    source: request.auditSource,
    action,
    objectType: OBJECT_TYPE,
    objectId,
    changeSummary,
    result: 'success',
    requestId: requestIdFor(request),
    ip: request.ip,
    userAgent: headerValue(request, 'user-agent') ?? null,
    reason: request.auditReason,
  };
}

/** 加工单列表（普通读，不记审计）。 */
export async function listProcessingOrders(
  ctx: ProcessingOrderContext,
): Promise<{ items: ProcessingOrder[]; nextCursor: string | null }> {
  const principal = requirePrincipal(ctx.request);
  const database = requireDatabase(ctx, 'processing.order.list.read');
  requireScope(principal, 'read');
  const query = parseListQuery(ctx.request, principal);
  const canViewPrice = allowsScope(principal.scope, 'processing', 'view_price');

  const page = await withTenant(database, principal.tenantId, (tx) =>
    repo.listProcessingOrders(repoContext(tx, principal), query),
  );
  return {
    items: page.items.map((order) => maskProcessingOrderAmounts(order, canViewPrice)),
    nextCursor: page.nextCursor,
  };
}

/** 加工单详情（普通读，不记审计）；回读完成后的产出批次、损失快照与取消判定。 */
export async function getProcessingOrder(
  ctx: ProcessingOrderContext,
): Promise<ProcessingOrderDetail> {
  const principal = requirePrincipal(ctx.request);
  const database = requireDatabase(ctx, 'processing.order.detail.read');
  requireScope(principal, 'read');
  const id = parseOrderId(ctx.request);

  const detail = await withTenant(database, principal.tenantId, async (tx) => {
    const order = await repo.getProcessingOrder(repoContext(tx, principal), id);
    if (!order) return null;
    const state = await repo.loadProcessingOrderState(repoContext(tx, principal), id);
    if (!state) return null;
    const downstream = await repo.hasDirectDownstream(
      repoContext(tx, principal),
      state,
    );
    return {
      ...order,
      outputBatchId: state.outputBatchId,
      /**
       * 只有完成时落了 `loss_amount`、且损耗量大于 0 才返回损失记录。
       * 创建时可预填 lossQty，但那时尚未验收，不能凭它伪造损失金额。
       */
      lossRecord:
        state.lossQty !== null && micros(state.lossQty) > 0n && state.lossAmount !== null
          ? {
              lossQty: state.lossQty,
              amount: state.lossAmount,
              recordedAt: state.updatedAt,
            }
          : null,
      cancelable: canCancel(order.status, downstream),
    };
  });
  if (!detail) throw new AppError('NOT_FOUND', '加工单不存在');
  requireReadAllOrHandler(principal, detail.handlerId);
  const canViewPrice = allowsScope(principal.scope, 'processing', 'view_price');
  return maskProcessingOrderDetailAmounts(detail, canViewPrice);
}

/**
 * 加工单打印取数（普通读，不记审计）：详情实体 + 公司名 + 看价判定。
 *
 * 看价（D27）：`processing.read` 即可打印，价格列由 `processing.view_price` 决定是否脱敏；
 * 无权限不 403、不删记录，只把单价 / 金额渲染成「—」，数量与批次号照常输出。
 */
export async function getProcessingOrderForPrint(
  ctx: ProcessingOrderContext,
): Promise<{ order: ProcessingOrder; companyName: string; canViewPrice: boolean }> {
  const principal = requirePrincipal(ctx.request);
  const database = requireDatabase(ctx, 'processing.order.print');
  requireScope(principal, 'read');
  const canViewPrice = allowsScope(principal.scope, 'processing', 'view_price');
  const id = parseOrderId(ctx.request);

  const source = await withTenant(database, principal.tenantId, async (tx) => {
    const order = await repo.getProcessingOrder(repoContext(tx, principal), id);
    if (!order) return null;
    const company = await tx.query<{ name: string }>(
      `SELECT name
         FROM company
        WHERE id = $1::uuid
          AND tenant_id = $2`,
      [order.companyId, principal.tenantId],
    );
    // 加工单可见即公司必然存在；缺失时退回公司 id，避免打印 500。
    return {
      order,
      companyName: company.rows[0]?.name ?? order.companyId,
    };
  });
  if (!source) throw new AppError('NOT_FOUND', '加工单不存在');
  requireReadAllOrHandler(principal, source.order.handlerId);
  return { ...source, canViewPrice };
}

/** 开加工单：201 + 同事务取 B 单号 / 审计（D16 / D51）。 */
export async function createProcessingOrder(
  ctx: ProcessingOrderWriteContext,
): Promise<ProcessingOrder> {
  const principal = requirePrincipal(ctx.request);
  const database = requireDatabase(ctx, 'processing.order.create');
  requireScope(principal, 'create');
  assertHumanCredential(principal, '开加工单');

  const input = parseCreateInput(ctx.request.body);
  assertCompanyVisible(principal, input.companyId);
  // 加工厂二选一（D100），口径同 E 单的客户。
  assertIdOrDraft('processorId', input.processorId, input.processorDraft, '加工厂');
  const { processorDraft, ...orderInput } = input;

  const id = uuidv7();
  const audit = auditEventOf(ctx.request, principal, 'processing.order.create', id, {
    companyId: input.companyId,
    processorId: input.processorId,
    handlerId: input.handlerId,
    materialBatchCount: input.materialBatchIds.length,
    feeCount: input.fees.length,
  });
  audit.companyId = input.companyId;

  const order = await withAudit(database, audit, async (tx) => {
    // 静默建档（D100）：同事务先建加工厂，公司取本单 companyId。
    const processorId =
      input.processorId ??
      (
        await resolveMasterdataDraft(tx, principal, {
          kind: 'processor',
          companyId: input.companyId,
          draft: processorDraft!,
        })
      ).id;
    const orderNo = await takeDocumentNo(tx, 'B', input.companyId, new Date());
    const created = await repo.insertProcessingOrder(repoContext(tx, principal), {
      ...orderInput,
      processorId,
      id,
      orderNo,
    });
    const reservation = await stockFlowPort().reservePending(tx, {
      tenantId: principal.tenantId,
      companyId: created.companyId,
      sourceDocType: 'B',
      sourceDocId: created.id,
      handledBy: principal.employeeId,
      lines: processingReservationLines(created.materialBatchIds),
    });
    audit.companyId = created.companyId;
    audit.changeSummary = {
      orderNo: created.orderNo,
      processorId: created.processorId,
      handlerId: created.handlerId,
      materialBatchIds: created.materialBatchIds,
      inputQty: created.inputQty,
      lossQty: created.lossQty,
      sellableQty: created.sellableQty,
      feeCount: created.fees.length,
      pendingReservations: reservation.lines,
    };
    return created;
  });

  ctx.reply.status(201);
  return maskProcessingOrderAmounts(
    order,
    allowsScope(principal.scope, 'processing', 'view_price'),
  );
}

/** 修改加工单：If-Match 强 ETag；仅「进行中」可改；成功后回新 ETag。 */
export async function updateProcessingOrder(
  ctx: ProcessingOrderWriteContext,
): Promise<ProcessingOrder> {
  const principal = requirePrincipal(ctx.request);
  const database = requireDatabase(ctx, 'processing.order.update');
  assertHumanCredential(principal, '修改加工单');

  const id = parseOrderId(ctx.request);
  const expectedVersion = parseIfMatchVersion(ctx.request);
  const input = parseUpdateInput(ctx.request.body);
  assertFeesNotCleared(input);
  const audit = auditEventOf(ctx.request, principal, 'processing.order.update', id, {
    changedFields: Object.keys(input),
  });

  const order = await withAudit(database, audit, async (tx) => {
    // D106：改单多一次读，只为拿 handlerId —— 换的是「加工人改不了自己开的单」这个死态。
    const context = repoContext(tx, principal);
    const before = await repo.loadProcessingOrderState(context, id);
    if (!before) throw new AppError('NOT_FOUND', '加工单不存在');
    requireScopeOrHandler(principal, 'update', before.handlerId);
    const needsQuantityValidation =
      input.materialBatchIds !== undefined || input.inputQty !== undefined;
    const previous = needsQuantityValidation
      ? await repo.getProcessingOrder(context, id)
      : null;
    if (needsQuantityValidation) {
      if (!previous) throw new AppError('NOT_FOUND', '加工单不存在');
      assertMaterialTotalMatches({
        inputQty: input.inputQty ?? previous.inputQty,
        materialBatchIds: input.materialBatchIds ?? previous.materialBatchIds,
      });
    }
    const updated = await repo.updateProcessingOrder(
      context,
      id,
      input,
      expectedVersion,
    );
    if (!updated) throw new AppError('NOT_FOUND', '加工单不存在');
    let pendingReleases: readonly StockReservationReceiptLine[] = [];
    let pendingReservations: readonly StockReservationReceiptLine[] = [];
    if (input.materialBatchIds !== undefined && previous) {
      if (previous.materialBatchIds.length > 0) {
        pendingReleases = (
          await stockFlowPort().releasePending(tx, {
            tenantId: principal.tenantId,
            companyId: updated.companyId,
            sourceDocType: 'B',
            sourceDocId: updated.id,
            handledBy: principal.employeeId,
            lines: processingReservationLines(previous.materialBatchIds),
          })
        ).lines;
      }
      if (updated.materialBatchIds.length > 0) {
        pendingReservations = (
          await stockFlowPort().reservePending(tx, {
            tenantId: principal.tenantId,
            companyId: updated.companyId,
            sourceDocType: 'B',
            sourceDocId: updated.id,
            handledBy: principal.employeeId,
            lines: processingReservationLines(updated.materialBatchIds),
          })
        ).lines;
      }
    }
    if (input.materialBatchIds !== undefined || input.processorId !== undefined) {
      // 到厂后改料或换厂：按新单核对本单实际持有（旧批/旧厂不残留，新批不凭空有持有）。
      await stockFlowPort().reconcileOrderProcessorHolding(tx, {
        tenantId: principal.tenantId,
        companyId: updated.companyId,
        sourceDocId: updated.id,
        processorId: updated.processorId,
        lines: processingReservationLines(updated.materialBatchIds),
      });
    }
    audit.companyId = updated.companyId;
    audit.changeSummary = {
      changedFields: Object.keys(input),
      version: updated.version,
      materialBatchIds: updated.materialBatchIds,
      inputQty: updated.inputQty,
      lossQty: updated.lossQty,
      sellableQty: updated.sellableQty,
      feeCount: updated.fees.length,
      ...(input.materialBatchIds !== undefined
        ? { pendingReleases, pendingReservations }
        : {}),
    };
    return updated;
  });

  ctx.reply.header('ETag', etagOf(order.version));
  return maskProcessingOrderAmounts(
    order,
    allowsScope(principal.scope, 'processing', 'view_price'),
  );
}

/**
 * 取消加工单：危险动作（AI 默认拒绝，D52①）；If-Match 强 ETag。
 * D21：有直接下游先取消下游；已完成 / 已取消不可再次取消。
 */
export async function cancelProcessingOrder(
  ctx: ProcessingOrderWriteContext,
): Promise<ProcessingOrder> {
  const principal = requirePrincipal(ctx.request);
  const database = requireDatabase(ctx, 'processing.order.cancel');
  assertHumanCredential(principal, '取消加工单');

  const id = parseOrderId(ctx.request);
  const expectedVersion = parseIfMatchVersion(ctx.request);

  const state = await withTenant(database, principal.tenantId, (tx) =>
    repo.loadProcessingOrderState(repoContext(tx, principal), id),
  );
  if (!state) throw new AppError('NOT_FOUND', '加工单不存在');
  // D106：取消是「本单动作」，经手人自己的单自己作废，不必等有 processing.delete 的人。
  requireScopeOrHandler(principal, 'delete', state.handlerId);
  if (state.version !== expectedVersion) {
    throw new AppError(
      'VERSION_CONFLICT',
      '加工单版本与 If-Match 不一致，请重新读取后重试',
      { expected: expectedVersion, current: state.version },
    );
  }

  const downstream = await withTenant(database, principal.tenantId, (tx) =>
    repo.hasDirectDownstream(repoContext(tx, principal), state),
  );
  assertCancelable(state.status, downstream);

  const audit = auditEventOf(ctx.request, principal, 'processing.order.cancel', id, {
    beforeStatus: state.status,
    afterStatus: '已取消',
  });
  const order = await withAudit(database, audit, async (tx) => {
    const context = repoContext(tx, principal);
    const current = await repo.getProcessingOrder(context, id);
    if (!current) throw new AppError('NOT_FOUND', '加工单不存在');
    const released = await stockFlowPort().releasePending(tx, {
      tenantId: principal.tenantId,
      companyId: current.companyId,
      sourceDocType: 'B',
      sourceDocId: current.id,
      handledBy: principal.employeeId,
      lines: processingReservationLines(current.materialBatchIds),
    });
    await stockFlowPort().releaseOrderProcessorHolding(tx, {
      tenantId: principal.tenantId,
      companyId: current.companyId,
      sourceDocId: current.id,
    });
    const cancelled = await repo.cancelProcessingOrder(
      context,
      id,
      expectedVersion,
    );
    if (!cancelled) throw new AppError('NOT_FOUND', '加工单不存在');
    audit.companyId = cancelled.companyId;
    audit.changeSummary = {
      beforeStatus: state.status,
      afterStatus: cancelled.status,
      version: cancelled.version,
      pendingReleases: released.lines,
    };
    return cancelled;
  });

  ctx.reply.header('ETag', etagOf(order.version));
  return maskProcessingOrderAmounts(
    order,
    allowsScope(principal.scope, 'processing', 'view_price'),
  );
}

export async function completeProcessingOrder(
  ctx: ProcessingOrderWriteContext,
): Promise<ProcessingOrderCompleteResult> {
  const principal = requirePrincipal(ctx.request);
  const database = requireDatabase(ctx, 'processing.order.complete');
  assertHumanCredential(principal, '完成加工单');
  const id = parseOrderId(ctx.request);
  const expectedVersion = parseIfMatchVersion(ctx.request);
  const input = parseCompleteInput(ctx.request.body);
  const audit = auditEventOf(ctx.request, principal, 'processing.order.complete', id, {
    beforeStatus: '进行中',
    afterStatus: '已完成',
  });

  const result = await withAudit(database, audit, async (tx) => {
    const context = repoContext(tx, principal);
    const state = await repo.loadProcessingOrderState(context, id);
    if (!state) throw new AppError('NOT_FOUND', '加工单不存在');
    // D106：完成会落产出批次与成本，判权按「processing.approve 或本单经手人」。
    requireScopeOrHandler(principal, 'approve', state.handlerId);
    if (state.version !== expectedVersion) throw new AppError('VERSION_CONFLICT', '加工单版本与 If-Match 不一致', { expected: expectedVersion, current: state.version });
    if (state.status !== '进行中') throw new AppError('VALIDATION_FAILED', '只有进行中的加工单可以完成');
    const order = await repo.getProcessingOrder(context, id);
    if (!order) throw new AppError('NOT_FOUND', '加工单不存在');
    const loss = micros(input.lossQty);
    const inputQty = micros(order.inputQty);
    if (loss > inputQty) throw new AppError('VALIDATION_FAILED', '损耗量不能大于投入量');
    const sellable = inputQty - loss;
    if (sellable === 0n && input.confirmFullLoss !== true) throw new AppError('VALIDATION_FAILED', '全损耗必须二次确认 confirmFullLoss=true');
    assertMaterialTotalMatches(order);

    const batches = await stockBatchInspectionPort().inspectBatches(tx, {
      tenantId: principal.tenantId,
      companyId: order.companyId,
      batchIds: order.materialBatchIds.map((row) => row.batchId),
    });
    const costs = new Map(batches.map((row) => [row.batchId, row.lockedUnitCost]));
    let materialCostRaw = 0n;
    const released = await stockFlowPort().releasePending(tx, {
      tenantId: principal.tenantId,
      companyId: order.companyId,
      sourceDocType: 'B',
      sourceDocId: id,
      handledBy: principal.employeeId,
      lines: processingReservationLines(order.materialBatchIds),
    });
    for (const material of order.materialBatchIds) {
      const cost = costs.get(material.batchId);
      if (!cost) throw new AppError('NOT_FOUND', '材料批次不存在');
      materialCostRaw += micros(material.qty) * micros(cost);
      await stockFlowPort().applyAdjustment(tx, {
        tenantId: principal.tenantId,
        companyId: order.companyId,
        batchId: material.batchId,
        delta: decimal(-micros(material.qty)),
        sourceDocType: 'B',
        sourceDocId: id,
        handledBy: principal.employeeId,
        processorId: order.processorId,
      });
    }
    const materialCost = roundDiv(materialCostRaw, SCALE);
    const fees = order.fees.reduce((sum, fee) => sum + micros(fee.amount), 0n);
    const totalCost = materialCost + fees;
    const lossAmount = sellable === 0n ? totalCost : roundDiv(totalCost * loss, inputQty);
    let outputBatchId: string | null = null;
    let outputBatch: ProcessingOrderCompleteResult['outputBatch'] = null;
    if (sellable > 0n) {
      if (!order.outputProductId) {
        throw new AppError('VALIDATION_FAILED', '加工单缺少成品商品，无法生成产出批次');
      }
      const unitCost = decimal(roundDiv(totalCost * SCALE, sellable));
      const created = await stockFlowPort().createBatch(tx, {
        tenantId: principal.tenantId,
        companyId: order.companyId,
        productId: order.outputProductId,
        qty: decimal(sellable),
        lockedUnitCost: unitCost,
        custodianId: input.custodianId ?? order.handlerId!,
        sourceDocType: 'B',
        sourceDocId: id,
        handledBy: principal.employeeId,
      });
      outputBatchId = created.batchId;
      outputBatch = { id: created.batchId, batchNo: created.batchNo, qty: decimal(sellable), lockedUnitCost: unitCost };
    }
    const completed = await repo.completeProcessingOrder(context, id, expectedVersion, {
      lossQty: input.lossQty,
      sellableQty: decimal(sellable),
      outputBatchId,
      materialCostAmount: decimal(materialCost),
      lossAmount: decimal(lossAmount),
      partialLossAmount: decimal(sellable === 0n ? 0n : lossAmount),
    });
    if (!completed) throw new AppError('NOT_FOUND', '加工单不存在');
    audit.companyId = completed.companyId;
    audit.changeSummary = {
      beforeStatus: '进行中',
      afterStatus: '已完成',
      outputBatchId,
      pendingReleases: released.lines,
    };
    return {
      id,
      status: '已完成',
      lossQty: input.lossQty,
      sellableQty: decimal(sellable),
      outputBatch,
      lossRecord: { lossQty: input.lossQty, description: sellable === 0n ? '全损耗' : '加工验收损耗' },
    } satisfies ProcessingOrderCompleteResult;
  });
  ctx.reply.header('ETag', etagOf(expectedVersion + 1));
  return maskProcessingCompleteResult(
    result,
    allowsScope(principal.scope, 'processing', 'view_price'),
  );
}

/**
 * B 单发货：
 * - materials：待执行占用转在途，到货后再转回待执行，随后仍走原 complete；
 * - finished：按验收损耗生成在途产出批次，同时扣材料并锁定成本；到货只完成状态机。
 */
export async function shipProcessingOrder(
  ctx: ProcessingOrderWriteContext,
): Promise<ProcessingOrder> {
  const principal = requirePrincipal(ctx.request);
  const database = requireDatabase(ctx, 'processing.order.ship');
  assertHumanCredential(principal, '加工发货');
  const id = parseOrderId(ctx.request);
  const expectedVersion = parseIfMatchVersion(ctx.request);
  const input = parseShipInput(ctx.request.body);
  const audit = auditEventOf(ctx.request, principal, 'processing.order.ship', id, {});

  const shipped = await withAudit(database, audit, async (tx) => {
    const context = repoContext(tx, principal);
    const state = await repo.loadProcessingOrderState(context, id);
    if (!state) throw new AppError('NOT_FOUND', '加工单不存在');
    // D106：发货判权按「processing.ship 或本单经手人」—— 能开单的人该能自己推加工进度。
    requireScopeOrHandler(principal, 'ship', state.handlerId);
    if (state.version !== expectedVersion) {
      throw new AppError('VERSION_CONFLICT', '加工单版本与 If-Match 不一致', {
        expected: expectedVersion,
        current: state.version,
      });
    }
    if (state.status !== '进行中') {
      throw new AppError('STATE_CONFLICT', '只有进行中的加工单可以发货', {
        status: state.status,
      });
    }
    const order = await repo.getProcessingOrder(context, id);
    if (!order) throw new AppError('NOT_FOUND', '加工单不存在');

    if (input.transitStage === 'materials') {
      await stockFlowPort().movePendingToTransit(tx, {
        tenantId: principal.tenantId,
        companyId: order.companyId,
        sourceDocType: 'B',
        sourceDocId: id,
        handledBy: principal.employeeId,
        lines: processingReservationLines(order.materialBatchIds),
        heldByProcessorId: order.processorId,
      });
      const result = await repo.startProcessingTransit(context, id, expectedVersion, {
        transitStage: 'materials',
      });
      if (!result) throw new AppError('NOT_FOUND', '加工单不存在');
      audit.companyId = result.companyId;
      audit.changeSummary = {
        beforeStatus: state.status,
        afterStatus: result.status,
        version: result.version,
        transitStage: input.transitStage,
        // 料段没有成品去向：料去哪由单据上的加工厂决定（#333 复核），审计里显式记 null，
        // 免得好几年后翻日志时以为这一栏是漏记的。
        transitTo: null,
        processorId: order.processorId,
        materialBatchIds: order.materialBatchIds,
      };
      return result;
    }

    // finished：复制 complete 的成本与产出计算，但产出批次落成“在途”。
    const transitTo = input.transitTo;
    if (transitTo === undefined) {
      throw new AppError('VALIDATION_FAILED', 'finished 段发货必须填写 transitTo');
    }
    const lossQty = input.lossQty;
    if (lossQty === undefined) {
      throw new AppError('VALIDATION_FAILED', 'finished 段发货必须填写 lossQty');
    }
    const custodianId = input.custodianId ?? order.handlerId;
    if (!custodianId) {
      throw new AppError('INTERNAL_ERROR', '加工单缺少经手人，无法生成产出批次');
    }
    const loss = micros(lossQty);
    const inputQty = micros(order.inputQty);
    if (loss > inputQty) {
      throw new AppError('VALIDATION_FAILED', '损耗量不能大于投入量');
    }
    const sellable = inputQty - loss;
    if (sellable === 0n && input.confirmFullLoss !== true) {
      throw new AppError('VALIDATION_FAILED', '全损耗必须二次确认 confirmFullLoss=true');
    }
    assertMaterialTotalMatches(order);

    const batches = await stockBatchInspectionPort().inspectBatches(tx, {
      tenantId: principal.tenantId,
      companyId: order.companyId,
      batchIds: order.materialBatchIds.map((row) => row.batchId),
    });
    const costs = new Map(batches.map((row) => [row.batchId, row.lockedUnitCost]));
    const released = await stockFlowPort().releasePending(tx, {
      tenantId: principal.tenantId,
      companyId: order.companyId,
      sourceDocType: 'B',
      sourceDocId: id,
      handledBy: principal.employeeId,
      lines: processingReservationLines(order.materialBatchIds),
    });
    let materialCostRaw = 0n;
    for (const material of order.materialBatchIds) {
      const cost = costs.get(material.batchId);
      if (!cost) throw new AppError('NOT_FOUND', '材料批次不存在');
      materialCostRaw += micros(material.qty) * micros(cost);
      await stockFlowPort().applyAdjustment(tx, {
        tenantId: principal.tenantId,
        companyId: order.companyId,
        batchId: material.batchId,
        delta: decimal(-micros(material.qty)),
        sourceDocType: 'B',
        sourceDocId: id,
        handledBy: principal.employeeId,
        processorId: order.processorId,
      });
    }
    const materialCost = roundDiv(materialCostRaw, SCALE);
    const fees = order.fees.reduce((sum, fee) => sum + micros(fee.amount), 0n);
    const totalCost = materialCost + fees;
    const lossAmount = sellable === 0n ? totalCost : roundDiv(totalCost * loss, inputQty);
    let outputBatchId: string | null = null;
    let outputBatch: ProcessingOrderCompleteResult['outputBatch'] = null;
    if (sellable > 0n) {
      if (!order.outputProductId) {
        throw new AppError('VALIDATION_FAILED', '加工单缺少成品商品，无法生成产出批次');
      }
      const unitCost = decimal(roundDiv(totalCost * SCALE, sellable));
      const created = await stockFlowPort().createTransitBatch(tx, {
        tenantId: principal.tenantId,
        companyId: order.companyId,
        productId: order.outputProductId,
        qty: decimal(sellable),
        lockedUnitCost: unitCost,
        custodianId,
        sourceDocType: 'B',
        sourceDocId: id,
        handledBy: principal.employeeId,
        heldByProcessorId: null,
      });
      outputBatchId = created.batchId;
      outputBatch = {
        id: created.batchId,
        batchNo: created.batchNo,
        qty: decimal(sellable),
        lockedUnitCost: unitCost,
      };
    }
    const result = await repo.startProcessingFinishedTransit(context, id, expectedVersion, {
      transitTo,
      lossQty,
      sellableQty: decimal(sellable),
      outputBatchId,
      materialCostAmount: decimal(materialCost),
      lossAmount: decimal(lossAmount),
      partialLossAmount: decimal(sellable === 0n ? 0n : lossAmount),
    });
    if (!result) throw new AppError('NOT_FOUND', '加工单不存在');
    audit.companyId = result.companyId;
    audit.changeSummary = {
      beforeStatus: state.status,
      afterStatus: result.status,
      version: result.version,
      transitStage: input.transitStage,
      transitTo,
      lossQty,
      sellableQty: decimal(sellable),
      outputBatch,
      materialCostAmount: decimal(materialCost),
      lossAmount: decimal(lossAmount),
      pendingReleases: released.lines,
    };
    return result;
  });

  ctx.reply.header('ETag', etagOf(shipped.version));
  return maskProcessingOrderAmounts(
    shipped,
    allowsScope(principal.scope, 'processing', 'view_price'),
  );
}

/** B 单到货：materials 回进行中；finished 完成状态机。 */
export async function receiveProcessingOrder(
  ctx: ProcessingOrderWriteContext,
): Promise<ProcessingOrder> {
  const principal = requirePrincipal(ctx.request);
  const database = requireDatabase(ctx, 'processing.order.receive');
  assertHumanCredential(principal, '加工到货确认');
  const id = parseOrderId(ctx.request);
  const expectedVersion = parseIfMatchVersion(ctx.request);
  const audit = auditEventOf(ctx.request, principal, 'processing.order.receive', id, {});

  const received = await withAudit(database, audit, async (tx) => {
    const context = repoContext(tx, principal);
    const state = await repo.loadProcessingOrderState(context, id);
    if (!state) throw new AppError('NOT_FOUND', '加工单不存在');
    // D106：到货确认与完成同为审批动作，判权按「processing.approve 或本单经手人」。
    requireScopeOrHandler(principal, 'approve', state.handlerId);
    if (state.version !== expectedVersion) {
      throw new AppError('VERSION_CONFLICT', '加工单版本与 If-Match 不一致', {
        expected: expectedVersion,
        current: state.version,
      });
    }
    if (state.status !== '在途' || state.transitStage === null) {
      throw new AppError('STATE_CONFLICT', '加工单不在途，不能到货确认', {
        status: state.status,
        reason: 'NOT_IN_TRANSIT',
      });
    }
    const order = await repo.getProcessingOrder(context, id);
    if (!order) throw new AppError('NOT_FOUND', '加工单不存在');

    if (state.transitStage === 'materials') {
      await stockFlowPort().moveTransitToPending(tx, {
        tenantId: principal.tenantId,
        companyId: order.companyId,
        sourceDocType: 'B',
        sourceDocId: id,
        handledBy: principal.employeeId,
        lines: processingReservationLines(order.materialBatchIds),
        heldByProcessorId: order.processorId,
      });
      const result = await repo.receiveProcessingMaterials(context, id, expectedVersion);
      if (!result) throw new AppError('NOT_FOUND', '加工单不存在');
      audit.companyId = result.companyId;
      audit.changeSummary = {
        beforeStatus: state.status,
        afterStatus: result.status,
        version: result.version,
        transitStage: state.transitStage,
        restoredPendingReservations: order.materialBatchIds,
      };
      return result;
    }

    if (state.outputBatchId && state.sellableQty && state.sellableQty !== '0') {
      await stockFlowPort().receiveTransit(tx, {
        tenantId: principal.tenantId,
        companyId: order.companyId,
        sourceDocType: 'B',
        sourceDocId: id,
        handledBy: principal.employeeId,
        lines: [{ batchId: state.outputBatchId, qty: state.sellableQty }],
      });
    }
    const result = await repo.receiveProcessingFinished(context, id, expectedVersion);
    if (!result) throw new AppError('NOT_FOUND', '加工单不存在');
    audit.companyId = result.companyId;
    audit.changeSummary = {
      beforeStatus: state.status,
      afterStatus: result.status,
      version: result.version,
      transitStage: state.transitStage,
      outputBatchId: state.outputBatchId,
    };
    return result;
  });

  ctx.reply.header('ETag', etagOf(received.version));
  return maskProcessingOrderAmounts(
    received,
    allowsScope(principal.scope, 'processing', 'view_price'),
  );
}

/** B 单撤销发货：materials 恢复占用；finished 反向恢复材料、占用并作废产出批次。 */
export async function revokeProcessingOrderShip(
  ctx: ProcessingOrderWriteContext,
): Promise<ProcessingOrder> {
  const principal = requirePrincipal(ctx.request);
  const database = requireDatabase(ctx, 'processing.order.ship.revoke');
  assertHumanCredential(principal, '撤销加工发货');
  const id = parseOrderId(ctx.request);
  const expectedVersion = parseIfMatchVersion(ctx.request);
  const reason = requireRevokeReason(ctx.request.auditReason);
  const audit = auditEventOf(ctx.request, principal, 'processing.order.ship.revoke', id, {});

  const revoked = await withAudit(database, audit, async (tx) => {
    const context = repoContext(tx, principal);
    const state = await repo.loadProcessingOrderState(context, id);
    if (!state) throw new AppError('NOT_FOUND', '加工单不存在');
    // D106：撤销发货是发货的逆向操作，判权口径与发货一致（processing.ship 或本单经手人）。
    requireScopeOrHandler(principal, 'ship', state.handlerId);
    if (state.version !== expectedVersion) {
      throw new AppError('VERSION_CONFLICT', '加工单版本与 If-Match 不一致', {
        expected: expectedVersion,
        current: state.version,
      });
    }
    if (state.status !== '在途' || state.transitStage === null) {
      throw new AppError('STATE_CONFLICT', '只有「在途」的加工单可以撤销发货', {
        status: state.status,
        reason: 'NOT_IN_TRANSIT',
      });
    }
    const order = await repo.getProcessingOrder(context, id);
    if (!order) throw new AppError('NOT_FOUND', '加工单不存在');

    if (state.transitStage === 'materials') {
      await stockFlowPort().moveTransitToPending(tx, {
        tenantId: principal.tenantId,
        companyId: order.companyId,
        sourceDocType: 'B',
        sourceDocId: id,
        handledBy: principal.employeeId,
        lines: processingReservationLines(order.materialBatchIds),
        heldByProcessorId: order.processorId,
        releaseProcessorHolding: true,
      });
    } else {
      if (state.outputBatchId && state.sellableQty && state.sellableQty !== '0') {
        await stockFlowPort().revokeTransitBatch(tx, {
          tenantId: principal.tenantId,
          companyId: order.companyId,
          sourceDocType: 'B',
          sourceDocId: id,
          handledBy: principal.employeeId,
          lines: [{ batchId: state.outputBatchId, qty: state.sellableQty }],
        });
      }
      for (const material of order.materialBatchIds) {
        await stockFlowPort().applyAdjustment(tx, {
          tenantId: principal.tenantId,
          companyId: order.companyId,
          batchId: material.batchId,
          delta: material.qty,
          sourceDocType: 'B',
          sourceDocId: id,
          handledBy: principal.employeeId,
          processorId: order.processorId,
        });
      }
      await stockFlowPort().reservePending(tx, {
        tenantId: principal.tenantId,
        companyId: order.companyId,
        sourceDocType: 'B',
        sourceDocId: id,
        handledBy: principal.employeeId,
        lines: processingReservationLines(order.materialBatchIds),
      });
    }

    const result = await repo.revokeProcessingTransit(
      context,
      id,
      expectedVersion,
      state.transitStage,
    );
    if (!result) throw new AppError('NOT_FOUND', '加工单不存在');
    audit.companyId = result.companyId;
    audit.changeSummary = {
      beforeStatus: state.status,
      afterStatus: result.status,
      version: result.version,
      transitStage: state.transitStage,
      outputBatchId: state.outputBatchId,
      reason,
    };
    return result;
  });

  ctx.reply.header('ETag', etagOf(revoked.version));
  return maskProcessingOrderAmounts(
    revoked,
    allowsScope(principal.scope, 'processing', 'view_price'),
  );
}
