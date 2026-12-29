// 独立运维 CLI，不被 HTTP 注册、不读取运行时 DATABASE_URL，不接收命令行手机号。
// 单条 JSON 从标准输入传入，所有字段都走固定 schema，不做任意字段/SQL 拼接：
//   首次开通：{"op":"bootstrap","name":"…","phone":"…"}
//   旧名册授权（api_integration，兼容保留）：{"op":"grant","id":"…","action":"create|update","granted":true}
//   独立域授权（推荐，白名单含既有五项 + developer_access + developer_employee_login +
//   developer_employee_password + developer_overview + developer_audit）：
//     {"op":"grant-scope","id":"…","scope":"developer_customer_accounts.read","granted":true}
//   #612 指定唯一主账号（只允许首次）：{"op":"designate-read-primary","id":"…"}
//   #612 主账号逐公司授权：{"op":"business-company-grant","id":"…","tenantId":"…","companyId":"…","granted":true}
// 运行：node apps/api/dist/modules/developer/accounts-ops.js
import { pathToFileURL } from 'node:url';
import { z } from 'zod';
import { v7 as uuidv7 } from 'uuid';
import { AdminAccountCreateInputSchema, AppError } from '@qingdan/contracts';
import { createPgDatabase, type Database, type SqlClient } from '../../platform/db/client.js';
import {
  auditDeveloper,
  lockAdminMaintenance,
  protectLastAccessMaintainer,
  protectLastMaintainer,
} from './accounts.js';

/**
 * #600：可运维授予/撤销的独立域白名单。
 *
 * 只允许白名单列出的独立域（既有五项、developer_access.read/update、
 * developer_employee_login.read、developer_employee_password.update、
 * developer_overview.read、developer_audit.read）；
 * 每项映射到 `admin_account` 的一个固定列。
 * 列名来自本表常量，
 * 不接受调用方传入的列名或 SQL 片段（禁止任意字段/SQL 拼接）。
 */
export const OPERATOR_SCOPE_COLUMNS = {
  'developer_customer_accounts.read': 'can_read_customer_accounts',
  'developer_customer_accounts.create': 'can_create_customer_accounts',
  'developer_customer_accounts.update': 'can_update_customer_accounts',
  'developer_tenants.create': 'can_create_tenants',
  'developer_tenants.update': 'can_update_tenants',
  'developer_access.read': 'can_read_developer_access',
  'developer_access.update': 'can_update_developer_access',
  'developer_employee_login.read': 'can_read_employee_login',
  'developer_employee_password.update': 'can_issue_employee_password',
  'developer_overview.read': 'can_read_developer_overview',
  'developer_audit.read': 'can_read_developer_audit',
} as const;
export type OperatorScope = keyof typeof OPERATOR_SCOPE_COLUMNS;

export const OperatorScopeSchema = z.enum(
  Object.keys(OPERATOR_SCOPE_COLUMNS) as [OperatorScope, ...OperatorScope[]],
);

/** 运维 CLI 命令（严格 schema：未知字段、未知 scope、任意列名一律拒绝）。 */
const OperatorCommandSchema = z.discriminatedUnion('op', [
  AdminAccountCreateInputSchema.extend({ op: z.literal('bootstrap') }),
  z
    .object({
      op: z.literal('grant'),
      id: z.string().uuid(),
      // 旧版名册授权口径：只改 api_integration 的 can_create / can_update。
      action: z.enum(['create', 'update']),
      granted: z.boolean(),
    })
    .strict(),
  z
    .object({
      op: z.literal('grant-scope'),
      id: z.string().uuid(),
      scope: OperatorScopeSchema,
      granted: z.boolean(),
    })
    .strict(),
  // #612：唯一主账号只能显式首次指定；公司授权只认已指定的那个账号。
  z
    .object({
      op: z.literal('designate-read-primary'),
      id: z.string().uuid(),
    })
    .strict(),
  z
    .object({
      op: z.literal('business-company-grant'),
      id: z.string().uuid(),
      tenantId: z.string().uuid(),
      companyId: z.string().uuid(),
      granted: z.boolean(),
    })
    .strict(),
]);
export type OperatorCommand = z.infer<typeof OperatorCommandSchema>;

