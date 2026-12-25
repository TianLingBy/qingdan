import {
  AppError,
  InternalTradeOrderCreateInputSchema,
  InternalTradeOrderDispatchInputSchema,
  InternalTradeOrderDispatchRevokeInputSchema,
  InternalTradeOrderReceiveInputSchema,
  InternalTradeOrderListQuerySchema,
  InternalTradeOrderUpdateInputSchema,
  allowsScope,
  assertCancelable,
  clampLimit,
  decodeCursor,
  etagOf,
  internalTradeCancelable,
  internalTradeHeaderState,
  type CursorPayload,
  type InternalTradeOrder,
  type InternalTradeOrderCreateInput,
  type InternalTradeOrderDetail,
  type InternalTradeOrderDispatchRevokeInput,
  type InternalTradeOrderStatus,
  type InternalTradeOrderUpdateInput,
} from '@qingdan/contracts';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { v7 as uuidv7 } from 'uuid';
import { withAudit, type AuditEvent } from '../../../platform/audit/writer.js';
import type { Principal } from '../../../platform/auth/principal.js';
import { withTenant } from '../../../platform/auth/tenant-context.js';
import type { Database, SqlClient } from '../../../platform/db/client.js';
import { requestIdFor } from '../../../platform/http/request-id.js';
import { takeDocumentNo } from '../../../platform/numbering/service.js';
import { stockBatchInspectionPort, stockBatchTransferPort } from '../../../platform/services/registry.js';
import { settlementDraftPort } from '../../../platform/services/registry.js';
import * as repo from '../repo.js';
import { assertNoCompanyDraft } from '../../masterdata/usecases/autocreate.js';
import { maskInternalTradeAmounts, maskInternalTradeDetailAmounts } from '../services/masking.js';

/**
 * 内部交易单 N 用例（D15 / D16 / D21 / D22 / D51 / D52 / D54 / D68）。
 *
 * - 权限：internal_trade.read|create|update|delete；
 * - 公司隔离：发出 / 接收公司任一在调用者可见集合内即可读；创建要求双方均可见；
 * - 单号：创建时在业务事务内取 N 号；
 * - 金额：decimal 字符串；行金额、单头在途量由 SQL 计算 / 聚合；
 * - 审计：create / update / cancel 与业务同事务写；普通读不写；
 * - AI：开单和取消默认拒绝，修改允许（D52①）；
 * - 状态：独立四态，取消映射为「进行中」后复用 assertCancelable（D21 / D68②）。
 */

const OBJECT_TYPE = 'internal_trade_order';

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function addDecimals(values: readonly string[]): string {
  const total = values.reduce((sum, value) => {
    const [whole, fraction = ''] = value.split('.');
    return sum + BigInt(whole ?? '0') * 1_000_000n + BigInt(fraction.padEnd(6, '0'));
  }, 0n);
  const whole = total / 1_000_000n;
  const fraction = (total % 1_000_000n).toString().padStart(6, '0').replace(/0+$/, '');
  return fraction ? whole.toString() + '.' + fraction : whole.toString();
}

function multiplyDecimals(left: string, right: string): string {
  const [li, lf = ''] = left.split('.');
  const [ri, rf = ''] = right.split('.');
  const scale = lf.length + rf.length;
  const raw = BigInt(`${li}${lf}`) * BigInt(`${ri}${rf}`);
  if (scale === 0) return raw.toString();
  const text = raw.toString().padStart(scale + 1, '0');
  return `${text.slice(0, -scale)}.${text.slice(-scale)}`.replace(/0+$/, '').replace(/\.$/, '');
}

function splitDecimalEvenly(value: string, count: number): string[] {
  const [whole, fraction = ''] = value.split('.');
  const scaled = BigInt(whole ?? '0') * 1_000_000n + BigInt(fraction.padEnd(6, '0'));
  const divisor = BigInt(count);
  const base = scaled / divisor;
  const remainder = scaled % divisor;
  const formatMicros = (raw: bigint): string => {
    const intPart = raw / 1_000_000n;
    const fracPart = (raw % 1_000_000n).toString().padStart(6, '0').replace(/0+$/, '');
    return fracPart ? `${intPart}.${fracPart}` : `${intPart}`;
  };
  return Array.from({ length: count }, (_, idx) =>
    formatMicros(idx === count - 1 ? base + remainder : base),
  );
}

/**
 * 发货占用 / 撤销释放共用的批次量拆分（D22 / D31 / D68③）：
 * 每行 qty 均分到其 batchIds（末批承接 6 位小数尾差），同一批次跨行时聚合。
 * dispatch 与 dispatch_revoke 必须用同一份算法，否则两处漂移会产生「撤销后批次在途量变负数」的脏数据。
 */
