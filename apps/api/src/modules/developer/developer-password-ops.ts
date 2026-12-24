// 开发者内测密码专用运维 CLI（本地候选）：
//   - 不被 HTTP 注册，不读取运行时 DATABASE_URL，只读 ADMIN_OPS_DATABASE_URL；
//   - 单条 JSON 从标准输入传入，严格 schema，不接受命令行里的密码参数；
//   - 只对已存在的启用中开发者账号设置/重置限时临时密码（首登必须改密）并撤销该账号旧会话；
//   - 不输出密码或哈希；错误信息不回显输入原文。
// 运行：node apps/api/dist/modules/developer/developer-password-ops.js
import { randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { z } from 'zod';
import { AppError } from '@qingdan/contracts';
import { hashPassword } from '../../platform/auth/password.js';
import { createPgDatabase, type Database } from '../../platform/db/client.js';
import { auditDeveloper } from './accounts.js';
import { lockAdminMaintenance } from './accounts.js';

const MAX_COMMAND_BYTES = 4096;

const ResetDeveloperPasswordCommandSchema = z
  .object({
    op: z.literal('reset-temporary-password'),
    adminAccountId: z.string().uuid(),
    password: z.string().min(8).max(128),
    ttlMinutes: z.number().int().min(1).max(1440).default(60),
  })
  .strict();

export type DeveloperPasswordCommand = z.infer<typeof ResetDeveloperPasswordCommandSchema>;

/** 解析单条运维命令；失败提示不含输入原文（不能把密码带进日志）。 */
export function parseDeveloperPasswordCommand(raw: string): DeveloperPasswordCommand {
  if (raw.length > MAX_COMMAND_BYTES) throw new AppError('VALIDATION_FAILED', '运维命令超长');
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new AppError('VALIDATION_FAILED', '运维命令必须是合法 JSON');
  }
  const result = ResetDeveloperPasswordCommandSchema.safeParse(parsed);
  if (!result.success) throw new AppError('VALIDATION_FAILED', '运维命令不合法');
  return result.data;
}

export interface ResetDeveloperPasswordInput {
  readonly adminAccountId: string;
  readonly password: string;
  readonly ttlMinutes?: number;
}

export interface ResetDeveloperPasswordResult {
  readonly adminAccountId: string;
  readonly expiresAt: Date;
  readonly revokedSessions: number;
}

/**
 * 设置/重置单个开发者账号的限时临时密码：
 *   - 与账号启停共用运维锁 + 账号行锁，复检账号仍为 active；
 *   - 覆盖旧哈希，置 must_change_password=true 与 expires_at；
 *   - 撤销该账号全部未撤销 admin_session（只影响开发者侧）；同事务写脱敏平台审计。
 */
export async function resetDeveloperPassword(
  db: Database,
  input: ResetDeveloperPasswordInput,
): Promise<ResetDeveloperPasswordResult> {
  if (input.password.length < 8 || input.password.length > 128) {
    throw new AppError('VALIDATION_FAILED', '临时密码长度需为 8–128 位');
  }
  const ttlMinutes = input.ttlMinutes ?? 60;
  if (!Number.isInteger(ttlMinutes) || ttlMinutes < 1 || ttlMinutes > 1440) {
    throw new AppError('VALIDATION_FAILED', '临时密码有效期需为 1–1440 分钟');
  }
  const passwordHash = await hashPassword(input.password);

  return db.transaction(async (tx) => {
    await lockAdminMaintenance(tx);
    const {
      rows: [account],
    } = await tx.query<{ id: string; status: string }>(
      'SELECT id, status FROM admin_account WHERE id=$1 FOR UPDATE',
      [input.adminAccountId],
    );
    if (!account) throw new AppError('NOT_FOUND', '开发者账号不存在');
    if (account.status !== 'active') {
      throw new AppError('STATE_CONFLICT', '仅可为启用中的开发者账号设置临时密码');
    }

    const {
      rows: [saved],
    } = await tx.query<{ expires_at: Date | string }>(
      `INSERT INTO admin_password
         (admin_account_id, password_hash, must_change_password, password_expires_at,
          password_changed_at, updated_at)
       VALUES ($1, $2, true, now() + ($3 || ' minutes')::interval, now(), now())
       ON CONFLICT (admin_account_id) DO UPDATE SET
         password_hash = EXCLUDED.password_hash,
         must_change_password = true,
         password_expires_at = EXCLUDED.password_expires_at,
         password_changed_at = now(),
         updated_at = now()
       RETURNING password_expires_at AS expires_at`,
      [input.adminAccountId, passwordHash, String(ttlMinutes)],
    );
    const revoked = await tx.query<{ id: string }>(
      `UPDATE admin_session SET revoked_at=now()
        WHERE account_id=$1 AND revoked_at IS NULL RETURNING id`,
      [input.adminAccountId],
    );
    const {
      rows: [operator],
    } = await tx.query<{ operator: string }>('SELECT session_user AS operator');
    await auditDeveloper(tx, {
      actorId: 'ops:' + operator!.operator,
      requestId: randomUUID(),
      action: 'api_integration.admin_account.password_reset',
      objectType: 'admin_account',
      objectId: input.adminAccountId,
      source: 'cli',
      changes: { ttlMinutes, revokedSessions: revoked.rows.length, mustChange: true },
    });
    const rawExpires = saved!.expires_at;
    return {
      adminAccountId: input.adminAccountId,
      expiresAt: rawExpires instanceof Date ? rawExpires : new Date(String(rawExpires)),
      revokedSessions: revoked.rows.length,
    };
  });
}

async function run(): Promise<void> {
  const url = process.env.ADMIN_OPS_DATABASE_URL;
  if (!url) throw new Error('缺少专用运维连接');
  let input = '';
  for await (const chunk of process.stdin) {
    input += chunk;
    if (input.length > MAX_COMMAND_BYTES) throw new AppError('VALIDATION_FAILED', '运维命令超长');
  }
  const command = parseDeveloperPasswordCommand(input);
  const { database } = createPgDatabase(url);
  try {
    const result = await resetDeveloperPassword(database, command);
    console.log(
      `DEV_TEMP_PASSWORD_SET account=${result.adminAccountId} ` +
        `expires=${result.expiresAt.toISOString()} revokedSessions=${result.revokedSessions}`,
    );
  } finally {
    await database.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  void run().catch((error: unknown) => {
    console.error('开发者临时密码运维操作失败', error instanceof AppError ? error.code : '');
    process.exitCode = 1;
  });
}
