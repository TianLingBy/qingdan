// #600 C2：开发者后台改名（客户名 + 首位 owner 姓名；普通员工姓名）。
//
// 授权沿用既有 update（不新增 scope，D109/D110）：
// - 客户改名 = developer_tenants.update（能停整户就能改客户名）；
// - 普通员工改名 = developer_customer_accounts.update（能停员工就能改该户普通员工名）；
// 两者不互授。写入只走配置的 qingdan_tenant_writer 固定函数，函数内再次独立校验会话与授权列，
// 并与整户/个人停用共用同一把户级 advisory 锁与锁序。无写通道即拒绝，不回退主连接。
import {
  AppError,
  DeveloperCustomerEmployeeSchema,
  DeveloperCustomerNameInputSchema,
  DeveloperCustomerNameSchema,
  type DeveloperCustomerEmployee,
  type DeveloperCustomerName,
} from '@qingdan/contracts';
import type { FastifyRequest } from 'fastify';
import type { Database } from '../../platform/db/client.js';
import { requestIdFor } from '../../platform/http/request-id.js';
import { requireAdminScope } from './auth.js';

interface PgError {
  code?: string;
}

function writeUnavailable(): AppError {
  return new AppError('NOT_IMPLEMENTED', '未配置整户专用写通道，暂不可改名');
}

function positiveVersion(version: number): void {
  if (!Number.isSafeInteger(version) || version < 1) {
    throw new AppError('VERSION_CONFLICT', 'If-Match 必须给出正整数版本');
  }
}

/** 客户改名：tenant 名称与首位 owner 姓名同事务；公司/手机号/状态/授权不动。 */
export async function renameCustomer(
  db: Database,
  tenantWriteDb: Database | null,
  request: FastifyRequest,
  tenantId: string,
  version: number,
  input: unknown,
): Promise<DeveloperCustomerName> {
  const session = await requireAdminScope(db, request, 'developer_tenants.update');
  if (!tenantWriteDb) throw writeUnavailable();
  const { name } = DeveloperCustomerNameInputSchema.parse(input);
  positiveVersion(version);
  try {
    const {
      rows: [row],
    } = await tenantWriteDb.query<{ result: unknown }>(
      `SELECT developer_rename_tenant($1::uuid,$2::uuid,$3::uuid,$4::text,$5::int,$6::text,$7::text) AS result`,
      [session.id, session.sessionId, tenantId, name, version, requestIdFor(request), request.auditSource ?? 'api'],
    );
    return DeveloperCustomerNameSchema.parse(row!.result);
  } catch (error) {
    throw mapRenameError(error);
  }
}

/** 普通员工改名：仅非 owner、目标与版本绑定、跨户 404；员工授权不能改任何 owner。 */
export async function renameCustomerEmployee(
  db: Database,
  tenantWriteDb: Database | null,
  request: FastifyRequest,
  tenantId: string,
  employeeId: string,
  version: number,
  input: unknown,
): Promise<DeveloperCustomerEmployee> {
  const session = await requireAdminScope(db, request, 'developer_customer_accounts.update');
  if (!tenantWriteDb) throw writeUnavailable();
  const { name } = DeveloperCustomerNameInputSchema.parse(input);
  positiveVersion(version);
  try {
    const {
      rows: [row],
    } = await tenantWriteDb.query<{ result: unknown }>(
      `SELECT developer_rename_employee($1::uuid,$2::uuid,$3::uuid,$4::uuid,$5::text,$6::int,$7::text,$8::text) AS result`,
      [
        session.id,
        session.sessionId,
        tenantId,
        employeeId,
        name,
        version,
        requestIdFor(request),
        request.auditSource ?? 'api',
      ],
    );
    return DeveloperCustomerEmployeeSchema.parse(row!.result);
  } catch (error) {
    throw mapRenameError(error);
  }
}

function mapRenameError(error: unknown): AppError {
  if (error instanceof AppError) return error;
  const code = (error as PgError).code;
  switch (code) {
    case '42501':
      return new AppError('FORBIDDEN', '未授予该改名操作权限（或目标为 owner，不能按员工改）');
    case '40001':
      return new AppError('VERSION_CONFLICT', '版本与 If-Match 不一致，请刷新后重试');
    case 'P0002':
      return new AppError('NOT_FOUND', '目标客户或员工不存在');
    case 'P6001':
      return new AppError('STATE_CONFLICT', '首位 owner 已不再是本户 owner，拒绝改名', {
        reason: 'PRIMARY_OWNER_CHANGED',
      });
    case 'P6002':
      return new AppError('STATE_CONFLICT', '没有可信的首位 owner 证据，拒绝改名', {
        reason: 'PRIMARY_OWNER_MISSING',
      });
    case 'P6003':
      return new AppError('STATE_CONFLICT', '首位 owner 无法唯一确认，拒绝改名', {
        reason: 'PRIMARY_OWNER_AMBIGUOUS',
      });
    case '22023':
      return new AppError('VALIDATION_FAILED', '姓名不合法（trim 后 1..64）');
    case '42883':
    case '42P01':
      return new AppError('NOT_IMPLEMENTED', '改名专用写通道未安装');
    default:
      return error as AppError;
  }
}