export const OPERATOR_COMMAND_MAX_BYTES = 2048;

/**
 * 解析单条运维命令。输入只可能是 JSON；失败信息不回显原文，
 * 避免把手机号/连接串带进日志。
 */
export function parseOperatorCommand(raw: string): OperatorCommand {
  if (raw.length > OPERATOR_COMMAND_MAX_BYTES) {
    throw new AppError('VALIDATION_FAILED', '运维命令超长');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new AppError('VALIDATION_FAILED', '运维命令必须是合法 JSON');
  }
  const result = OperatorCommandSchema.safeParse(parsed);
  if (!result.success) {
    throw new AppError('VALIDATION_FAILED', '运维命令不合法', {
      issues: result.error.issues.map((issue) => ({ path: issue.path.join('.'), code: issue.code })),
    });
  }
  return result.data;
}

function scopeColumn(scope: string): OperatorScope {
  if (!Object.prototype.hasOwnProperty.call(OPERATOR_SCOPE_COLUMNS, scope)) {
    throw new AppError('VALIDATION_FAILED', '不支持的授权项');
  }
  return scope as OperatorScope;
}

export async function operatorAudit(
  tx: SqlClient,
  action: string,
  id: string,
  changes?: Record<string, unknown>,
  objectType = 'admin_account',
) {
  const {
    rows: [row],
  } = await tx.query<{ operator: string }>('SELECT session_user AS operator');
  await auditDeveloper(tx, {
    actorId: 'ops:' + row!.operator,
    requestId: uuidv7(),
    objectType,
    objectId: id,
    action: 'api_integration.admin_account.' + action,
    source: 'cli',
    changes,
  });
}

export async function bootstrapAdminInTx(
  tx: SqlClient,
  name: string,
  phone: string,
  options?: { readonly provisionedKind?: 'main' | 'sub' },
): Promise<string> {
  await lockAdminMaintenance(tx);
  if ((await tx.query('SELECT id FROM admin_account LIMIT 1')).rows.length) {
    throw new AppError('STATE_CONFLICT', '已有管理员账号，首次开通不可重复');
  }
  const id = uuidv7();
  // 应用 DB 用户没有 INSERT(can_create,can_update)，不能调用该入口创建高权限账号。
  await tx.query(
    `INSERT INTO admin_account(id,name,phone,can_create,can_update,provisioned_kind)
     VALUES ($1,$2,$3,true,true,$4)`,
    [id, name, phone, options?.provisionedKind ?? null],
  );
  await operatorAudit(tx, 'bootstrap', id);
  return id;
}

export async function bootstrapAdmin(db: Database, name: string, phone: string): Promise<string> {
  return db.transaction((tx) => bootstrapAdminInTx(tx, name, phone));
}

/** 旧版名册授权（api_integration.create / update），保持兼容。 */
export async function changeAdminGrant(
  db: Database,
  id: string,
  action: 'create' | 'update',
  granted: boolean,
) {
  return db.transaction(async (tx) => {
    await lockAdminMaintenance(tx);
    const result = await tx.query('SELECT 1 FROM admin_account WHERE id=$1 FOR UPDATE', [id]);
    if (!result.rows.length) throw new AppError('NOT_FOUND');
    if (action === 'update' && !granted) await protectLastMaintainer(tx, id);
    const col = action === 'create' ? 'can_create' : 'can_update';
    await tx.query(`UPDATE admin_account SET ${col}=$2,version=version+1 WHERE id=$1 AND ${col}<>$2`, [
      id,
      granted,
    ]);
    await operatorAudit(tx, 'grant', id, { action, granted });
  });
}

