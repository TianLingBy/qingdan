import {
  AppError,
  PLATFORM_ACTOR_PREFIX,
  allowsScope,
  clampLimit,
  decodeCursor,
  encodeCursor,
  type AuditSource,
  type ScopeMatrix,
} from '@qingdan/contracts';
import { v7 as uuidv7 } from 'uuid';
import { z } from 'zod';
import type { Database, SqlClient } from '../../platform/db/client.js';

type Status = 'active' | 'disabled';
type Action = 'read' | 'create' | 'update';
interface Actor {
  accountId: string;
  sessionId: string;
  requestId: string;
  source?: AuditSource;
}
interface Grants {
  can_create: boolean;
  can_update: boolean;
  can_read_customer_accounts: boolean;
  can_create_customer_accounts: boolean;
  can_update_customer_accounts: boolean;
  can_create_tenants: boolean;
  can_update_tenants: boolean;
  can_read_developer_access: boolean;
  can_update_developer_access: boolean;
  can_read_employee_login: boolean;
  can_issue_employee_password: boolean;
  can_read_developer_overview: boolean;
  can_read_developer_audit: boolean;
}
interface AccountRow {
  id: string;
  name: string;
  phone_masked: string;
  status: Status;
  version: number;
  created_at: Date | string;
}
const FIELDS = "id,name,left(phone,3)||'****'||right(phone,4) AS phone_masked,status,version,created_at";
const OP = 'api_integration.admin_account.';

export interface AccountCapabilities {
  readonly canViewPermissions: boolean;
  readonly canManageStatus: boolean;
  readonly canConfigureEmployeePasswordGrant: boolean;
}

const EMPTY_CAPABILITIES: AccountCapabilities = {
  canViewPermissions: false,
  canManageStatus: false,
  canConfigureEmployeePasswordGrant: false,
};

interface CapabilityRow {
  account_id: string;
  can_view_permissions: boolean;
  can_manage_status: boolean;
  can_configure_employee_password_grant: boolean;
}

export function developerScopes(row: Grants): ScopeMatrix {
  const actions: Action[] = ['read'];
  if (row.can_create) actions.push('create');
  if (row.can_update) actions.push('update');
  const scopes: ScopeMatrix = [{ domain: 'api_integration', actions }];
  // 独立域：只认数据库授予列，不从员工预设/全域授权或 api_integration 派生。
  if (row.can_read_customer_accounts) scopes.push({ domain: 'developer_customer_accounts', actions: ['read'] });
  if (row.can_create_customer_accounts) {
    const entry = scopes.find((e) => e.domain === 'developer_customer_accounts');
    if (entry) entry.actions.push('create');
    else scopes.push({ domain: 'developer_customer_accounts', actions: ['create'] });
  }
  if (row.can_update_customer_accounts) {
    const entry = scopes.find((e) => e.domain === 'developer_customer_accounts');
    if (entry) entry.actions.push('update');
    else scopes.push({ domain: 'developer_customer_accounts', actions: ['update'] });
  }
  // 整户域独立列：不从员工管理 create/update 派生，反之亦然。
  if (row.can_create_tenants) scopes.push({ domain: 'developer_tenants', actions: ['create'] });
  if (row.can_update_tenants) scopes.push({ domain: 'developer_tenants', actions: ['update'] });
  // 运维授权管理独立域：只由新列派生，不从任何既有权限或员工预设扩出。
  if (row.can_read_developer_access) scopes.push({ domain: 'developer_access', actions: ['read'] });
  if (row.can_update_developer_access) {
    const entry = scopes.find((e) => e.domain === 'developer_access');
    if (entry) entry.actions.push('update');
    else scopes.push({ domain: 'developer_access', actions: ['update'] });
  }
  // 员工登录状态与成功登录记录只读：独立 developer-only 读取授权，仅由新列显式授予。
  if (row.can_read_employee_login) {
    scopes.push({ domain: 'developer_employee_login', actions: ['read'] });
  }
  // 普通员工临时密码签发权限：独立 developer-only 写权限，不从目录/登录读取派生。
  if (row.can_issue_employee_password) {
    scopes.push({ domain: 'developer_employee_password', actions: ['update'] });
  }
  // 工作台与审计只读：各自独立列，不进可委派七项，也不从其他读权限派生。
  if (row.can_read_developer_overview) {
    scopes.push({ domain: 'developer_overview', actions: ['read'] });
  }
  if (row.can_read_developer_audit) {
    scopes.push({ domain: 'developer_audit', actions: ['read'] });
  }
  return scopes;
}

