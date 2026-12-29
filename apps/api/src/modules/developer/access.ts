// #659 第二阶段：运维授权独立域 developer_access 的读写服务。
//
// 边界：
// - 只管理受控预置子账号（provisioned_kind='sub'）；读取允许其他启用中/停用的预置子账号
//   权限快照，修改仅限已停用子账号（启用中必须先停用再改）；
// - 本人、预置主账号与 developer_read_primary 即使被标记为 sub，也不可读取或修改；
// - 权限写入只走 qingdan_tenant_writer 执行的固定 SQL 函数，应用连接不 UPDATE 授权列；
// - 写入事务内由固定函数重新校验真实开发者会话、developer_access.update、目标、版本、锁与
//   权限委派子集；权限变化撤销目标旧会话并逐项写脱敏平台审计；
// - 读取只回最小字段（id/status/version/权限集），不含姓名、手机号或任何 PII。
import {
  AppError,
  DELEGATABLE_DEVELOPER_PERMISSIONS,
  DeveloperAccountPermissionsSchema,
  DeveloperAccountPermissionsUpdateInputSchema,
  type DelegatableDeveloperPermission,
  type DeveloperAccountPermissions,
  type DeveloperAccountPermissionsUpdateInput,
} from '@qingdan/contracts';
import type { FastifyRequest } from 'fastify';
import type { Database } from '../../platform/db/client.js';
import { requestIdFor } from '../../platform/http/request-id.js';
import { auditDeveloper } from './accounts.js';

export interface DeveloperAccessSession {
  readonly id: string;
  readonly sessionId: string;
}

type PermissionColumn =
  | 'can_create'
  | 'can_update'
  | 'can_read_customer_accounts'
  | 'can_create_customer_accounts'
  | 'can_update_customer_accounts'
  | 'can_create_tenants'
  | 'can_update_tenants';

const PERMISSION_COLUMNS: Record<DelegatableDeveloperPermission, PermissionColumn> = {
  'api_integration.create': 'can_create',
  'api_integration.update': 'can_update',
  'developer_customer_accounts.read': 'can_read_customer_accounts',
  'developer_customer_accounts.create': 'can_create_customer_accounts',
  'developer_customer_accounts.update': 'can_update_customer_accounts',
  'developer_tenants.create': 'can_create_tenants',
  'developer_tenants.update': 'can_update_tenants',
};

interface PermissionRow {
  id: string;
  status: 'active' | 'disabled';
  version: number;
  provisioned_kind: 'main' | 'sub' | null;
  can_create: boolean;
  can_update: boolean;
  can_read_customer_accounts: boolean;
  can_create_customer_accounts: boolean;
  can_update_customer_accounts: boolean;
  can_create_tenants: boolean;
  can_update_tenants: boolean;
  can_issue_employee_password: boolean;
}

const PERMISSION_FIELDS =
  'id, status, version, provisioned_kind, can_create, can_update, ' +
  'can_read_customer_accounts, can_create_customer_accounts, can_update_customer_accounts, ' +
  'can_create_tenants, can_update_tenants, can_issue_employee_password';

function grantedPermissions(row: PermissionRow): DelegatableDeveloperPermission[] {
  return DELEGATABLE_DEVELOPER_PERMISSIONS.filter((permission) => row[PERMISSION_COLUMNS[permission]]);
}

function snapshotOf(row: PermissionRow): DeveloperAccountPermissions {
  return DeveloperAccountPermissionsSchema.parse({
    accountId: row.id,
    status: row.status,
    version: row.version,
    permissions: grantedPermissions(row),
    canIssueEmployeePassword: row.can_issue_employee_password,
  });
}

/**
 * 读取预置子账号的可委派权限快照（developer_access.read）。
 * 事务内再次核对真实开发者会话与读取授权，并写脱敏敏感读审计。
 */
