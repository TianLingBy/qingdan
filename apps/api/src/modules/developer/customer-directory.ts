// #600 B1：开发者「客户账号」内部只读查询。
//
// 边界（别在这里顺手扩大）：
// - **不注册路由、不做鉴权**：只供下一单（B2b）已鉴权的 handler 内部调用；
// - **只读账号元数据**：不读取业务 customer 表、订单、库存；
// - 被管理对象是开通轻单的客户（tenant），不是一个 tenant 里的多个 customer；
// - 手机号在 SQL 里脱敏，明文不出数据库；返回前用契约 schema 解析，字段不符即失败。
//
// 跨租户读取：本查询刻意不带 app.tenant_id 过滤（开发者目录要跨租户）。
// RLS 下用哪个角色执行、如何确认调用方是开发者，是 B2b 的授权点，本文件不宣称已完成。
import { z } from 'zod';
import {
  AppError,
  DeveloperCustomerDirectoryPageSchema,
  DeveloperCustomerDirectoryQuerySchema,
  DeveloperCustomerEmployeeListQuerySchema,

  DeveloperCustomerEmployeePageSchema,
  clampLimit,
  decodeCursor,
  encodeCursor,
} from '@qingdan/contracts';
import type { Database, SqlClient } from '../../platform/db/client.js';
import { withTenant } from '../../platform/auth/tenant-context.js';

export interface DirectoryQuery {
  limit?: number;
  cursor?: string;
  keyword?: string;
}

export interface EmployeeQuery {
  limit?: number;
  cursor?: string;
  keyword?: string;
}

interface TenantRow {
  id: string;
  name: string;
  status: '启用' | '停用';
  version: number;
  cursor_at: string;
}

interface OwnerRow {
  id: string;
  tenant_id: string;
  name: string;
  status: '在职' | '停用';
  phone_masked: string;
}

interface EmployeeRow {
  id: string;
  tenant_id: string;
  name: string;
  status: '在职' | '停用';
  is_owner: boolean;
  version: number;
  phone_masked: string;
  cursor_at: string;
}

function cursorOf(query: { cursor?: string }) {
  const cursor = query.cursor ? decodeCursor(query.cursor) : null;
  if (cursor && !z.string().uuid().safeParse(cursor.id).success) {
    throw new AppError('VALIDATION_FAILED', 'cursor 不合法');
  }
  return cursor;
}

/**
 * 租户目录：先按游标分页取 tenant（tenant 是隔离根、无 RLS），再对**本页真实租户逐个**
 * 用事务局部 `app.tenant_id` 读该户所有者（employee 是 FORCE RLS）。
 * 不接收客户端 tenantIds 批量查询、不设全连接/session 级上下文；每户一次查询、结果分别合成。
 * 所有者为空时保留 `owners: []`。
 */
export async function listTenantDirectory(db: Database, query: DirectoryQuery) {
  const parsed = DeveloperCustomerDirectoryQuerySchema.parse(query);
  const limit = clampLimit(parsed.limit);
  const cursor = cursorOf(parsed);
  const keyword = parsed.keyword ?? null;

  const { rows } = await db.transaction(async (tx) =>
    tx.query<TenantRow>(
      `SELECT id,name,status,version,to_char(created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_at FROM tenant
        WHERE ($1::timestamptz IS NULL OR (created_at,id) < ($1::timestamptz,$2::uuid))
          AND ($3::text IS NULL OR position(lower($3) in lower(name)) > 0)
        ORDER BY created_at DESC,id DESC LIMIT $4`,
      [cursor?.createdAt ?? null, cursor?.id ?? null, keyword, limit + 1],
    ),
  );
  const page = rows.slice(0, limit);
  // 逐户事务：提交/回滚即清空局部 app.tenant_id，不会把上户上下文留给同连接的下一次查询。
  const items = [];
  for (const row of page) {
    items.push({
      tenantId: row.id,
      name: row.name,
      status: row.status,
      version: row.version,
      owners: await withTenant(db, row.id, (tx) => loadOwners(tx, row.id)),
    });
  }
  const last = page.at(-1);
  const result = {
    items,
    nextCursor:
      rows.length > limit && last ? encodeCursor({ createdAt: last.cursor_at, id: last.id }) : null,
  };
  return DeveloperCustomerDirectoryPageSchema.parse(result);
}

async function loadOwners(tx: SqlClient, tenantId: string) {
  const { rows } = await tx.query<OwnerRow>(
    `SELECT id,tenant_id,name,status,left(phone,3)||'****'||right(phone,4) AS phone_masked
       FROM employee WHERE tenant_id = $1::uuid AND is_owner = true
      ORDER BY created_at,id`,
    [tenantId],
  );
  return rows.map((row) => ({
    id: row.id,
    name: row.name,
    phoneMasked: row.phone_masked,
    status: row.status,
  }));
}

/**
 * 租户内员工列表：`tenant_id` 强制过滤（没有它不许查），稳定游标 + 名称关键词搜索。
 * 手机号在 SQL 里脱敏；整户暂停是 tenant 级状态，不改这里的个人 `status`。
 */
export async function listTenantEmployees(db: Database, tenantId: string, query: EmployeeQuery) {
  if (!z.string().uuid().safeParse(tenantId).success) {
    throw new AppError('VALIDATION_FAILED', 'tenantId 不合法', { field: 'tenantId' });
  }
  const parsed = DeveloperCustomerEmployeeListQuerySchema.parse(query);
  const limit = clampLimit(parsed.limit);
  const cursor = cursorOf(parsed);
  const keyword = parsed.keyword ?? null;

  return withTenant(db, tenantId, async (tx) => {
    const { rows } = await tx.query<EmployeeRow>(
      `SELECT id,tenant_id,name,status,is_owner,version,
              to_char(created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_at,
              left(phone,3)||'****'||right(phone,4) AS phone_masked
         FROM employee
        WHERE tenant_id = $1::uuid
          AND ($2::timestamptz IS NULL OR (created_at,id) < ($2::timestamptz,$3::uuid))
          AND ($4::text IS NULL OR position(lower($4) in lower(name)) > 0)
        ORDER BY created_at DESC,id DESC LIMIT $5`,
      [tenantId, cursor?.createdAt ?? null, cursor?.id ?? null, keyword, limit + 1],
    );
    const page = rows.slice(0, limit);
    const last = page.at(-1);
    const result = {
      items: page.map((row) => ({
        id: row.id,
        tenantId: row.tenant_id,
        name: row.name,
        phoneMasked: row.phone_masked,
        status: row.status,
        isOwner: row.is_owner,
        version: row.version,
      })),
      nextCursor:
        rows.length > limit && last ? encodeCursor({ createdAt: last.cursor_at, id: last.id }) : null,
    };
    return DeveloperCustomerEmployeePageSchema.parse(result);
  });
}