function entity(row: AccountRow, capabilities: AccountCapabilities = EMPTY_CAPABILITIES) {
  return {
    id: row.id,
    name: row.name,
    phoneMasked: row.phone_masked,
    status: row.status,
    version: row.version,
    createdAt: new Date(row.created_at).toISOString(),
    capabilities,
  };
}

async function loadCapabilities(
  tx: SqlClient,
  actor: Actor,
  ids: readonly string[],
): Promise<Map<string, AccountCapabilities>> {
  const map = new Map<string, AccountCapabilities>();
  const unique = [...new Set(ids)];
  for (const id of unique) map.set(id, EMPTY_CAPABILITIES);
  if (unique.length === 0) return map;
  const { rows } = await tx.query<CapabilityRow>(
    `SELECT account_id, can_view_permissions, can_manage_status,
            can_configure_employee_password_grant
       FROM developer_account_operability($1::uuid, $2::uuid, $3::uuid[])`,
    [actor.accountId, actor.sessionId, unique],
  );
  for (const row of rows) {
    map.set(row.account_id, {
      canViewPermissions: row.can_view_permissions,
      canManageStatus: row.can_manage_status,
      canConfigureEmployeePasswordGrant: row.can_configure_employee_password_grant,
    });
  }
  return map;
}

interface DeveloperAudit {
  actorId: string;
  sessionId?: string;
  requestId: string;
  action: string;
  objectType: string;
  objectId?: string;
  result?: 'success' | 'fail';
  errorCode?: string;
  changes?: Record<string, unknown>;
  source?: AuditSource;
}
// 无租户审计必须和名册/凭据的变更同一事务，不写员工租户日志。
export async function auditDeveloper(tx: SqlClient, e: DeveloperAudit) {
  await tx.query(
    `SELECT audit_append_unscoped($1, now(), NULL,NULL,'platform',$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,NULL,NULL,NULL,NULL,false)`,
    [
      uuidv7(),
      PLATFORM_ACTOR_PREFIX + e.actorId,
      e.sessionId ?? null,
      e.source ?? 'api',
      e.action,
      e.objectType,
      e.objectId ?? null,
      e.changes ? JSON.stringify(e.changes) : null,
      e.result ?? 'success',
      e.errorCode ?? null,
      e.requestId,
    ],
  );
}

async function authorize(tx: SqlClient, actor: Actor, action: Action): Promise<Grants> {
  const { rows } = await tx.query<Grants>(
    `SELECT a.can_create,a.can_update,a.can_read_customer_accounts,a.can_create_customer_accounts,a.can_update_customer_accounts,a.can_create_tenants,a.can_update_tenants,a.can_read_developer_access,a.can_update_developer_access,a.can_read_employee_login,a.can_issue_employee_password,a.can_read_developer_overview,a.can_read_developer_audit FROM admin_account a JOIN admin_session s ON s.account_id=a.id
      WHERE a.id=$1 AND s.id=$2 AND a.status='active' AND s.revoked_at IS NULL AND s.expires_at>now()
      FOR SHARE OF a,s`,
    [actor.accountId, actor.sessionId],
  );
  if (!rows[0]) throw new AppError('UNAUTHENTICATED');
  if (!allowsScope(developerScopes(rows[0]), 'api_integration', action)) throw new AppError('FORBIDDEN');
  return rows[0];
}

function auditAccount(
  tx: SqlClient,
  actor: Actor,
  action: string,
  id?: string,
  changes?: Record<string, unknown>,
) {
  return auditDeveloper(tx, {
    actorId: actor.accountId,
    sessionId: actor.sessionId,
    requestId: actor.requestId,
    action: OP + action,
    objectType: 'admin_account',
    objectId: id,
    changes,
    source: actor.source,
  });
}

