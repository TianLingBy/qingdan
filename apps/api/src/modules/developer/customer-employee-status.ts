// #600 W1：开发者后台对「指定客户（tenant）里的某一个员工」停用 / 恢复个人状态。
//
// 边界：
// - 独立域 developer_customer_accounts.update，不复用 read、旧名册 update 或员工身份；
// - 路径 tenantId 是已授权开发者查看的目标客户，事务内只设该户 app.tenant_id；
// - 强 If-Match 版本；先鉴权后写；所有读写都带 tenant_id；
// - 停用撤销该人现有会话 + API Token + 未消费登录码，恢复不复活旧凭证；
// - 不改整户状态、不改他人、不改授权；最后一名在用所有者不可停用（事务级串行）。
import {
  AppError,
  DeveloperCustomerEmployeeSchema,
  DeveloperCustomerEmployeeStatusInputSchema,
  type DeveloperCustomerEmployee,
  type DeveloperCustomerEmployeeStatusInput,
} from '@qingdan/contracts';
import type { FastifyRequest } from 'fastify';
import { withTenant } from '../../platform/auth/tenant-context.js';
import type { Database, SqlClient } from '../../platform/db/client.js';
import { requestIdFor } from '../../platform/http/request-id.js';
import { auditDeveloper } from './accounts.js';
import { requireAdminScope } from './auth.js';

export interface CustomerEmployeeStatusTarget {
  readonly tenantId: string;
  readonly employeeId: string;
  /** If-Match 版本（强 ETag）。 */
  readonly version: number;
}

interface EmployeeRow {
  id: string;
  tenant_id: string;
  name: string;
  status: '在职' | '停用';
  is_owner: boolean;
  version: number;
  phone_masked: string;
}

function entityOf(row: EmployeeRow): DeveloperCustomerEmployee {
  return DeveloperCustomerEmployeeSchema.parse({
    id: row.id,
    tenantId: row.tenant_id,
    name: row.name,
    phoneMasked: row.phone_masked,
    status: row.status,
    isOwner: row.is_owner,
    version: row.version,
  });
}

const FIELDS = `id,tenant_id,name,status,is_owner,version,left(phone,3)||'****'||right(phone,4) AS phone_masked`;

/**
 * 清掉该员工残存的登录凭证（会话 / API Token / 未消费验证码）。
 * 停用与恢复都调用：旧停用路径只置状态、不吊销凭证，恢复时若不先清，
 * 旧会话/令牌/验证码会在状态回到在职后重新可用——这是“复活旧凭证”。
 */
async function revokeCredentials(tx: SqlClient, tenantId: string, employeeId: string) {
  await tx.query(
    `UPDATE session SET revoked_at = now()
      WHERE tenant_id = $1 AND employee_id = $2 AND revoked_at IS NULL`,
    [tenantId, employeeId],
  );
  await tx.query(
    `UPDATE api_token SET status = 'revoked', revoked_at = now(), version = version + 1
      WHERE tenant_id = $1 AND employee_id = $2 AND status = 'active'`,
    [tenantId, employeeId],
  );
  await tx.query(
    `UPDATE login_code lc SET consumed_at = now()
       FROM employee e
      WHERE e.id = $2 AND e.tenant_id = $1 AND lc.phone = e.phone AND lc.consumed_at IS NULL
        AND lc.purpose = 'login'`,
    [tenantId, employeeId],
  );
}

export async function setCustomerEmployeeStatus(
  db: Database,
  request: FastifyRequest,
  target: CustomerEmployeeStatusTarget,
  input: DeveloperCustomerEmployeeStatusInput,
): Promise<DeveloperCustomerEmployee> {
  // 先鉴权：没有独立 update 授予的请求在读取任何客户数据前被拒。
  const actor = await requireAdminScope(db, request, 'developer_customer_accounts.update');
  const { status } = DeveloperCustomerEmployeeStatusInputSchema.parse(input);
  if (!Number.isSafeInteger(target.version) || target.version < 1) {
    throw new AppError('VERSION_CONFLICT', 'If-Match 必须给出正整数版本');
  }

  const summary: Record<string, unknown> = { tenantId: target.tenantId, status };
  const requestId = requestIdFor(request);

  return withTenant(db, target.tenantId, async (tx) => {
    // 同户状态变更串行：避免两个请求同时停掉最后两名在用所有者。
    await tx.query(`SELECT pg_advisory_xact_lock(hashtextextended('developer.customer:' || $1, 0))`, [
      target.tenantId,
    ]);
    const {
      rows: [row],
    } = await tx.query<EmployeeRow>(
      `SELECT ${FIELDS} FROM employee WHERE id = $1 AND tenant_id = $2 FOR UPDATE`,
      [target.employeeId, target.tenantId],
    );
    if (!row) throw new AppError('NOT_FOUND', '目标客户下不存在该员工');
    if (row.version !== target.version) {
      throw new AppError('VERSION_CONFLICT', '员工版本与 If-Match 不一致，请重新读取后重试', {
        expected: target.version,
        current: row.version,
      });
    }
    if (row.status === status) return entityOf(row); // 幂等：不改版本、不再撤销凭证

    if (status === '停用' && row.is_owner && row.status === '在职') {
      const { rows: owners } = await tx.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM employee WHERE tenant_id = $1 AND is_owner AND status = '在职'`,
        [target.tenantId],
      );
      if ((owners[0]?.n ?? 0) <= 1) {
        throw new AppError('STATE_CONFLICT', '最后一名在用客户所有者不可停用');
      }
    }

    // 恢复前先清残存旧凭证（旧停用路径可能只改状态未吊销）；同一事务内，恢复后不复活。
    if (status === '在职') await revokeCredentials(tx, target.tenantId, target.employeeId);

    const {
      rows: [updated],
    } = await tx.query<EmployeeRow>(
      `UPDATE employee SET status = $3, version = version + 1,
              disabled_at = CASE WHEN $3 = '停用' THEN now() ELSE disabled_at END
        WHERE id = $1 AND tenant_id = $2 AND version = $4
        RETURNING ${FIELDS}`,
      [target.employeeId, target.tenantId, status, target.version],
    );
    if (!updated) throw new AppError('VERSION_CONFLICT', '员工已被并发修改，请重新读取后重试');

    if (status === '停用') await revokeCredentials(tx, target.tenantId, target.employeeId);

    Object.assign(summary, {
      tenantId: target.tenantId,
      employeeId: target.employeeId,
      from: row.status,
      to: status,
    });
    // 开发者后台审计是平台级（不写客户租户日志），目标租户/员工进 changes。
    await auditDeveloper(tx, {
      actorId: actor.id,
      sessionId: actor.sessionId,
      requestId,
      source: request.auditSource,
      action: 'developer_customer_accounts.employee.status',
      objectType: 'employee',
      objectId: target.employeeId,
      changes: summary,
    });
    return entityOf(updated);
  });
}