/**
 * #600 独立域授权：只改白名单里的固定列，授予与撤销同一入口。
 * 与旧 `grant` 分离：撤/授白名单独立域不会隐式改动 api_integration 的 can_create/can_update，
 * 也不改变「至少保留一名可启停账号的维护者」的既有保护。
 */
async function applyScopeGrant(
  tx: SqlClient,
  id: string,
  safeScope: OperatorScope,
  granted: boolean,
) {
  const col = OPERATOR_SCOPE_COLUMNS[safeScope];
  await lockAdminMaintenance(tx);
  const result = await tx.query('SELECT 1 FROM admin_account WHERE id=$1 FOR UPDATE', [id]);
  if (!result.rows.length) throw new AppError('NOT_FOUND');
  if (safeScope === 'developer_access.update' && !granted) {
    await protectLastAccessMaintainer(tx, id);
  }
  await tx.query(`UPDATE admin_account SET ${col}=$2,version=version+1 WHERE id=$1 AND ${col}<>$2`, [
    id,
    granted,
  ]);
  await operatorAudit(tx, 'grant_scope', id, { scope: safeScope, granted });
}

export async function changeScopeGrantInTx(
  tx: SqlClient,
  id: string,
  scope: string,
  granted: boolean,
) {
  return applyScopeGrant(tx, id, scopeColumn(scope), granted);
}

export async function changeScopeGrant(
  db: Database,
  id: string,
  scope: string,
  granted: boolean,
) {
  const safeScope = scopeColumn(scope);
  return db.transaction((tx) => applyScopeGrant(tx, id, safeScope, granted));
}

/**
 * #612：唯一开发者主账号只允许在受控运维里首次显式指定。
 *
 * - 目标必须是已存在且 `status='active'` 的 admin_account；
 * - 已有主账号时绝不覆盖/转移：同一 id 重复指定按幂等处理，另一个 id 一律 STATE_CONFLICT；
 * - 不存在自助或自动指定入口，也不从既有授权/会话推导。
 */
export async function designateReadPrimaryInTx(tx: SqlClient, id: string): Promise<string> {
  await lockAdminMaintenance(tx);
  const account = await tx.query<{ status: string }>('SELECT status FROM admin_account WHERE id=$1 FOR UPDATE', [
    id,
  ]);
  if (!account.rows.length) throw new AppError('NOT_FOUND');
  if (account.rows[0]!.status !== 'active') {
    throw new AppError('STATE_CONFLICT', '只能指定启用中的账号为主账号');
  }
  const { rows } = await tx.query<{ account_id: string }>(
    'SELECT account_id FROM developer_read_primary FOR UPDATE',
  );
  const current = rows[0]?.account_id;
  if (current === id) {
    // 同一人重复指定不改行、不产生第二条主账号记录；这不是转移。
    await operatorAudit(tx, 'designate_read_primary', id, { accountId: id, unchanged: true });
    return id;
  }
  if (current) {
    throw new AppError('STATE_CONFLICT', '已指定其他开发者主账号，不可覆盖或转移');
  }
  try {
    await tx.query('INSERT INTO developer_read_primary(account_id) VALUES ($1)', [id]);
  } catch (error) {
    // 绕过运维锁的并发写入由 singleton 唯一约束兜底，仍按“已有他人”拒绝。
    if ((error as { code?: string }).code === '23505') {
      throw new AppError('STATE_CONFLICT', '已指定其他开发者主账号，不可覆盖或转移');
    }
    throw error;
  }
  await operatorAudit(tx, 'designate_read_primary', id, { accountId: id });
  return id;
}

export async function designateReadPrimary(db: Database, id: string): Promise<string> {
  return db.transaction((tx) => designateReadPrimaryInTx(tx, id));
}