export async function listAdminAccounts(
  db: Database,
  actor: Actor,
  query: { limit?: number; cursor?: string },
) {
  const limit = clampLimit(query.limit);
  const cursor = query.cursor ? decodeCursor(query.cursor) : null;
  if (cursor && !z.string().uuid().safeParse(cursor.id).success)
    throw new AppError('VALIDATION_FAILED', 'cursor 不合法');
  return db.transaction(async (tx) => {
    await authorize(tx, actor, 'read');
    const { rows } = await tx.query<AccountRow>(
      `SELECT ${FIELDS} FROM admin_account WHERE $1::timestamptz IS NULL OR (created_at,id)<($1::timestamptz,$2::uuid)
        ORDER BY created_at DESC,id DESC LIMIT $3`,
      [cursor?.createdAt ?? null, cursor?.id ?? null, limit + 1],
    );
    const pageRows = rows.slice(0, limit);
    const capabilities = await loadCapabilities(
      tx,
      actor,
      pageRows.map((row) => row.id),
    );
    const items = pageRows.map((row) => entity(row, capabilities.get(row.id)));
    const last = items.at(-1);
    await auditAccount(tx, actor, 'list');
    return {
      items,
      nextCursor:
        rows.length > limit && last ? encodeCursor({ id: last.id, createdAt: last.createdAt }) : null,
    };
  });
}

export async function createAdminAccount(db: Database, actor: Actor, input: { name: string; phone: string }) {
  return db.transaction(async (tx) => {
    await authorize(tx, actor, 'create');
    const id = uuidv7();
    try {
      const { rows } = await tx.query<AccountRow>(
        `INSERT INTO admin_account(id,name,phone) VALUES ($1,$2,$3) RETURNING ${FIELDS}`,
        [id, input.name, input.phone],
      );
      await auditAccount(tx, actor, 'create', id);
      const capabilities = await loadCapabilities(tx, actor, [id]);
      return entity(rows[0]!, capabilities.get(id));
    } catch (error) {
      const e = error as { code?: string; constraint?: string };
      if (
        e.code === '23505' &&
        ['admin_account_phone_key', 'developer_phone_claim_pkey'].includes(e.constraint ?? '')
      ) {
        throw new AppError('STATE_CONFLICT', '该手机号已被占用');
      }
      throw error;
    }
  });
}

// 串行化可能减少有效维护者数的动作；独立 SQL 语句保证等待后在 READ COMMITTED 下读到新计数。
export async function lockAdminMaintenance(tx: SqlClient) {
  await tx.query('SELECT pg_advisory_xact_lock(597,1)');
}
export async function protectLastMaintainer(tx: SqlClient, id: string) {
  const { rows } = await tx.query(
    `SELECT 1 FROM admin_account WHERE id=$1 AND status='active' AND can_update
       AND NOT EXISTS (SELECT 1 FROM admin_account WHERE id<>$1 AND status='active' AND can_update)`,
    [id],
  );
  if (rows.length) throw new AppError('STATE_CONFLICT', '须保留至少一名可启停账号的维护者');
}

/** 保留至少一名启用中的 developer_access.update 维护者。 */
export async function protectLastAccessMaintainer(tx: SqlClient, id: string) {
  const { rows } = await tx.query(
    `SELECT 1 FROM admin_account WHERE id=$1 AND status='active' AND can_update_developer_access
       AND NOT EXISTS (SELECT 1 FROM admin_account WHERE id<>$1 AND status='active' AND can_update_developer_access)`,
    [id],
  );
  if (rows.length) throw new AppError('STATE_CONFLICT', '须保留至少一名可管理运维授权的维护者');
}

interface StatusAccountRow extends AccountRow {
  provisioned_kind: 'main' | 'sub' | null;
  can_create: boolean;
  can_update: boolean;
  can_read_customer_accounts: boolean;
  can_create_customer_accounts: boolean;
  can_update_customer_accounts: boolean;
  can_create_tenants: boolean;
  can_update_tenants: boolean;
  can_update_developer_access: boolean;
}

