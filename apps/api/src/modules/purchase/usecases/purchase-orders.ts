import {
  AppError,
  PurchaseOrderCreateInputSchema,
  PurchaseOrderListQuerySchema,
  PurchaseOrderShipInputSchema,
  PurchaseOrderUpdateInputSchema,
  allowsScope,
  assertCancelable,
  canCancel,
  decodeCursor,
  etagOf,
  type CursorPayload,
  type PurchaseOrder,
  type PurchaseOrderCreateInput,
  type PurchaseOrderDetail,
  type PurchaseOrderShipInput,
  type PurchaseOrderStatus,
  type PurchaseOrderUpdateInput,
} from '@qingdan/contracts';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { v7 as uuidv7 } from 'uuid';
import { recordAmountDetailRead } from '../../../platform/audit/sensitive-read.js';
import { withAudit, type AuditEvent } from '../../../platform/audit/writer.js';
import type { Principal } from '../../../platform/auth/principal.js';
import { withTenant } from '../../../platform/auth/tenant-context.js';
import type { Database, SqlClient } from '../../../platform/db/client.js';
import { requestIdFor } from '../../../platform/http/request-id.js';
import { stockFlowPort } from '../../../platform/services/registry.js';
import { takeDocumentNo } from '../../../platform/numbering/service.js';
import * as repo from '../repo.js';
import {
  assertIdOrDraft,
  resolveMasterdataDraft,
} from '../../masterdata/usecases/autocreate.js';
import { allocatePurchaseFees } from '../services/fee-allocation.js';
import { maskPurchaseOrderAmounts } from '../services/masking.js';

/**
 * 采购单 A 用例（D15 / D16 / D21 / D39 / D51 / D52 / D52.1 / D54 / D84）。
 *
 * - 权限：`purchase.read|create|update|delete`（scope = domain.action，D44）；
 * - 公司隔离（D15）：读改删由 repo 带可见公司集合，跨公司等同不存在；创建显式校验归属公司；
 * - 单号（D16）：创建时在业务事务内取号，格式 `A-<公司码4>-<日期8>-<流水4>`；
 * - 金额（D54）：一律 decimal 字符串；明细金额与单头合计都由 SQL 计算 / 聚合；
 * - 完成（D84）：费用按明细金额占比摊入行锁价，行金额合计为 0 时退化为按数量占比，
 *   末行承接余数；分摊口径与每行份额写进完成审计；
 * - 审计（D51）：create / update / cancel / complete 与业务同事务写；普通读不写（D54②）；
 * - AI（D52 / D52.1）：开单、取消属危险动作，AI 凭证默认拒绝；修改允许；
 * - 取消（D21）：复用 `assertCancelable`，已完成 / 已取消不可取消，有下游先取消下游；
 *   错账走冲正单据，不物理删除（D47）。
 */

const OBJECT_TYPE = 'purchase_order';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** 写操作的审计事件需要在事务内回填 companyId / 变更摘要（与 masterdata 同款）。 */
type MutableAuditEvent = { -readonly [K in keyof AuditEvent]: AuditEvent[K] };

export interface PurchaseOrderContext {
  readonly database: Database | null;
  readonly request: FastifyRequest;
}

export interface PurchaseOrderWriteContext extends PurchaseOrderContext {
  readonly reply: FastifyReply;
}