function dispatchQuantitiesByBatch(
  source: { lines: readonly { qty: string; batchIds: readonly string[] }[] },
): { batchId: string; qty: string }[] {
  const quantities = source.lines.flatMap((line) => {
    const parts = splitDecimalEvenly(line.qty, line.batchIds.length);
    return line.batchIds.map((batchId, idx) => ({ batchId, qty: parts[idx]! }));
  });
  const byBatch = new Map<string, string>();
  for (const { batchId, qty } of quantities) {
    byBatch.set(batchId, addDecimals([byBatch.get(batchId) ?? '0', qty]));
  }
  return [...byBatch].map(([batchId, qty]) => ({ batchId, qty }));
}

type MutableAuditEvent = { -readonly [K in keyof AuditEvent]: AuditEvent[K] };

export interface InternalTradeOrderContext {
  readonly database: Database | null;
  readonly request: FastifyRequest;
}

export interface InternalTradeOrderWriteContext extends InternalTradeOrderContext {
  readonly reply: FastifyReply;
}

interface ParsedListQuery {
  readonly fromCompanyId?: string;
  readonly toCompanyId?: string;
  readonly status?: InternalTradeOrderStatus;
  readonly keyword?: string;
  readonly cursor?: CursorPayload;
  readonly limit: number;
  /** 只看这个人经手的单（D106）。`undefined` = 不筛。 */
  readonly handlerId?: string;
}

function headerValue(
  request: FastifyRequest,
  name: string,
): string | undefined {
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
  ctx: InternalTradeOrderContext,
  operationId: string,
): Database {
  const database = ctx.database;
  if (!database) {
    throw new AppError(
      'NOT_IMPLEMENTED',
      `数据库未配置，${operationId} 不可用`,
      {
        operationId,
      },
    );
  }
  return database;
}

function requireScope(
  principal: Principal,
  action: 'read' | 'create' | 'update' | 'ship' | 'delete' | 'approve',
): void {
  if (!allowsScope(principal.scope, 'internal_trade', action)) {
    throw new AppError('FORBIDDEN', `缺少 internal_trade.${action} 权限`);
  }
}

/**
 * D106：动作判权 = 有权限点 **或** 自己就是这张单的经手人。
 *
 * 「或负责人」这一半不需要额外配置：能开单说明预设里给了 create，那自己开的单
 * 就该能改、能发、能确认 —— 否则会出现「开得了单却推进不了」的死态（D106 之前
 * 内部交易的发货、到货全靠老板，就是这个死态）。
 * 权限点那一半留给管理者：要把别人的单推到终态，走显式授权。
 */
function requireScopeOrHandler(
  principal: Principal,
  action: 'read' | 'create' | 'update' | 'ship' | 'delete' | 'approve',
  handlerId: string,
): void {
  if (allowsScope(principal.scope, 'internal_trade', action)) return;
  if (handlerId === principal.actorId) return;
  throw new AppError(
    'FORBIDDEN',
    `缺少 internal_trade.${action} 权限，且这张单不是你的`,
  );
}

/**
 * D106：列表的 `scope` 解析成 handlerId。
 *
 * 默认值按权限走而不是按参数 —— 前端漏传的后果应该是「少看几张」而不是「全员互看」。
 * 显式传 `all` 但没有 `internal_trade.read_all` 直接 403。
 */
function resolveScopeHandlerId(
  principal: Principal,
  requested: 'mine' | 'all' | undefined,
): string | undefined {
  const canReadAll = allowsScope(principal.scope, 'internal_trade', 'read_all');
  const scope = requested ?? (canReadAll ? 'all' : 'mine');
  if (scope === 'all' && !canReadAll) {
    throw new AppError(
      'FORBIDDEN',
      '缺少 internal_trade.read_all 权限，不能看全部单据',
    );
  }
  return scope === 'mine' ? principal.actorId : undefined;
}

/** 契约里开单与取消均为 ai.policy=forbid；修改允许。 */
function assertHumanCredential(principal: Principal, action: string): void {
  if (principal.actorType === 'ai') {
    throw new AppError(
      'AI_ACTION_FORBIDDEN',
      `AI 不得直接${action}，需人类审批`,
    );
  }
}

function issuesOf(error: {
  issues: readonly { path: PropertyKey[]; message: string }[];
}): unknown[] {
  return error.issues.map((issue) => ({
    path: issue.path.map(String).join('.'),
    message: issue.message,
  }));
}