function hasExplicitDeveloperPermission(row: StatusAccountRow): boolean {
  return (
    row.can_create ||
    row.can_update ||
    row.can_read_customer_accounts ||
    row.can_create_customer_accounts ||
    row.can_update_customer_accounts ||
    row.can_create_tenants ||
    row.can_update_tenants
  );
}

export async function setAdminAccountStatus(
  db: Database,
  actor: Actor,
  id: string,
  status: Status,
  expectedVersion: number,
) {
  return db.transaction(async (tx) => {
    await lockAdminMaintenance(tx);
    const actorGrants = await authorize(tx, actor, 'update');
    const {
      rows: [row],
    } = await tx.query<StatusAccountRow>(
      `SELECT ${FIELDS}, provisioned_kind, can_create, can_update, can_read_customer_accounts,
              can_create_customer_accounts, can_update_customer_accounts, can_create_tenants,
              can_update_tenants, can_update_developer_access
         FROM admin_account WHERE id=$1 FOR UPDATE`,
      [id],
    );
    if (!row) throw new AppError('NOT_FOUND');
    if (row.version !== expectedVersion) throw new AppError('VERSION_CONFLICT');
    // 本人、预置主账号与 developer_read_primary 一律禁止通过后台修改启停。
    if (id === actor.accountId) {
      throw new AppError('STATE_CONFLICT', '不可通过后台修改本人账号状态');
    }
    // 最小权限固定布尔判定：不向应用连接开放 developer_read_primary 的 SELECT/写权限，
    // 由 SECURITY DEFINER 在函数内重检真实会话/权限并只返回“是否受保护”，不暴露主账号标识。
    let protectedTarget: boolean;
    try {
      const {
        rows: [protection],
      } = await tx.query<{ protected: boolean }>(
        'SELECT developer_account_status_protected($1::uuid,$2::uuid,$3::uuid) AS protected',
        [actor.accountId, actor.sessionId, id],
      );
      protectedTarget = protection?.protected === true;
    } catch (error) {
      if ((error as { code?: string }).code === '42501') {
        throw new AppError('FORBIDDEN', '预置主账号与唯一主账号不可通过后台修改状态');
      }
      throw error;
    }
    if (row.provisioned_kind === 'main' || protectedTarget) {
      throw new AppError('FORBIDDEN', '预置主账号与唯一主账号不可通过后台修改状态');
    }
    if (row.provisioned_kind === 'sub') {
      // 预置子账号启停需在名册 update 基础上再具备 developer_access.update，缺一拒绝。
      if (!actorGrants.can_update_developer_access) {
        throw new AppError('FORBIDDEN', '预置子账号状态变更需 developer_access.update 授权');
      }
      if (status === 'active' && !hasExplicitDeveloperPermission(row)) {
        throw new AppError('STATE_CONFLICT', '预置子账号尚未获得显式权限，不可启用');
      }
    }
    if (row.status === status) {
      await auditAccount(tx, actor, 'update', id, { status, unchanged: true });
      const capabilities = await loadCapabilities(tx, actor, [id]);
      return entity(row, capabilities.get(id));
    }
    if (status === 'disabled') {
      await protectLastMaintainer(tx, id);
      await protectLastAccessMaintainer(tx, id);
      await tx.query(
        'UPDATE admin_login_code SET consumed_at=now() WHERE phone=(SELECT phone FROM admin_account WHERE id=$1) AND consumed_at IS NULL',
        [id],
      );
      await tx.query('UPDATE admin_session SET revoked_at=now() WHERE account_id=$1 AND revoked_at IS NULL', [
        id,
      ]);
    }
    const { rows } = await tx.query<AccountRow>(
      `UPDATE admin_account SET status=$2,version=version+1 WHERE id=$1 RETURNING ${FIELDS}`,
      [id, status],
    );
    await auditAccount(tx, actor, 'update', id, { status });
    const capabilities = await loadCapabilities(tx, actor, [id]);
    return entity(rows[0]!, capabilities.get(id));
  });
}
