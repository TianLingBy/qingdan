// #600 B3b：开发者后台在「指定轻单客户（tenant）」下新建普通员工账号。
//
// 边界：
// - 只认真实开发者会话 + 独立域 `developer_customer_accounts.create`；不借员工 principal，
//   员工 Cookie 走不通（requireAdminScope 只解 admin_session），也不能冒充客户老板；
// - 目标 tenantId 由调用方按路径显式传入，事务内 `app.tenant_id` 只设该户；
// - 不接收工号 / isOwner / 权限：工号走生产 D48 `takeEmployeeNo`，新建默认 is_owner=false；
// - 公司、岗位逐条按目标租户校验；跨户引用 404，不迁移、不自动建档；
// - 账号、工号序列、绑定、开发者审计同一事务；失败整体回滚，不留残余；
// - 响应只回目录员工实体（掩码手机号），审计不写明文号码。
import {
  AppError,
  DeveloperCustomerEmployeeSchema,
  type DeveloperCustomerEmployee,
} from '@qingdan/contracts';
import type { FastifyRequest } from 'fastify';
import { v7 as uuidv7 } from 'uuid';
import { z } from 'zod';
import type { Database, SqlClient } from '../../platform/db/client.js';
import { requestIdFor } from '../../platform/http/request-id.js';
import { takeEmployeeNo } from '../../platform/numbering/service.js';
import { auditDeveloper } from './accounts.js';
import { requireAdminScope } from './auth.js';

const CREATE_ACTION = 'developer_customer_accounts.employee.create';

/**
 * 入参契约镜像（真源：packages/contracts/src/developer-employee-create.ts）。
 * 共享 index 本单不动，本模块先自带同构校验；接线时改为从 `@qingdan/contracts` 导入并删掉此镜像。
 */
export const CustomerEmployeeCreateInputSchema = z
  .object({
    name: z.string().trim().min(1).max(64),
    phone: z.string().regex(/^1[0-9]{10}$/),
    companyIds: z.array(z.string().uuid()).min(1),
    positionIds: z.array(z.string().uuid()).min(1),
  })
  .strict();
export type CustomerEmployeeCreateInput = z.infer<typeof CustomerEmployeeCreateInputSchema>;

interface EmployeeRow {
  id: string;
  tenant_id: string;
  name: string;
  status: '在职' | '停用';
  is_owner: boolean;
  version: number;
  phone_masked: string;
}

interface PgError {
  code?: string;
  constraint?: string;
}

const FIELDS = `id,tenant_id,name,status,is_owner,version,left(phone,3)||'****'||right(phone,4) AS phone_masked`;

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

function dedupeIds(ids: readonly string[]): string[] {
  return [...new Set(ids)];
}

function postgresError(error: unknown): AppError | null {
  const { code, constraint } = error as PgError;
  if (code === '42501') return new AppError('FORBIDDEN', '未授予新建客户员工账号的权限');
  if (code === '23505') {
    if (constraint === 'employee_phone_key' || constraint === 'developer_phone_claim_pkey') {
      return new AppError('STATE_CONFLICT', '手机号已被占用');
    }
    if (constraint === 'employee_tenant_no_key' || constraint === 'number_sequence_pkey') {
      return new AppError('STATE_CONFLICT', '工号分配冲突，请重试');
    }
    return new AppError('STATE_CONFLICT', '唯一约束冲突，请重试');
  }
  if (code === '23503') return new AppError('STATE_CONFLICT', '公司或岗位已被删除，请重试');
  if (code === '23514' || code === '22P02') return new AppError('VALIDATION_FAILED', '员工信息不合法');
  return null;
}

/** 公司：必须存在、属目标客户、启用；公司/岗位都不满足按 404（资源不在该户）。 */
async function assertBindings(
  tx: SqlClient,
  tenantId: string,
  companyIds: readonly string[],
  positionIds: readonly string[],
): Promise<void> {
  const companies = await tx.query<{ id: string }>(
    `SELECT id FROM company WHERE tenant_id = $1 AND id = ANY($2::uuid[]) AND status = '启用'`,
    [tenantId, companyIds],
  );
  if (companies.rows.length !== companyIds.length) {
    throw new AppError('NOT_FOUND', '公司不存在、已停用或不属于该客户', { companyIds });
  }
  const positions = await tx.query<{ id: string }>(
    `SELECT id FROM position WHERE tenant_id = $1 AND id = ANY($2::uuid[])`,
    [tenantId, positionIds],
  );
  if (positions.rows.length !== positionIds.length) {
    throw new AppError('NOT_FOUND', '岗位不存在或不属于该客户', { positionIds });
  }
}