interface ParsedListQuery {
  readonly companyId?: string;
  readonly supplierId?: string;
  readonly supplierContactId?: string;
  readonly status?: PurchaseOrderStatus;
  readonly keyword?: string;
  readonly cursor?: CursorPayload;
  readonly limit?: number;
  readonly page?: number;
  readonly pageSize?: number;
  readonly sort?: 'orderNo' | 'totalAmount' | 'createdAt';
  readonly order?: 'asc' | 'desc';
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

function requireDatabase(ctx: PurchaseOrderContext, operationId: string): Database {
  const database = ctx.database;
  if (!database) {
    throw new AppError('NOT_IMPLEMENTED', `数据库未配置，${operationId} 不可用`, { operationId });
  }
  return database;
}

/** scope = domain.action（D50/D52）；权限引擎已在认证层合并岗位基线 ⊕ 个人覆盖 ∩ token scope。 */
function requireScope(
  principal: Principal,
  action: 'read' | 'create' | 'update' | 'approve' | 'ship' | 'delete',
): void {
  if (!allowsScope(principal.scope, 'purchase', action)) {
    throw new AppError('FORBIDDEN', `缺少 purchase.${action} 权限`);
  }
}

/**
 * D106：动作判权 = 有权限点 **或** 自己就是这张单的经手人。
 *
 * 「或负责人」这一半不需要额外配置：能开单说明预设里给了 create，那自己开的单
 * 就该能改、能发、能确认 —— 否则会出现「开得了单却推进不了」的死态（D106 之前
 * 采购的发货、收货连经手人都得等老板，就是这个死态）。
 * 权限点那一半留给管理者：要把别人的单推到终态，走显式授权。
 */
function requireScopeOrHandler(
  principal: Principal,
  action: 'read' | 'create' | 'update' | 'approve' | 'ship' | 'delete',
  handlerId: string,
): void {
  if (allowsScope(principal.scope, 'purchase', action)) return;
  if (handlerId === principal.actorId) return;
  throw new AppError('FORBIDDEN', `缺少 purchase.${action} 权限，且这张单不是你的`);
}

/**
 * D106：列表的 `scope` 解析成 handlerId。
 *
 * 默认值按权限走而不是按参数 —— 前端漏传的后果应该是「少看几张」而不是「全员互看」。
 * 显式传 `all` 但没有 `purchase.read_all` 直接 403。
 */
function resolveScopeHandlerId(
  principal: Principal,
  requested: 'mine' | 'all' | undefined,
): string | undefined {
  const canReadAll = allowsScope(principal.scope, 'purchase', 'read_all');
  const scope = requested ?? (canReadAll ? 'all' : 'mine');
  if (scope === 'all' && !canReadAll) {
    throw new AppError('FORBIDDEN', '缺少 purchase.read_all 权限，不能看全部单据');
  }
  return scope === 'mine' ? principal.actorId : undefined;
}

/** D15：创建必须落在调用者可见公司集合内（服务端判定，前端传参不能放大）。 */
function assertCompanyVisible(principal: Principal, companyId: string): void {
  if (!principal.companyIds.includes(companyId)) {
    throw new AppError('FORBIDDEN', '调用者对该采购单所属公司无权限', { companyId });
  }
}

/**
 * AI 不得直接执行危险动作（D52① / D52.1 / D54⑥）。
 * 契约里开单与取消均为 `ai.policy = forbid`；修改允许，不经过这里。
 */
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
      '撤销采购发货必须提供 X-Reason',
      { header: 'X-Reason' },
    );
  }
  if (normalized.length > REVOKE_REASON_MAX_LENGTH) {
    throw new AppError(
      'VALIDATION_FAILED',
      `撤销采购发货原因不能超过 ${REVOKE_REASON_MAX_LENGTH} 字`,
      {
        header: 'X-Reason',
        maxLength: REVOKE_REASON_MAX_LENGTH,
        actualLength: normalized.length,
      },
    );
  }
  return normalized;
}

function issuesOf(error: { issues: readonly { path: PropertyKey[]; message: string }[] }): unknown[] {
  return error.issues.map((issue) => ({
    path: issue.path.map(String).join('.'),
    message: issue.message,
  }));
}

