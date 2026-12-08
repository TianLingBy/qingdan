// #600 第2片：整户暂停/恢复 + 真实统计。
// 写入只走可选专用池（qingdan_tenant_writer 固定函数），鉴权与统计走主连接；未配置写池即拒绝。
import {
  AppError,
  DeveloperTenantStatusSchema,
  DeveloperTenantSummarySchema,
  DeveloperTenantStatusInputSchema,
  type DeveloperTenantStatus,
  type DeveloperTenantStatusInput,
  type DeveloperTenantSummary,
} from '@qingdan/contracts';
import type { FastifyRequest } from 'fastify';
import { withTenant } from '../../platform/auth/tenant-context.js';
import type { Database } from '../../platform/db/client.js';
import { requestIdFor } from '../../platform/http/request-id.js';
import { requireAdminScope } from './auth.js';

interface PgError {
  code?: string;
}

export async function summarizeTenant(
  db: Database,
  request: FastifyRequest,
  tenantId: string,
): Promise<DeveloperTenantSummary> {
  await requireAdminScope(db, request, 'developer_customer_accounts.read');
  const tenant = await db.query<{ id: string; version: number }>(
    'SELECT id,version FROM tenant WHERE id=$1',
    [tenantId],
  );
  if (tenant.rows.length === 0) throw new AppError('NOT_FOUND', '目标客户不存在');
  const counts = await withTenant(db, tenantId, (tx) =>
    tx.query<{ total: number; active: number; disabled: number }>(
      `SELECT count(*)::int AS total,
              count(*) FILTER (WHERE status='在职')::int AS active,
              count(*) FILTER (WHERE status='停用')::int AS disabled
         FROM employee WHERE tenant_id=$1`,
      [tenantId],
    ),
  );
  return DeveloperTenantSummarySchema.parse({
    tenantId,
    version: tenant.rows[0]!.version,
    totalEmployees: counts.rows[0]!.total,
    activeEmployees: counts.rows[0]!.active,
    disabledEmployees: counts.rows[0]!.disabled,
  });
}

export async function setTenantStatus(
  db: Database,
  tenantWriteDb: Database | null,
  request: FastifyRequest,
  tenantId: string,
  version: number,
  input: DeveloperTenantStatusInput,
): Promise<DeveloperTenantStatus> {
  const session = await requireAdminScope(db, request, 'developer_tenants.update');
  if (!tenantWriteDb) {
    throw new AppError('NOT_IMPLEMENTED', '未配置整户专用写通道，暂不可变更整户状态');
  }
  const { status } = DeveloperTenantStatusInputSchema.parse(input);
  if (!Number.isSafeInteger(version) || version < 1) {
    throw new AppError('VERSION_CONFLICT', 'If-Match 必须给出正整数版本');
  }
  try {
    const {
      rows: [row],
    } = await tenantWriteDb.query<{ result: unknown }>(
      `SELECT developer_set_tenant_status($1::uuid,$2::uuid,$3::uuid,$4::text,$5::int,$6::text,$7::text) AS result`,
      [session.id, session.sessionId, tenantId, status, version, requestIdFor(request), request.auditSource ?? 'api'],
    );
    return DeveloperTenantStatusSchema.parse(row!.result);
  } catch (error) {
    const code = (error as PgError).code;
    if (code === '42501') throw new AppError('FORBIDDEN', '未授予整户状态变更权限');
    if (code === '40001') throw new AppError('VERSION_CONFLICT', '整户版本与 If-Match 不一致，请刷新后重试');
    if (code === 'P0002') throw new AppError('NOT_FOUND', '目标客户不存在');
    if (code === '42883' || code === '42P01') throw new AppError('NOT_IMPLEMENTED', '整户专用写通道未安装');
    throw error;
  }
}
