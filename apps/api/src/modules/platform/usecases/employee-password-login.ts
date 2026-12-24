import { AppError } from '@qingdan/contracts';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { randomUUID } from 'node:crypto';
import { markFailureAuditRecorded, recordAudit } from '../../../platform/audit/writer.js';
import { setSessionCookie } from '../../../platform/auth/cookie.js';
import {
  isIssuableAccount,
  loadIssuableAccount,
  lockCustomerAccountScope,
} from '../../../platform/auth/issuance-guard.js';
import {
  DUMMY_PASSWORD_HASH,
  hashPassword,
  verifyPassword,
} from '../../../platform/auth/password.js';
import { insertSession, type CreatedSession } from '../../../platform/auth/session-store.js';
import type { AppConfig } from '../../../platform/config.js';
import type { Database } from '../../../platform/db/client.js';
import { requestIdFor } from '../../../platform/http/request-id.js';

/**
 * 员工内测密码登录（本地候选，默认关闭）：
 *   - 只复用现有的账号查找、租户锁、停用复检与会话存储；不碰原短信登录/开发者登录；
 *   - 临时密码有期限，首次/重置后置 must_change_password；
 *   - 改密完成前绝不签发业务会话：密码登录只返回待改密状态，改密成功才 insertSession；
 *   - 失败原因统一 UNAUTHENTICATED（未知手机号/错密码/停用/过期不区分），审计不落密码。
 */

export interface EmployeePasswordContext {
  readonly database: Database | null;
  readonly config: AppConfig;
  readonly request: FastifyRequest;
  readonly reply: FastifyReply;
}

export type PasswordLoginResponse =
  | {
      readonly status: 'ok';
      readonly employeeId: string;
      readonly tenantId: string;
      readonly displayName: string;
    }
  | { readonly status: 'password_change_required' };

export interface PasswordChangeResponse {
  readonly employeeId: string;
  readonly tenantId: string;
  readonly displayName: string;
}

interface LoginRow {
  tenant_id: string;
  employee_id: string;
  employee_name: string;
  employee_status: string;
  tenant_status: string;
}

interface PasswordRow {
  password_hash: string;
  must_change_password: boolean;
  expired: boolean;
}

const PASSWORD_LOGIN_ACTION = 'platform.auth.password_login';
const PASSWORD_CHANGE_ACTION = 'platform.auth.password_change';
const FAILURE_LIMIT = 5;
const FAILURE_WINDOW_MINUTES = 15;
const DAY_SECONDS = 24 * 60 * 60;

function isProduction(config: AppConfig): boolean {
  return config.nodeEnv === 'production';
}

function headerValue(request: FastifyRequest, name: string): string | undefined {
  const raw = request.headers[name.toLowerCase()];
  const value = Array.isArray(raw) ? raw[0] : raw;
  return typeof value === 'string' ? value : undefined;
}

function requireDb(database: Database | null): Database {
  if (!database) {
    throw new AppError('NOT_IMPLEMENTED', '数据库未配置，员工密码登录不可用');
  }
  return database;
}

function parseObject(body: unknown): Record<string, unknown> {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    throw new AppError('VALIDATION_FAILED', '请求体必须是 JSON 对象');
  }
  return body as Record<string, unknown>;
}

function parsePasswordLoginBody(body: unknown): { phone: string; password: string } {
  const { phone, password } = parseObject(body);
  if (typeof phone !== 'string' || phone.length < 6 || phone.length > 32) {
    throw new AppError('VALIDATION_FAILED', 'phone 不合法', { field: 'phone' });
  }
  if (typeof password !== 'string' || password.length < 1 || password.length > 128) {
    throw new AppError('VALIDATION_FAILED', 'password 不合法', { field: 'password' });
  }
  return { phone, password };
}

