import { v7 as uuidv7 } from 'uuid';
import { ACTOR_TYPES, AUDIT_RESULTS, type AuditSource } from '@qingdan/contracts';
import { withTenant } from '../auth/tenant-context.js';
import type { Database, SqlClient } from '../db/client.js';

/**
 * 审计追加器（D51 / D55⑤）。
 *
 * 两段式：
 *   1. 业务事务内写 `audit_outbox`（`appendAudit`）——写失败 ⇒ 业务事务回滚，业务失败（F1，被 U5 覆盖）；
 *   2. 业务提交后 `flushAuditOutbox` 把 outbox 行搬到只追加的 `audit_log`（F2）。F2 物理上无法回滚业务，
 *      但**必须抛出**（宁可 500 也不漏记），并交给上层告警/对账。
 *
 * 失败路径（业务本身失败、无业务事务）用 `recordAuditFailure` 直接写 `result='fail'`。
 * 任何审计写入异常都不吞：没有 `try/catch` 兜底，异常原样上抛（D55⑤）。
 */

export type ActorType = (typeof ACTOR_TYPES)[number];
export type AuditResult = (typeof AUDIT_RESULTS)[number];

export interface AuditEvent {
  /** 省略时由追加器生成 UUIDv7；重试场景可显式传入以保幂等。 */
  readonly id?: string;
  readonly occurredAt?: Date;
  readonly tenantId: string | null;
  readonly companyId?: string | null;
  readonly actorType: ActorType;
  readonly actorId: string;
  readonly credentialId?: string | null;
  readonly source: AuditSource;
  readonly action: string;
  readonly objectType: string;
  readonly objectId?: string | null;
  readonly changeSummary?: Record<string, unknown> | null;
  readonly result: AuditResult;
  readonly errorCode?: string | null;
  readonly requestId: string;
  readonly ip?: string | null;
  readonly userAgent?: string | null;
  readonly reason?: string | null;
  readonly businessTxId?: string | null;
  readonly dryRun?: boolean;
}

const COLUMN_LIST = `id, occurred_at, tenant_id, company_id, actor_type, actor_id, credential_id,
  source, action, object_type, object_id, changes, result, error_code, request_id,
  ip, user_agent, reason, business_txn_id, dry_run`;

const INSERT_COLUMNS = `(${COLUMN_LIST})`;

function valuesOf(event: AuditEvent, id: string): unknown[] {
  return [
    id,
    event.occurredAt ?? new Date(),
    event.tenantId,
    event.companyId ?? null,
    event.actorType,
    event.actorId,
    event.credentialId ?? null,
    event.source,
    event.action,
    event.objectType,
    event.objectId ?? null,
    event.changeSummary ? JSON.stringify(event.changeSummary) : null,
    event.result,
    event.errorCode ?? null,
    event.requestId,
    event.ip ?? null,
    event.userAgent ?? null,
    event.reason ?? null,
    event.businessTxId ?? null,
    event.dryRun ?? false,
  ];
}

const PLACEHOLDERS = '($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20)';

/**
 * 无租户上下文（tenant_id IS NULL）的日志走 SECURITY DEFINER 函数：
 * audit_log 对 qingdan_app 是 FORCE RLS，未设 app.tenant_id 时直接 INSERT 会被拒。
 * 函数只接受 tenant_id IS NULL 的行；有租户的日志仍走 outbox 两段式。
 */
const UNSCOPED_CALL = `SELECT audit_append_unscoped(${Array.from(
  { length: 20 },
  (_, index) => `$${index + 1}`,
).join(', ')})`;

async function appendAuditUnscoped(client: SqlClient, event: AuditEvent, id: string): Promise<void> {
  await client.query(UNSCOPED_CALL, valuesOf(event, id));
}

/**
 * 在业务事务内写 outbox。**不捕获异常**：调用方事务因此回滚，业务随之失败。
 */
export async function appendAudit(tx: SqlClient, event: AuditEvent): Promise<string> {
  const id = event.id ?? uuidv7();
  await tx.query(`INSERT INTO audit_outbox ${INSERT_COLUMNS} VALUES ${PLACEHOLDERS}`, valuesOf(event, id));
  return id;
}

/**
 * 提交后把 outbox 行搬到 audit_log（幂等：已存在则跳过，再删除 outbox 行）。
 *
 * 失败直接抛出；**搬 0 行也抛出**（D55⑤：宁可 500，不许日志静默丢失）。
 * 必须在同一事务内设置 `app.tenant_id`——否则 RLS 下 outbox 一行都读不到，
 * 旧实现会把「读 0 行」当成「已被搬过」，导致业务成功而日志消失。
 */
