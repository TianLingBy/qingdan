// #659 第三阶段 B：普通员工单人 24 小时临时密码签发与逐人独立签发开关。
//
// 边界：
// - 新权限点 developer_employee_password.update 只由受控 CLI 预置授予主账号；主账号本人
//   （持 developer_access.update + 该签发权限）可对单个已停用预置子账号单独设置独立开关；
// - 原七项权限完整集接口不读写该开关；开关由固定受控函数经 qingdan_tenant_writer 写入；
// - 签发需同时持 developer_customer_accounts.read 与签发权限，不要求登录历史读权限；
// - 只签发给同户在职普通员工（非 is_owner，且 tenant.primary_owner_employee_id 未命中）；
// - 服务端安全随机、固定 24h、复用 hashPassword + 员工首登改密模型；强 If-Match、锁序、
//   撤销旧业务会话、版本前进、平台脱敏审计与密码落库同一事务；临时密码只在本次响应交付。
import { randomInt } from 'node:crypto';
import {
  AppError,
  DeveloperAccountPermissionsSchema,
  DeveloperEmployeePasswordIssueInputSchema,
  DeveloperEmployeePasswordIssuedSchema,
  type DeveloperAccountPermissions,
  type DeveloperEmployeePasswordIssued,
} from '@qingdan/contracts';
import type { FastifyRequest } from 'fastify';
import { z } from 'zod';
import { hashPassword } from '../../platform/auth/password.js';
import { lockCustomerAccountScope } from '../../platform/auth/issuance-guard.js';
import { withTenant } from '../../platform/auth/tenant-context.js';
import type { Database, SqlClient } from '../../platform/db/client.js';
import { requestIdFor } from '../../platform/http/request-id.js';
import { auditDeveloper, lockAdminMaintenance } from './accounts.js';

const ISSUE_ACTION = 'developer_employee_password.employee.issue';
const TTL_HOURS = 24;
const PASSWORD_LENGTH = 20;
// 避免空白、引号、反斜杠等易在展示/复制时出错的字符。
const PASSWORD_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789!@#%+=?';

export interface DeveloperPasswordSession {
  readonly id: string;
  readonly sessionId: string;
}

interface ActorRecheckRow {
  can_issue_employee_password: boolean;
  can_read_customer_accounts: boolean;
}

function generateTemporaryPassword(): string {
  let value = '';
  for (let index = 0; index < PASSWORD_LENGTH; index += 1) {
    value += PASSWORD_ALPHABET[randomInt(PASSWORD_ALPHABET.length)];
  }
  return value;
}