function parsePasswordChangeBody(body: unknown): {
  phone: string;
  currentPassword: string;
  newPassword: string;
} {
  const { phone, currentPassword, newPassword } = parseObject(body);
  if (typeof phone !== 'string' || phone.length < 6 || phone.length > 32) {
    throw new AppError('VALIDATION_FAILED', 'phone 不合法', { field: 'phone' });
  }
  if (
    typeof currentPassword !== 'string' ||
    currentPassword.length < 1 ||
    currentPassword.length > 128
  ) {
    throw new AppError('VALIDATION_FAILED', 'currentPassword 不合法', {
      field: 'currentPassword',
    });
  }
  if (
    typeof newPassword !== 'string' ||
    newPassword.length < 8 ||
    newPassword.length > 128 ||
    newPassword.trim().length < 8
  ) {
    throw new AppError('VALIDATION_FAILED', '新密码需为 8–128 位', { field: 'newPassword' });
  }
  return { phone, currentPassword, newPassword };
}

async function assertNotRateLimited(database: Database, phone: string): Promise<void> {
  const result = await database.query<{ total: number }>(
    `SELECT count(*)::int AS total
       FROM password_login_attempt
      WHERE phone = $1
        AND succeeded = false
        AND created_at > now() - ($2 || ' minutes')::interval`,
    [phone, String(FAILURE_WINDOW_MINUTES)],
  );
  if ((result.rows[0]?.total ?? 0) >= FAILURE_LIMIT) {
    throw new AppError('RATE_LIMITED', '尝试次数过多，请稍后再试', {
      retryAfterSeconds: FAILURE_WINDOW_MINUTES * 60,
    });
  }
}

async function recordAttempt(
  database: Database,
  input: { phone: string; ip: string | null; succeeded: boolean },
): Promise<void> {
  await database.query(
    `INSERT INTO password_login_attempt (id, phone, ip, succeeded)
     VALUES ($1, $2, $3, $4)`,
    [randomUUID(), input.phone, input.ip, input.succeeded],
  );
}

async function recordFailure(
  ctx: EmployeePasswordContext,
  database: Database,
  action: string,
  actor: { tenantId: string | null; actorId: string },
): Promise<void> {
  await recordAudit(database, {
    tenantId: actor.tenantId,
    actorType: 'employee',
    actorId: actor.actorId,
    source: ctx.request.auditSource,
    action,
    objectType: 'session',
    objectId: null,
    result: 'fail',
    errorCode: 'UNAUTHENTICATED',
    requestId: requestIdFor(ctx.request),
    ip: ctx.request.ip,
    userAgent: headerValue(ctx.request, 'user-agent') ?? null,
  });
  markFailureAuditRecorded(ctx.request);
}

async function recordSuccess(
  ctx: EmployeePasswordContext,
  database: Database,
  action: string,
  actor: { tenantId: string; actorId: string; sessionId: string | null },
): Promise<void> {
  await recordAudit(database, {
    tenantId: actor.tenantId,
    actorType: 'employee',
    actorId: actor.actorId,
    credentialId: actor.sessionId,
    source: ctx.request.auditSource,
    action,
    objectType: 'session',
    objectId: actor.sessionId,
    result: 'success',
    requestId: requestIdFor(ctx.request),
    ip: ctx.request.ip,
    userAgent: headerValue(ctx.request, 'user-agent') ?? null,
  });
}

