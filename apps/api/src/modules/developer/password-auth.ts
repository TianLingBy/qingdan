// 开发者后台独立内测密码登录（本地候选，默认关闭）：
//   - 只认开发者 admin_account / admin_password / admin_session；与员工密码、会话、Cookie 完全隔离；
//   - 只对已存在的启用中开发者账号开放；不自动注册、不自动绑定、不授予权限；
//   - 临时密码有期限，首次/重置后强制改密，改密前不签发业务会话；
//   - 失败统一 401 不枚举；登录/改密限流按开发者侧独立计数；审计脱敏不写手机号/密码。
import { randomBytes, randomUUID } from 'node:crypto';
import { AppError } from '@qingdan/contracts';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { markFailureAuditRecorded } from '../../platform/audit/writer.js';
import {
  DUMMY_PASSWORD_HASH,
  hashPassword,
  verifyPassword,
} from '../../platform/auth/password.js';
import { hashSessionToken } from '../../platform/auth/session-store.js';
import type { AppConfig } from '../../platform/config.js';
import type { Database, SqlClient } from '../../platform/db/client.js';
import { requestIdFor } from '../../platform/http/request-id.js';
import { auditDeveloper } from './accounts.js';
import { ADMIN_SESSION_COOKIE_NAME } from './auth.js';
import { projectDeveloperIdentity } from './identity-projection.js';

const AUTH = 'api_integration.admin_auth';
const PASSWORD_LOGIN_ACTION = AUTH + '.password_login';
const PASSWORD_CHANGE_ACTION = AUTH + '.password_change';
const FAILURE_LIMIT = 5;
const FAILURE_WINDOW_MINUTES = 15;
const DAY_SECONDS = 86400;

export interface DeveloperPasswordContext {
  readonly database: Database | null;
  readonly config: AppConfig;
  readonly request: FastifyRequest;
  readonly reply: FastifyReply;
}

interface AccountRow {
  id: string;
  name: string;
  phone: string;
  status: 'active' | 'disabled';
  can_create: boolean;
  can_update: boolean;
  can_read_customer_accounts: boolean;
  can_create_customer_accounts: boolean;
  can_update_customer_accounts: boolean;
  can_create_tenants: boolean;
  can_update_tenants: boolean;
  can_read_developer_access: boolean;
  can_update_developer_access: boolean;
  can_read_employee_login: boolean;
  can_issue_employee_password: boolean;
  can_read_developer_overview: boolean;
  can_read_developer_audit: boolean;
}

interface PasswordRow {
  password_hash: string;
  must_change_password: boolean;
  expired: boolean;
}

export interface DeveloperPasswordIdentity {
  id: string;
  name: string;
  scopes: string[];
}

export type DeveloperPasswordLoginResponse =
  | ({ status: 'ok' } & DeveloperPasswordIdentity)
  | { status: 'password_change_required' };

const ACCOUNT_FIELDS =
  'id,name,phone,status,can_create,can_update,can_read_customer_accounts,' +
  'can_create_customer_accounts,can_update_customer_accounts,can_create_tenants,can_update_tenants,' +
  'can_read_developer_access,can_update_developer_access,can_read_employee_login,' +
  'can_issue_employee_password,can_read_developer_overview,can_read_developer_audit';

function requireDb(database: Database | null): Database {
  if (!database) throw new AppError('NOT_IMPLEMENTED', '数据库未配置');
  return database;
}

function unauthenticated() {
  return new AppError('UNAUTHENTICATED', '开发者账号或凭证无效');
}

function featureDisabled() {
  return new AppError('FORBIDDEN', '开发者内测密码登录未开启');
}

function parseObject(body: unknown): Record<string, unknown> {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    throw new AppError('VALIDATION_FAILED', '请求体必须是 JSON 对象');
  }
  return body as Record<string, unknown>;
}

function parseLoginBody(body: unknown): { phone: string; password: string } {
  const { phone, password } = parseObject(body);
  if (typeof phone !== 'string' || !/^1[0-9]{10}$/.test(phone)) {
    throw new AppError('VALIDATION_FAILED', '手机号格式错误', { field: 'phone' });
  }
  if (typeof password !== 'string' || password.length < 1 || password.length > 128) {
    throw new AppError('VALIDATION_FAILED', '密码格式错误', { field: 'password' });
  }
  return { phone, password };
}

