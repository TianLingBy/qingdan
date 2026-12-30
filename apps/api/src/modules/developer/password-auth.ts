// 开发者后台独立密码入口（#659 公网运维 MFA）：
//   - 只认开发者 admin_account / admin_password / admin_mfa_state；与员工密码、会话、Cookie 完全隔离；
//   - 密码登录与首次/重置后强改只返回下一步（password_change_required / enrollment_required / totp_required），
//     绝不返回身份或签发 admin_session；
//   - 通过第一步后仅建立 5 分钟、绑定账号/凭据版本/用途/浏览器的独立 HttpOnly/Secure/SameSite=Strict 挑战 Cookie；
//     原始挑战令牌与浏览器绑定值只放 Cookie，数据库只存摘要；
//   - 未绑定账号必须保有受控初始化且未过原截止；普通改密推进 credential_version 但不改变初始化截止，
//     已绑定/暂停恢复账号保留原验证器密文、绑定版本、暂停标记与恢复码；
//   - 密码尝试失败与审计在独立事务内实际提交（抛错前已落库）；成功路径与脱敏审计同事务，审计失败整笔回滚。
import { randomUUID } from 'node:crypto';
import {
  AppError,
  DeveloperPasswordChangeInputSchema,
  DeveloperPasswordLoginInputSchema,
  type DeveloperMfaNext,
} from '@qingdan/contracts';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { markFailureAuditRecorded } from '../../platform/audit/writer.js';
import {
  DUMMY_PASSWORD_HASH,
  hashPassword,
  verifyPassword,
} from '../../platform/auth/password.js';
import type { AppConfig } from '../../platform/config.js';
import type { Database, SqlClient } from '../../platform/db/client.js';
import { requestIdFor } from '../../platform/http/request-id.js';
import { auditDeveloper } from './accounts.js';
import {
  findMfaChallengeByToken,
  findUsableMfaInitialization,
  markMfaNoStore,
  readMfaRequestBinding,
  requireDeveloperMfaKeyRing,
  resolveMfaBrowserBinding,
  rethrowMfaStateError,
  setMfaChallengeCookies,
} from './mfa-challenge.js';
import {
  advanceCredentialVersion,
  createChallenge,
  getMfaState,
  recordPasswordLoginFailure,
  validateChallenge,
  type MfaChallengePurpose,
} from './mfa-state.js';
import {
  authSourceRateLimitedError,
  gateAuthSource,
  recordAuthSourceFailure,
} from './mfa-rate-limit.js';

const AUTH = 'api_integration.admin_auth';
const PASSWORD_LOGIN_ACTION = AUTH + '.password_login';
const PASSWORD_CHANGE_ACTION = AUTH + '.password_change';
const FAILURE_LIMIT = 5;
const FAILURE_WINDOW_MINUTES = 15;

export interface DeveloperPasswordContext {
  readonly database: Database | null;
  readonly config: AppConfig;
  readonly request: FastifyRequest;
  readonly reply: FastifyReply;
}

interface AccountRow {
  id: string;
  phone: string;
  status: 'active' | 'disabled';
}

interface PasswordRow {
  password_hash: string;
  must_change_password: boolean;
  expired: boolean;
}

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

function parseLoginBody(body: unknown): { phone: string; password: string } {
  const parsed = DeveloperPasswordLoginInputSchema.safeParse(body);
  if (!parsed.success) {
    throw new AppError('VALIDATION_FAILED', '手机号或密码格式错误');
  }
  return parsed.data;
}

function parseChangeBody(body: unknown): { newPassword: string } {
  const parsed = DeveloperPasswordChangeInputSchema.safeParse(body);
  if (!parsed.success) {
    throw new AppError('VALIDATION_FAILED', '新密码需为 8–128 位', { field: 'newPassword' });
  }
  if (parsed.data.newPassword.trim().length < 8) {
    throw new AppError('VALIDATION_FAILED', '新密码需为 8–128 位', { field: 'newPassword' });
  }
  return parsed.data;
}

async function isPhoneRateLimited(client: SqlClient, phone: string): Promise<boolean> {
  const result = await client.query<{ total: number }>(
    `SELECT count(*)::int AS total
       FROM admin_password_login_attempt
      WHERE phone = $1
        AND succeeded = false
        AND created_at > now() - ($2 || ' minutes')::interval`,
    [phone, String(FAILURE_WINDOW_MINUTES)],
  );
  return (result.rows[0]?.total ?? 0) >= FAILURE_LIMIT;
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
  errorCode = 'UNAUTHENTICATED',
): Promise<void> {
  await auditDeveloper(tx, {
    actorId,
    requestId: requestIdFor(ctx.request),
    action,
    objectType: 'admin_account',
    objectId: actorId === 'anonymous' ? undefined : actorId,
    result: 'fail',
    errorCode,
    source: ctx.request.auditSource,
  });
}

