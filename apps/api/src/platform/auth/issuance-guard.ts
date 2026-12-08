import { AppError } from '@qingdan/contracts';
import type { SqlClient } from '../db/client.js';

/**
 * #600 B1：员工会话 / API Token / 登录码签发与整户、个人停用共用同一把租户级锁。
 *
 * 锁键必须与 `apps/api/src/modules/developer/customer-employee-status.ts` 完全一致：
 * `pg_advisory_xact_lock(hashtextextended('developer.customer:' || tenantId, 0))`。
 * 锁序统一为「进入签发/停用事务 → 先取这把锁 → 再读状态、写凭证」，这样：
 *   - 停用先提交：签发事务拿到锁后读到停用/停户，直接拒绝；
 *   - 签发先提交：停用事务随后拿锁，撤销凭证时能看到并撤销刚签发的行。
 * 两边都只有「先签后停」或「先停后签」两种串行结果，不存在漏撤。
 */
export const CUSTOMER_ACCOUNT_LOCK_SQL =
  `SELECT pg_advisory_xact_lock(hashtextextended('developer.customer:' || $1, 0))`;

export async function lockCustomerAccountScope(tx: SqlClient, tenantId: string): Promise<void> {
  await tx.query(CUSTOMER_ACCOUNT_LOCK_SQL, [tenantId]);
}

export interface IssuableAccount {
  readonly employeeStatus: string | null;
  readonly tenantStatus: string | null;
}

/**
 * 持锁后在同一事务、已设置 `app.tenant_id` 的上下文里复检账号状态。
 * 返回 null 语义（两列皆 null）= 员工不存在或不属于该租户。
 */
export async function loadIssuableAccount(
  tx: SqlClient,
  tenantId: string,
  employeeId: string,
): Promise<IssuableAccount> {
  const {
    rows: [row],
  } = await tx.query<{ employee_status: string; tenant_status: string }>(
    `SELECT e.status AS employee_status, t.status AS tenant_status
       FROM employee e
       JOIN tenant t ON t.id = e.tenant_id
      WHERE e.id = $1 AND e.tenant_id = $2`,
    [employeeId, tenantId],
  );
  return {
    employeeStatus: row?.employee_status ?? null,
    tenantStatus: row?.tenant_status ?? null,
  };
}

export function isIssuableAccount(account: IssuableAccount): boolean {
  return account.employeeStatus === '在职' && account.tenantStatus === '启用';
}

/** 签发类入口统一按 UNAUTHENTICATED 拒绝（不向客户端区分停用原因）。 */
export function assertIssuableAccount(
  account: IssuableAccount,
  message = '账号不在职或租户已停用，不能签发凭证',
): void {
  if (!isIssuableAccount(account)) throw new AppError('UNAUTHENTICATED', message);
}