function parseChangeBody(body: unknown): {
  phone: string;
  currentPassword: string;
  newPassword: string;
} {
  const { phone, currentPassword, newPassword } = parseObject(body);
  if (typeof phone !== 'string' || !/^1[0-9]{10}$/.test(phone)) {
    throw new AppError('VALIDATION_FAILED', '手机号格式错误', { field: 'phone' });
  }
  if (
    typeof currentPassword !== 'string' ||
    currentPassword.length < 1 ||
    currentPassword.length > 128
  ) {
    throw new AppError('VALIDATION_FAILED', '当前密码格式错误', { field: 'currentPassword' });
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
       FROM admin_password_login_attempt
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

async function insertAttempt(
  tx: SqlClient,
  input: { phone: string; ip: string | null; succeeded: boolean },
): Promise<void> {
  await tx.query(
    `INSERT INTO admin_password_login_attempt (id, phone, ip, succeeded)
     VALUES ($1, $2, $3, $4)`,
    [randomUUID(), input.phone, input.ip, input.succeeded],
  );
}

async function auditFailure(
  tx: SqlClient,
  ctx: DeveloperPasswordContext,
  action: string,
  actorId: string,
): Promise<void> {
  await auditDeveloper(tx, {
    actorId,
    requestId: requestIdFor(ctx.request),
    action,
    objectType: 'admin_session',
    result: 'fail',
    errorCode: 'UNAUTHENTICATED',
    source: ctx.request.auditSource,
  });
}

async function auditSuccess(
  tx: SqlClient,
  ctx: DeveloperPasswordContext,
  action: string,
  accountId: string,
  sessionId: string | null,
): Promise<void> {
  await auditDeveloper(tx, {
    actorId: accountId,
    sessionId: sessionId ?? undefined,
    requestId: requestIdFor(ctx.request),
    action,
    objectType: 'admin_session',
    objectId: sessionId ?? undefined,
    changes: sessionId === null ? { mustChange: true } : undefined,
    source: ctx.request.auditSource,
  });
}

function setAdminCookie(ctx: DeveloperPasswordContext, token: string): void {
  const maxAge = token ? ctx.config.sessionTtlDays * DAY_SECONDS : 0;
  const secure = ctx.config.nodeEnv === 'production' ? '; Secure' : '';
  ctx.reply.header(
    'Set-Cookie',
    `${ADMIN_SESSION_COOKIE_NAME}=${token}; Path=/api/v1; Max-Age=${maxAge}; HttpOnly; SameSite=Lax${secure}`,
  );
}

export function developerPasswordLoginOptions(config: AppConfig) {
  return { passwordLoginEnabled: config.developerPasswordLoginEnabled };
}

export async function developerPasswordLogin(
  ctx: DeveloperPasswordContext,
): Promise<DeveloperPasswordLoginResponse> {
  if (!ctx.config.developerPasswordLoginEnabled) throw featureDisabled();
  const database = requireDb(ctx.database);
  const { phone, password } = parseLoginBody(ctx.request.body);
  await assertNotRateLimited(database, phone);

  type TxResult =
    | {
        readonly kind: 'ok';
        readonly token: string;
        readonly identity: DeveloperPasswordIdentity;
      }
    | { readonly kind: 'must_change' }
    | { readonly kind: 'invalid' };

  const result = await database.transaction(async (tx): Promise<TxResult> => {
    const {
      rows: [account],
    } = await tx.query<AccountRow>(`SELECT ${ACCOUNT_FIELDS} FROM admin_account WHERE phone = $1 FOR UPDATE`, [
      phone,
    ]);

    if (!account) {
      await verifyPassword(password, DUMMY_PASSWORD_HASH);
      await insertAttempt(tx, { phone, ip: ctx.request.ip, succeeded: false });
      await auditFailure(tx, ctx, PASSWORD_LOGIN_ACTION, 'anonymous');
      return { kind: 'invalid' };
    }

    const {
      rows: [passwordRow],
    } = await tx.query<PasswordRow>(
      `SELECT password_hash,
              must_change_password,
              (password_expires_at IS NOT NULL AND password_expires_at <= now()) AS expired
         FROM admin_password
        WHERE admin_account_id = $1
        FOR UPDATE`,
      [account.id],
    );

    if (!passwordRow) {
      await verifyPassword(password, DUMMY_PASSWORD_HASH);
      await insertAttempt(tx, { phone, ip: ctx.request.ip, succeeded: false });
      await auditFailure(tx, ctx, PASSWORD_LOGIN_ACTION, account.id);
      return { kind: 'invalid' };
    }

    const matched = await verifyPassword(password, passwordRow.password_hash);
    if (!matched || passwordRow.expired || account.status !== 'active') {
      await insertAttempt(tx, { phone, ip: ctx.request.ip, succeeded: false });
      await auditFailure(tx, ctx, PASSWORD_LOGIN_ACTION, account.id);
      return { kind: 'invalid' };
    }

    if (passwordRow.must_change_password) {
      await insertAttempt(tx, { phone, ip: ctx.request.ip, succeeded: true });
      await auditSuccess(tx, ctx, PASSWORD_LOGIN_ACTION, account.id, null);
      return { kind: 'must_change' };
    }

    const token = randomBytes(32).toString('hex');
    const sessionId = randomUUID();
    await tx.query(
      `INSERT INTO admin_session (id, account_id, token_hash, expires_at)
       VALUES ($1, $2, $3, now() + $4 * interval '1 day')`,
      [sessionId, account.id, hashSessionToken(token), ctx.config.sessionTtlDays],
    );
    await insertAttempt(tx, { phone, ip: ctx.request.ip, succeeded: true });
    await auditSuccess(tx, ctx, PASSWORD_LOGIN_ACTION, account.id, sessionId);
    const projected = await projectDeveloperIdentity(tx, account, sessionId);
    return { kind: 'ok', token, identity: projected };
  });

  if (result.kind === 'invalid') {
    markFailureAuditRecorded(ctx.request);
    throw unauthenticated();
  }
  if (result.kind === 'must_change') return { status: 'password_change_required' };

  setAdminCookie(ctx, result.token);
  return { status: 'ok', ...result.identity };
}

export async function changeDeveloperPassword(
  ctx: DeveloperPasswordContext,
): Promise<DeveloperPasswordIdentity> {
  if (!ctx.config.developerPasswordLoginEnabled) throw featureDisabled();
  const database = requireDb(ctx.database);
  const input = parseChangeBody(ctx.request.body);
  await assertNotRateLimited(database, input.phone);

  type TxResult =
    | {
        readonly kind: 'ok';
        readonly token: string;
        readonly identity: DeveloperPasswordIdentity;
      }
    | { readonly kind: 'invalid' }
    | { readonly kind: 'same_password' };

  const result = await database.transaction(async (tx): Promise<TxResult> => {
    const {
      rows: [account],
    } = await tx.query<AccountRow>(`SELECT ${ACCOUNT_FIELDS} FROM admin_account WHERE phone = $1 FOR UPDATE`, [
      input.phone,
    ]);

    if (!account) {
      await verifyPassword(input.currentPassword, DUMMY_PASSWORD_HASH);
      await insertAttempt(tx, { phone: input.phone, ip: ctx.request.ip, succeeded: false });
      await auditFailure(tx, ctx, PASSWORD_CHANGE_ACTION, 'anonymous');
      return { kind: 'invalid' };
    }

    const {
      rows: [passwordRow],
    } = await tx.query<PasswordRow>(
      `SELECT password_hash,
              must_change_password,
              (password_expires_at IS NOT NULL AND password_expires_at <= now()) AS expired
         FROM admin_password
        WHERE admin_account_id = $1
        FOR UPDATE`,
      [account.id],
    );

    if (!passwordRow) {
      await verifyPassword(input.currentPassword, DUMMY_PASSWORD_HASH);
      await insertAttempt(tx, { phone: input.phone, ip: ctx.request.ip, succeeded: false });
      await auditFailure(tx, ctx, PASSWORD_CHANGE_ACTION, account.id);
      return { kind: 'invalid' };
    }

    const matched = await verifyPassword(input.currentPassword, passwordRow.password_hash);
    if (!matched || passwordRow.expired || account.status !== 'active') {
      await insertAttempt(tx, { phone: input.phone, ip: ctx.request.ip, succeeded: false });
      await auditFailure(tx, ctx, PASSWORD_CHANGE_ACTION, account.id);
      return { kind: 'invalid' };
    }

    if (input.newPassword === input.currentPassword) {
      await insertAttempt(tx, { phone: input.phone, ip: ctx.request.ip, succeeded: true });
      return { kind: 'same_password' };
    }

    const newHash = await hashPassword(input.newPassword);
    await tx.query(
      `UPDATE admin_password
          SET password_hash = $1,
              must_change_password = false,
              password_expires_at = NULL,
              password_changed_at = now(),
              updated_at = now()
        WHERE admin_account_id = $2`,
      [newHash, account.id],
    );
    // 只撤销开发者侧旧会话；员工会话/密码完全不受影响。
    await tx.query(
      `UPDATE admin_session SET revoked_at = now()
        WHERE account_id = $1 AND revoked_at IS NULL`,
      [account.id],
    );
    const token = randomBytes(32).toString('hex');
    const sessionId = randomUUID();
    await tx.query(
      `INSERT INTO admin_session (id, account_id, token_hash, expires_at)
       VALUES ($1, $2, $3, now() + $4 * interval '1 day')`,
      [sessionId, account.id, hashSessionToken(token), ctx.config.sessionTtlDays],
    );
    await insertAttempt(tx, { phone: input.phone, ip: ctx.request.ip, succeeded: true });
    await auditSuccess(tx, ctx, PASSWORD_CHANGE_ACTION, account.id, sessionId);
    const projected = await projectDeveloperIdentity(tx, account, sessionId);
    return { kind: 'ok', token, identity: projected };
  });

  if (result.kind === 'invalid') {
    markFailureAuditRecorded(ctx.request);
    throw unauthenticated();
  }
  if (result.kind === 'same_password') {
    throw new AppError('VALIDATION_FAILED', '新密码不能与当前密码相同', {
      field: 'newPassword',
    });
  }

  setAdminCookie(ctx, result.token);
  return result.identity;
}