export async function readAccountPermissions(
  db: Database,
  request: FastifyRequest,
  session: DeveloperAccessSession,
  targetId: string,
): Promise<DeveloperAccountPermissions> {
  return db.transaction(async (tx) => {
    const {
      rows: [actor],
    } = await tx.query<{ can_read: boolean }>(
      `SELECT a.can_read_developer_access AS can_read
         FROM admin_session s
         JOIN admin_account a ON a.id = s.account_id
        WHERE s.id = $1 AND s.account_id = $2
          AND s.revoked_at IS NULL AND s.expires_at > now()
          AND a.status = 'active'
        FOR SHARE OF s, a`,
      [session.sessionId, session.id],
    );
    if (!actor) throw new AppError('UNAUTHENTICATED');
    if (!actor.can_read) throw new AppError('FORBIDDEN', '未授予运维授权读取权限');

    const {
      rows: [row],
    } = await tx.query<PermissionRow>(
      `SELECT ${PERMISSION_FIELDS} FROM admin_account WHERE id = $1`,
      [targetId],
    );
    if (!row) throw new AppError('NOT_FOUND', '运维账号不存在');
    // 管理范围仅限受控预置子账号；主账号、本人、既有普通账号一律不可经后台读取权限快照。
    if (row.provisioned_kind !== 'sub') {
      throw new AppError('FORBIDDEN', '仅预置运维子账号在授权管理范围内');
    }
    // 本人与 developer_read_primary 即使标记为 sub 也受保护；应用连接无权读
    // developer_read_primary，改用最小权限 SECURITY DEFINER 布尔判定（函数内重检会话与权限）。
    let protectedTarget: boolean;
    try {
      const {
        rows: [protection],
      } = await tx.query<{ protected: boolean }>(
        'SELECT developer_account_access_read_protected($1::uuid,$2::uuid,$3::uuid) AS protected',
        [session.id, session.sessionId, targetId],
      );
      protectedTarget = protection?.protected === true;
    } catch (error) {
      if ((error as { code?: string }).code === '42501') {
        throw new AppError('FORBIDDEN', '本人、主账号与唯一主账号不在授权管理范围内');
      }
      throw error;
    }
    if (protectedTarget) {
      throw new AppError('FORBIDDEN', '本人、主账号与唯一主账号不在授权管理范围内');
    }
    const snapshot = snapshotOf(row);
    await auditDeveloper(tx, {
      actorId: session.id,
      sessionId: session.sessionId,
      requestId: requestIdFor(request),
      source: request.auditSource,
      action: 'developer_access.account.permissions.read',
      objectType: 'admin_account',
      objectId: targetId,
      changes: { version: row.version },
    });
    return snapshot;
  });
}

/**
 * 按完整权限集修改预置停用子账号的可委派权限（developer_access.update）。
 * 写入经由专用最小权限池的固定函数完成；仅限已停用子账号、不自动启用、不修改状态；
 * 本人、预置主账号与 developer_read_primary 一律拒绝（固定函数内重检并加锁）。
 */
export async function updateAccountPermissions(
  tenantWriteDb: Database | null,
  request: FastifyRequest,
  session: DeveloperAccessSession,
  targetId: string,
  expectedVersion: number,
  input: DeveloperAccountPermissionsUpdateInput,
): Promise<DeveloperAccountPermissions> {
  const parsed = DeveloperAccountPermissionsUpdateInputSchema.safeParse(input);
  if (!parsed.success) {
    throw new AppError('VALIDATION_FAILED', '请求参数不合法');
  }
  if (!tenantWriteDb) {
    throw new AppError('NOT_IMPLEMENTED', '未配置运维授权专用写通道，暂不可修改权限');
  }
  if (!Number.isSafeInteger(expectedVersion) || expectedVersion < 1) {
    throw new AppError('VERSION_CONFLICT', 'If-Match 必须给出正整数版本');
  }
  try {
    const {
      rows: [row],
    } = await tenantWriteDb.query<{ result: unknown }>(
      `SELECT developer_set_account_permissions(
         $1::uuid, $2::uuid, $3::uuid, $4::text[], $5::int, $6::text, $7::text
       ) AS result`,
      [
        session.id,
        session.sessionId,
        targetId,
        parsed.data.permissions,
        expectedVersion,
        requestIdFor(request),
        request.auditSource ?? 'api',
      ],
    );
    const result = DeveloperAccountPermissionsSchema.safeParse(row?.result);
    if (!result.success) throw new AppError('INTERNAL_ERROR');
    return result.data;
  } catch (error) {
    if (error instanceof AppError) throw error;
    const code = (error as { code?: string }).code;
    if (code === '42501') throw new AppError('FORBIDDEN', '未授予该运维授权操作权限');
    if (code === '40001') {
      throw new AppError('VERSION_CONFLICT', '账号版本与 If-Match 不一致，请刷新后重试');
    }
    if (code === 'P0002') throw new AppError('NOT_FOUND', '运维账号不存在');
    if (code === 'P6004' || code === 'P6005') {
      throw new AppError('STATE_CONFLICT', '当前状态不允许修改运维权限');
    }
    if (code === '22023') throw new AppError('VALIDATION_FAILED', '权限集不合法');
    if (code === '42883' || code === '42P01') {
      throw new AppError('NOT_IMPLEMENTED', '运维授权固定操作未安装');
    }
    throw error;
  }
}