export async function passwordLogin(ctx: EmployeePasswordContext): Promise<PasswordLoginResponse> {
  if (!ctx.config.employeePasswordLoginEnabled) {
    throw new AppError('FORBIDDEN', '员工内测密码登录未开启');
  }
  const database = requireDb(ctx.database);
  const { phone, password } = parsePasswordLoginBody(ctx.request.body);
  await assertNotRateLimited(database, phone);

  const found = await database.query<LoginRow>('SELECT * FROM auth_find_login($1)', [phone]);
  const row = found.rows[0];
  if (!row) {
    await verifyPassword(password, DUMMY_PASSWORD_HASH);
    await recordAttempt(database, { phone, ip: ctx.request.ip, succeeded: false });
    await recordFailure(ctx, database, PASSWORD_LOGIN_ACTION, { tenantId: null, actorId: phone });
    throw new AppError('UNAUTHENTICATED', '手机号或密码不正确');
  }

  type TxResult =
    | { readonly kind: 'ok'; readonly session: CreatedSession }
    | { readonly kind: 'must_change' }
    | { readonly kind: 'invalid' }
    | { readonly kind: 'not_issuable' };

  const result = await database.transaction(async (tx): Promise<TxResult> => {
    await tx.query(`SELECT set_config('app.tenant_id', $1, true)`, [row.tenant_id]);
    await lockCustomerAccountScope(tx, row.tenant_id);
    const account = await loadIssuableAccount(tx, row.tenant_id, row.employee_id);
    const foundPw = await tx.query<PasswordRow>(
      `SELECT password_hash,
              must_change_password,
              (password_expires_at IS NOT NULL AND password_expires_at <= now()) AS expired
         FROM employee_password
        WHERE tenant_id = $1 AND employee_id = $2
        FOR UPDATE`,
      [row.tenant_id, row.employee_id],
    );
    const passwordRow = foundPw.rows[0];
    if (!passwordRow) {
      await verifyPassword(password, DUMMY_PASSWORD_HASH);
      return { kind: 'invalid' };
    }
    const matched = await verifyPassword(password, passwordRow.password_hash);
    if (!matched || passwordRow.expired) return { kind: 'invalid' };
    if (!isIssuableAccount(account)) return { kind: 'not_issuable' };
    if (passwordRow.must_change_password) return { kind: 'must_change' };

    const session = await insertSession(tx, {
      tenantId: row.tenant_id,
      employeeId: row.employee_id,
      ttlDays: ctx.config.sessionTtlDays,
      ip: ctx.request.ip,
      userAgent: headerValue(ctx.request, 'user-agent') ?? null,
    });
    return { kind: 'ok', session };
  });

  if (result.kind === 'invalid') {
    await recordAttempt(database, { phone, ip: ctx.request.ip, succeeded: false });
    await recordFailure(ctx, database, PASSWORD_LOGIN_ACTION, { tenantId: null, actorId: phone });
    throw new AppError('UNAUTHENTICATED', '手机号或密码不正确');
  }
  if (result.kind === 'not_issuable') {
    await recordAttempt(database, { phone, ip: ctx.request.ip, succeeded: false });
    await recordFailure(ctx, database, PASSWORD_LOGIN_ACTION, {
      tenantId: row.tenant_id,
      actorId: row.employee_id,
    });
    throw new AppError('UNAUTHENTICATED', '手机号或密码不正确');
  }

  await recordAttempt(database, { phone, ip: ctx.request.ip, succeeded: true });
  if (result.kind === 'must_change') {
    await recordSuccess(ctx, database, PASSWORD_LOGIN_ACTION, {
      tenantId: row.tenant_id,
      actorId: row.employee_id,
      sessionId: null,
    });
    return { status: 'password_change_required' };
  }

  await recordSuccess(ctx, database, PASSWORD_LOGIN_ACTION, {
    tenantId: row.tenant_id,
    actorId: row.employee_id,
    sessionId: result.session.sessionId,
  });
  setSessionCookie(ctx.reply, result.session.token, {
    maxAgeSeconds: ctx.config.sessionTtlDays * DAY_SECONDS,
    secure: isProduction(ctx.config),
  });
  return {
    status: 'ok',
    employeeId: row.employee_id,
    tenantId: row.tenant_id,
    displayName: row.employee_name,
  };
}