/**
 * #612：只给已指定的主账号逐公司授权；撤销即删行，重授换新 generation。
 *
 * - 非主账号（含尚未指定、或已被指定为别人）一律 FORBIDDEN，不能先攒授权再指定；
 * - company 必须属于传入的 tenant（显式校验优先于复合外键，错误更明确）；
 * - 同一公司重复授予是幂等 no-op：ON CONFLICT DO NOTHING，不换 generation、不令当前选择失效；
 *   只有撤销删行后重新授予才产生新 generation。
 */
export async function changeBusinessCompanyGrantInTx(
  tx: SqlClient,
  id: string,
  tenantId: string,
  companyId: string,
  granted: boolean,
) {
  await lockAdminMaintenance(tx);
  const account = await tx.query('SELECT 1 FROM admin_account WHERE id=$1 FOR SHARE', [id]);
  if (!account.rows.length) throw new AppError('NOT_FOUND');
  const primary = await tx.query('SELECT 1 FROM developer_read_primary WHERE account_id=$1 FOR SHARE', [id]);
  if (!primary.rows.length) throw new AppError('FORBIDDEN', '仅可为已指定的开发者主账号授权');
  const company = await tx.query('SELECT 1 FROM company WHERE id=$1 AND tenant_id=$2', [companyId, tenantId]);
  if (!company.rows.length) throw new AppError('NOT_FOUND', '同户公司不存在');

  if (granted) {
    // 已授权行不做 UPDATE（触发器会在任何 UPDATE 上轮换 generation），重复授予保持幂等。
    await tx.query(
      `INSERT INTO developer_read_grant(account_id,tenant_id,company_id)
       VALUES ($1,$2,$3)
       ON CONFLICT (account_id,tenant_id,company_id) DO NOTHING`,
      [id, tenantId, companyId],
    );
    await operatorAudit(
      tx,
      'grant_business_company',
      id,
      { accountId: id, tenantId, companyId, granted: true },
      'developer_read_grant',
    );
    return;
  }

  const { rows } = await tx.query<{ removed: number }>(
    'DELETE FROM developer_read_grant WHERE account_id=$1 AND tenant_id=$2 AND company_id=$3 RETURNING 1 AS removed',
    [id, tenantId, companyId],
  );
  await operatorAudit(
    tx,
    'grant_business_company',
    id,
    { accountId: id, tenantId, companyId, granted: false, removed: rows.length > 0 },
    'developer_read_grant',
  );
}

export async function changeBusinessCompanyGrant(
  db: Database,
  id: string,
  tenantId: string,
  companyId: string,
  granted: boolean,
) {
  return db.transaction((tx) => changeBusinessCompanyGrantInTx(tx, id, tenantId, companyId, granted));
}

async function run() {
  const url = process.env.ADMIN_OPS_DATABASE_URL;
  if (!url) throw new Error('缺少专用运维连接');
  let input = '';
  for await (const chunk of process.stdin) {
    input += chunk;
    if (input.length > OPERATOR_COMMAND_MAX_BYTES) throw new Error('运维命令超长');
  }
  const command = parseOperatorCommand(input);
  const { database } = createPgDatabase(url);
  try {
    if (command.op === 'bootstrap') {
      console.log(await bootstrapAdmin(database, command.name, command.phone));
    } else if (command.op === 'grant') {
      await changeAdminGrant(database, command.id, command.action, command.granted);
      console.log('已处理');
    } else if (command.op === 'grant-scope') {
      await changeScopeGrant(database, command.id, command.scope, command.granted);
      console.log('已处理');
    } else if (command.op === 'designate-read-primary') {
      await designateReadPrimary(database, command.id);
      console.log('已处理');
    } else {
      await changeBusinessCompanyGrant(database, command.id, command.tenantId, command.companyId, command.granted);
      console.log('已处理');
    }
  } finally {
    await database.close();
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  void run().catch((error: unknown) => {
    // 不把可能含有手机号、凭证或连接串的原始错误写到日志。
    console.error('管理员运维操作失败', error instanceof AppError ? error.code : '');
    process.exitCode = 1;
  });
}
