// #600 A2：新开轻单客户（tenant + 首家公司 + 零权限普通员工岗位 + 首位 owner）。
//
// 执行边界：
// - 鉴权走主连接 + 独立域 developer_tenants.create；
// - 写入必须使用可选专用池 (DEVELOPER_TENANT_WRITE_DATABASE_URL → qingdan_tenant_writer)，
//   只执行固定函数 developer_create_customer_full；未配置即拒绝，不回退主连接/迁移/运维身份；
// - 函数内再次复核真实开发者会话与 can_create_tenants；一次事务，冲突整笔回滚。
import {
  AppError,
  DeveloperCustomerCreateInputSchema,
  DeveloperCustomerCreatedSchema,
  type DeveloperCustomerCreateInput,
  type DeveloperCustomerCreated,
} from '@qingdan/contracts';
import type { FastifyRequest } from 'fastify';
import type { Database } from '../../platform/db/client.js';
import { requestIdFor } from '../../platform/http/request-id.js';
import { requireAdminScope } from './auth.js';

interface PgError {
  code?: string;
  constraint?: string;
}

function postgresError(error: unknown): AppError | null {
  const { code, constraint } = error as PgError;
  if (code === '42501') return new AppError('FORBIDDEN', '未授予新开轻单客户的权限');
  if (code === '42883' || code === '42P01') {
    return new AppError('NOT_IMPLEMENTED', '整户专用写通道未安装');
  }
  if (code === '23505') {
    if (constraint === 'employee_phone_key' || constraint === 'developer_phone_claim_pkey') {
      return new AppError('STATE_CONFLICT', '手机号已被占用');
    }
    if (constraint === 'company_tenant_code_key') {
      return new AppError('STATE_CONFLICT', '公司码分配冲突，请重试');
    }
    return new AppError('STATE_CONFLICT', '唯一约束冲突，请重试');
  }
  if (code === '23514' || code === '22P02') {
    return new AppError('VALIDATION_FAILED', '客户、公司或主账号信息不合法');
  }
  return null;
}

export async function createCustomerAccount(
  db: Database,
  tenantWriteDb: Database | null,
  request: FastifyRequest,
  input: DeveloperCustomerCreateInput,
): Promise<DeveloperCustomerCreated> {
  // 先鉴权；没有专用写池时即使有权限也拒绝（绝不回退主连接）。
  const session = await requireAdminScope(db, request, 'developer_tenants.create');
  if (!tenantWriteDb) {
    throw new AppError('NOT_IMPLEMENTED', '未配置整户专用写通道，暂不可开户');
  }
  const parsed = DeveloperCustomerCreateInputSchema.parse(input);
  try {
    const {
      rows: [row],
    } = await tenantWriteDb.query<{ result: unknown }>(
      `SELECT developer_create_customer_full(
         $1::uuid,$2::uuid,$3::text,$4::text,$5::text,$6::text,$7::text,$8::text
       ) AS result`,
      [
        session.id,
        session.sessionId,
        parsed.name,
        parsed.ownerName,
        parsed.phone,
        parsed.companyName,
        requestIdFor(request),
        request.auditSource ?? 'api',
      ],
    );
    return DeveloperCustomerCreatedSchema.parse(row!.result);
  } catch (error) {
    const mapped = postgresError(error);
    if (mapped) throw mapped;
    throw error;
  }
}
