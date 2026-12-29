import type { SqlClient } from '../../platform/db/client.js';
import { developerScopes } from './accounts.js';

/**
 * #659 第五阶段 B 二次退回：开发者身份投影共享函数。
 *
 * 行级授权列仍由 `developerScopes` 生成（不新增列、不加可委派七项、不派生 D111）；
 * 只有真实已签发会话才调用唯一的布尔判定函数 `developer_business_identity`，
 * 在该会话仍满足「有效 + 账号 active + 唯一主账号本人 + 精确同户同公司且租户/公司启用」
 * 时，把既有 D111 域 `developer_business.read` 投影进本人 scopes。
 * 不读取客户列表、不探测业务接口，也不给未签会话返回身份。
 */

export interface DeveloperIdentityGrantRow {
  readonly id: string;
  readonly name: string;
  readonly can_create: boolean;
  readonly can_update: boolean;
  readonly can_read_customer_accounts: boolean;
  readonly can_create_customer_accounts: boolean;
  readonly can_update_customer_accounts: boolean;
  readonly can_create_tenants: boolean;
  readonly can_update_tenants: boolean;
  readonly can_read_developer_access: boolean;
  readonly can_update_developer_access: boolean;
  readonly can_read_employee_login: boolean;
  readonly can_issue_employee_password: boolean;
  readonly can_read_developer_overview: boolean;
  readonly can_read_developer_audit: boolean;
}

export interface DeveloperIdentity {
  readonly id: string;
  readonly name: string;
  readonly scopes: string[];
}

export function baseDeveloperIdentity(row: DeveloperIdentityGrantRow): DeveloperIdentity {
  const scopes = developerScopes(row).flatMap(({ domain, actions }) =>
    actions.map((action) => `${domain}.${action}`),
  );
  return { id: row.id, name: row.name, scopes };
}

export async function projectDeveloperIdentity(
  db: SqlClient,
  row: DeveloperIdentityGrantRow,
  sessionId: string | null,
): Promise<DeveloperIdentity> {
  const identity = baseDeveloperIdentity(row);
  if (!sessionId) return identity;
  const {
    rows: [result],
  } = await db.query<{ can_read: boolean }>(
    'SELECT public.developer_business_identity($1::uuid, $2::uuid) AS can_read',
    [row.id, sessionId],
  );
  if (result?.can_read === true && !identity.scopes.includes('developer_business.read')) {
    identity.scopes.push('developer_business.read');
  }
  return identity;
}