async function auditSuccess(
  tx: SqlClient,
  ctx: DeveloperPasswordContext,
  action: string,
  accountId: string,
): Promise<void> {
  await auditDeveloper(tx, {
    actorId: accountId,
    requestId: requestIdFor(ctx.request),
    action,
    objectType: 'admin_account',
    objectId: accountId,
    source: ctx.request.auditSource,
  });
}

function nextResponse(status: DeveloperMfaNext['status']): DeveloperMfaNext {
  switch (status) {
    case 'password_change_required':
      return { status: 'password_change_required' };
    case 'enrollment_required':
      return { status: 'enrollment_required' };
    case 'totp_required':
      return { status: 'totp_required' };
  }
}

export function developerPasswordLoginOptions(config: AppConfig) {
  return { passwordLoginEnabled: config.developerPasswordLoginEnabled };
}

export async function developerPasswordLogin(
  ctx: DeveloperPasswordContext,
): Promise<DeveloperMfaNext> {
  if (!ctx.config.developerPasswordLoginEnabled) throw featureDisabled();
  const database = requireDb(ctx.database);
  markMfaNoStore(ctx.reply);
  const { phone, password } = parseLoginBody(ctx.request.body);
  requireDeveloperMfaKeyRing(ctx.config);
  const browser = resolveMfaBrowserBinding(ctx.request);

  type TxResult =
    | {
        readonly kind: 'success';
        readonly status: DeveloperMfaNext['status'];
        readonly challengeToken: string;
      }
    | { readonly kind: 'invalid' }
    | { readonly kind: 'rate_limited'; readonly retryAfterSeconds: number };

  const result = await database.transaction(async (tx): Promise<TxResult> => {
    const source = await gateAuthSource(tx, { config: ctx.config, request: ctx.request });
    if (source.blocked) {
      await auditFailure(tx, ctx, PASSWORD_LOGIN_ACTION, 'anonymous', 'RATE_LIMITED');
      return { kind: 'rate_limited', retryAfterSeconds: source.retryAfterSeconds };
    }
    const {
      rows: [account],
    } = await tx.query<AccountRow>(
      'SELECT id, phone, status FROM admin_account WHERE phone = $1 FOR UPDATE',
      [phone],
    );
    if (await isPhoneRateLimited(tx, phone)) {
      await auditFailure(tx, ctx, PASSWORD_LOGIN_ACTION, account?.id ?? 'anonymous', 'RATE_LIMITED');
      return {
        kind: 'rate_limited',
        retryAfterSeconds: FAILURE_WINDOW_MINUTES * 60,
      };
    }

    const failKnown = async (accountId: string): Promise<TxResult> => {
      await insertAttempt(tx, { phone, ip: ctx.request.ip, succeeded: false });
      await recordAuthSourceFailure(tx, { config: ctx.config, request: ctx.request });
      await recordPasswordLoginFailure(tx, accountId);
      await auditFailure(tx, ctx, PASSWORD_LOGIN_ACTION, accountId);
      return { kind: 'invalid' };
    };

    if (!account) {
      await verifyPassword(password, DUMMY_PASSWORD_HASH);
      await insertAttempt(tx, { phone, ip: ctx.request.ip, succeeded: false });
      await recordAuthSourceFailure(tx, { config: ctx.config, request: ctx.request });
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
      return failKnown(account.id);
    }

    const matched = await verifyPassword(password, passwordRow.password_hash);
    if (!matched || passwordRow.expired || account.status !== 'active') {
      return failKnown(account.id);
    }

    const mfaState = await getMfaState(tx, account.id);
    if (!mfaState) {
      return failKnown(account.id);
    }

    let nextStatus: DeveloperMfaNext['status'];
    let purpose: MfaChallengePurpose;
    if (mfaState.totpEnabledAt !== null) {
      if (passwordRow.must_change_password) {
        nextStatus = 'password_change_required';
        purpose = 'password_change';
      } else {
        nextStatus = 'totp_required';
        purpose = mfaState.totpSuspendedAt !== null ? 'recovery' : 'totp_verify';
      }
    } else {
      const usableInit = await findUsableMfaInitialization(
        tx,
        account.id,
        mfaState.credentialVersion,
      );
      if (!usableInit) {
        return failKnown(account.id);
      }
      if (passwordRow.must_change_password) {
        nextStatus = 'password_change_required';
        purpose = 'password_change';
      } else {
        nextStatus = 'enrollment_required';
        purpose = 'enrollment';
      }
    }

    let challenge: Awaited<ReturnType<typeof createChallenge>>;
    try {
      challenge = await createChallenge(tx, {
        accountId: account.id,
        credentialVersion: mfaState.credentialVersion,
        purpose,
        browserHash: browser.browserHash,
      });
    } catch (error) {
      rethrowMfaStateError(error, '当前账号状态不允许继续验证');
    }
    await insertAttempt(tx, { phone, ip: ctx.request.ip, succeeded: true });
    await auditSuccess(tx, ctx, PASSWORD_LOGIN_ACTION, account.id);
    return { kind: 'success', status: nextStatus, challengeToken: challenge.token };
  });

  if (result.kind === 'invalid') {
    markFailureAuditRecorded(ctx.request);
    throw unauthenticated();
  }
  if (result.kind === 'rate_limited') {
    markFailureAuditRecorded(ctx.request);
    throw authSourceRateLimitedError(result.retryAfterSeconds);
  }
  // 仅按 session_user 走同事务审计；绝不签发 admin_session 或返回身份字段。
  // 浏览器绑定明文只经响应 Cookie 返回，数据库已存摘要。
  setMfaChallengeCookies(ctx.reply, {
    challengeToken: result.challengeToken,
    browserToken: browser.browserToken,
  });
  return nextResponse(result.status);
}

