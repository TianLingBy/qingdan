// 员工内测密码专用运维 CLI（本地候选）：
//   - 不被 HTTP 注册，不读取运行时 DATABASE_URL，只读 ADMIN_OPS_DATABASE_URL；
//   - 单条 JSON 从标准输入传入，严格 schema，不接受命令行里的密码参数（避免进程列表/历史泄露）；
//   - 只为「在职员工 + 启用租户」设置/重置限时临时密码（必须改密），并撤销该员工旧会话；
//   - 不输出密码或哈希；错误信息不回显输入原文。
// 运行：node apps/api/dist/modules/platform/employee-password-ops.js
import { randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { z } from 'zod';
import { AppError } from '@qingdan/contracts';
import { recordAudit } from '../../platform/audit/writer.js';
import { hashPassword } from '../../platform/auth/password.js';
import {
  isIssuableAccount,
  loadIssuableAccount,
  lockCustomerAccountScope,
} from '../../platform/auth/issuance-guard.js';
import { createPgDatabase, type Database } from '../../platform/db/client.js';

const MAX_COMMAND_BYTES = 4096;

const ResetTemporaryPasswordCommandSchema = z
  .object({
    op: z.literal('reset-temporary-password'),
    tenantId: z.string().uuid(),
    employeeId: z.string().uuid(),
    password: z.string().min(8).max(128),
    ttlMinutes: z.number().int().min(1).max(1440).default(60),
  })
  .strict();

export type EmployeePasswordCommand = z.infer<typeof ResetTemporaryPasswordCommandSchema>;

/** 解析单条运维命令；失败提示不含输入原文（不能把密码带进日志）。 */
export function parseEmployeePasswordCommand(raw: string): EmployeePasswordCommand {
  if (raw.length > MAX_COMMAND_BYTES) {
    throw new AppError('VALIDATION_FAILED', '运维命令超长');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new AppError('VALIDATION_FAILED', '运维命令必须是合法 JSON');
  }
  const result = ResetTemporaryPasswordCommandSchema.safeParse(parsed);
  if (!result.success) {
    throw new AppError('VALIDATION_FAILED', '运维命令不合法');
  }
  return result.data;
}

export interface ResetEmployeePasswordInput {
  readonly tenantId: string;
  readonly employeeId: string;
  readonly password: string;
  readonly ttlMinutes?: number;
}

export interface ResetEmployeePasswordResult {
  readonly employeeId: string;
  readonly tenantId: string;
  readonly expiresAt: Date;
  readonly revokedSessions: number;
}

/**
 * 设置/重置单个员工的限时临时密码：
 *   - 与登录/停用共用同一把租户锁，复检员工在职 + 租户启用；
 *   - 覆盖旧密码哈希，置 must_change_password=true 与 expires_at；
 *   - 撤销该员工尚未撤销的旧会话（重置后旧会话立即失效）。
 */
export async function resetEmployeePassword(
  db: Database,
  input: ResetEmployeePasswordInput,
): Promise<ResetEmployeePasswordResult> {
  if (input.password.length < 8 || input.password.length > 128) {
    throw new AppError('VALIDATION_FAILED', '临时密码长度需为 8–128 位');
  }
  const ttlMinutes = input.ttlMinutes ?? 60;
  if (!Number.isInteger(ttlMinutes) || ttlMinutes < 1 || ttlMinutes > 1440) {
    throw new AppError('VALIDATION_FAILED', '临时密码有效期需为 1–1440 分钟');
  }
  const passwordHash = await hashPassword(input.password);

  const result = await db.transaction(async (tx) => {
    await tx.query(`SELECT set_config('app.tenant_id', $1, true)`, [input.tenantId]);
    await lockCustomerAccountScope(tx, input.tenantId);
    const account = await loadIssuableAccount(tx, input.tenantId, input.employeeId);
    if (!isIssuableAccount(account)) {
      throw new AppError('STATE_CONFLICT', '仅可为在职员工且启用租户设置临时密码');
    }

    const saved = await tx.query<{ expires_at: Date | string }>(
      `INSERT INTO employee_password
         (employee_id, tenant_id, password_hash, must_change_password, password_expires_at,
          password_changed_at, updated_at)
       VALUES ($1, $2, $3, true, now() + ($4 || ' minutes')::interval, now(), now())
       ON CONFLICT (employee_id) DO UPDATE SET
         tenant_id = EXCLUDED.tenant_id,
         password_hash = EXCLUDED.password_hash,
         must_change_password = true,
         password_expires_at = EXCLUDED.password_expires_at,
         password_changed_at = now(),
         updated_at = now()
       RETURNING password_expires_at AS expires_at`,
      [input.employeeId, input.tenantId, passwordHash, String(ttlMinutes)],
    );

    const revoked = await tx.query<{ id: string }>(
      `UPDATE session
          SET revoked_at = now()
        WHERE tenant_id = $1 AND employee_id = $2 AND revoked_at IS NULL
        RETURNING id`,
      [input.tenantId, input.employeeId],
    );

    const rawExpires = saved.rows[0]?.expires_at;
    const expiresAt = rawExpires instanceof Date ? rawExpires : new Date(String(rawExpires));
    return {
      employeeId: input.employeeId,
      tenantId: input.tenantId,
      expiresAt,
      revokedSessions: revoked.rows.length,
    };
  });

  // 受控运维操作留痕：只记操作对象与 TTL/撤销数，不记密码或哈希。
  await recordAudit(db, {
    tenantId: input.tenantId,
    actorType: 'system',
    actorId: 'employee-password-ops',
    source: 'cli',
    action: 'platform.employee.password_reset',
    objectType: 'employee',
    objectId: input.employeeId,
    changeSummary: { ttlMinutes, revokedSessions: result.revokedSessions, mustChange: true },
    result: 'success',
    requestId: `ops-${randomUUID()}`,
  });
  return result;
}

async function run(): Promise<void> {
  const url = process.env.ADMIN_OPS_DATABASE_URL;
  if (!url) throw new Error('缺少专用运维连接');
  let input = '';
  for await (const chunk of process.stdin) {
    input += chunk;
    if (input.length > MAX_COMMAND_BYTES) throw new AppError('VALIDATION_FAILED', '运维命令超长');
  }
  const command = parseEmployeePasswordCommand(input);
  const { database } = createPgDatabase(url);
  try {
    const result = await resetEmployeePassword(database, command);
    console.log(
      `TEMP_PASSWORD_SET employee=${result.employeeId} tenant=${result.tenantId} ` +
        `expires=${result.expiresAt.toISOString()} revokedSessions=${result.revokedSessions}`,
    );
  } finally {
    await database.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  void run().catch((error: unknown) => {
    // 不回显输入原文（可能含密码）或连接串。
    console.error('员工临时密码运维操作失败', error instanceof AppError ? error.code : '');
    process.exitCode = 1;
  });
}