/**
 * 在目标客户下新建普通员工。
 *
 * @param tenantId 目标轻单客户租户（HTTP 路径参数；调用方负责已经过开发者 create 授权）
 */
export async function createCustomerEmployee(
  db: Database,
  request: FastifyRequest,
  tenantId: string,
  input: CustomerEmployeeCreateInput,
): Promise<DeveloperCustomerEmployee> {
  // 先鉴权：真实开发者会话 + 独立 create 授予；无权时在读取任何客户数据前返回。
  const actor = await requireAdminScope(db, request, 'developer_customer_accounts.create');
  if (!z.string().uuid().safeParse(tenantId).success) {
    throw new AppError('VALIDATION_FAILED', 'tenantId 不合法', { field: 'tenantId' });
  }
  const parsed = CustomerEmployeeCreateInputSchema.safeParse(input);
  if (!parsed.success) {
    throw new AppError('VALIDATION_FAILED', '请求参数不合法', { issues: parsed.error.issues });
  }
  const { name, phone } = parsed.data;
  const companyIds = dedupeIds(parsed.data.companyIds);
  const positionIds = dedupeIds(parsed.data.positionIds);

  // tenant 是隔离根、没有 RLS 写策略：这里只做存在性只读校验。
  const tenant = await db.query('SELECT id FROM tenant WHERE id = $1', [tenantId]);
  if (tenant.rows.length === 0) throw new AppError('NOT_FOUND', '目标客户不存在');

  const employeeId = uuidv7();
  const summary: Record<string, unknown> = { tenantId, employeeId, companyIds, positionIds };

  try {
    return await db.transaction(async (tx) => {
      // 显式目标租户：本事务内 RLS 只认这一户；下面每条读写仍带 tenant_id，双保险。
      await tx.query("SELECT set_config('app.tenant_id', $1, true)", [tenantId]);
      await assertBindings(tx, tenantId, companyIds, positionIds);

      // D48 真源：租户内 6 位工号，同一事务占号，回滚即退还。
      const employeeNo = await takeEmployeeNo(tx, tenantId);

      await tx.query(
        `INSERT INTO employee(id,tenant_id,employee_no,name,phone,status,is_owner)
         VALUES ($1,$2,$3,$4,$5,'在职',false)`,
        [employeeId, tenantId, employeeNo, name, phone],
      );
      const bindings = await tx.query<{ company_id: string }>(
        `INSERT INTO employee_company_position(tenant_id,employee_id,company_id,position_id)
         SELECT $1::uuid,$2::uuid,c.company_id,p.position_id
           FROM unnest($3::uuid[]) AS c(company_id)
           CROSS JOIN unnest($4::uuid[]) AS p(position_id)
         RETURNING company_id`,
        [tenantId, employeeId, companyIds, positionIds],
      );
      if (bindings.rows.length !== companyIds.length * positionIds.length) {
        throw new AppError('INTERNAL_ERROR', '公司/岗位绑定未按全组合落库');
      }

      summary.employeeNo = employeeNo;
      // 开发者操作写平台级审计（tenant 为空），与 #597 名册/凭据审计同一口径；
      // 与账号、工号、绑定同一事务，失败一起回滚，审计不写明文手机号。
      await auditDeveloper(tx, {
        actorId: actor.id,
        sessionId: actor.sessionId,
        requestId: requestIdFor(request),
        source: request.auditSource ?? 'api',
        action: CREATE_ACTION,
        objectType: 'employee',
        objectId: employeeId,
        changes: summary,
      });

      const {
        rows: [row],
      } = await tx.query<EmployeeRow>(`SELECT ${FIELDS} FROM employee WHERE id = $1 AND tenant_id = $2`, [
        employeeId,
        tenantId,
      ]);
      return entityOf(row!);
    });
  } catch (error) {
    const mapped = postgresError(error);
    if (mapped) throw mapped;
    throw error;
  }
}
