// 开发者人工核验重置 MFA 专用运维 CLI（本地候选，独立于普通临时密码重置）：
//   - 不被 HTTP 注册，不读取运行时 DATABASE_URL，只读 ADMIN_OPS_DATABASE_URL；
//   - 单条 JSON 从标准输入传入，严格 schema，必须显式 confirm='RESET-MFA'，不接受命令行密码参数；
//   - 只对已启用且明确指定的单个开发者账号：同一事务重置限时临时密码、作废旧绑定/恢复码/会话/挑战、
//     重新初始化首登授权；审计失败整笔回滚；
//   - 不输出密码、哈希、密文或输入原文。
// 运行：node apps/api/dist/modules/developer/developer-mfa-reset-ops.js
import { randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { z } from 'zod';
import { AppError } from '@qingdan/contracts';
import { hashPassword } from '../../platform/auth/password.js';
import { createPgDatabase, type Database } from '../../platform/db/client.js';
import { auditDeveloper, lockAdminMaintenance } from './accounts.js';
import { controlledResetMfa } from './mfa-state.js';

const MAX_COMMAND_BYTES = 4096;
const MFA_RESET_ACTION = 'api_integration.admin_account.mfa_reset';
const MFA_RESET_CONFIRMATION = 'RESET-MFA';

const ResetDeveloperMfaCommandSchema = z
  .object({
    op: z.literal('reset-mfa'),
    adminAccountId: z.string().uuid(),
    password: z.string().min(8).max(128),
    ttlMinutes: z.number().int().min(1).max(1440).default(60),
    confirm: z.literal(MFA_RESET_CONFIRMATION),
  })
  .strict();

export type DeveloperMfaResetCommand = z.infer<typeof ResetDeveloperMfaCommandSchema>;

/** 解析单条人工重置命令；失败提示不含输入原文。 */
export function parseDeveloperMfaResetCommand(raw: string): DeveloperMfaResetCommand {
  if (raw.length > MAX_COMMAND_BYTES) throw new AppError('VALIDATION_FAILED', '运维命令超长');
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new AppError('VALIDATION_FAILED', '运维命令必须是合法 JSON');
  }
  const result = ResetDeveloperMfaCommandSchema.safeParse(parsed);
  if (!result.success) throw new AppError('VALIDATION_FAILED', '运维命令不合法');
  return result.data;
}

export interface ResetDeveloperMfaInput {
  readonly adminAccountId: string;
  readonly password: string;
  readonly ttlMinutes?: number;
  readonly confirm: 'RESET-MFA';
}

export interface ResetDeveloperMfaResult {
  readonly adminAccountId: string;
  readonly expiresAt: Date;
  readonly revokedSessions: number;
  readonly credentialVersion: number;
  readonly mfaReset: true;
}

/**
 * 人工核验后重置单个开发者账号的 MFA 与密码：
 *   - 仅独立命令调用，入口再次校验显式确认；与账号启停共用运维锁 + 账号行锁，复检 active；
 *   - 同一事务内重置临时密码、清空旧绑定/恢复码/会话/挑战/待绑定并重新初始化首登授权；
 *   - 密码过期时间直接取受控初始化行的同一截止；写脱敏平台审计，审计失败整笔回滚。
 */
export async function resetDeveloperMfaAndPassword(
  db: Database,
  input: ResetDeveloperMfaInput,
): Promise<ResetDeveloperMfaResult> {
  if (input.confirm !== MFA_RESET_CONFIRMATION) {
    throw new AppError('VALIDATION_FAILED', '人工重置 MFA 必须显式确认');
  }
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
      throw new AppError('STATE_CONFLICT', '仅可为启用中的开发者账号人工重置 MFA');
    }
    const revoked = await tx.query<{ id: string }>(
      `UPDATE admin_session SET revoked_at=now()
        WHERE account_id=$1 AND revoked_at IS NULL RETURNING id`,
      [input.adminAccountId],
    );
    const reset = await controlledResetMfa(tx, {
      accountId: input.adminAccountId,
      ttlMinutes,
    });
    const {
      rows: [saved],
    } = await tx.query<{ expires_at: Date | string }>(
      `INSERT INTO admin_password
         (admin_account_id, password_hash, must_change_password, password_expires_at,
          password_changed_at, updated_at)
       VALUES (
         $1, $2, true,
         (SELECT expires_at FROM admin_mfa_initialization WHERE admin_account_id=$1),
         now(), now()
       )
       ON CONFLICT (admin_account_id) DO UPDATE SET
         password_hash = EXCLUDED.password_hash,
         must_change_password = true,
         password_expires_at = EXCLUDED.password_expires_at,
         password_changed_at = now(),
         updated_at = now()
       RETURNING password_expires_at AS expires_at`,
      [input.adminAccountId, passwordHash],
    );
    const {
      rows: [operator],
    } = await tx.query<{ operator: string }>('SELECT session_user AS operator');
    await auditDeveloper(tx, {
      actorId: 'ops:' + operator!.operator,
      requestId: randomUUID(),
      action: MFA_RESET_ACTION,
      objectType: 'admin_account',
      objectId: input.adminAccountId,
      source: 'cli',
      changes: {
        ttlMinutes,
        revokedSessions: revoked.rows.length,
        mustChange: true,
        mfaReset: true,
        credentialVersion: reset.credentialVersion,
      },
    });
    const rawExpires = saved!.expires_at;
    return {
      adminAccountId: input.adminAccountId,
      expiresAt: rawExpires instanceof Date ? rawExpires : new Date(String(rawExpires)),
      revokedSessions: revoked.rows.length,
      credentialVersion: reset.credentialVersion,
      mfaReset: true,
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
  const command = parseDeveloperMfaResetCommand(input);
  const { database } = createPgDatabase(url);
  try {
    const result = await resetDeveloperMfaAndPassword(database, command);
    console.log(
      `DEV_MFA_RESET account=${result.adminAccountId} ` +
        `expires=${result.expiresAt.toISOString()} revokedSessions=${result.revokedSessions} ` +
        `credentialVersion=${result.credentialVersion}`,
    );
  } finally {
    await database.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  void run().catch((error: unknown) => {
    console.error('开发者人工核验重置 MFA 失败', error instanceof AppError ? error.code : '');
    process.exitCode = 1;
  });
}