function parseListQuery(
  request: FastifyRequest,
  principal: Principal,
): ParsedListQuery {
  const parsed = InternalTradeOrderListQuerySchema.safeParse(request.query);
  if (!parsed.success) {
    throw new AppError('VALIDATION_FAILED', '查询参数不合法', {
      issues: issuesOf(parsed.error),
    });
  }
  let cursor: CursorPayload | undefined;
  if (parsed.data.cursor !== undefined) {
    cursor = decodeCursor(parsed.data.cursor);
    if (!UUID_RE.test(cursor.id)) {
      throw new AppError('VALIDATION_FAILED', 'cursor 内容不合法', {
        field: 'cursor',
      });
    }
  }
  return {
    fromCompanyId: parsed.data.fromCompanyId,
    toCompanyId: parsed.data.toCompanyId,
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
    throw new AppError('VALIDATION_FAILED', 'id 必须是合法 uuid', {
      field: 'id',
    });
  }
  return id;
}

function parseCreateInput(body: unknown): InternalTradeOrderCreateInput {
  const parsed = InternalTradeOrderCreateInputSchema.safeParse(body);
  if (!parsed.success) {
    throw new AppError('VALIDATION_FAILED', '请求体不合法', {
      issues: issuesOf(parsed.error),
    });
  }
  return parsed.data;
}

function parseUpdateInput(body: unknown): InternalTradeOrderUpdateInput {
  const parsed = InternalTradeOrderUpdateInputSchema.safeParse(body);
  if (!parsed.success) {
    throw new AppError('VALIDATION_FAILED', '请求体不合法', {
      issues: issuesOf(parsed.error),
    });
  }
  return parsed.data;
}

function parseReceiveInput(body: unknown) {
  const parsed = InternalTradeOrderReceiveInputSchema.safeParse(body);
  if (!parsed.success) {
    const missingMappings = parsed.error.issues.some(
      (issue) =>
        issue.path[0] === 'productMappings' &&
        (issue.code === 'invalid_type' || issue.code === 'too_small'),
    );
    if (missingMappings) {
      throw new AppError(
        'VALIDATION_FAILED',
        '请刷新客户端后重新进行到货确认，并为每个源商品显式选择接收公司对应商品（系统不会按商品名或编号自动匹配）',
        {
          field: 'productMappings',
          reason: 'MISSING_PRODUCT_MAPPING',
          issues: issuesOf(parsed.error),
        },
      );
    }
    throw new AppError('VALIDATION_FAILED', '请求体不合法', {
      issues: issuesOf(parsed.error),
    });
  }
  return parsed.data;
}

/**
 * 校验到货商品映射覆盖关系（D15）：
 * - 本单每个源商品必须且只能映射一次；
 * - 不允许未知源商品、重复目标商品或空映射；
 * - 目标商品归属/可用性由库存转司服务在同一事务内再核验。
 * 未通过前不锁批次、不写库存/结算/单据。
 */
function resolveProductMappings(
  lines: readonly { readonly productId: string }[],
  mappings: readonly { readonly sourceProductId: string; readonly targetProductId: string }[],
): Map<string, string> {
  const sourceProductIds = [...new Set(lines.map((line) => line.productId))];
  const sourceSet = new Set(sourceProductIds);
  const bySource = new Map<string, string>();
  const targetOwner = new Map<string, string>();
  for (const mapping of mappings) {
    if (bySource.has(mapping.sourceProductId)) {
      throw new AppError('VALIDATION_FAILED', '同一源商品只能指定一个接收公司对应商品', {
        field: 'productMappings',
        reason: 'DUPLICATE_SOURCE_MAPPING',
        sourceProductId: mapping.sourceProductId,
      });
    }
    if (!sourceSet.has(mapping.sourceProductId)) {
      throw new AppError('VALIDATION_FAILED', '商品对应关系包含不属于本单的源商品', {
        field: 'productMappings',
        reason: 'UNKNOWN_SOURCE_PRODUCT',
        sourceProductId: mapping.sourceProductId,
      });
    }
    const existingSource = targetOwner.get(mapping.targetProductId);
    if (existingSource !== undefined) {
      throw new AppError('VALIDATION_FAILED', '不同源商品不能同时指向同一个接收公司商品', {
        field: 'productMappings',
        reason: 'DUPLICATE_TARGET_MAPPING',
        targetProductId: mapping.targetProductId,
        sourceProductIds: [existingSource, mapping.sourceProductId],
      });
    }
    bySource.set(mapping.sourceProductId, mapping.targetProductId);
    targetOwner.set(mapping.targetProductId, mapping.sourceProductId);
  }
  const missingSourceProductIds = sourceProductIds.filter((id) => !bySource.has(id));
  if (missingSourceProductIds.length > 0) {
    throw new AppError('VALIDATION_FAILED', '到货确认必须为每个源商品明确指定接收公司的对应商品', {
      field: 'productMappings',
      reason: 'MISSING_PRODUCT_MAPPING',
      missingSourceProductIds,
    });
  }
  return bySource;
}

