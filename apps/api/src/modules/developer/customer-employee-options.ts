// #600 W3：新建员工表单的合法候选（该客户内启用的公司与岗位）。
//
// 边界：
// - 与新建端点同一授权点 `developer_customer_accounts.create`：没有 create 的人
//   既不能建员工，也不该看到候选；不借目录 read 或员工 principal；
// - 只回 id 与名称，不带权限、岗位 scope、金额或任何业务数据，不扩大业务数据权限；
// - 目标 tenantId 必须存在且只查该户：事务内显式 `app.tenant_id` + 每条 SQL 带 tenant_id；
// - 停用的公司/岗位不算“实际可选”，由前端在候选为空时禁提交并说明原因。
import { AppError } from '@qingdan/contracts';
import type { FastifyRequest } from 'fastify';
import { z } from 'zod';
import { withTenant } from '../../platform/auth/tenant-context.js';
import type { Database } from '../../platform/db/client.js';
import { requireAdminScope } from './auth.js';

export interface DeveloperEmployeeOptionItem {
  readonly id: string;
  readonly name: string;
}

export interface DeveloperEmployeeOptions {
  readonly companies: readonly DeveloperEmployeeOptionItem[];
  readonly positions: readonly DeveloperEmployeeOptionItem[];
}

interface OptionRow {
  id: string;
  name: string;
}

export async function listCustomerEmployeeOptions(
  db: Database,
  request: FastifyRequest,
  tenantId: string,
): Promise<{ session: { id: string; sessionId: string }; options: DeveloperEmployeeOptions }> {
  // 先鉴权：候选与新建共用 create 授予，避免“只读能看候选”的越权面。
  const session = await requireAdminScope(db, request, 'developer_customer_accounts.create');
  if (!z.string().uuid().safeParse(tenantId).success) {
    throw new AppError('VALIDATION_FAILED', 'tenantId 不合法', { field: 'tenantId' });
  }
  const tenant = await db.query('SELECT id FROM tenant WHERE id = $1', [tenantId]);
  if (tenant.rows.length === 0) throw new AppError('NOT_FOUND', '目标客户不存在');

  const options = await withTenant(db, tenantId, async (tx) => {
    const companies = await tx.query<OptionRow>(
      `SELECT id,name FROM company
        WHERE tenant_id = $1 AND status = '启用'
        ORDER BY code,id`,
      [tenantId],
    );
    const positions = await tx.query<OptionRow>(
      `SELECT id,name FROM position
        WHERE tenant_id = $1 AND status = '启用'
        ORDER BY name,id`,
      [tenantId],
    );
    return {
      companies: companies.rows.map((row) => ({ id: row.id, name: row.name })),
      positions: positions.rows.map((row) => ({ id: row.id, name: row.name })),
    } satisfies DeveloperEmployeeOptions;
  });

  return { session, options };
}
