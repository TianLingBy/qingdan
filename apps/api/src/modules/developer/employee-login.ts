// #659 第三阶段：员工登录状态与最近实际成功登录记录只读服务。
//
// 边界：
// - 仅显式 developer_employee_login.read 且 developer_customer_accounts.read 可读；
// - 服务在事务内复核真实开发者会话与两项授权，再设本事务 app.tenant_id 只读该户；
// - 只按当前名册 tenantId / employeeId 对应，不做跨户、全表或按员工 N+1 查询；
// - 密码状态与成功登录分开：成功登录只认真实员工 session（tenant_id + employee_id）的
//   issued_at（含已撤销与过期），绝不按手机号或 password_login_attempt 判定；
// - 状态行与历史记录严格最小投影，响应不含密码/哈希、IP、UA、会话标识或变更详情；
// - 成功读取与脱敏审计在同一事务；失败由路由层统一记失败审计。
import {
  AppError,
  DeveloperEmployeeLoginRecordListSchema,
  DeveloperEmployeeLoginRecordsQuerySchema,
  DeveloperEmployeeLoginStatusPageSchema,
  DeveloperEmployeeLoginStatusQuerySchema,
  clampLimit,
  decodeCursor,
  encodeCursor,
  type DeveloperEmployeeLoginRecordList,
  type DeveloperEmployeeLoginRecordStatus,
  type DeveloperEmployeeLoginStatus,
  type DeveloperEmployeeLoginStatusPage,
  type EmployeeLoginPasswordState,
} from '@qingdan/contracts';
import type { FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { Database, SqlClient } from '../../platform/db/client.js';
import { requestIdFor } from '../../platform/http/request-id.js';
import { auditDeveloper } from './accounts.js';
import { requireAdminScope } from './auth.js';

const STATUS_LIST_ACTION = 'developer_employee_login.status.list';
const RECORD_LIST_ACTION = 'developer_employee_login.record.list';

interface ActorRecheckRow {
  can_read_employee_login: boolean;
  can_read_customer_accounts: boolean;
}

async function recheckReadActor(
  tx: SqlClient,
  actor: { id: string; sessionId: string },
): Promise<void> {
  const {
    rows: [row],
  } = await tx.query<ActorRecheckRow>(
    `SELECT a.can_read_employee_login, a.can_read_customer_accounts
       FROM admin_session s
       JOIN admin_account a ON a.id = s.account_id
      WHERE s.id = $1
        AND s.account_id = $2
        AND s.revoked_at IS NULL
        AND s.expires_at > clock_timestamp()
        AND a.status = 'active'
      FOR SHARE OF s, a`,
    [actor.sessionId, actor.id],
  );
  if (!row) throw new AppError('UNAUTHENTICATED');
  if (!row.can_read_employee_login || !row.can_read_customer_accounts) {
    throw new AppError('FORBIDDEN', '缺少员工登录状态读取所需授权');
  }
}

interface LoginStatusRow {
  id: string;
  tenant_id: string;
  name: string;
  status: '在职' | '停用';
  is_owner: boolean;
  version: number;
  phone_masked: string;
  cursor_at: string;
  password_state: EmployeeLoginPasswordState;
  temp_expires_at: Date | string | null;
  last_successful_login_at: Date | string | null;
  last_seen_at: Date | string | null;
}

interface LoginRecordRow {
  issued_at: Date | string;
  status: DeveloperEmployeeLoginRecordStatus;
}

function isoOf(value: Date | string): string {
  return new Date(value).toISOString();
}

function isoOrNull(value: Date | string | null): string | null {
  return value === null ? null : isoOf(value);
}

function mapStatusRow(row: LoginStatusRow): DeveloperEmployeeLoginStatus {
  const lastSuccessfulLoginAt = isoOrNull(row.last_successful_login_at);
  return {
    id: row.id,
    tenantId: row.tenant_id,
    name: row.name,
    phoneMasked: row.phone_masked,
    status: row.status,
    isOwner: row.is_owner,
    version: row.version,
    passwordState: row.password_state,
    passwordExpiresAt: isoOrNull(row.temp_expires_at),
    hasSuccessfulLogin: lastSuccessfulLoginAt !== null,
    lastSuccessfulLoginAt,
    lastSeenAt: isoOrNull(row.last_seen_at),
  };
}

/**
 * 按指定租户有界分页列出员工登录与密码状态。
 * 输出字段严格按契约最小投影；不含明文手机号、密码/哈希、IP、UA、会话标识。
 */
export async function listEmployeeLoginStatuses(
  db: Database,
  request: FastifyRequest,
  tenantId: string,
  rawQuery: unknown,
): Promise<DeveloperEmployeeLoginStatusPage> {
  if (!z.string().uuid().safeParse(tenantId).success) {
    throw new AppError('VALIDATION_FAILED', 'tenantId 不合法', { field: 'tenantId' });
  }
  const parsed = DeveloperEmployeeLoginStatusQuerySchema.safeParse(rawQuery ?? {});
  if (!parsed.success) throw new AppError('VALIDATION_FAILED', '查询参数不合法');
  const query = parsed.data;
  const limit = clampLimit(query.limit);
  const cursor = query.cursor ? decodeCursor(query.cursor) : null;
  if (cursor && !z.string().uuid().safeParse(cursor.id).success) {
    throw new AppError('VALIDATION_FAILED', 'cursor 不合法');
  }
  const keyword = query.keyword ?? null;

  const session = await requireAdminScope(db, request, 'developer_employee_login.read');
  await requireAdminScope(db, request, 'developer_customer_accounts.read');

  return db.transaction(async (tx) => {
    await tx.query("SELECT set_config('app.tenant_id', $1, true)", [tenantId]);
    await recheckReadActor(tx, session);
    const tenant = await tx.query('SELECT id FROM tenant WHERE id = $1', [tenantId]);
    if (tenant.rows.length === 0) throw new AppError('NOT_FOUND', '目标客户不存在');

    const { rows } = await tx.query<LoginStatusRow>(
      `SELECT e.id, e.tenant_id, e.name, e.status, e.is_owner, e.version,
              left(e.phone, 3) || '****' || right(e.phone, 4) AS phone_masked,
              to_char(e.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_at,
              CASE
                WHEN ep.employee_id IS NULL THEN 'not_set'
                WHEN ep.must_change_password AND ep.password_expires_at IS NOT NULL
                     AND ep.password_expires_at <= now() THEN 'temporary_expired'
                WHEN ep.must_change_password THEN 'temporary_pending_change'
                ELSE 'changed'
              END AS password_state,
              CASE
                WHEN ep.employee_id IS NOT NULL AND ep.must_change_password
                THEN ep.password_expires_at
                ELSE NULL
              END AS temp_expires_at,
              last_login.last_successful_login_at,
              last_seen.last_seen_at
         FROM employee e
         LEFT JOIN employee_password ep
           ON ep.tenant_id = e.tenant_id AND ep.employee_id = e.id
         LEFT JOIN LATERAL (
           SELECT max(s.issued_at) AS last_successful_login_at
             FROM session s
            WHERE s.tenant_id = e.tenant_id AND s.employee_id = e.id
         ) last_login ON true
         LEFT JOIN LATERAL (
           SELECT max(s.last_seen_at) AS last_seen_at
             FROM session s
            WHERE s.tenant_id = e.tenant_id
              AND s.employee_id = e.id
              AND s.last_seen_at IS NOT NULL
         ) last_seen ON true
        WHERE e.tenant_id = $1::uuid
          AND ($2::timestamptz IS NULL OR (e.created_at, e.id) < ($2::timestamptz, $3::uuid))
          AND ($4::text IS NULL OR position(lower($4) in lower(e.name)) > 0)
        ORDER BY e.created_at DESC, e.id DESC
        LIMIT $5`,
      [tenantId, cursor?.createdAt ?? null, cursor?.id ?? null, keyword, limit + 1],
    );
    const page = rows.slice(0, limit);
    const last = page.at(-1);
    const result = DeveloperEmployeeLoginStatusPageSchema.safeParse({
      items: page.map(mapStatusRow),
      nextCursor:
        rows.length > limit && last ? encodeCursor({ createdAt: last.cursor_at, id: last.id }) : null,
    });
    if (!result.success) throw new AppError('INTERNAL_ERROR');

    await auditDeveloper(tx, {
      actorId: session.id,
      sessionId: session.sessionId,
      requestId: requestIdFor(request),
      source: request.auditSource,
      action: STATUS_LIST_ACTION,
      objectType: 'tenant',
      objectId: tenantId,
      changes: { count: result.data.items.length },
    });
    return result.data;
  });
}

/**
 * 按单一员工查看最近实际成功登录记录：只认员工 session 签发时间，包含已撤销/过期；
 * 历史记录只回 issuedAt 与必要会话状态，不返回会话标识/IP/UA/哈希。
 */
export async function listEmployeeLoginRecords(
  db: Database,
  request: FastifyRequest,
  tenantId: string,
  employeeId: string,
  rawQuery: unknown,
): Promise<DeveloperEmployeeLoginRecordList> {
  if (!z.string().uuid().safeParse(tenantId).success) {
    throw new AppError('VALIDATION_FAILED', 'tenantId 不合法', { field: 'tenantId' });
  }
  if (!z.string().uuid().safeParse(employeeId).success) {
    throw new AppError('VALIDATION_FAILED', 'employeeId 不合法', { field: 'employeeId' });
  }
  const parsed = DeveloperEmployeeLoginRecordsQuerySchema.safeParse(rawQuery ?? {});
  if (!parsed.success) throw new AppError('VALIDATION_FAILED', '查询参数不合法');
  const limit = clampLimit(parsed.data.limit);

  const session = await requireAdminScope(db, request, 'developer_employee_login.read');
  await requireAdminScope(db, request, 'developer_customer_accounts.read');

  return db.transaction(async (tx) => {
    await tx.query("SELECT set_config('app.tenant_id', $1, true)", [tenantId]);
    await recheckReadActor(tx, session);
    const tenant = await tx.query('SELECT id FROM tenant WHERE id = $1', [tenantId]);
    if (tenant.rows.length === 0) throw new AppError('NOT_FOUND', '目标客户不存在');
    const employee = await tx.query('SELECT id FROM employee WHERE id = $1 AND tenant_id = $2', [
      employeeId,
      tenantId,
    ]);
    if (employee.rows.length === 0) throw new AppError('NOT_FOUND', '目标客户下不存在该员工');

    const { rows } = await tx.query<LoginRecordRow>(
      `SELECT issued_at,
              CASE
                WHEN revoked_at IS NOT NULL THEN 'revoked'
                WHEN expires_at <= now() THEN 'expired'
                ELSE 'active'
              END AS status
         FROM session
        WHERE tenant_id = $1::uuid AND employee_id = $2::uuid
        ORDER BY issued_at DESC, id DESC
        LIMIT $3`,
      [tenantId, employeeId, limit],
    );
    const result = DeveloperEmployeeLoginRecordListSchema.safeParse({
      items: rows.map((row) => ({ issuedAt: isoOf(row.issued_at), status: row.status })),
    });
    if (!result.success) throw new AppError('INTERNAL_ERROR');

    await auditDeveloper(tx, {
      actorId: session.id,
      sessionId: session.sessionId,
      requestId: requestIdFor(request),
      source: request.auditSource,
      action: RECORD_LIST_ACTION,
      objectType: 'employee',
      objectId: employeeId,
      changes: { tenantId, count: result.data.items.length },
    });
    return result.data;
  });
}
