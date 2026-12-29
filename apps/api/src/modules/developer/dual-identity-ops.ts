// 受控同号双身份开通 CLI（本地候选）：
//   - 只通过 ADMIN_OPS_DATABASE_URL 运维连接执行，不给应用角色任何 grant 表写权限；
//   - 单条 JSON 从 stdin 传入，严格 schema；不接收命令行参数、不回显手机号或凭据；
//   - 必须至少指定一侧已有账号 id，并核对其手机号、状态；再显式写 grant，后续另一侧创建时
//     由触发器绑定到具体账号 id。换号/删除/复用不会继承授权。
// 运行：node apps/api/dist/modules/developer/dual-identity-ops.js
import { randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { z } from 'zod';
import { AppError } from '@qingdan/contracts';
import { createPgDatabase, type Database, type SqlClient } from '../../platform/db/client.js';
import { auditDeveloper } from './accounts.js';

const MAX_COMMAND_BYTES = 4096;

const GrantDualIdentityCommandSchema = z
  .object({
    op: z.literal('grant-dual-identity'),
    phone: z.string().regex(/^1[0-9]{10}$/),
    employeeId: z.string().uuid().optional(),
    adminAccountId: z.string().uuid().optional(),
  })
  .strict()
  .refine((v) => v.employeeId !== undefined || v.adminAccountId !== undefined, {
    message: '至少提供一个已有账号 id',
  });

export type GrantDualIdentityCommand = z.infer<typeof GrantDualIdentityCommandSchema>;

export function parseDualIdentityCommand(raw: string): GrantDualIdentityCommand {
  if (raw.length > MAX_COMMAND_BYTES) throw new AppError('VALIDATION_FAILED', '运维命令超长');
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new AppError('VALIDATION_FAILED', '运维命令必须是合法 JSON');
  }
  const result = GrantDualIdentityCommandSchema.safeParse(parsed);
  if (!result.success) throw new AppError('VALIDATION_FAILED', '运维命令不合法');
  return result.data;
}

export interface GrantDualIdentityInput {
  readonly phone: string;
  readonly employeeId?: string;
  readonly adminAccountId?: string;
}

export interface GrantDualIdentityResult {
  readonly employeeId: string | null;
  readonly adminAccountId: string | null;
}

function validateGrantInput(input: GrantDualIdentityInput): void {
  if (!/^1[0-9]{10}$/.test(input.phone)) {
    throw new AppError('VALIDATION_FAILED', '手机号格式不合法');
  }
  if (!input.employeeId && !input.adminAccountId) {
    throw new AppError('VALIDATION_FAILED', '至少提供一个已有账号 id');
  }
}

/** 事务内显式开通双身份授权；不修改任何密码/权限/会话。 */
export async function grantDualIdentityInTx(
  tx: SqlClient,
  input: GrantDualIdentityInput,
): Promise<GrantDualIdentityResult> {
  validateGrantInput(input);
  await tx.query(
    `SELECT pg_advisory_xact_lock(hashtextextended('developer.dual_identity:' || $1, 0))`,
    [input.phone],
  );

  let employeeId: string | null = null;
  let adminAccountId: string | null = null;

  if (input.employeeId) {
    const {
      rows: [row],
    } = await tx.query<{ id: string; phone: string; status: string }>(
      'SELECT id, phone, status FROM employee WHERE id = $1 FOR UPDATE',
      [input.employeeId],
    );
    if (!row) throw new AppError('NOT_FOUND', '员工账号不存在');
    if (row.phone !== input.phone) {
      throw new AppError('VALIDATION_FAILED', '手机号与员工账号不匹配');
    }
    if (row.status !== '在职') {
      throw new AppError('STATE_CONFLICT', '仅可为在职员工开通双身份');
    }
    employeeId = row.id;
  }

  if (input.adminAccountId) {
    const {
      rows: [row],
    } = await tx.query<{ id: string; phone: string; status: string }>(
      'SELECT id, phone, status FROM admin_account WHERE id = $1 FOR UPDATE',
      [input.adminAccountId],
    );
    if (!row) throw new AppError('NOT_FOUND', '开发者账号不存在');
    if (row.phone !== input.phone) {
      throw new AppError('VALIDATION_FAILED', '手机号与开发者账号不匹配');
    }
    if (row.status !== 'active') {
      throw new AppError('STATE_CONFLICT', '仅可为启用中的开发者账号开通双身份');
    }
    adminAccountId = row.id;
  }

  const existing = await tx.query(
    'SELECT 1 FROM developer_dual_identity_grant WHERE phone = $1 FOR UPDATE',
    [input.phone],
  );
  if (existing.rows.length > 0) {
    throw new AppError('STATE_CONFLICT', '该手机号已开通双身份授权');
  }

  const {
    rows: [operator],
  } = await tx.query<{ operator: string }>('SELECT session_user AS operator');
  await tx.query(
    `INSERT INTO developer_dual_identity_grant
       (phone, employee_id, admin_account_id, granted_by)
     VALUES ($1, $2, $3, $4)`,
    [input.phone, employeeId, adminAccountId, operator!.operator],
  );
  await auditDeveloper(tx, {
    actorId: 'ops:' + operator!.operator,
    requestId: randomUUID(),
    action: 'api_integration.admin_account.grant_dual_identity',
    objectType: 'developer_dual_identity_grant',
    objectId: employeeId ?? adminAccountId ?? undefined,
    source: 'cli',
    changes: { employeeId, adminAccountId },
  });
  return { employeeId, adminAccountId };
}

/** 受控运维显式开通双身份授权；不修改任何密码/权限/会话。 */
export async function grantDualIdentity(
  db: Database,
  input: GrantDualIdentityInput,
): Promise<GrantDualIdentityResult> {
  validateGrantInput(input);
  return db.transaction((tx) => grantDualIdentityInTx(tx, input));
}

async function run(): Promise<void> {
  const url = process.env.ADMIN_OPS_DATABASE_URL;
  if (!url) throw new Error('缺少专用运维连接');
  let input = '';
  for await (const chunk of process.stdin) {
    input += chunk;
    if (input.length > MAX_COMMAND_BYTES) throw new AppError('VALIDATION_FAILED', '运维命令超长');
  }
  const command = parseDualIdentityCommand(input);
  const { database } = createPgDatabase(url);
  try {
    await grantDualIdentity(database, command);
    console.log('已处理');
  } finally {
    await database.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  void run().catch((error: unknown) => {
    console.error('双身份运维操作失败', error instanceof AppError ? error.code : '');
    process.exitCode = 1;
  });
}
