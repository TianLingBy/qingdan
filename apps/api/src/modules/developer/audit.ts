// #659 第四阶段：平台运维审计只读列表（固定投影函数 + 脱敏 + 访问审计）。
//
// 边界：
// - 独立 developer_audit.read；handler 已 requireAdminScope，事务内固定投影函数再次复核真实会话/授权；
// - 仅 tenant_id IS NULL + actor_type='platform' + 真实动作白名单；不读员工业务日志或其他平台事件；
// - 投影函数不返回原始 changes/actor_id/会话/IP/UA/reason/手机号/目标 id，只解析已知管理员显示名或固定文字；
// - 有界游标分页 + result 筛选；访问本身写平台脱敏审计（同事务，失败回滚）。
import {
  AppError,
  DeveloperAuditEventPageSchema,
  DeveloperAuditQuerySchema,
  clampLimit,
  decodeCursor,
  encodeCursor,
} from '@qingdan/contracts';
import type { FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { Database } from '../../platform/db/client.js';
import { requestIdFor } from '../../platform/http/request-id.js';
import { auditDeveloper } from './accounts.js';

export interface AuditListSession {
  readonly id: string;
  readonly sessionId: string;
}

interface AuditProjectionRow {
  row_id: string;
  cursor_at: string;
  occurred_at: Date | string;
  event_action: string;
  event_result: 'success' | 'fail';
  operator_kind: 'admin' | 'ops_cli' | 'unknown';
  operator_display_name: string;
  target_type: string;
  summary_code: string;
}

export async function listDeveloperAuditEvents(
  db: Database,
  request: FastifyRequest,
  session: AuditListSession,
  rawQuery: unknown,
) {
  const parsed = DeveloperAuditQuerySchema.safeParse(rawQuery ?? {});
  if (!parsed.success) throw new AppError('VALIDATION_FAILED', '查询参数不合法');
  const query = parsed.data;
  const limit = clampLimit(query.limit);
  const cursor = query.cursor ? decodeCursor(query.cursor) : null;
  if (cursor && !z.string().uuid().safeParse(cursor.id).success) {
    throw new AppError('VALIDATION_FAILED', 'cursor 不合法');
  }

  try {
    return await db.transaction(async (tx) => {
      const { rows } = await tx.query<AuditProjectionRow>(
        `SELECT row_id, cursor_at, occurred_at, event_action, event_result,
                operator_kind, operator_display_name, target_type, summary_code
           FROM developer_audit_list(
             $1::uuid, $2::uuid, $3::timestamptz, $4::uuid, $5::text, $6::int
           )`,
        [
          session.id,
          session.sessionId,
          cursor?.createdAt ?? null,
          cursor?.id ?? null,
          query.result ?? null,
          limit + 1,
        ],
      );
      const pageRows = rows.slice(0, limit);
      const last = pageRows.at(-1);
      const parsedPage = DeveloperAuditEventPageSchema.safeParse({
        items: pageRows.map((row) => ({
          occurredAt: new Date(row.occurred_at).toISOString(),
          action: row.event_action,
          result: row.event_result,
          operator: { kind: row.operator_kind, displayName: row.operator_display_name },
          targetType: row.target_type,
          summaryCode: row.summary_code,
        })),
        nextCursor:
          rows.length > limit && last
            ? encodeCursor({ createdAt: last.cursor_at, id: last.row_id })
            : null,
      });
      if (!parsedPage.success) throw new AppError('INTERNAL_ERROR');

      await auditDeveloper(tx, {
        actorId: session.id,
        sessionId: session.sessionId,
        requestId: requestIdFor(request),
        source: request.auditSource,
        action: 'developer_audit.event.list',
        objectType: 'audit_log',
        changes: { count: parsedPage.data.items.length },
      });
      return parsedPage.data;
    });
  } catch (error) {
    if (error instanceof AppError) throw error;
    const code = (error as { code?: string }).code;
    if (code === '42501') throw new AppError('FORBIDDEN', '未授予平台运维审计读取权限');
    if (code === '22023') throw new AppError('VALIDATION_FAILED', '查询参数不合法');
    if (code === '42883' || code === '42P01') {
      throw new AppError('NOT_IMPLEMENTED', '运维审计投影函数未安装');
    }
    throw new AppError('INTERNAL_ERROR');
  }
}