export async function changeDeveloperPassword(
  ctx: DeveloperPasswordContext,
): Promise<DeveloperMfaNext> {
  if (!ctx.config.developerPasswordLoginEnabled) throw featureDisabled();
  const database = requireDb(ctx.database);
  markMfaNoStore(ctx.reply);
  const { newPassword } = parseChangeBody(ctx.request.body);
  requireDeveloperMfaKeyRing(ctx.config);
  const binding = readMfaRequestBinding(ctx.request);
  if (!binding.challengeToken || !binding.browserToken || !binding.browserHash) {
    const outcome = await database.transaction(async (tx) => {
      const source = await gateAuthSource(tx, { config: ctx.config, request: ctx.request });
      if (source.blocked) {
        await auditFailure(tx, ctx, PASSWORD_CHANGE_ACTION, 'anonymous', 'RATE_LIMITED');
        return { kind: 'rate_limited' as const, retryAfterSeconds: source.retryAfterSeconds };
      }
      await recordAuthSourceFailure(tx, { config: ctx.config, request: ctx.request });
      await auditFailure(tx, ctx, PASSWORD_CHANGE_ACTION, 'anonymous');
      return { kind: 'invalid' as const };
    });
    markFailureAuditRecorded(ctx.request);
    if (outcome.kind === 'rate_limited') {
      throw authSourceRateLimitedError(outcome.retryAfterSeconds);
    }
    throw unauthenticated();
  }
  const passwordHash = await hashPassword(newPassword);

  type TxResult =
    | {
        readonly kind: 'success';
        readonly status: DeveloperMfaNext['status'];
        readonly challengeToken: string;
        readonly browserToken: string;
      }
    | { readonly kind: 'invalid' }
    | { readonly kind: 'init_expired' }
    | { readonly kind: 'same_password' }
    | { readonly kind: 'rate_limited'; readonly retryAfterSeconds: number };

  const result = await database.transaction(async (tx): Promise<TxResult> => {
    const source = await gateAuthSource(tx, { config: ctx.config, request: ctx.request });
    if (source.blocked) {
      await auditFailure(tx, ctx, PASSWORD_CHANGE_ACTION, 'anonymous', 'RATE_LIMITED');
      return { kind: 'rate_limited', retryAfterSeconds: source.retryAfterSeconds };
    }
    const challenge = await findMfaChallengeByToken(tx, binding.challengeToken!);
    if (!challenge) {
      await recordAuthSourceFailure(tx, { config: ctx.config, request: ctx.request });
      await auditFailure(tx, ctx, PASSWORD_CHANGE_ACTION, 'anonymous');
      return { kind: 'invalid' };
    }
    const {
      rows: [account],
    } = await tx.query<AccountRow>(
      'SELECT id, phone, status FROM admin_account WHERE id = $1 FOR UPDATE',
      [challenge.accountId],
    );
    if (!account) {
      await recordAuthSourceFailure(tx, { config: ctx.config, request: ctx.request });
      await auditFailure(tx, ctx, PASSWORD_CHANGE_ACTION, 'anonymous');
      return { kind: 'invalid' };
    }
    if (account.status !== 'active' || challenge.purpose !== 'password_change') {
      await recordAuthSourceFailure(tx, { config: ctx.config, request: ctx.request });
      await auditFailure(tx, ctx, PASSWORD_CHANGE_ACTION, account.id);
      return { kind: 'invalid' };
    }
    if (await isPhoneRateLimited(tx, account.phone)) {
      await auditFailure(tx, ctx, PASSWORD_CHANGE_ACTION, account.id, 'RATE_LIMITED');
      return {
        kind: 'rate_limited',
        retryAfterSeconds: FAILURE_WINDOW_MINUTES * 60,
      };
    }

    const validated = await validateChallenge(tx, {
      token: binding.challengeToken!,
      accountId: account.id,
      credentialVersion: challenge.credentialVersion,
      purpose: 'password_change',
      browserHash: binding.browserHash!,
      consume: false,
    });
    if (!validated) {
      await recordAuthSourceFailure(tx, { config: ctx.config, request: ctx.request });
      await auditFailure(tx, ctx, PASSWORD_CHANGE_ACTION, account.id);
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
    if (!passwordRow || !passwordRow.must_change_password || passwordRow.expired) {
      await recordAuthSourceFailure(tx, { config: ctx.config, request: ctx.request });
      await auditFailure(tx, ctx, PASSWORD_CHANGE_ACTION, account.id);
      return { kind: 'invalid' };
    }
    if (await verifyPassword(newPassword, passwordRow.password_hash)) {
      return { kind: 'same_password' };
    }

    const state = await getMfaState(tx, account.id);
    if (!state || state.credentialVersion !== validated.credentialVersion) {
      await recordAuthSourceFailure(tx, { config: ctx.config, request: ctx.request });
      await auditFailure(tx, ctx, PASSWORD_CHANGE_ACTION, account.id);
      return { kind: 'invalid' };
    }
    if (state.totpEnabledAt === null) {
      const usableInit = await findUsableMfaInitialization(
        tx,
        account.id,
        state.credentialVersion,
      );
      if (!usableInit) {
        await recordAuthSourceFailure(tx, { config: ctx.config, request: ctx.request });
        await auditFailure(tx, ctx, PASSWORD_CHANGE_ACTION, account.id, 'STATE_CONFLICT');
        return { kind: 'init_expired' };
      }
    }

    await tx.query(
      `UPDATE admin_password
          SET password_hash = $1,
              must_change_password = false,
              password_expires_at = NULL,
              password_changed_at = now(),
              updated_at = now()
        WHERE admin_account_id = $2`,
      [passwordHash, account.id],
    );
    let advanced: Awaited<ReturnType<typeof advanceCredentialVersion>>;
    try {
      advanced = await advanceCredentialVersion(tx, {
        accountId: account.id,
        expectedVersion: state.credentialVersion,
      });
    } catch (error) {
      rethrowMfaStateError(error, '受控初始化已失效');
    }
    const nextState = await getMfaState(tx, account.id);
    if (!nextState || nextState.credentialVersion !== advanced.credentialVersion) {
      throw new AppError('STATE_CONFLICT', '凭据版本已变化，请重新验证');
    }

    let nextStatus: DeveloperMfaNext['status'];
    let nextPurpose: MfaChallengePurpose;
    if (nextState.totpEnabledAt !== null) {
      nextStatus = 'totp_required';
      nextPurpose = nextState.totpSuspendedAt !== null ? 'recovery' : 'totp_verify';
    } else {
      const usableInit = await findUsableMfaInitialization(
        tx,
        account.id,
        nextState.credentialVersion,
      );
      if (!usableInit) {
        throw new AppError('STATE_CONFLICT', '受控初始化已失效');
      }
      nextStatus = 'enrollment_required';
      nextPurpose = 'enrollment';
    }

    let nextChallenge: Awaited<ReturnType<typeof createChallenge>>;
    try {
      nextChallenge = await createChallenge(tx, {
        accountId: account.id,
        credentialVersion: nextState.credentialVersion,
        purpose: nextPurpose,
        browserHash: binding.browserHash!,
      });
    } catch (error) {
      rethrowMfaStateError(error, '当前账号状态不允许继续验证');
    }
    await insertAttempt(tx, {
      phone: account.phone,
      ip: ctx.request.ip,
      succeeded: true,
    });
    await auditSuccess(tx, ctx, PASSWORD_CHANGE_ACTION, account.id);
    return {
      kind: 'success',
      status: nextStatus,
      challengeToken: nextChallenge.token,
      browserToken: binding.browserToken!,
    };
  });

  if (result.kind === 'invalid') {
    markFailureAuditRecorded(ctx.request);
    throw unauthenticated();
  }
  if (result.kind === 'rate_limited') {
    markFailureAuditRecorded(ctx.request);
    throw authSourceRateLimitedError(result.retryAfterSeconds);
  }
  if (result.kind === 'init_expired') {
    markFailureAuditRecorded(ctx.request);
    throw new AppError('STATE_CONFLICT', '受控初始化已失效');
  }
  if (result.kind === 'same_password') {
    throw new AppError('VALIDATION_FAILED', '新密码不能与当前密码相同', {
      field: 'newPassword',
    });
  }
  setMfaChallengeCookies(ctx.reply, {
    challengeToken: result.challengeToken,
    browserToken: result.browserToken,
  });
  return nextResponse(result.status);
}