async function recheckIssueActor(tx: SqlClient, actor: DeveloperPasswordSession): Promise<void> {
  const {
    rows: [row],
  } = await tx.query<ActorRecheckRow>(
    `SELECT a.can_issue_employee_password, a.can_read_customer_accounts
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
  if (!row.can_issue_employee_password || !row.can_read_customer_accounts) {
    throw new AppError('FORBIDDEN', '缺少员工临时密码签发所需授权');
  }
}

function mapGrantError(error: unknown): never {
  if (error instanceof AppError) throw error;
  const code = (error as { code?: string }).code;
  if (code === '42501') throw new AppError('FORBIDDEN', '未授予该运维授权操作权限');
  if (code === '40001') {
    throw new AppError('VERSION_CONFLICT', '账号版本与 If-Match 不一致，请刷新后重试');
  }
  if (code === 'P0002') throw new AppError('NOT_FOUND', '运维账号不存在');
  if (code === 'P6004' || code === 'P6005') {
    throw new AppError('STATE_CONFLICT', '当前状态不允许修改签发开关');
  }
  if (code === '22023') throw new AppError('VALIDATION_FAILED', '请求参数不合法');
  if (code === '42883' || code === '42P01') {
    throw new AppError('NOT_IMPLEMENTED', '签发开关固定操作未安装');
  }
  throw new AppError('INTERNAL_ERROR');
}

/**
 * 唯一预置主账号本人对单个已停用预置子账号设置临时密码签发开关（独立布尔，强 If-Match）。
 * 只经 qingdan_tenant_writer 的固定受控函数写入；不改变七项可委派权限，不自动启用。
 */
export async function setEmployeePasswordIssueGrant(
  tenantWriteDb: Database | null,
  request: FastifyRequest,
  session: DeveloperPasswordSession,
  targetId: string,
  expectedVersion: number,
  granted: boolean,
): Promise<DeveloperAccountPermissions> {
  if (!tenantWriteDb) {
    throw new AppError('NOT_IMPLEMENTED', '未配置运维授权专用写通道，暂不可修改签发开关');
  }
  if (typeof granted !== 'boolean') {
    throw new AppError('VALIDATION_FAILED', '请求参数不合法');
  }
  if (!Number.isSafeInteger(expectedVersion) || expectedVersion < 1) {
    throw new AppError('VERSION_CONFLICT', 'If-Match 必须给出正整数版本');
  }
  try {
    const {
      rows: [row],
    } = await tenantWriteDb.query<{ result: unknown }>(
      `SELECT developer_set_employee_password_grant(
         $1::uuid, $2::uuid, $3::uuid, $4::boolean, $5::int, $6::text, $7::text
       ) AS result`,
      [
        session.id,
        session.sessionId,
        targetId,
        granted,
        expectedVersion,
        requestIdFor(request),
        request.auditSource ?? 'api',
      ],
    );
    const result = DeveloperAccountPermissionsSchema.safeParse(row?.result);
    if (!result.success) throw new AppError('INTERNAL_ERROR');
    return result.data;
  } catch (error) {
    return mapGrantError(error);
  }
}

export interface IssueTemporaryPasswordInput {
  readonly confirm: true;
}

/**
 * 对指定租户内单个普通在职员工签发固定 24 小时临时密码（安全随机、首登强改）。
 *
 * 事务锁序：运维维护锁 -> lockCustomerAccountScope -> 租户/员工行锁；同一事务完成
 * 强版本前进、旧业务会话撤销、密码哈希落库与平台脱敏审计，任一失败整体回滚。
 * 明文临时密码只出现在本次返回值，不写日志/审计/错误。
 */
export async function issueTemporaryEmployeePassword(
  db: Database,
  request: FastifyRequest,
  input: {
    readonly session: DeveloperPasswordSession;
    readonly passwordLoginEnabled: boolean;
    readonly tenantId: string;
    readonly employeeId: string;
    readonly expectedVersion: number;
    readonly body: IssueTemporaryPasswordInput;
  },
): Promise<DeveloperEmployeePasswordIssued> {
  if (!input.passwordLoginEnabled) {
    throw new AppError('FORBIDDEN', '员工内测密码登录未开启');
  }
  if (!z.string().uuid().safeParse(input.tenantId).success) {
    throw new AppError('VALIDATION_FAILED', 'tenantId 不合法', { field: 'tenantId' });
  }
  if (!z.string().uuid().safeParse(input.employeeId).success) {
    throw new AppError('VALIDATION_FAILED', 'employeeId 不合法', { field: 'employeeId' });
  }
  const body = DeveloperEmployeePasswordIssueInputSchema.safeParse(input.body);
  if (!body.success) throw new AppError('VALIDATION_FAILED', '请求参数不合法');
  if (!Number.isSafeInteger(input.expectedVersion) || input.expectedVersion < 1) {
    throw new AppError('VERSION_CONFLICT', 'If-Match 必须给出正整数版本');
  }

  const temporaryPassword = generateTemporaryPassword();
  const passwordHash = await hashPassword(temporaryPassword);

  try {
    return await withTenant(db, input.tenantId, async (tx) => {
      // 固定锁序：运维维护锁 -> 客户级现有锁（与停用/签发保持同一顺序）-> 租户 -> 员工。
      await lockAdminMaintenance(tx);
      await lockCustomerAccountScope(tx, input.tenantId);
      await recheckIssueActor(tx, input.session);

      const {
        rows: [tenant],
      } = await tx.query<{ status: string; primary_owner_employee_id: string | null }>(
        // 已持客户级 advisory 锁，与整户状态变更共用同一串行锁；只读状态即可，避免要求 tenant 写权限。
        'SELECT status, primary_owner_employee_id FROM tenant WHERE id=$1',
        [input.tenantId],
      );
      if (!tenant) throw new AppError('NOT_FOUND', '目标客户不存在');
      if (tenant.status !== '启用') {
        throw new AppError('STATE_CONFLICT', '目标客户不是启用状态，不可签发临时密码');
      }

      const {
        rows: [employee],
      } = await tx.query<{
        id: string;
        tenant_id: string;
        status: string;
        is_owner: boolean;
        version: number;
      }>(
        `SELECT id, tenant_id, status, is_owner, version
           FROM employee WHERE id=$1 AND tenant_id=$2 FOR UPDATE`,
        [input.employeeId, input.tenantId],
      );
      if (!employee) throw new AppError('NOT_FOUND', '目标客户下不存在该员工');

      // 企业主账号与 tenant.primary_owner_employee_id 命中的员工都走线下受控流程。
      if (employee.is_owner || tenant.primary_owner_employee_id === employee.id) {
        throw new AppError('STATE_CONFLICT', '企业主账号不可经后台签发临时密码');
      }
      if (employee.status !== '在职') {
        throw new AppError('STATE_CONFLICT', '仅可为在职普通员工签发临时密码');
      }
      if (employee.version !== input.expectedVersion) {
        throw new AppError('VERSION_CONFLICT', '员工版本与 If-Match 不一致，请刷新后重试');
      }

      const {
        rows: [advanced],
      } = await tx.query<{ version: number }>(
        `UPDATE employee SET version=version+1
          WHERE id=$1 AND tenant_id=$2 AND version=$3
          RETURNING version`,
        [input.employeeId, input.tenantId, input.expectedVersion],
      );
      if (!advanced) throw new AppError('VERSION_CONFLICT', '员工已被并发修改，请重新读取后重试');

      const revoked = await tx.query<{ id: string }>(
        `UPDATE session SET revoked_at=now()
          WHERE tenant_id=$1 AND employee_id=$2 AND revoked_at IS NULL
          RETURNING id`,
        [input.tenantId, input.employeeId],
      );

      const {
        rows: [saved],
      } = await tx.query<{ expires_at: Date | string }>(
        `INSERT INTO employee_password
           (employee_id, tenant_id, password_hash, must_change_password, password_expires_at,
            password_changed_at, updated_at)
         VALUES ($1, $2, $3, true, now() + interval '24 hours', now(), now())
         ON CONFLICT (employee_id) DO UPDATE SET
           tenant_id = EXCLUDED.tenant_id,
           password_hash = EXCLUDED.password_hash,
           must_change_password = true,
           password_expires_at = EXCLUDED.password_expires_at,
           password_changed_at = now(),
           updated_at = now()
         RETURNING password_expires_at AS expires_at`,
        [input.employeeId, input.tenantId, passwordHash],
      );

      // 平台脱敏审计与密码落库/会话撤销/版本前进同一事务；不含密码、哈希、手机号或姓名。
      await auditDeveloper(tx, {
        actorId: input.session.id,
        sessionId: input.session.sessionId,
        requestId: requestIdFor(request),
        source: request.auditSource,
        action: ISSUE_ACTION,
        objectType: 'employee',
        objectId: input.employeeId,
        changes: {
          tenantId: input.tenantId,
          version: advanced.version,
          ttlHours: TTL_HOURS,
          mustChange: true,
          revokedSessions: revoked.rows.length,
        },
      });

      const rawExpires = saved!.expires_at;
      const expiresAt = (rawExpires instanceof Date ? rawExpires : new Date(String(rawExpires))).toISOString();
      const parsed = DeveloperEmployeePasswordIssuedSchema.safeParse({
        tenantId: input.tenantId,
        employeeId: input.employeeId,
        version: advanced.version,
        temporaryPassword,
        expiresAt,
      });
      if (!parsed.success) throw new AppError('INTERNAL_ERROR');
      return parsed.data;
    });
  } catch (error) {
    if (error instanceof AppError) throw error;
    const code = (error as { code?: string }).code;
    if (code === '42501') throw new AppError('FORBIDDEN', '未授予员工临时密码签发权限');
    if (code === '40001') {
      throw new AppError('VERSION_CONFLICT', '员工版本与 If-Match 不一致，请刷新后重试');
    }
    if (code === 'P0002') throw new AppError('NOT_FOUND', '目标不存在');
    if (code === '23514' || code === '22P02' || code === '22023') {
      throw new AppError('VALIDATION_FAILED', '目标数据不合法');
    }
    // 不保留或回显原始数据库错误（可能含内部细节）。
    throw new AppError('INTERNAL_ERROR');
  }
}

export { ISSUE_ACTION as TEMPORARY_PASSWORD_ISSUE_ACTION };