export async function changeEmployeePassword(
  ctx: EmployeePasswordContext,
): Promise<PasswordChangeResponse> {
  if (!ctx.config.employeePasswordLoginEnabled) {
    throw new AppError('FORBIDDEN', '员工内测密码登录未开启');
  }
  const database = requireDb(ctx.database);
  const input = parsePasswordChangeBody(ctx.request.body);
  await assertNotRateLimited(database, input.phone);

  const found = await database.query<LoginRow>('SELECT * FROM auth_find_login($1)', [input.phone]);
  const row = found.rows[0];
  if (!row) {
    await verifyPassword(input.currentPassword, DUMMY_PASSWORD_HASH);
    await recordAttempt(database, { phone: input.phone, ip: ctx.request.ip, succeeded: false });
    await recordFailure(ctx, database, PASSWORD_CHANGE_ACTION, {
      tenantId: null,
      actorId: input.phone,
    });
    throw new AppError('UNAUTHENTICATED', '手机号或密码不正确');
  }

  type TxResult =
    | { readonly kind: 'ok'; readonly session: CreatedSession }
    | { readonly kind: 'invalid' }
    | { readonly kind: 'not_issuable' }
    | { readonly kind: 'same_password' };

  const result = await database.transaction(async (tx): Promise<TxResult> => {
    await tx.query(`SELECT set_config('app.tenant_id', $1, true)`, [row.tenant_id]);
    await lockCustomerAccountScope(tx, row.tenant_id);
    const account = await loadIssuableAccount(tx, row.tenant_id, row.employee_id);
    const foundPw = await tx.query<PasswordRow>(
      `SELECT password_hash,
              must_change_password,
              (password_expires_at IS NOT NULL AND password_expires_at <= now()) AS expired
         FROM employee_password
        WHERE tenant_id = $1 AND employee_id = $2
        FOR UPDATE`,
      [row.tenant_id, row.employee_id],
    );
    const passwordRow = foundPw.rows[0];
    if (!passwordRow) {
      await verifyPassword(input.currentPassword, DUMMY_PASSWORD_HASH);
      return { kind: 'invalid' };
    }
    const matched = await verifyPassword(input.currentPassword, passwordRow.password_hash);
    if (!matched || passwordRow.expired) return { kind: 'invalid' };
    if (!isIssuableAccount(account)) return { kind: 'not_issuable' };
    if (input.newPassword === input.currentPassword) return { kind: 'same_password' };

    const newHash = await hashPassword(input.newPassword);
    await tx.query(
      `UPDATE employee_password
          SET password_hash = $1,
              must_change_password = false,
              password_expires_at = NULL,
              password_changed_at = now(),
              updated_at = now()
        WHERE tenant_id = $2 AND employee_id = $3`,
      [newHash, row.tenant_id, row.employee_id],
    );
    // 改密同时撤销该员工旧的业务会话，随后只签发本次的新会话。
    await tx.query(
      `UPDATE session
          SET revoked_at = now()
        WHERE tenant_id = $1 AND employee_id = $2 AND revoked_at IS NULL`,
      [row.tenant_id, row.employee_id],
    );
    const session = await insertSession(tx, {
      tenantId: row.tenant_id,
      employeeId: row.employee_id,
      ttlDays: ctx.config.sessionTtlDays,
      ip: ctx.request.ip,
      userAgent: headerValue(ctx.request, 'user-agent') ?? null,
    });
    return { kind: 'ok', session };
  });

  if (result.kind === 'invalid') {
    await recordAttempt(database, { phone: input.phone, ip: ctx.request.ip, succeeded: false });
    await recordFailure(ctx, database, PASSWORD_CHANGE_ACTION, {
      tenantId: null,
      actorId: input.phone,
    });
    throw new AppError('UNAUTHENTICATED', '手机号或密码不正确');
  }
  if (result.kind === 'not_issuable') {
    await recordAttempt(database, { phone: input.phone, ip: ctx.request.ip, succeeded: false });
    await recordFailure(ctx, database, PASSWORD_CHANGE_ACTION, {
      tenantId: row.tenant_id,
      actorId: row.employee_id,
    });
    throw new AppError('UNAUTHENTICATED', '手机号或密码不正确');
  }
  if (result.kind === 'same_password') {
    await recordAttempt(database, { phone: input.phone, ip: ctx.request.ip, succeeded: true });
    throw new AppError('VALIDATION_FAILED', '新密码不能与当前密码相同', {
      field: 'newPassword',
    });
  }

  await recordAttempt(database, { phone: input.phone, ip: ctx.request.ip, succeeded: true });
  await recordSuccess(ctx, database, PASSWORD_CHANGE_ACTION, {
    tenantId: row.tenant_id,
    actorId: row.employee_id,
    sessionId: result.session.sessionId,
  });
  setSessionCookie(ctx.reply, result.session.token, {
    maxAgeSeconds: ctx.config.sessionTtlDays * DAY_SECONDS,
    secure: isProduction(ctx.config),
  });
  return {
    employeeId: row.employee_id,
    tenantId: row.tenant_id,
    displayName: row.employee_name,
  };
}