export async function flushAuditOutbox(
  db: Database,
  auditId: string,
  tenantId: string | null,
): Promise<void> {
  await db.transaction(async (tx) => {
    if (tenantId) {
      await tx.query("SELECT set_config('app.tenant_id', $1, true)", [tenantId]);
    }
    const tenantFilter = tenantId ? 'AND tenant_id = $2' : 'AND tenant_id IS NULL';
    const params = tenantId ? [auditId, tenantId] : [auditId];

    // 租户日志：应用角色没有 audit_log 的 SELECT，不能走 INSERT…SELECT…ON CONFLICT+SELECT。
    // 固定 SECURITY DEFINER 函数只搬本租户这一行（幂等、缺行抛错），不扩共享角色表权限。
    if (tenantId) {
      const flushed = await tx.query<{ ok: boolean }>('SELECT public.audit_flush_tenant($1) AS ok', [auditId]);
      if (flushed.rows[0]?.ok !== true) {
        throw new Error(`审计搬运失败：${auditId} 未确认`);
      }
      return;
    }

    const inserted = await tx.query<{ id: string }>(
      `INSERT INTO audit_log ${INSERT_COLUMNS}
       SELECT ${COLUMN_LIST} FROM audit_outbox
       WHERE id = $1 ${tenantFilter}
       ON CONFLICT (id) DO NOTHING
       RETURNING id`,
      params,
    );
    const deleted = await tx.query<{ id: string }>(
      `DELETE FROM audit_outbox WHERE id = $1 ${tenantFilter} RETURNING id`,
      params,
    );

    // 幂等路径：outbox 行已经不存在，且 audit_log 里已有该 id ⇒ 之前搬过，正常返回。
    if (deleted.rows.length === 0 && inserted.rows.length === 0) {
      const existing = await tx.query<{ id: string }>('SELECT id FROM audit_log WHERE id = $1', [auditId]);
      if (existing.rows.length === 0) {
        throw new Error(
          `审计搬运失败：outbox 与 audit_log 都找不到 ${auditId}（可能是租户不匹配或数据被删）`,
        );
      }
    }
  });
}

/**
 * 记录一条**已发生的**操作日志（无业务写入需要同事务绑定，如登录 / 登出）。
 *
 * 语义与 `withAudit` 一致：
 *   有租户 → 事务内设置 `app.tenant_id` 写 outbox → 提交后 `flushAuditOutbox`；
 *   无租户（如未知手机号的失败登录）→ 走 `audit_append_unscoped`（SECURITY DEFINER）。
 * 任一步失败都抛出，绝不静默丢日志（D55⑤）。
 */
export async function recordAudit(db: Database, event: AuditEvent): Promise<string> {
  const id = event.id ?? uuidv7();
  const auditEvent = { ...event, id };

  if (event.tenantId === null) {
    await appendAuditUnscoped(db, auditEvent, id);
    return id;
  }

  await db.transaction(async (tx) => {
    await tx.query("SELECT set_config('app.tenant_id', $1, true)", [event.tenantId]);
    await appendAudit(tx, auditEvent);
  });
  await flushAuditOutbox(db, id, event.tenantId);
  return id;
}

/**
 * 直接写一条 `result='fail'` 的日志（无业务事务的失败路径）。
 *
 * `tenant_id IS NULL` → `audit_append_unscoped`（SECURITY DEFINER）；
 * 有租户 → 必须先 `set_config('app.tenant_id')`（`withTenant`），否则 audit_log 的
 * FORCE RLS 会让直接 INSERT 被 WITH CHECK 拒绝，失败请求的审计全部丢失。
 */
export async function recordAuditFailure(db: Database, event: AuditEvent): Promise<string> {
  const id = event.id ?? uuidv7();
  const failed = { ...event, result: 'fail' as const };
  if (event.tenantId === null) {
    await appendAuditUnscoped(db, failed, id);
    return id;
  }
  const values = valuesOf(failed, id);
  await withTenant(db, event.tenantId, async (tx) => {
    await tx.query(`INSERT INTO audit_log ${INSERT_COLUMNS} VALUES ${PLACEHOLDERS}`, values);
  });
  return id;
}

/**
 * 请求级「失败审计已落」标记。
 *
 * 少数用例（如登录）在抛错**之前**已自行记录失败审计；统一失败钩子据此跳过，
 * 避免同一次请求落两条 fail。只存内存引用，不影响日志语义。
 */
const FAILURE_AUDIT_RECORDED = new WeakSet<object>();

export function markFailureAuditRecorded(request: object): void {
  FAILURE_AUDIT_RECORDED.add(request);
}

export function wasFailureAuditRecorded(request: object): boolean {
  return FAILURE_AUDIT_RECORDED.has(request);
}

/**
 * 带审计的业务事务：
 *   BEGIN → work(tx) → 写 outbox → COMMIT → 搬 log。
 * 任何一步失败都抛出；前两步失败会回滚业务写入。
 */
export async function withAudit<T>(
  db: Database,
  event: AuditEvent,
  work: (tx: SqlClient) => Promise<T>,
): Promise<T> {
  const auditId = event.id ?? uuidv7();
  const value = await db.transaction(async (tx) => {
    // 有租户的日志：outbox 同样受 FORCE RLS 约束，必须先设置 app.tenant_id。
    if (event.tenantId) {
      await tx.query("SELECT set_config('app.tenant_id', $1, true)", [event.tenantId]);
    }
    const result = await work(tx);
    await appendAudit(tx, { ...event, id: auditId });
    return result;
  });
  // F2：业务已提交，这里失败无法回滚业务，但绝不吞异常（上层返回 500 + 告警/对账）。
  await flushAuditOutbox(db, auditId, event.tenantId);
  return value;
}