function parseDispatchInput(body: unknown): void {
  const parsed = InternalTradeOrderDispatchInputSchema.safeParse(body);
  if (!parsed.success) {
    throw new AppError('VALIDATION_FAILED', '请求体不合法', {
      issues: issuesOf(parsed.error),
    });
  }
}

function parseDispatchRevokeInput(body: unknown): InternalTradeOrderDispatchRevokeInput {
  const parsed = InternalTradeOrderDispatchRevokeInputSchema.safeParse(body);
  if (!parsed.success) {
    throw new AppError('VALIDATION_FAILED', '请求体不合法', {
      issues: issuesOf(parsed.error),
    });
  }
  return parsed.data;
}

/** 强 ETag `"<version>"`；缺失 → 428，格式非法 → 409。 */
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
): repo.InternalTradeOrderRepoContext {
  return {
    tx,
    tenantId: principal.tenantId,
    companyIds: principal.companyIds,
  };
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

/** 内部交易单列表（普通读，不记审计）；金额按 `internal_trade.view_price` 脱敏（D27 / D79）。 */
export async function listInternalTradeOrders(
  ctx: InternalTradeOrderContext,
): Promise<{ items: InternalTradeOrder[]; nextCursor: string | null }> {
  const principal = requirePrincipal(ctx.request);
  const database = requireDatabase(ctx, 'internal_trade.order.list.read');
  requireScope(principal, 'read');
  const query = parseListQuery(ctx.request, principal);
  const canViewPrice = allowsScope(principal.scope, 'internal_trade', 'view_price');

  const page = await withTenant(database, principal.tenantId, (tx) =>
    repo.listInternalTradeOrders(repoContext(tx, principal), query),
  );
  return {
    items: page.items.map((order) => maskInternalTradeAmounts(order, canViewPrice)),
    nextCursor: page.nextCursor,
  };
}

/** 内部交易单详情（普通读，不记审计）；内嵌四态取消判定，金额同样脱敏。 */
export async function getInternalTradeOrder(
  ctx: InternalTradeOrderContext,
): Promise<InternalTradeOrderDetail> {
  const principal = requirePrincipal(ctx.request);
  const database = requireDatabase(ctx, 'internal_trade.order.detail.read');
  requireScope(principal, 'read');
  const id = parseOrderId(ctx.request);
  const canViewPrice = allowsScope(principal.scope, 'internal_trade', 'view_price');

  const detail = await withTenant(database, principal.tenantId, async (tx) => {
    const context = repoContext(tx, principal);
    const order = await repo.getInternalTradeOrder(context, id);
    if (!order) return null;
    const downstream = await repo.hasDirectDownstream(context, {
      id: order.id,
      companyId: order.fromCompanyId,
    });
    return {
      ...order,
      cancelable: internalTradeCancelable(order.status, downstream),
    };
  });
  if (!detail) throw new AppError('NOT_FOUND', '内部交易单不存在');
  if (
    !allowsScope(principal.scope, 'internal_trade', 'read_all') &&
    detail.handlerId !== principal.actorId
  ) {
    throw new AppError('FORBIDDEN', '缺少 internal_trade.read_all 权限，且这张单不是你的');
  }
  return maskInternalTradeDetailAmounts(detail, canViewPrice);
}

/** 开内部交易单：201 + 同事务取 N 号 / 审计（D16 / D51）；响应按看价脱敏（D79）。 */
export async function createInternalTradeOrder(
  ctx: InternalTradeOrderWriteContext,
): Promise<InternalTradeOrder> {
  const principal = requirePrincipal(ctx.request);
  const database = requireDatabase(ctx, 'internal_trade.order.create');
  requireScope(principal, 'create');
  assertHumanCredential(principal, '开内部交易单');
  const canViewPrice = allowsScope(principal.scope, 'internal_trade', 'view_price');

  const input = parseCreateInput(ctx.request.body);
  // N 单只能选公司不能建公司（D100 / 设计 §六）：收到 companyDraft 直接 422，
  // 且在建任何单据之前拒掉——不能让「以为建了公司」的请求落到库里。
  assertNoCompanyDraft(input.companyDraft);
  const { companyDraft: _companyDraft, ...orderInput } = input;
  const id = uuidv7();
  const audit = auditEventOf(
    ctx.request,
    principal,
    'internal_trade.order.create',
    id,
    {
      fromCompanyId: input.fromCompanyId,
      toCompanyId: input.toCompanyId,
      handlerId: input.handlerId,
      lineCount: input.lines.length,
      internalPrice: input.internalPrice,
    },
  );

  const order = await withAudit(database, audit, async (tx) => {
    const orderNo = await takeDocumentNo(tx, 'N', input.fromCompanyId, new Date());
    const created = await repo.insertInternalTradeOrder(
      repoContext(tx, principal),
      {
        ...orderInput,
        id,
        orderNo,
      },
    );
    audit.companyId = created.fromCompanyId;
    audit.changeSummary = {
      orderNo: created.orderNo,
      fromCompanyId: created.fromCompanyId,
      toCompanyId: created.toCompanyId,
      handlerId: created.handlerId,
      internalPrice: created.internalPrice,
      inTransitQty: created.inTransitQty,
      lineCount: created.lines.length,
    };
    return created;
  });

  ctx.reply.status(201);
  return maskInternalTradeAmounts(order, canViewPrice);
}

/** 修改内部交易单：If-Match 强 ETag；仅「进行中」可改；成功后回新 ETag；响应按看价脱敏（D79）。 */
export async function updateInternalTradeOrder(
  ctx: InternalTradeOrderWriteContext,
): Promise<InternalTradeOrder> {
  const principal = requirePrincipal(ctx.request);
  const database = requireDatabase(ctx, 'internal_trade.order.update');
  const canViewPrice = allowsScope(principal.scope, 'internal_trade', 'view_price');

  const id = parseOrderId(ctx.request);
  const expectedVersion = parseIfMatchVersion(ctx.request);
  const input = parseUpdateInput(ctx.request.body);
  const audit = auditEventOf(
    ctx.request,
    principal,
    'internal_trade.order.update',
    id,
    {
      changedFields: Object.keys(input),
    },
  );

  const order = await withAudit(database, audit, async (tx) => {
    // D106：改单多一次读，只为拿 handlerId —— 换的是「经手人改不了自己开的单」这个死态。
    const before = await repo.loadInternalTradeOrderState(repoContext(tx, principal), id);
    if (!before) throw new AppError('NOT_FOUND', '内部交易单不存在');
    requireScopeOrHandler(principal, 'update', before.handlerId);
    const updated = await repo.updateInternalTradeOrder(
      repoContext(tx, principal),
      id,
      input,
      expectedVersion,
    );
    if (!updated) throw new AppError('NOT_FOUND', '内部交易单不存在');
    audit.companyId = updated.fromCompanyId;
    audit.changeSummary = {
      changedFields: Object.keys(input),
      version: updated.version,
      internalPrice: updated.internalPrice,
      inTransitQty: updated.inTransitQty,
      lineCount: updated.lines.length,
    };
    return updated;
  });

  ctx.reply.header('ETag', etagOf(order.version));
  return maskInternalTradeAmounts(order, canViewPrice);
}

/**
 * 取消内部交易单：危险动作（AI 默认拒绝，D52①）；If-Match 强 ETag。
 * D21 / D68②：进行中与在途均映射为「进行中」参与取消判定；
 * 已完成 / 已取消不可取消；有直接下游先取消下游。
 */
export async function cancelInternalTradeOrder(
  ctx: InternalTradeOrderWriteContext,
): Promise<InternalTradeOrder> {
  const principal = requirePrincipal(ctx.request);
  const database = requireDatabase(ctx, 'internal_trade.order.cancel');
  assertHumanCredential(principal, '取消内部交易单');
  const canViewPrice = allowsScope(principal.scope, 'internal_trade', 'view_price');

  const id = parseOrderId(ctx.request);
  const expectedVersion = parseIfMatchVersion(ctx.request);

  const state = await withTenant(database, principal.tenantId, (tx) =>
    repo.loadInternalTradeOrderState(repoContext(tx, principal), id),
  );
  if (!state) throw new AppError('NOT_FOUND', '内部交易单不存在');
  // D106：取消是「本单动作」，经手人自己的单自己作废，不必等有 internal_trade.delete 的人。
  requireScopeOrHandler(principal, 'delete', state.handlerId);
  if (state.version !== expectedVersion) {
    throw new AppError(
      'VERSION_CONFLICT',
      '内部交易单版本与 If-Match 不一致，请重新读取后重试',
      { expected: expectedVersion, current: state.version },
    );
  }

  const downstream = await withTenant(database, principal.tenantId, (tx) =>
    repo.hasDirectDownstream(repoContext(tx, principal), state),
  );
  assertCancelable(internalTradeHeaderState(state.status), downstream);

  const audit = auditEventOf(
    ctx.request,
    principal,
    'internal_trade.order.cancel',
    id,
    {
      beforeStatus: state.status,
      afterStatus: '已取消',
    },
  );
  const order = await withAudit(database, audit, async (tx) => {
    const context = repoContext(tx, principal);
    let releasedBatchCount = 0;
    if (state.status === '在途') {
      const source = await repo.getInternalTradeOrder(context, id);
      if (!source) throw new AppError('NOT_FOUND', '内部交易单不存在');
      const perBatch = dispatchQuantitiesByBatch(source);
      await repo.releaseBatchesForRevoke(context, state.fromCompanyId, perBatch);
      releasedBatchCount = perBatch.length;
    }
    const cancelled = await repo.cancelInternalTradeOrder(
      context,
      id,
      expectedVersion,
    );
    if (!cancelled) throw new AppError('NOT_FOUND', '内部交易单不存在');
    audit.companyId = cancelled.fromCompanyId;
    audit.changeSummary = {
      beforeStatus: state.status,
      afterStatus: cancelled.status,
      version: cancelled.version,
      ...(releasedBatchCount > 0 ? { releasedBatchCount } : {}),
    };
    return cancelled;
  });

  ctx.reply.header('ETag', etagOf(order.version));
  return maskInternalTradeAmounts(order, canViewPrice);
}

/** 确认发货：把「进行中」N 单推进「在途」，并在同一事务内占用发出公司批次在途量（D22 / D31 / D68③）。 */
export async function dispatchInternalTradeOrder(
  ctx: InternalTradeOrderWriteContext,
): Promise<InternalTradeOrder> {
  const principal = requirePrincipal(ctx.request);
  const database = requireDatabase(ctx, 'internal_trade.order.dispatch');
  assertHumanCredential(principal, '确认内部交易发货');
  const canViewPrice = allowsScope(principal.scope, 'internal_trade', 'view_price');
  parseDispatchInput(ctx.request.body);

  const id = parseOrderId(ctx.request);
  const expectedVersion = parseIfMatchVersion(ctx.request);
  const state = await withTenant(database, principal.tenantId, (tx) =>
    repo.loadInternalTradeOrderState(repoContext(tx, principal), id),
  );
  if (!state) throw new AppError('NOT_FOUND', '内部交易单不存在');
  // D106：发货判权按「internal_trade.ship 或本单经手人」—— 能开单的人该能把货发出去。
  requireScopeOrHandler(principal, 'ship', state.handlerId);
  if (state.version !== expectedVersion) {
    throw new AppError('VERSION_CONFLICT', '内部交易单版本与 If-Match 不一致，请重新读取后重试', {
      expected: expectedVersion,
      current: state.version,
    });
  }
  if (state.status !== '进行中') {
    throw new AppError('VALIDATION_FAILED', '只有进行中状态的内部交易单可以确认发货');
  }
  if (!principal.companyIds.includes(state.fromCompanyId)) {
    throw new AppError('FORBIDDEN', '调用者对发出公司无权限', { companyId: state.fromCompanyId });
  }

  const audit = auditEventOf(
    ctx.request,
    principal,
    'internal_trade.order.dispatch',
    id,
    { beforeStatus: state.status, afterStatus: '在途' },
  );
  const order = await withAudit(database, audit, async (tx) => {
    const source = await repo.getInternalTradeOrder(repoContext(tx, principal), id);
    if (!source) throw new AppError('NOT_FOUND', '内部交易单不存在');
    // 与 receive / dispatch_revoke 同一算法：每行 qty 均分到其 batchIds，同一批次跨行时聚合占用。
    const perBatch = dispatchQuantitiesByBatch(source);
    await repo.occupyBatchesForDispatch(repoContext(tx, principal), state.fromCompanyId, perBatch);

    const inTransitQty = addDecimals(source.lines.map((line) => line.qty));
    const dispatched = await repo.dispatchInternalTradeOrder(
      repoContext(tx, principal),
      id,
      expectedVersion,
      inTransitQty,
    );
    if (!dispatched) throw new AppError('NOT_FOUND', '内部交易单不存在');
    audit.companyId = dispatched.fromCompanyId;
    audit.changeSummary = {
      beforeStatus: '进行中',
      afterStatus: '在途',
      version: dispatched.version,
      lockedBatchCount: perBatch.length,
      inTransitQty,
    };
    return dispatched;
  });

  ctx.reply.header('ETag', etagOf(order.version));
  return maskInternalTradeAmounts(order, canViewPrice);
}

/** 撤销发货：把「在途」N 单退回「进行中」，并在同一事务内释放发出公司批次在途量（D22 / D31 / D68③）。 */
export async function revokeDispatchInternalTradeOrder(
  ctx: InternalTradeOrderWriteContext,
): Promise<InternalTradeOrder> {
  const principal = requirePrincipal(ctx.request);
  const database = requireDatabase(ctx, 'internal_trade.order.dispatch_revoke');
  assertHumanCredential(principal, '撤销内部交易发货');
  const canViewPrice = allowsScope(principal.scope, 'internal_trade', 'view_price');
  const input = parseDispatchRevokeInput(ctx.request.body);

  const id = parseOrderId(ctx.request);
  const expectedVersion = parseIfMatchVersion(ctx.request);
  const state = await withTenant(database, principal.tenantId, (tx) =>
    repo.loadInternalTradeOrderState(repoContext(tx, principal), id),
  );
  if (!state) throw new AppError('NOT_FOUND', '内部交易单不存在');
  // D106：撤销发货是发货的逆向操作，判权口径与发货一致（internal_trade.ship 或本单经手人）。
  requireScopeOrHandler(principal, 'ship', state.handlerId);
  if (state.version !== expectedVersion) {
    throw new AppError('VERSION_CONFLICT', '内部交易单版本与 If-Match 不一致，请重新读取后重试', {
      expected: expectedVersion,
      current: state.version,
    });
  }
  if (state.status !== '在途') {
    throw new AppError('VALIDATION_FAILED', '只有在途状态的内部交易单可以撤销发货');
  }
  if (!principal.companyIds.includes(state.fromCompanyId)) {
    throw new AppError('FORBIDDEN', '调用者对发出公司无权限', { companyId: state.fromCompanyId });
  }

  const audit = auditEventOf(
    ctx.request,
    principal,
    'internal_trade.order.dispatch_revoke',
    id,
    { beforeStatus: state.status, afterStatus: '进行中' },
  );
  const order = await withAudit(database, audit, async (tx) => {
    const source = await repo.getInternalTradeOrder(repoContext(tx, principal), id);
    if (!source) throw new AppError('NOT_FOUND', '内部交易单不存在');
    // 与 dispatch 完全同一算法：每行 qty 均分到其 batchIds，同一批次跨行时聚合释放。
    const perBatch = dispatchQuantitiesByBatch(source);
    await repo.releaseBatchesForRevoke(repoContext(tx, principal), state.fromCompanyId, perBatch);

    const revoked = await repo.revokeDispatchInternalTradeOrder(
      repoContext(tx, principal),
      id,
      expectedVersion,
    );
    if (!revoked) throw new AppError('NOT_FOUND', '内部交易单不存在');
    audit.companyId = revoked.fromCompanyId;
    audit.changeSummary = {
      beforeStatus: '在途',
      afterStatus: '进行中',
      version: revoked.version,
      releasedBatchCount: perBatch.length,
      reason: input.reason,
    };
    return revoked;
  });

  ctx.reply.header('ETag', etagOf(order.version));
  return maskInternalTradeAmounts(order, canViewPrice);
}

/** 到货确认：在同一事务内转移关联批次并把 N 单置为已完成（D22 / D31）。 */
export async function receiveInternalTradeOrder(
  ctx: InternalTradeOrderWriteContext,
): Promise<InternalTradeOrder> {
  const principal = requirePrincipal(ctx.request);
  const database = requireDatabase(ctx, 'internal_trade.order.receive');
  assertHumanCredential(principal, '确认内部交易到货');
  const canViewPrice = allowsScope(principal.scope, 'internal_trade', 'view_price');
  const receiveInput = parseReceiveInput(ctx.request.body);

  const id = parseOrderId(ctx.request);
  const expectedVersion = parseIfMatchVersion(ctx.request);
  const state = await withTenant(database, principal.tenantId, (tx) =>
    repo.loadInternalTradeOrderState(repoContext(tx, principal), id),
  );
  if (!state) throw new AppError('NOT_FOUND', '内部交易单不存在');
  // D106：到货确认是审批动作，判权按「internal_trade.approve 或本单经手人」。
  requireScopeOrHandler(principal, 'approve', state.handlerId);
  if (state.version !== expectedVersion) {
    throw new AppError('VERSION_CONFLICT', '内部交易单版本与 If-Match 不一致，请重新读取后重试', {
      expected: expectedVersion,
      current: state.version,
    });
  }
  if (state.status !== '在途') {
    throw new AppError('VALIDATION_FAILED', '只有在途状态的内部交易单可以确认到货');
  }
  if (!principal.companyIds.includes(state.toCompanyId)) {
    throw new AppError('FORBIDDEN', '调用者对接收公司无权限', { companyId: state.toCompanyId });
  }

  const audit = auditEventOf(
    ctx.request,
    principal,
    'internal_trade.order.receive',
    id,
    { beforeStatus: state.status, afterStatus: '已完成' },
  );
  const order = await withAudit(database, audit, async (tx) => {
    // 先锁单头：并发到货确认 / 取消串行化，后到者在锁释放后按最新状态拒绝，
    // 不会重复拆批、重复生成结算草稿或重复推进版本。
    const lockedState = await repo.lockInternalTradeOrderState(repoContext(tx, principal), id);
    if (!lockedState) throw new AppError('NOT_FOUND', '内部交易单不存在');
    if (lockedState.version !== expectedVersion) {
      throw new AppError('VERSION_CONFLICT', '内部交易单版本与 If-Match 不一致，请重新读取后重试', {
        expected: expectedVersion,
        current: lockedState.version,
      });
    }
    if (lockedState.status !== '在途') {
      throw new AppError('VALIDATION_FAILED', '只有在途状态的内部交易单可以确认到货', {
        currentStatus: lockedState.status,
      });
    }
    if (!principal.companyIds.includes(lockedState.toCompanyId)) {
      throw new AppError('FORBIDDEN', '调用者对接收公司无权限', {
        companyId: lockedState.toCompanyId,
      });
    }
    const source = await repo.getInternalTradeOrder(repoContext(tx, principal), id);
    if (!source) throw new AppError('NOT_FOUND', '内部交易单不存在');
    const mappingBySource = resolveProductMappings(source.lines, receiveInput.productMappings);
    const batchTargetProduct = new Map<string, string>();
    for (const line of source.lines) {
      for (const batchId of line.batchIds) {
        const targetProductId = mappingBySource.get(line.productId)!;
        const existing = batchTargetProduct.get(batchId);
        if (existing !== undefined && existing !== targetProductId) {
          throw new AppError('VALIDATION_FAILED', '同一批次在本单中存在冲突的商品对应关系', {
            field: 'productMappings',
            reason: 'CONFLICTING_BATCH_PRODUCT_MAPPING',
            batchId,
          });
        }
        batchTargetProduct.set(batchId, targetProductId);
      }
    }
    const batchIds = await repo.listBatchIdsForOrder(repoContext(tx, principal), id);
    const inspected = await stockBatchInspectionPort().inspectBatches(tx, {
      tenantId: principal.tenantId,
      companyId: lockedState.fromCompanyId,
      batchIds,
    });
    const costByBatch = new Map(inspected.map((batch) => [batch.batchId, batch.lockedUnitCost]));
    const perBatch = dispatchQuantitiesByBatch(source).map((item) => {
      const productId = batchTargetProduct.get(item.batchId);
      if (!productId) {
        throw new AppError('VALIDATION_FAILED', '内部交易明细缺少批次的商品对应关系', {
          field: 'productMappings',
          reason: 'MISSING_BATCH_PRODUCT_MAPPING',
          batchId: item.batchId,
        });
      }
      return { ...item, productId };
    });
    const totalCostAmount = perBatch.reduce((sum, item) => {
      const unitCost = costByBatch.get(item.batchId);
      if (!unitCost) throw new AppError('NOT_FOUND', '内部交易引用的批次成本不存在');
      return addDecimals([sum, multiplyDecimals(item.qty, unitCost)]);
    }, '0');
    await stockBatchTransferPort().transferBatches(tx, {
      tenantId: principal.tenantId,
      fromCompanyId: lockedState.fromCompanyId,
      toCompanyId: lockedState.toCompanyId,
      transfers: perBatch,
      orderId: id,
    });
    const draft = await settlementDraftPort().createDraft(tx, {
      tenantId: principal.tenantId,
      companyId: state.toCompanyId,
      sourceDocType: 'N',
      sourceDocId: id,
      totalSaleAmount: addDecimals(source.lines.map((line) => line.amount ?? '0')),
      totalCostAmount,
      relatedLossAmount: '0',
      commissionRateSnapshot: '0',
      commissionAmount: '0',
      commissionOwnerId: source.handlerId!,
      createdBy: principal.employeeId,
      requestId: requestIdFor(ctx.request),
    });
    const received = await repo.receiveInternalTradeOrder(
      repoContext(tx, principal),
      id,
      expectedVersion,
    );
    if (!received) throw new AppError('NOT_FOUND', '内部交易单不存在');
    audit.companyId = received.fromCompanyId;
    audit.changeSummary = {
      beforeStatus: state.status,
      afterStatus: received.status,
      version: received.version,
      transferredBatchCount: batchIds.length,
      settlementOrderId: draft.id,
    };
    return received;
  });

  ctx.reply.header('ETag', etagOf(order.version));
  return maskInternalTradeAmounts(order, canViewPrice);
}
