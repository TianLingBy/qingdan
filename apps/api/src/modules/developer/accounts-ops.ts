// 独立运维 CLI，不被 HTTP 注册、不读取运行时 DATABASE_URL，不接收命令行手机号。
// 单条 JSON 从标准输入传入，所有字段都走固定 schema，不做任意字段/SQL 拼接：
//   首次开通：{"op":"bootstrap","name":"…","phone":"…"}
//   旧名册授权（api_integration，兼容保留）：{"op":"grant","id":"…","action":"create|update","granted":true}
//   #600 独立域授权（推荐）：{"op":"grant-scope","id":"…","scope":"developer_customer_accounts.read","granted":true}
// 运行：node apps/api/dist/modules/developer/accounts-ops.js
import { pathToFileURL } from 'node:url';
import { z } from 'zod';
import { v7 as uuidv7 } from 'uuid';
import { AdminAccountCreateInputSchema, AppError } from '@qingdan/contracts';
import { createPgDatabase, type Database, type SqlClient } from '../../platform/db/client.js';
import { auditDeveloper, lockAdminMaintenance, protectLastMaintainer } from './accounts.js';

/**
 * #600：可运维授予/撤销的独立域白名单。
 *
 * 只允许这五项；每项映射到 `admin_account` 的一个固定列。列名来自本表常量，
 * 不接受调用方传入的列名或 SQL 片段（禁止任意字段/SQL 拼接）。
 */
export const OPERATOR_SCOPE_COLUMNS = {
  'developer_customer_accounts.read': 'can_read_customer_accounts',
  'developer_customer_accounts.create': 'can_create_customer_accounts',
  'developer_customer_accounts.update': 'can_update_customer_accounts',
  'developer_tenants.create': 'can_create_tenants',
  'developer_tenants.update': 'can_update_tenants',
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

async function operatorAudit(tx: SqlClient, action: string, id: string, changes?: Record<string, unknown>) {
  const {
    rows: [row],
  } = await tx.query<{ operator: string }>('SELECT session_user AS operator');
  await auditDeveloper(tx, {
    actorId: 'ops:' + row!.operator,
    requestId: uuidv7(),
    objectType: 'admin_account',
    objectId: id,
    action: 'api_integration.admin_account.' + action,
    source: 'cli',
    changes,
  });
}

export async function bootstrapAdmin(db: Database, name: string, phone: string): Promise<string> {
  return db.transaction(async (tx) => {
    await lockAdminMaintenance(tx);
    if ((await tx.query('SELECT id FROM admin_account LIMIT 1')).rows.length) {
      throw new AppError('STATE_CONFLICT', '已有管理员账号，首次开通不可重复');
    }
    const id = uuidv7();
    // 应用 DB 用户没有 INSERT(can_create,can_update)，不能调用该入口创建高权限账号。
    await tx.query(
      'INSERT INTO admin_account(id,name,phone,can_create,can_update) VALUES ($1,$2,$3,true,true)',
      [id, name, phone],
    );
    await operatorAudit(tx, 'bootstrap', id);
    return id;
  });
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
 * 与旧 `grant` 分离：撤/授这五项不会隐式改动 api_integration 的 can_create/can_update，
 * 也不改变「至少保留一名可启停账号的维护者」的既有保护。
 */
export async function changeScopeGrant(
  db: Database,
  id: string,
  scope: string,
  granted: boolean,
) {
  const safeScope = scopeColumn(scope);
  const col = OPERATOR_SCOPE_COLUMNS[safeScope];
  return db.transaction(async (tx) => {
    await lockAdminMaintenance(tx);
    const result = await tx.query('SELECT 1 FROM admin_account WHERE id=$1 FOR UPDATE', [id]);
    if (!result.rows.length) throw new AppError('NOT_FOUND');
    await tx.query(`UPDATE admin_account SET ${col}=$2,version=version+1 WHERE id=$1 AND ${col}<>$2`, [
      id,
      granted,
    ]);
    await operatorAudit(tx, 'grant_scope', id, { scope: safeScope, granted });
  });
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
    } else {
      await changeScopeGrant(database, command.id, command.scope, command.granted);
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