function parseListQuery(
  request: FastifyRequest,
  principal: Principal,
): ParsedListQuery {
  const parsed = PurchaseOrderListQuerySchema.safeParse(request.query);
  if (!parsed.success) {
    throw new AppError('VALIDATION_FAILED', '查询参数不合法', { issues: issuesOf(parsed.error) });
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
    supplierId: parsed.data.supplierId,
    supplierContactId: parsed.data.supplierContactId,
    status: parsed.data.status,
    keyword: parsed.data.keyword,
    cursor,
    // 不在这里 clamp：留 undefined 给 resolvePaging 区分「没传 limit」与「传了 limit」，
    // 前者是页码模式默认 20，后者是游标模式默认 50（老调用方行为）。
    limit: parsed.data.limit,
    page: parsed.data.page,
    pageSize: parsed.data.pageSize,
    sort: parsed.data.sort,
    order: parsed.data.order,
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

function parseCreateInput(body: unknown): PurchaseOrderCreateInput {
  const parsed = PurchaseOrderCreateInputSchema.safeParse(body);
  if (!parsed.success) {
    throw new AppError('VALIDATION_FAILED', '请求体不合法', { issues: issuesOf(parsed.error) });
  }
  return parsed.data;
}

function parseUpdateInput(body: unknown): PurchaseOrderUpdateInput {
  const parsed = PurchaseOrderUpdateInputSchema.safeParse(body);
  if (!parsed.success) {
    throw new AppError('VALIDATION_FAILED', '请求体不合法', { issues: issuesOf(parsed.error) });
  }
  return parsed.data;
}

function parseShipInput(body: unknown): PurchaseOrderShipInput {
  const parsed = PurchaseOrderShipInputSchema.safeParse(body);
  if (!parsed.success) {
    throw new AppError('VALIDATION_FAILED', '请求体不合法', { issues: issuesOf(parsed.error) });
  }
  const seen = new Set<number>();
  for (const line of parsed.data.lines) {
    if (seen.has(line.lineNo)) {
      throw new AppError('VALIDATION_FAILED', '同一明细行不能重复指定去向', {
        lineNo: line.lineNo,
      });
    }
    seen.add(line.lineNo);
  }
  return parsed.data;
}

function purchaseBatchPlan(order: PurchaseOrder): {
  readonly products: Map<number, string>;
  readonly allocation: ReturnType<typeof allocatePurchaseFees>;
} {
  const products = new Map<number, string>();
  const allocationLines = order.lines.map((line) => {
    // 用视图回的行号，不再用数组下标：两者今天相等只是「插入时按顺序编号」的巧合，
    // 一旦某行被删/重排就会分叉，而发货入参是按行号定位的。
    const lineNo = line.lineNo;
    products.set(lineNo, line.productId);
    if (line.unitPrice === null || line.amount === null) {
      throw new AppError('VALIDATION_FAILED', '采购单入库需要看价权限');
    }
    return { lineNo, qty: line.qty, unitPrice: line.unitPrice };
  });
  const allocation = allocatePurchaseFees(
    allocationLines,
    order.fees.map((fee) => {
      if (fee.amount === null) {
        throw new AppError('INTERNAL_ERROR', '采购单费用金额读取异常');
      }
      return fee.amount;
    }),
  );
  return { products, allocation };
}

/** 强 ETag `"<version>"`；缺失 → 428，格式非法 → 409（与 masterdata 一致）。 */
function parseIfMatchVersion(request: FastifyRequest): number {
  const raw = headerValue(request, 'if-match');
  if (raw === undefined || raw.trim() === '') {
    throw new AppError('PRECONDITION_REQUIRED', '该操作必须携带 If-Match（强 ETag "<version>"）');
  }
  const match = /^"([0-9]+)"$/.exec(raw.trim());
  if (!match) {
    throw new AppError('VERSION_CONFLICT', 'If-Match 格式不合法，应为强 ETag "<version>"', {
      ifMatch: raw,
    });
  }
  return Number(match[1]);
}

function repoContext(tx: SqlClient, principal: Principal): repo.PurchaseOrderRepoContext {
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

/**
 * 采购单列表（普通读，不记审计 D54②）。
 * `keyword` 匹配单号或供应商名；不可见公司一律返回空列表（D15）。
 */
export async function listPurchaseOrders(ctx: PurchaseOrderContext): Promise<{
  items: PurchaseOrder[];
  total: number | null;
  page: number | null;
  pageSize: number | null;
  nextCursor: string | null;
}> {
  const principal = requirePrincipal(ctx.request);
  const database = requireDatabase(ctx, 'purchase.order.list.read');
  requireScope(principal, 'read');

  const query = parseListQuery(ctx.request, principal);

  const canViewPrice = allowsScope(principal.scope, 'purchase', 'view_price');
  const page = await withTenant(database, principal.tenantId, (tx) =>
    repo.listPurchaseOrders(repoContext(tx, principal), query),
  );
  return {
    items: page.items.map((order) =>
      maskPurchaseOrderAmounts(order, canViewPrice),
    ),
    total: page.total,
    page: page.page,
    pageSize: page.pageSize,
    nextCursor: page.nextCursor,
  };
}

/** 采购单详情（普通读，不记审计）；内嵌取消判定 cancelable（D21）。 */
export async function getPurchaseOrder(ctx: PurchaseOrderContext): Promise<PurchaseOrderDetail> {
  const principal = requirePrincipal(ctx.request);
  const database = requireDatabase(ctx, 'purchase.order.detail.read');
  requireScope(principal, 'read');

  const id = parseOrderId(ctx.request);
  const detail = await withTenant(database, principal.tenantId, async (tx) => {
    const order = await repo.getPurchaseOrder(repoContext(tx, principal), id);
    if (!order) return null;
    const downstream = await repo.hasDirectDownstream(repoContext(tx, principal), {
      id: order.id,
      companyId: order.companyId,
    });
    return { ...order, cancelable: canCancel(order.status, downstream) };
  });
  if (!detail) throw new AppError('NOT_FOUND', '采购单不存在');
  if (
    !allowsScope(principal.scope, 'purchase', 'read_all') &&
    detail.handlerId !== principal.actorId
  ) {
    throw new AppError('FORBIDDEN', '缺少 purchase.read_all 权限，且这张单不是你的');
  }

  const canViewPrice = allowsScope(principal.scope, 'purchase', 'view_price');
  await recordAmountDetailRead(database, {
    request: ctx.request,
    principal,
    domain: 'purchase',
    operationId: 'purchase.order.detail.read',
    objectType: OBJECT_TYPE,
    objectId: detail.id,
    companyId: detail.companyId,
  });
  return maskPurchaseOrderAmounts(detail, canViewPrice);
}

/** 开采购单：201 + 同事务取号 / 审计（D16 / D51）。 */
export async function createPurchaseOrder(
  ctx: PurchaseOrderWriteContext,
): Promise<PurchaseOrder> {
  const principal = requirePrincipal(ctx.request);
  const database = requireDatabase(ctx, 'purchase.order.create');
  requireScope(principal, 'create');
  assertHumanCredential(principal, '开采购单');

  const input = parseCreateInput(ctx.request.body);
  assertCompanyVisible(principal, input.companyId);
  // 供应商二选一（D100），口径同 E 单的客户。
  assertIdOrDraft('supplierId', input.supplierId, input.supplierDraft, '供应商');
  const { supplierDraft, ...orderInput } = input;

  const id = uuidv7();
  const audit = auditEventOf(ctx.request, principal, 'purchase.order.create', id, {
    companyId: input.companyId,
    supplierId: input.supplierId,
    handlerId: input.handlerId,
    lineCount: input.lines.length,
    feeCount: input.fees?.length ?? 0,
  });
  audit.companyId = input.companyId;

  const order = await withAudit(database, audit, async (tx) => {
    // 静默建档（D100）：同事务先建供应商，公司取本单 companyId。
    const supplierId =
      input.supplierId ??
      (
        await resolveMasterdataDraft(tx, principal, {
          kind: 'supplier',
          companyId: input.companyId,
          draft: supplierDraft!,
        })
      ).id;
    const orderNo = await takeDocumentNo(tx, 'A', input.companyId, new Date());
    const created = await repo.insertPurchaseOrder(repoContext(tx, principal), {
      ...orderInput,
      supplierId,
      id,
      orderNo,
    });
    audit.companyId = created.companyId;
    audit.changeSummary = {
      orderNo: created.orderNo,
      supplierId: created.supplierId,
      handlerId: created.handlerId,
      goodsAmount: created.goodsAmount,
      feeAmount: created.feeAmount,
      totalAmount: created.totalAmount,
      lineCount: created.lines.length,
      feeCount: created.fees.length,
    };
    return created;
  });

  ctx.reply.status(201);
  // D79：写路径返回的真实金额同样按看价权限脱敏（脱敏只发生在响应上）。
  return maskPurchaseOrderAmounts(
    order,
    allowsScope(principal.scope, 'purchase', 'view_price'),
  );
}

/** 修改采购单：If-Match 强 ETag；仅「进行中」可改；成功后回新 ETag（D4 / D51）。 */
export async function updatePurchaseOrder(
  ctx: PurchaseOrderWriteContext,
): Promise<PurchaseOrder> {
  const principal = requirePrincipal(ctx.request);
  const database = requireDatabase(ctx, 'purchase.order.update');

  const id = parseOrderId(ctx.request);
  const expectedVersion = parseIfMatchVersion(ctx.request);
  const input = parseUpdateInput(ctx.request.body);

  const audit = auditEventOf(ctx.request, principal, 'purchase.order.update', id, {
    changedFields: Object.keys(input),
  });

  const order = await withAudit(database, audit, async (tx) => {
    // D106：改单多一次读，只为拿 handlerId —— 换的是「采购改不了自己开的单」这个死态。
    const before = await repo.loadPurchaseOrderState(repoContext(tx, principal), id);
    if (!before) throw new AppError('NOT_FOUND', '采购单不存在');
    requireScopeOrHandler(principal, 'update', before.handlerId);
    const updated = await repo.updatePurchaseOrder(
      repoContext(tx, principal),
      id,
      input,
      expectedVersion,
    );
    if (!updated) throw new AppError('NOT_FOUND', '采购单不存在');
    audit.companyId = updated.companyId;
    audit.changeSummary = {
      changedFields: Object.keys(input),
      version: updated.version,
      goodsAmount: updated.goodsAmount,
      feeAmount: updated.feeAmount,
      totalAmount: updated.totalAmount,
    };
    return updated;
  });

  ctx.reply.header('ETag', etagOf(order.version));
  // D79：写路径返回的真实金额同样按看价权限脱敏（脱敏只发生在响应上）。
  return maskPurchaseOrderAmounts(
    order,
    allowsScope(principal.scope, 'purchase', 'view_price'),
  );
}

/**
 * 取消采购单：危险动作（AI 默认拒绝，D52①）；If-Match 强 ETag。
 * D21：已完成 / 已取消不可取消；有直接下游先取消下游；错账走冲正单据。
 */
export async function cancelPurchaseOrder(
  ctx: PurchaseOrderWriteContext,
): Promise<PurchaseOrder> {
  const principal = requirePrincipal(ctx.request);
  const database = requireDatabase(ctx, 'purchase.order.cancel');
  assertHumanCredential(principal, '取消采购单');

  const id = parseOrderId(ctx.request);
  const expectedVersion = parseIfMatchVersion(ctx.request);

  const state = await withTenant(database, principal.tenantId, (tx) =>
    repo.loadPurchaseOrderState(repoContext(tx, principal), id),
  );
  if (!state) throw new AppError('NOT_FOUND', '采购单不存在');
  // D106：取消是「本单动作」，经手人自己的单自己作废，不必等有 purchase.delete 的人。
  requireScopeOrHandler(principal, 'delete', state.handlerId);
  if (state.version !== expectedVersion) {
    throw new AppError('VERSION_CONFLICT', '采购单版本与 If-Match 不一致，请重新读取后重试', {
      expected: expectedVersion,
      current: state.version,
    });
  }

  const downstream = await withTenant(database, principal.tenantId, (tx) =>
    repo.hasDirectDownstream(repoContext(tx, principal), state),
  );
  // 复用单据框架口径：已完成 / 已取消 / 有下游分别给出稳定错误码。
  assertCancelable(state.status, downstream);

  const audit = auditEventOf(ctx.request, principal, 'purchase.order.cancel', id, {
    beforeStatus: state.status,
    afterStatus: '已取消',
  });

  const order = await withAudit(database, audit, async (tx) => {
    const cancelled = await repo.cancelPurchaseOrder(
      repoContext(tx, principal),
      id,
      expectedVersion,
    );
    if (!cancelled) throw new AppError('NOT_FOUND', '采购单不存在');
    audit.companyId = cancelled.companyId;
    audit.changeSummary = {
      beforeStatus: state.status,
      afterStatus: cancelled.status,
      version: cancelled.version,
    };
    return cancelled;
  });

  ctx.reply.header('ETag', etagOf(order.version));
  // D79：写路径返回的真实金额同样按看价权限脱敏（脱敏只发生在响应上）。
  return maskPurchaseOrderAmounts(
    order,
    allowsScope(principal.scope, 'purchase', 'view_price'),
  );
}

/**
 * 完成采购单（D84 / D5）：逐行建入库批次并锁成本。
 *
 * 锁价不再是明细单价，而是「行金额 + 该行分摊费用」÷ 数量：
 * - 费用按行金额占比摊，末行承接余数（`SUM(share) = feeTotal`）；
 * - 行金额合计为 0 时退化为按数量占比；
 * - 数量为 0 的行跳过（不建批次、不参与分摊）。
 *
 * 权限 `purchase.update`；AI 默认禁止（会锁定库存与成本）。整单在一个事务里完成，
 * 任一环节失败整体回滚；返回的响应仍按 D79 脱敏。
 */
export async function completePurchaseOrder(ctx: PurchaseOrderWriteContext): Promise<PurchaseOrder> {
  const principal = requirePrincipal(ctx.request);
  const database = requireDatabase(ctx, 'purchase.order.complete');
  assertHumanCredential(principal, '完成采购单');
  const id = parseOrderId(ctx.request);
  const expectedVersion = parseIfMatchVersion(ctx.request);
  const audit = auditEventOf(ctx.request, principal, 'purchase.order.complete', id, {});
  return withAudit(database, audit, async (tx) => {
    const context = repoContext(tx, principal);
    const state = await repo.loadPurchaseOrderState(context, id);
    if (!state) throw new AppError('NOT_FOUND', '采购单不存在');
    // D106：完成会锁成本，判权按「purchase.approve 或本单经手人」。
    requireScopeOrHandler(principal, 'approve', state.handlerId);
    if (state.version !== expectedVersion) throw new AppError('VERSION_CONFLICT', '采购单版本与 If-Match 不一致');
    if (state.status !== '进行中') throw new AppError('VALIDATION_FAILED', '只有进行中的采购单可以完成');
    const order = await repo.getPurchaseOrder(context, id);
    if (!order) throw new AppError('NOT_FOUND', '采购单不存在');
    const { products, allocation } = purchaseBatchPlan(order);
    for (const line of allocation.lines) {
      const productId = products.get(line.lineNo);
      if (productId === undefined) {
        throw new AppError('INTERNAL_ERROR', '采购单费用分摊行与明细行不匹配', { lineNo: line.lineNo });
      }
      await stockFlowPort().createBatch(tx, {
        tenantId: principal.tenantId, companyId: order.companyId, productId,
        qty: line.qty, lockedUnitCost: line.adjustedUnitCost, custodianId: order.handlerId!,
        sourceDocType: 'A', sourceDocId: id, handledBy: principal.employeeId,
      });
    }
    const completed = await repo.completePurchaseOrder(context, id, expectedVersion);
    if (!completed) throw new AppError('NOT_FOUND', '采购单不存在');
    audit.companyId = completed.companyId;
    audit.changeSummary = {
      beforeStatus: state.status,
      afterStatus: completed.status,
      version: completed.version,
      // D84：审计保留分摊口径与每行明细，事后可从「费用总额 + 各行份额 + 摊后单价」反推成本。
      feeAllocation: {
        basis: allocation.basis,
        feeTotal: allocation.feeTotal,
        lines: allocation.lines.map((line) => ({
          lineNo: line.lineNo,
          qty: line.qty,
          unitPrice: line.unitPrice,
          feeShare: line.feeShare,
          adjustedUnitCost: line.adjustedUnitCost,
        })),
      },
    };
    ctx.reply.header('ETag', etagOf(completed.version));
    return maskPurchaseOrderAmounts(completed, allowsScope(principal.scope, 'purchase', 'view_price'));
  });
}

/** 采购发货：进行中 → 在途；仓库去向建在途批次，直发加工厂记持有人。 */
export async function shipPurchaseOrder(ctx: PurchaseOrderWriteContext): Promise<PurchaseOrder> {
  const principal = requirePrincipal(ctx.request);
  const database = requireDatabase(ctx, 'purchase.order.ship');
  assertHumanCredential(principal, '采购发货');
  const id = parseOrderId(ctx.request);
  const expectedVersion = parseIfMatchVersion(ctx.request);
  const input = parseShipInput(ctx.request.body);
  const audit = auditEventOf(ctx.request, principal, 'purchase.order.ship', id, {});

  const shipped = await withAudit(database, audit, async (tx) => {
    const context = repoContext(tx, principal);
    const state = await repo.loadPurchaseOrderState(context, id);
    if (!state) throw new AppError('NOT_FOUND', '采购单不存在');
    // D106：发货判权按「purchase.ship 或本单经手人」—— 能开单的人该能自己把货发出去。
    requireScopeOrHandler(principal, 'ship', state.handlerId);
    if (state.version !== expectedVersion) {
      throw new AppError('VERSION_CONFLICT', '采购单版本与 If-Match 不一致', {
        expected: expectedVersion,
        current: state.version,
      });
    }
    if (state.status !== '进行中') {
      throw new AppError('STATE_CONFLICT', '只有进行中的采购单可以发货', {
        status: state.status,
      });
    }
    const order = await repo.getPurchaseOrder(context, id);
    if (!order) throw new AppError('NOT_FOUND', '采购单不存在');
    if (!order.handlerId) {
      throw new AppError('INTERNAL_ERROR', '采购单缺少经手人，无法建在途批次');
    }

    const requested = new Map(input.lines.map((line) => [line.lineNo, line]));
    // 用「这张单真实存在的行号」判定，而不是 `lineNo <= lines.length`：
    // 行号一旦有空洞，后者会放行一个不存在的行，且下面遍历时静默丢掉它。
    const knownLineNos = new Set(order.lines.map((line) => line.lineNo));
    for (const lineNo of requested.keys()) {
      if (!knownLineNos.has(lineNo)) {
        throw new AppError('VALIDATION_FAILED', '发货明细行不存在', { lineNo });
      }
    }
    const directions = order.lines.map((line) => {
      const lineNo = line.lineNo;
      const explicit = requested.get(lineNo);
      const transitTo = explicit?.transitTo ?? line.transitTo ?? 'warehouse';
      const processorId =
        transitTo === 'processor'
          ? explicit?.processorId ?? line.processorId
          : undefined;
      if (transitTo === 'processor' && processorId === undefined) {
        throw new AppError('VALIDATION_FAILED', '直发加工厂必须填写 processorId', { lineNo });
      }
      return { lineNo, transitTo, processorId };
    });
    await repo.assertProcessorsInCompany(
      context,
      directions.flatMap((line) => (line.processorId ? [line.processorId] : [])),
      order.companyId,
    );

    const { products, allocation } = purchaseBatchPlan(order);
    const transitBatches: Array<{
      lineNo: number;
      batchId: string;
      batchNo: string;
      transitTo: 'warehouse' | 'processor';
      processorId: string | null;
    }> = [];
    // 按行号取去向，不用 `directions[lineNo - 1]`：下标只是一条「行号连续」的隐含假设。
    const directionByLineNo = new Map(directions.map((line) => [line.lineNo, line]));
    for (const line of allocation.lines) {
      const productId = products.get(line.lineNo);
      const direction = directionByLineNo.get(line.lineNo);
      if (!productId || !direction) {
        throw new AppError('INTERNAL_ERROR', '采购发货行映射缺失', { lineNo: line.lineNo });
      }
      if (line.qty === '0') continue;
      const batch = await stockFlowPort().createTransitBatch(tx, {
        tenantId: principal.tenantId,
        companyId: order.companyId,
        productId,
        qty: line.qty,
        lockedUnitCost: line.adjustedUnitCost,
        custodianId: order.handlerId,
        sourceDocType: 'A',
        sourceDocId: id,
        handledBy: principal.employeeId,
        heldByProcessorId: direction.processorId ?? null,
      });
      transitBatches.push({
        lineNo: line.lineNo,
        batchId: batch.batchId,
        batchNo: batch.batchNo,
        transitTo: direction.transitTo,
        processorId: direction.processorId ?? null,
      });
    }

    const result = await repo.shipPurchaseOrder(context, id, expectedVersion, directions);
    if (!result) throw new AppError('NOT_FOUND', '采购单不存在');
    audit.companyId = result.companyId;
    audit.changeSummary = {
      beforeStatus: state.status,
      afterStatus: result.status,
      version: result.version,
      transitBatches,
      feeAllocation: allocation.lines,
    };
    return result;
  });

  ctx.reply.header('ETag', etagOf(shipped.version));
  return maskPurchaseOrderAmounts(
    shipped,
    allowsScope(principal.scope, 'purchase', 'view_price'),
  );
}

/** 撤销采购发货：清掉在途批次并回到进行中；已有占用或到货后不可撤。 */
export async function revokePurchaseOrderShip(
  ctx: PurchaseOrderWriteContext,
): Promise<PurchaseOrder> {
  const principal = requirePrincipal(ctx.request);
  const database = requireDatabase(ctx, 'purchase.order.ship.revoke');
  assertHumanCredential(principal, '撤销采购发货');
  const id = parseOrderId(ctx.request);
  const expectedVersion = parseIfMatchVersion(ctx.request);
  // 校验在 withAudit 之前：失败就不开事务，不留「已撤销但没原因」的行。
  const reason = requireRevokeReason(ctx.request.auditReason);
  const audit = auditEventOf(ctx.request, principal, 'purchase.order.ship.revoke', id, {});

  const order = await withAudit(database, audit, async (tx) => {
    const context = repoContext(tx, principal);
    const state = await repo.loadPurchaseOrderState(context, id);
    if (!state) throw new AppError('NOT_FOUND', '采购单不存在');
    // D106：撤销发货是发货的逆向操作，判权口径与发货一致（purchase.ship 或本单经手人）。
    requireScopeOrHandler(principal, 'ship', state.handlerId);
    if (state.version !== expectedVersion) {
      throw new AppError('VERSION_CONFLICT', '采购单版本与 If-Match 不一致', {
        expected: expectedVersion,
        current: state.version,
      });
    }
    if (state.status !== '在途') {
      throw new AppError('STATE_CONFLICT', '只有「在途」的采购单可以撤销发货', {
        status: state.status,
        reason: 'NOT_IN_TRANSIT',
      });
    }
    await stockFlowPort().revokeTransitBySource(tx, {
      tenantId: principal.tenantId,
      companyId: state.companyId,
      sourceDocType: 'A',
      sourceDocId: id,
      handledBy: principal.employeeId,
    });
    const result = await repo.revokePurchaseOrderShip(context, id, expectedVersion);
    if (!result) throw new AppError('NOT_FOUND', '采购单不存在');
    audit.companyId = result.companyId;
    audit.changeSummary = {
      beforeStatus: state.status,
      afterStatus: result.status,
      version: result.version,
      reason,
    };
    return result;
  });

  ctx.reply.header('ETag', etagOf(order.version));
  return maskPurchaseOrderAmounts(
    order,
    allowsScope(principal.scope, 'purchase', 'view_price'),
  );
}

/** 采购到货确认：在途批次转可用，状态推进到已完成。 */
export async function receivePurchaseOrder(
  ctx: PurchaseOrderWriteContext,
): Promise<PurchaseOrder> {
  const principal = requirePrincipal(ctx.request);
  const database = requireDatabase(ctx, 'purchase.order.receive');
  assertHumanCredential(principal, '采购到货确认');
  const id = parseOrderId(ctx.request);
  const expectedVersion = parseIfMatchVersion(ctx.request);
  const audit = auditEventOf(ctx.request, principal, 'purchase.order.receive', id, {});

  const order = await withAudit(database, audit, async (tx) => {
    const context = repoContext(tx, principal);
    const state = await repo.loadPurchaseOrderState(context, id);
    if (!state) throw new AppError('NOT_FOUND', '采购单不存在');
    // D106：到货确认与完成同为审批动作，判权按「purchase.approve 或本单经手人」。
    requireScopeOrHandler(principal, 'approve', state.handlerId);
    if (state.version !== expectedVersion) {
      throw new AppError('VERSION_CONFLICT', '采购单版本与 If-Match 不一致', {
        expected: expectedVersion,
        current: state.version,
      });
    }
    if (state.status !== '在途') {
      throw new AppError('STATE_CONFLICT', '只有「在途」的采购单可以到货确认', {
        status: state.status,
        reason: 'NOT_IN_TRANSIT',
      });
    }
    await stockFlowPort().receiveTransitBySource(tx, {
      tenantId: principal.tenantId,
      companyId: state.companyId,
      sourceDocType: 'A',
      sourceDocId: id,
      handledBy: principal.employeeId,
    });
    const result = await repo.receivePurchaseOrder(context, id, expectedVersion);
    if (!result) throw new AppError('NOT_FOUND', '采购单不存在');
    audit.companyId = result.companyId;
    audit.changeSummary = {
      beforeStatus: state.status,
      afterStatus: result.status,
      version: result.version,
    };
    return result;
  });

  ctx.reply.header('ETag', etagOf(order.version));
  return maskPurchaseOrderAmounts(
    order,
    allowsScope(principal.scope, 'purchase', 'view_price'),
  );
}
