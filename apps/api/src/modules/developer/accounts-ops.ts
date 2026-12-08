// 独立运维 CLI，不被 HTTP 注册、不读取运行时 DATABASE_URL，不接收命令行手机号。
// 单条 JSON 从标准输入传入；例如 {"op":"grant","id":"…","action":"update","granted":true}。
// 首次开通：{"op":"bootstrap","name":"…","phone":"…"}。运行 node apps/api/dist/modules/developer/accounts-ops.js。
import { pathToFileURL } from 'node:url';
import { z } from 'zod';
import { v7 as uuidv7 } from 'uuid';
import { AdminAccountCreateInputSchema, AppError } from '@qingdan/contracts';
import { createPgDatabase, type Database, type SqlClient } from '../../platform/db/client.js';
import { auditDeveloper, lockAdminMaintenance, protectLastMaintainer } from './accounts.js';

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
async function run() {
  const url = process.env.ADMIN_OPS_DATABASE_URL;
  if (!url) throw new Error('缺少专用运维连接');
  let input = '';
  for await (const chunk of process.stdin) {
    input += chunk;
    if (input.length > 2048) throw new Error('运维命令超长');
  }
  const command = z
    .discriminatedUnion('op', [
      AdminAccountCreateInputSchema.extend({ op: z.literal('bootstrap') }),
      z
        .object({
          op: z.literal('grant'),
          id: z.string().uuid(),
          action: z.enum(['create', 'update']),
          granted: z.boolean(),
        })
        .strict(),
    ])
    .parse(JSON.parse(input));
  const { database } = createPgDatabase(url);
  try {
    if (command.op === 'bootstrap') console.log(await bootstrapAdmin(database, command.name, command.phone));
    else {
      await changeAdminGrant(database, command.id, command.action, command.granted);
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
