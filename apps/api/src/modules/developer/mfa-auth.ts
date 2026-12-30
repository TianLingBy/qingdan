// #659 公网运维双重验证认证流程（阶段 3C）：
//   - 所有未验证步骤只轮换挑战 Cookie，绝不返回身份/明文、绝不签发 admin_session；
//   - 验证与 ack 才在同一事务内插入会话 -> verifySession 登记验证时点/凭据版本/设备提醒 ->
//     projectDeveloperIdentity 投影身份 -> 脱敏审计；Cookie 仅在事务提交后下发；
//   - 验证失败通过 failChallenge 记账后提交事务再抛 401，失败计数与失败审计不随抛错回滚；
//   - 强制密钥环、时钟/动态码步长、账号 active、未锁定、挑战用途/版本/浏览器/过期与撤销；
//   - 取消、old-code 恢复中断与剩余码、重新生成恢复码、本人安全事件与全部下线均走 2C 状态事务；
//   - 仅处理开发者 admin_* 表与表函数，员工身份/会话/密码完全不触碰。
import { randomUUID } from 'node:crypto';
import {
  AppError,
  DeveloperMfaAckInputSchema,
  DeveloperMfaEmptyQuerySchema,
  DeveloperMfaRecoverInputSchema,
  DeveloperMfaRegenerateInputSchema,
  DeveloperMfaVerifyInputSchema,
  type DeveloperMfaAckOutput,
  type DeveloperMfaCancelOutput,
  type DeveloperMfaLogoutAllOutput,
  type DeveloperMfaRecoverOutput,
  type DeveloperMfaRegenerateOutput,
  type DeveloperMfaSecurityEventsOutput,
  type DeveloperMfaSetupOutput,
  type DeveloperMfaVerifyOutput,
  type DeveloperMfaVerifiedIdentity,
} from '@qingdan/contracts';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { markFailureAuditRecorded } from '../../platform/audit/writer.js';
import { verifyPassword } from '../../platform/auth/password.js';
import type { AppConfig } from '../../platform/config.js';
import type { Database, SqlClient } from '../../platform/db/client.js';
import { requestIdFor } from '../../platform/http/request-id.js';
import { auditDeveloper } from './accounts.js';
import { requireAdminScope } from './auth.js';
import {
  buildTotpUri,
  createTotpEnrollment,
  DeveloperMfaFactorError,
  verifyStep,
} from './mfa-factors.js';
import {
  clearMfaChallengeCookies,
  findMfaChallengeByToken,
  findUsableMfaInitialization,
  markMfaNoStore,
  readMfaRequestBinding,
  requireDeveloperMfaKeyRing,
  requireMfaRequestBinding,
  rethrowMfaStateError,
  setMfaChallengeCookies,
} from './mfa-challenge.js';
import {
  appendAdminSessionCookie,
  appendClearAdminSessionCookie,
  appendDeviceMarkerCookie,
  createVerifiedAdminSession,
  lockAccountGrantRow,
  resolveDeviceMarker,
} from './mfa-session.js';
import {
  ackEnrollment,
  cancelChallenge,
  claimTotpStep,
  completeEnrollment,
  consumeRecoveryCode,
  createChallenge,
  failChallenge,
  getMfaState,
  getPendingEnrollment,
  listSecurityEvents,
  logoutAllSessions,
  nextMfaBindingVersion,
  recordPasswordLoginFailure,
  regenerateRecoveryCodes,
  setPendingEnrollment,
  touchSession,
  validateChallenge,
  type MfaIdentityState,
} from './mfa-state.js';
import {
  authSourceRateLimitedError,
  gateAuthSource,
  recordAuthSourceFailure,
} from './mfa-rate-limit.js';

const AUTH = 'api_integration.admin_auth';
const SETUP_ACTION = AUTH + '.mfa_setup';
const VERIFY_ACTION = AUTH + '.mfa_verify';
const RECOVER_ACTION = AUTH + '.mfa_recover';
const ACK_ACTION = AUTH + '.mfa_ack';
const CANCEL_ACTION = AUTH + '.mfa_cancel';
const REGENERATE_ACTION = AUTH + '.mfa_regenerate';
const LOGOUT_ALL_ACTION = AUTH + '.logout_all';
const SECURITY_EVENTS_ACTION = AUTH + '.security_events';
const FAILURE_LIMIT = 5;
const FAILURE_WINDOW_MINUTES = 15;
type VerifiedIdentity = Omit<DeveloperMfaVerifiedIdentity, 'status'>;

export interface DeveloperMfaAuthContext {
  readonly database: Database | null;
  readonly config: AppConfig;
  readonly request: FastifyRequest;
  readonly reply: FastifyReply;
}

function requireDb(database: Database | null): Database {
  if (!database) throw new AppError('NOT_IMPLEMENTED', '数据库未配置');
  return database;
}

function assertMfaEnabled(ctx: DeveloperMfaAuthContext): void {
  if (!ctx.config.developerPasswordLoginEnabled) {
    throw new AppError('FORBIDDEN', '开发者内测密码登录未开启');
  }
}

function unauthenticated() {
  return new AppError('UNAUTHENTICATED', '开发者账号或凭证无效');
}

function rateLimited(retryAfterSeconds?: number) {
  return authSourceRateLimitedError(retryAfterSeconds);
}

function parseVerifyInput(raw: unknown) {
  const parsed = DeveloperMfaVerifyInputSchema.safeParse(raw);
  if (!parsed.success) throw new AppError('VALIDATION_FAILED', '动态码格式错误');
  return parsed.data;
}

function parseRecoverInput(raw: unknown) {
  const parsed = DeveloperMfaRecoverInputSchema.safeParse(raw);
  if (!parsed.success) throw new AppError('VALIDATION_FAILED', '恢复码格式错误');
  return parsed.data;
}

function parseAckInput(raw: unknown) {
  const parsed = DeveloperMfaAckInputSchema.safeParse(raw);
  if (!parsed.success) throw new AppError('VALIDATION_FAILED', '确认参数不合法');
  return parsed.data;
}

function parseRegenerateInput(raw: unknown) {
  const parsed = DeveloperMfaRegenerateInputSchema.safeParse(raw);
  if (!parsed.success) throw new AppError('VALIDATION_FAILED', '凭据格式错误');
  return parsed.data;
}

async function auditEvent(
  tx: SqlClient,
  ctx: DeveloperMfaAuthContext,
  input: {
    readonly action: string;
    readonly actorId: string;
    readonly sessionId?: string;
    readonly objectType: 'admin_account' | 'admin_session';
    readonly objectId?: string;
    readonly result?: 'success' | 'fail';
    readonly errorCode?: string;
  },
): Promise<void> {
  await auditDeveloper(tx, {
    actorId: input.actorId,
    sessionId: input.sessionId,
    requestId: requestIdFor(ctx.request),
    action: input.action,
    objectType: input.objectType,
    objectId: input.objectId,
    result: input.result ?? 'success',
    errorCode: input.errorCode,
    source: ctx.request.auditSource,
  });
}

async function auditFailure(
  tx: SqlClient,
  ctx: DeveloperMfaAuthContext,
  action: string,
  actorId: string,
  errorCode: string,
  objectId?: string,
): Promise<void> {
  await auditEvent(tx, ctx, {
    action,
    actorId,
    objectType: 'admin_account',
    objectId,
    result: 'fail',
    errorCode,
  });
}

/** 缺失/非法挑战绑定 Cookie 的统一来源闸门：先按来源判定是否阻断，再提交脱敏失败审计。 */
async function failMissingMfaBinding(
  ctx: DeveloperMfaAuthContext,
  database: Database,
  action: string,
): Promise<never> {
  let blocked = false;
  let retryAfterSeconds = 0;
  await database.transaction(async (tx) => {
    const source = await gateAuthSource(tx, { config: ctx.config, request: ctx.request });
    if (source.blocked) {
      blocked = true;
      retryAfterSeconds = source.retryAfterSeconds;
      await auditFailure(tx, ctx, action, 'anonymous', 'RATE_LIMITED');
      return;
    }
    await recordAuthSourceFailure(tx, { config: ctx.config, request: ctx.request });
    await auditFailure(tx, ctx, action, 'anonymous', 'UNAUTHENTICATED');
  });
  markFailureAuditRecorded(ctx.request);
  if (blocked) throw rateLimited(retryAfterSeconds);
  throw new AppError('UNAUTHENTICATED', '运维验证挑战无效');
}

function isMfaLocked(state: MfaIdentityState): boolean {
  if (!state.lockedUntil) return false;
  const until = Date.parse(state.lockedUntil);
  return Number.isFinite(until) && until > Date.now();
}

function mapFactorError(error: unknown): never {
  if (error instanceof AppError) throw error;
  if (error instanceof DeveloperMfaFactorError) {
    if (error.code === 'MFA_KEY_UNAVAILABLE' || error.code.startsWith('MFA_KEY_FILE_')) {
      throw new AppError('INTERNAL_ERROR', '运维双重验证配置不可用');
    }
    throw new AppError('STATE_CONFLICT', '运维验证材料无法校验');
  }
  throw error;
}

function mapMfaSessionError(error: unknown, stateMessage: string): never {
  if (error instanceof AppError) throw error;
  const code =
    typeof error === 'object' && error !== null && 'code' in error
      ? String((error as { code?: unknown }).code ?? '')
      : '';
  if (code === '42501') throw new AppError('UNAUTHENTICATED', '运维会话无效或已过期');
  rethrowMfaStateError(error, stateMessage);
}

/** 1) 绑定信息：只对有效 enrollment 挑战签发二维码材料；同一挑战刷新返回同一密钥，不重复发恢复码。 */
export async function setupDeveloperMfa(
  ctx: DeveloperMfaAuthContext,
): Promise<DeveloperMfaSetupOutput> {
  assertMfaEnabled(ctx);
  markMfaNoStore(ctx.reply);
  const database = requireDb(ctx.database);
  const ring = requireDeveloperMfaKeyRing(ctx.config);
  const binding = requireMfaRequestBinding(ctx.request);

  type TxResult =
    | { readonly kind: 'ok'; readonly secret: string; readonly otpauthUri: string }
    | { readonly kind: 'invalid' }
    | { readonly kind: 'rate_limited' }
    | { readonly kind: 'state_conflict' };

  const result = await database.transaction(async (tx): Promise<TxResult> => {
    const challenge = await findMfaChallengeByToken(tx, binding.challengeToken);
    if (!challenge || challenge.purpose !== 'enrollment') {
      await auditFailure(tx, ctx, SETUP_ACTION, 'anonymous', 'UNAUTHENTICATED');
      return { kind: 'invalid' };
    }
    const account = await lockAccountGrantRow(tx, challenge.accountId);
    if (!account) {
      await auditFailure(tx, ctx, SETUP_ACTION, 'anonymous', 'UNAUTHENTICATED');
      return { kind: 'invalid' };
    }
    if (account.status !== 'active') {
      await auditFailure(tx, ctx, SETUP_ACTION, account.id, 'UNAUTHENTICATED', account.id);
      return { kind: 'invalid' };
    }
    const validated = await validateChallenge(tx, {
      token: binding.challengeToken,
      accountId: account.id,
      credentialVersion: challenge.credentialVersion,
      purpose: 'enrollment',
      browserHash: binding.browserHash,
      consume: false,
    });
    if (!validated) {
      await auditFailure(tx, ctx, SETUP_ACTION, account.id, 'UNAUTHENTICATED', account.id);
      return { kind: 'invalid' };
    }
    const state = await getMfaState(tx, account.id);
    if (!state || state.credentialVersion !== validated.credentialVersion) {
      await auditFailure(tx, ctx, SETUP_ACTION, account.id, 'STATE_CONFLICT', account.id);
      return { kind: 'state_conflict' };
    }
    if (isMfaLocked(state)) {
      await auditFailure(tx, ctx, SETUP_ACTION, account.id, 'RATE_LIMITED', account.id);
      return { kind: 'rate_limited' };
    }
    if (state.totpEnabledAt !== null && state.totpSuspendedAt === null) {
      await auditFailure(tx, ctx, SETUP_ACTION, account.id, 'STATE_CONFLICT', account.id);
      return { kind: 'state_conflict' };
    }
    if (state.totpEnabledAt === null) {
      if (challenge.origin !== 'standard') {
        await auditFailure(tx, ctx, SETUP_ACTION, account.id, 'STATE_CONFLICT', account.id);
        return { kind: 'state_conflict' };
      }
      const usableInit = await findUsableMfaInitialization(
        tx,
        account.id,
        validated.credentialVersion,
      );
      if (!usableInit) {
        await auditFailure(tx, ctx, SETUP_ACTION, account.id, 'STATE_CONFLICT', account.id);
        return { kind: 'state_conflict' };
      }
    } else if (challenge.origin !== 'recovery') {
      await auditFailure(tx, ctx, SETUP_ACTION, account.id, 'STATE_CONFLICT', account.id);
      return { kind: 'state_conflict' };
    }

    const bindingVersion = nextMfaBindingVersion(state);
    const pending = await getPendingEnrollment(tx, account.id);
    if (
      pending &&
      pending.challengeTokenHash === validated.tokenHash &&
      pending.credentialVersion === validated.credentialVersion &&
      pending.bindingVersion === bindingVersion
    ) {
      let secret: string;
      try {
        secret = ring.decryptSecret(pending.ciphertext, {
          accountId: account.id,
          version: pending.bindingVersion,
        });
      } catch (error) {
        mapFactorError(error);
      }
      const otpauthUri = buildTotpUri({ secret, accountLabel: account.name });
      await auditEvent(tx, ctx, {
        action: SETUP_ACTION,
        actorId: account.id,
        objectType: 'admin_account',
        objectId: account.id,
      });
      return { kind: 'ok', secret, otpauthUri };
    }

    const enrollment = createTotpEnrollment({ accountLabel: account.name });
    const ciphertext = ring.encryptSecret(enrollment.secret, {
      accountId: account.id,
      version: bindingVersion,
    });
    try {
      await setPendingEnrollment(tx, {
        token: binding.challengeToken,
        accountId: account.id,
        credentialVersion: validated.credentialVersion,
        browserHash: binding.browserHash,
        ciphertext,
        keyVersion: ring.activeVersion,
        bindingVersion,
      });
    } catch (error) {
      rethrowMfaStateError(error, '当前账号状态不允许绑定验证器');
    }
    await auditEvent(tx, ctx, {
      action: SETUP_ACTION,
      actorId: account.id,
      objectType: 'admin_account',
      objectId: account.id,
    });
    return { kind: 'ok', secret: enrollment.secret, otpauthUri: enrollment.otpauthUri };
  });

  if (result.kind === 'invalid') {
    markFailureAuditRecorded(ctx.request);
    throw unauthenticated();
  }
  if (result.kind === 'rate_limited') {
    markFailureAuditRecorded(ctx.request);
    throw rateLimited();
  }
  if (result.kind === 'state_conflict') {
    markFailureAuditRecorded(ctx.request);
    throw new AppError('STATE_CONFLICT', '当前账号状态不允许绑定验证器');
  }
  return { secret: result.secret, otpauthUri: result.otpauthUri };
}

/** 2) 动态码核验：初次/恢复绑定返回一次性恢复码与 ack 挑战；已绑定直接签发独立会话。 */
export async function verifyDeveloperMfa(
  ctx: DeveloperMfaAuthContext,
): Promise<DeveloperMfaVerifyOutput> {
  assertMfaEnabled(ctx);
  markMfaNoStore(ctx.reply);
  const database = requireDb(ctx.database);
  const input = parseVerifyInput(ctx.request.body);
  const ring = requireDeveloperMfaKeyRing(ctx.config);
  const binding = readMfaRequestBinding(ctx.request);
  const challengeToken = binding.challengeToken;
  const browserToken = binding.browserToken;
  const browserHash = binding.browserHash;
  if (!challengeToken || !browserToken || !browserHash) {
    return failMissingMfaBinding(ctx, database, VERIFY_ACTION);
  }

  type TxResult =
    | {
        readonly kind: 'identity';
        readonly identity: VerifiedIdentity;
        readonly sessionToken: string;
        readonly deviceMarkerToken: string;
      }
    | {
        readonly kind: 'enrollment_ack';
        readonly recoveryCodes: string[];
        readonly ackChallengeToken: string;
      }
    | {
        readonly kind: 'failure';
        readonly errorCode: 'UNAUTHENTICATED' | 'STATE_CONFLICT' | 'RATE_LIMITED';
        readonly clearChallenge: boolean;
        readonly retryAfterSeconds?: number;
      };

  const deviceMarker = resolveDeviceMarker(ctx.request);

  const result = await database.transaction(async (tx): Promise<TxResult> => {
    const source = await gateAuthSource(tx, { config: ctx.config, request: ctx.request });
    if (source.blocked) {
      await auditFailure(tx, ctx, VERIFY_ACTION, 'anonymous', 'RATE_LIMITED');
      return {
        kind: 'failure',
        errorCode: 'RATE_LIMITED',
        clearChallenge: false,
        retryAfterSeconds: source.retryAfterSeconds,
      };
    }
    const challenge = await findMfaChallengeByToken(tx, challengeToken);
    if (!challenge) {
      await recordAuthSourceFailure(tx, { config: ctx.config, request: ctx.request });
      await auditFailure(tx, ctx, VERIFY_ACTION, 'anonymous', 'UNAUTHENTICATED');
      return { kind: 'failure', errorCode: 'UNAUTHENTICATED', clearChallenge: true };
    }
    const account = await lockAccountGrantRow(tx, challenge.accountId);
    if (!account) {
      await recordAuthSourceFailure(tx, { config: ctx.config, request: ctx.request });
      await auditFailure(tx, ctx, VERIFY_ACTION, 'anonymous', 'UNAUTHENTICATED');
      return { kind: 'failure', errorCode: 'UNAUTHENTICATED', clearChallenge: true };
    }
    if (account.status !== 'active') {
      await recordAuthSourceFailure(tx, { config: ctx.config, request: ctx.request });
      await auditFailure(tx, ctx, VERIFY_ACTION, account.id, 'UNAUTHENTICATED', account.id);
      return { kind: 'failure', errorCode: 'UNAUTHENTICATED', clearChallenge: true };
    }
    if (challenge.purpose !== 'enrollment' && challenge.purpose !== 'totp_verify') {
      await recordAuthSourceFailure(tx, { config: ctx.config, request: ctx.request });
      await auditFailure(tx, ctx, VERIFY_ACTION, account.id, 'UNAUTHENTICATED', account.id);
      return { kind: 'failure', errorCode: 'UNAUTHENTICATED', clearChallenge: false };
    }
    const validated = await validateChallenge(tx, {
      token: challengeToken,
      accountId: account.id,
      credentialVersion: challenge.credentialVersion,
      purpose: challenge.purpose,
      browserHash,
      consume: false,
    });
    if (!validated) {
      await recordAuthSourceFailure(tx, { config: ctx.config, request: ctx.request });
      await auditFailure(tx, ctx, VERIFY_ACTION, account.id, 'UNAUTHENTICATED', account.id);
      return { kind: 'failure', errorCode: 'UNAUTHENTICATED', clearChallenge: false };
    }
    const state = await getMfaState(tx, account.id);
    if (!state || state.credentialVersion !== validated.credentialVersion) {
      await recordAuthSourceFailure(tx, { config: ctx.config, request: ctx.request });
      await auditFailure(tx, ctx, VERIFY_ACTION, account.id, 'STATE_CONFLICT', account.id);
      return { kind: 'failure', errorCode: 'STATE_CONFLICT', clearChallenge: false };
    }
    if (isMfaLocked(state)) {
      await auditFailure(tx, ctx, VERIFY_ACTION, account.id, 'RATE_LIMITED', account.id);
      return { kind: 'failure', errorCode: 'RATE_LIMITED', clearChallenge: false };
    }
    const nowMs = Date.now();
    if (!Number.isFinite(nowMs) || nowMs <= 0) {
      throw new AppError('INTERNAL_ERROR', '服务器时间不可用');
    }

    if (challenge.purpose === 'totp_verify') {
      if (
        state.totpEnabledAt === null ||
        state.totpSuspendedAt !== null ||
        !state.totpSecretCiphertext ||
        state.totpBindingVersion === null
      ) {
        await recordAuthSourceFailure(tx, { config: ctx.config, request: ctx.request });
        await auditFailure(tx, ctx, VERIFY_ACTION, account.id, 'STATE_CONFLICT', account.id);
        return { kind: 'failure', errorCode: 'STATE_CONFLICT', clearChallenge: false };
      }
      let secret: string;
      try {
        secret = ring.decryptSecret(state.totpSecretCiphertext, {
          accountId: account.id,
          version: state.totpBindingVersion,
        });
      } catch (error) {
        mapFactorError(error);
      }
      const step = verifyStep(secret, input.code, nowMs);
      if (step === null) {
        const failed = await failChallenge(tx, {
          token: challengeToken,
          accountId: account.id,
          browserHash,
          purpose: 'totp_verify',
        });
        await recordAuthSourceFailure(tx, { config: ctx.config, request: ctx.request });
        await auditFailure(tx, ctx, VERIFY_ACTION, account.id, 'UNAUTHENTICATED', account.id);
        return {
          kind: 'failure',
          errorCode: 'UNAUTHENTICATED',
          clearChallenge: failed?.challengeInvalid === true,
        };
      }
      const claimed = await claimTotpStep(tx, {
        accountId: account.id,
        expectedCredentialVersion: state.credentialVersion,
        step,
      });
      if (!claimed) {
        const failed = await failChallenge(tx, {
          token: challengeToken,
          accountId: account.id,
          browserHash,
          purpose: 'totp_verify',
        });
        await recordAuthSourceFailure(tx, { config: ctx.config, request: ctx.request });
        await auditFailure(tx, ctx, VERIFY_ACTION, account.id, 'UNAUTHENTICATED', account.id);
        return {
          kind: 'failure',
          errorCode: 'UNAUTHENTICATED',
          clearChallenge: failed?.challengeInvalid === true,
        };
      }
      const consumed = await validateChallenge(tx, {
        token: challengeToken,
        accountId: account.id,
        credentialVersion: validated.credentialVersion,
        purpose: 'totp_verify',
        browserHash,
        consume: true,
      });
      if (!consumed) {
        throw new AppError('STATE_CONFLICT', '验证挑战已失效，请重新登录');
      }
      const session = await createVerifiedAdminSession(tx, {
        account,
        credentialVersion: state.credentialVersion,
        deviceMarkerToken: deviceMarker.token,
      });
      await auditEvent(tx, ctx, {
        action: VERIFY_ACTION,
        actorId: account.id,
        sessionId: session.sessionId,
        objectType: 'admin_session',
        objectId: session.sessionId,
      });
      return {
        kind: 'identity',
        identity: {
          id: session.identity.id,
          name: session.identity.name,
          scopes: session.identity.scopes as VerifiedIdentity['scopes'],
        },
        sessionToken: session.token,
        deviceMarkerToken: deviceMarker.token,
      };
    }

    // enrollment 挑战：必须已有同一挑战/版本/绑定版本的待绑定密文，验证通过后一次性交付恢复码与 ack 挑战。
    const pending = await getPendingEnrollment(tx, account.id);
    if (
      !pending ||
      pending.challengeTokenHash !== validated.tokenHash ||
      pending.credentialVersion !== validated.credentialVersion ||
      pending.bindingVersion !== nextMfaBindingVersion(state)
    ) {
      await recordAuthSourceFailure(tx, { config: ctx.config, request: ctx.request });
      await auditFailure(tx, ctx, VERIFY_ACTION, account.id, 'STATE_CONFLICT', account.id);
      return { kind: 'failure', errorCode: 'STATE_CONFLICT', clearChallenge: false };
    }
    let secret: string;
    try {
      secret = ring.decryptSecret(pending.ciphertext, {
        accountId: account.id,
        version: pending.bindingVersion,
      });
    } catch (error) {
      mapFactorError(error);
    }
    const step = verifyStep(secret, input.code, nowMs);
    if (step === null) {
      const failed = await failChallenge(tx, {
        token: challengeToken,
        accountId: account.id,
        browserHash,
        purpose: 'enrollment',
      });
      await recordAuthSourceFailure(tx, { config: ctx.config, request: ctx.request });
      await auditFailure(tx, ctx, VERIFY_ACTION, account.id, 'UNAUTHENTICATED', account.id);
      return {
        kind: 'failure',
        errorCode: 'UNAUTHENTICATED',
        clearChallenge: failed?.challengeInvalid === true,
      };
    }
    let completed: Awaited<ReturnType<typeof completeEnrollment>>;
    try {
      completed = await completeEnrollment(tx, {
        token: challengeToken,
        accountId: account.id,
        credentialVersion: validated.credentialVersion,
        browserHash,
        step,
      });
    } catch (error) {
      rethrowMfaStateError(error, '当前账号状态不允许完成绑定');
    }
    await auditEvent(tx, ctx, {
      action: VERIFY_ACTION,
      actorId: account.id,
      objectType: 'admin_account',
      objectId: account.id,
    });
    return {
      kind: 'enrollment_ack',
      recoveryCodes: completed.recoveryCodes,
      ackChallengeToken: completed.ackChallenge.token,
    };
  });

  if (result.kind === 'failure') {
    markFailureAuditRecorded(ctx.request);
    if (result.clearChallenge) clearMfaChallengeCookies(ctx.reply);
    if (result.errorCode === 'RATE_LIMITED') throw rateLimited(result.retryAfterSeconds);
    if (result.errorCode === 'STATE_CONFLICT') {
      throw new AppError('STATE_CONFLICT', '当前账号状态不允许继续验证');
    }
    throw unauthenticated();
  }
  if (result.kind === 'enrollment_ack') {
    setMfaChallengeCookies(ctx.reply, {
      challengeToken: result.ackChallengeToken,
      browserToken,
    });
    return {
      status: 'enrollment_ack_required',
      recoveryCodes: result.recoveryCodes,
    };
  }
  clearMfaChallengeCookies(ctx.reply);
  appendAdminSessionCookie(ctx.reply, result.sessionToken);
  appendDeviceMarkerCookie(ctx.reply, result.deviceMarkerToken);
  return {
    status: 'ok',
    id: result.identity.id,
    name: result.identity.name,
    scopes: result.identity.scopes,
  };
}

/** 3) 恢复码：只消费一码并换到同浏览器 recovery 绑定的 enrollment 挑战；中断可用剩余码重来。 */
export async function recoverDeveloperMfa(
  ctx: DeveloperMfaAuthContext,
): Promise<DeveloperMfaRecoverOutput> {
  assertMfaEnabled(ctx);
  markMfaNoStore(ctx.reply);
  const database = requireDb(ctx.database);
  const input = parseRecoverInput(ctx.request.body);
  requireDeveloperMfaKeyRing(ctx.config);
  const binding = readMfaRequestBinding(ctx.request);
  const challengeToken = binding.challengeToken;
  const browserToken = binding.browserToken;
  const browserHash = binding.browserHash;
  if (!challengeToken || !browserToken || !browserHash) {
    return failMissingMfaBinding(ctx, database, RECOVER_ACTION);
  }

  type TxResult =
    | {
        readonly kind: 'ok';
        readonly challengeToken: string;
        readonly clearChallenge: false;
        readonly browserToken: string;
      }
    | {
        readonly kind: 'failure';
        readonly errorCode: 'UNAUTHENTICATED' | 'STATE_CONFLICT' | 'RATE_LIMITED';
        readonly challengeToken: string | null;
        readonly clearChallenge: boolean;
        readonly retryAfterSeconds?: number;
      };

  const result = await database.transaction(async (tx): Promise<TxResult> => {
    const source = await gateAuthSource(tx, { config: ctx.config, request: ctx.request });
    if (source.blocked) {
      await auditFailure(tx, ctx, RECOVER_ACTION, 'anonymous', 'RATE_LIMITED');
      return {
        kind: 'failure',
        errorCode: 'RATE_LIMITED',
        challengeToken: null,
        clearChallenge: false,
        retryAfterSeconds: source.retryAfterSeconds,
      };
    }
    const challenge = await findMfaChallengeByToken(tx, challengeToken);
    if (!challenge) {
      await recordAuthSourceFailure(tx, { config: ctx.config, request: ctx.request });
      await auditFailure(tx, ctx, RECOVER_ACTION, 'anonymous', 'UNAUTHENTICATED');
      return {
        kind: 'failure',
        errorCode: 'UNAUTHENTICATED',
        challengeToken: null,
        clearChallenge: true,
      };
    }
    const account = await lockAccountGrantRow(tx, challenge.accountId);
    if (!account) {
      await recordAuthSourceFailure(tx, { config: ctx.config, request: ctx.request });
      await auditFailure(tx, ctx, RECOVER_ACTION, 'anonymous', 'UNAUTHENTICATED');
      return {
        kind: 'failure',
        errorCode: 'UNAUTHENTICATED',
        challengeToken: null,
        clearChallenge: true,
      };
    }
    if (account.status !== 'active') {
      await recordAuthSourceFailure(tx, { config: ctx.config, request: ctx.request });
      await auditFailure(tx, ctx, RECOVER_ACTION, account.id, 'UNAUTHENTICATED', account.id);
      return {
        kind: 'failure',
        errorCode: 'UNAUTHENTICATED',
        challengeToken: null,
        clearChallenge: true,
      };
    }
    const allowedPurpose =
      challenge.purpose === 'recovery' ||
      challenge.purpose === 'totp_verify' ||
      (challenge.purpose === 'enrollment' && challenge.origin === 'recovery');
    if (!allowedPurpose) {
      await recordAuthSourceFailure(tx, { config: ctx.config, request: ctx.request });
      await auditFailure(tx, ctx, RECOVER_ACTION, account.id, 'UNAUTHENTICATED', account.id);
      return {
        kind: 'failure',
        errorCode: 'UNAUTHENTICATED',
        challengeToken: null,
        clearChallenge: false,
      };
    }
    const validated = await validateChallenge(tx, {
      token: challengeToken,
      accountId: account.id,
      credentialVersion: challenge.credentialVersion,
      purpose: challenge.purpose,
      browserHash,
      consume: false,
    });
    if (!validated) {
      await recordAuthSourceFailure(tx, { config: ctx.config, request: ctx.request });
      await auditFailure(tx, ctx, RECOVER_ACTION, account.id, 'UNAUTHENTICATED', account.id);
      return {
        kind: 'failure',
        errorCode: 'UNAUTHENTICATED',
        challengeToken: null,
        clearChallenge: false,
      };
    }
    const state = await getMfaState(tx, account.id);
    if (!state || state.credentialVersion !== validated.credentialVersion) {
      await recordAuthSourceFailure(tx, { config: ctx.config, request: ctx.request });
      await auditFailure(tx, ctx, RECOVER_ACTION, account.id, 'STATE_CONFLICT', account.id);
      return {
        kind: 'failure',
        errorCode: 'STATE_CONFLICT',
        challengeToken: null,
        clearChallenge: false,
      };
    }
    if (isMfaLocked(state)) {
      await auditFailure(tx, ctx, RECOVER_ACTION, account.id, 'RATE_LIMITED', account.id);
      return {
        kind: 'failure',
        errorCode: 'RATE_LIMITED',
        challengeToken: null,
        clearChallenge: false,
      };
    }
    if (state.totpEnabledAt === null) {
      await recordAuthSourceFailure(tx, { config: ctx.config, request: ctx.request });
      await auditFailure(tx, ctx, RECOVER_ACTION, account.id, 'STATE_CONFLICT', account.id);
      return {
        kind: 'failure',
        errorCode: 'STATE_CONFLICT',
        challengeToken: null,
        clearChallenge: false,
      };
    }

    let recoveryToken = challengeToken;
    let rotated = false;
    if (challenge.purpose !== 'recovery') {
      let recoveryChallenge: Awaited<ReturnType<typeof createChallenge>>;
      try {
        recoveryChallenge = await createChallenge(tx, {
          accountId: account.id,
          credentialVersion: validated.credentialVersion,
          purpose: 'recovery',
          browserHash,
        });
      } catch (error) {
        rethrowMfaStateError(error, '当前账号状态不允许恢复验证器');
      }
      recoveryToken = recoveryChallenge.token;
      rotated = true;
    }

    const consumed = await consumeRecoveryCode(tx, {
      accountId: account.id,
      expectedCredentialVersion: validated.credentialVersion,
      recoveryCode: input.recoveryCode,
      token: recoveryToken,
      browserHash,
    });
    if (!consumed) {
      const failed = await failChallenge(tx, {
        token: recoveryToken,
        accountId: account.id,
        browserHash,
        purpose: 'recovery',
      });
      await recordAuthSourceFailure(tx, { config: ctx.config, request: ctx.request });
      await auditFailure(tx, ctx, RECOVER_ACTION, account.id, 'UNAUTHENTICATED', account.id);
      return {
        kind: 'failure',
        errorCode: 'UNAUTHENTICATED',
        challengeToken: rotated && failed?.challengeInvalid !== true ? recoveryToken : null,
        clearChallenge: failed?.challengeInvalid === true,
      };
    }
    await auditEvent(tx, ctx, {
      action: RECOVER_ACTION,
      actorId: account.id,
      objectType: 'admin_account',
      objectId: account.id,
    });
    return {
      kind: 'ok',
      challengeToken: consumed.enrollmentChallenge.token,
      clearChallenge: false,
      browserToken,
    };
  });

  if (result.kind === 'failure') {
    markFailureAuditRecorded(ctx.request);
    if (result.clearChallenge) {
      clearMfaChallengeCookies(ctx.reply);
    } else if (result.challengeToken) {
      setMfaChallengeCookies(ctx.reply, browserCookieHeaderWithChallenge(
        result.challengeToken,
        browserToken,
      ));
    }
    if (result.errorCode === 'RATE_LIMITED') throw rateLimited(result.retryAfterSeconds);
    if (result.errorCode === 'STATE_CONFLICT') {
      throw new AppError('STATE_CONFLICT', '当前账号状态不允许恢复验证器');
    }
    throw unauthenticated();
  }
  setMfaChallengeCookies(ctx.reply, {
    challengeToken: result.challengeToken,
    browserToken: result.browserToken,
  });
  return { status: 'enrollment_required' };
}

function browserCookieHeaderWithChallenge(
  challengeToken: string,
  browserToken: string,
): { readonly challengeToken: string; readonly browserToken: string } {
  return { challengeToken, browserToken };
}

/** 4) ack：一次性确认已保存恢复码后才签发会话；过期/已用只清挑战，仍可用已绑设备重新登录。 */
export async function ackDeveloperMfa(
  ctx: DeveloperMfaAuthContext,
): Promise<DeveloperMfaAckOutput> {
  assertMfaEnabled(ctx);
  markMfaNoStore(ctx.reply);
  const database = requireDb(ctx.database);
  parseAckInput(ctx.request.body);
  requireDeveloperMfaKeyRing(ctx.config);
  const binding = requireMfaRequestBinding(ctx.request);
  const deviceMarker = resolveDeviceMarker(ctx.request);

  type TxResult =
    | {
        readonly kind: 'identity';
        readonly identity: VerifiedIdentity;
        readonly sessionToken: string;
      }
    | {
        readonly kind: 'failure';
        readonly errorCode: 'UNAUTHENTICATED' | 'STATE_CONFLICT' | 'RATE_LIMITED';
        readonly clearChallenge: boolean;
      };

  const result = await database.transaction(async (tx): Promise<TxResult> => {
    const challenge = await findMfaChallengeByToken(tx, binding.challengeToken);
    if (!challenge || challenge.purpose !== 'enrollment_ack') {
      await auditFailure(tx, ctx, ACK_ACTION, 'anonymous', 'UNAUTHENTICATED');
      return { kind: 'failure', errorCode: 'UNAUTHENTICATED', clearChallenge: true };
    }
    const account = await lockAccountGrantRow(tx, challenge.accountId);
    if (!account) {
      await auditFailure(tx, ctx, ACK_ACTION, 'anonymous', 'UNAUTHENTICATED');
      return { kind: 'failure', errorCode: 'UNAUTHENTICATED', clearChallenge: true };
    }
    if (account.status !== 'active') {
      await auditFailure(tx, ctx, ACK_ACTION, account.id, 'UNAUTHENTICATED', account.id);
      return { kind: 'failure', errorCode: 'UNAUTHENTICATED', clearChallenge: true };
    }
    const state = await getMfaState(tx, account.id);
    if (!state || state.credentialVersion !== challenge.credentialVersion) {
      await auditFailure(tx, ctx, ACK_ACTION, account.id, 'STATE_CONFLICT', account.id);
      return { kind: 'failure', errorCode: 'STATE_CONFLICT', clearChallenge: false };
    }
    if (state.totpEnabledAt === null || state.totpSuspendedAt !== null) {
      await auditFailure(tx, ctx, ACK_ACTION, account.id, 'STATE_CONFLICT', account.id);
      return { kind: 'failure', errorCode: 'STATE_CONFLICT', clearChallenge: false };
    }
    if (isMfaLocked(state)) {
      await auditFailure(tx, ctx, ACK_ACTION, account.id, 'RATE_LIMITED', account.id);
      return { kind: 'failure', errorCode: 'RATE_LIMITED', clearChallenge: false };
    }
    const acked = await ackEnrollment(tx, {
      token: binding.challengeToken,
      accountId: account.id,
      credentialVersion: challenge.credentialVersion,
      browserHash: binding.browserHash,
    });
    if (!acked) {
      await auditFailure(tx, ctx, ACK_ACTION, account.id, 'UNAUTHENTICATED', account.id);
      return { kind: 'failure', errorCode: 'UNAUTHENTICATED', clearChallenge: true };
    }
    const session = await createVerifiedAdminSession(tx, {
      account,
      credentialVersion: state.credentialVersion,
      deviceMarkerToken: deviceMarker.token,
    });
    await auditEvent(tx, ctx, {
      action: ACK_ACTION,
      actorId: account.id,
      sessionId: session.sessionId,
      objectType: 'admin_session',
      objectId: session.sessionId,
    });
    return {
      kind: 'identity',
      identity: {
        id: session.identity.id,
        name: session.identity.name,
        scopes: session.identity.scopes as VerifiedIdentity['scopes'],
      },
      sessionToken: session.token,
    };
  });

  if (result.kind === 'failure') {
    markFailureAuditRecorded(ctx.request);
    if (result.clearChallenge) clearMfaChallengeCookies(ctx.reply);
    if (result.errorCode === 'RATE_LIMITED') throw rateLimited();
    if (result.errorCode === 'STATE_CONFLICT') {
      throw new AppError('STATE_CONFLICT', '当前账号状态不允许完成绑定登录');
    }
    throw unauthenticated();
  }
  clearMfaChallengeCookies(ctx.reply);
  appendAdminSessionCookie(ctx.reply, result.sessionToken);
  appendDeviceMarkerCookie(ctx.reply, deviceMarker.token);
  return {
    status: 'ok',
    id: result.identity.id,
    name: result.identity.name,
    scopes: result.identity.scopes,
  };
}

/** 5) 取消：撤销当前浏览器挑战与待绑定材料并清理挑战 Cookie；幂等返回 ok。 */
export async function cancelDeveloperMfa(
  ctx: DeveloperMfaAuthContext,
): Promise<DeveloperMfaCancelOutput> {
  assertMfaEnabled(ctx);
  markMfaNoStore(ctx.reply);
  const database = requireDb(ctx.database);
  const binding = readMfaRequestBinding(ctx.request);
  if (binding.challengeToken && binding.browserHash) {
    const token = binding.challengeToken;
    await database.transaction(async (tx) => {
      const challenge = await findMfaChallengeByToken(tx, token);
      if (!challenge) return;
      const cancelled = await cancelChallenge(tx, {
        token,
        accountId: challenge.accountId,
        browserHash: binding.browserHash!,
      });
      if (!cancelled) return;
      const account = await tx.query<{ id: string }>(
        'SELECT id FROM admin_account WHERE id = $1',
        [challenge.accountId],
      );
      const actorId = account.rows[0]?.id ?? 'anonymous';
      await auditEvent(tx, ctx, {
        action: CANCEL_ACTION,
        actorId,
        objectType: 'admin_account',
        objectId: actorId === 'anonymous' ? undefined : actorId,
      });
    });
  }
  clearMfaChallengeCookies(ctx.reply);
  return { ok: true };
}

async function insertPasswordAttempt(
  tx: SqlClient,
  input: { phone: string; ip: string | null; succeeded: boolean },
): Promise<void> {
  await tx.query(
    `INSERT INTO admin_password_login_attempt (id, phone, ip, succeeded)
     VALUES ($1, $2, $3, $4)`,
    [randomUUID(), input.phone, input.ip, input.succeeded],
  );
}

/** 6) 有效会话内凭密码 + 新动态码重新生成 10 个恢复码并整批废止旧码。 */
export async function regenerateDeveloperMfa(
  ctx: DeveloperMfaAuthContext,
): Promise<DeveloperMfaRegenerateOutput> {
  // route-scope 对账要求：非 publicAccess 端点必须校验契约 domain + action。
  const session = await requireAdminScope(
    requireDb(ctx.database),
    ctx.request,
    'api_integration.read',
  );
  assertMfaEnabled(ctx);
  markMfaNoStore(ctx.reply);
  const database = requireDb(ctx.database);
  const input = parseRegenerateInput(ctx.request.body);
  const ring = requireDeveloperMfaKeyRing(ctx.config);

  type TxResult =
    | { readonly kind: 'ok'; readonly recoveryCodes: string[] }
    | {
        readonly kind: 'failure';
        readonly errorCode: 'UNAUTHENTICATED' | 'STATE_CONFLICT' | 'RATE_LIMITED';
        readonly retryAfterSeconds?: number;
      };

  const result = await database.transaction(async (tx): Promise<TxResult> => {
    const source = await gateAuthSource(tx, { config: ctx.config, request: ctx.request });
    if (source.blocked) {
      await auditFailure(tx, ctx, REGENERATE_ACTION, session.id, 'RATE_LIMITED', session.id);
      return {
        kind: 'failure',
        errorCode: 'RATE_LIMITED',
        retryAfterSeconds: source.retryAfterSeconds,
      };
    }
    const account = await lockAccountGrantRow(tx, session.id);
    if (!account || account.status !== 'active') {
      await recordAuthSourceFailure(tx, { config: ctx.config, request: ctx.request });
      await auditFailure(tx, ctx, REGENERATE_ACTION, session.id, 'UNAUTHENTICATED', session.id);
      return { kind: 'failure', errorCode: 'UNAUTHENTICATED' };
    }
    const touched = await touchSession(tx, {
      sessionId: session.sessionId,
      accountId: session.id,
      touch: false,
    });
    if (!touched.valid) {
      await recordAuthSourceFailure(tx, { config: ctx.config, request: ctx.request });
      await auditFailure(tx, ctx, REGENERATE_ACTION, session.id, 'UNAUTHENTICATED', session.id);
      return { kind: 'failure', errorCode: 'UNAUTHENTICATED' };
    }
    const attempts = await tx.query<{ total: number }>(
      `SELECT count(*)::int AS total
         FROM admin_password_login_attempt
        WHERE phone = $1
          AND succeeded = false
          AND created_at > now() - ($2 || ' minutes')::interval`,
      [account.phone, String(FAILURE_WINDOW_MINUTES)],
    );
    if ((attempts.rows[0]?.total ?? 0) >= FAILURE_LIMIT) {
      await auditFailure(tx, ctx, REGENERATE_ACTION, account.id, 'RATE_LIMITED', account.id);
      return { kind: 'failure', errorCode: 'RATE_LIMITED' };
    }
    const passwordRows = await tx.query<{
      password_hash: string;
      expired: boolean;
    }>(
      `SELECT password_hash,
              (password_expires_at IS NOT NULL AND password_expires_at <= now()) AS expired
         FROM admin_password WHERE admin_account_id = $1 FOR UPDATE`,
      [account.id],
    );
    const passwordRow = passwordRows.rows[0];
    if (!passwordRow || passwordRow.expired) {
      await insertPasswordAttempt(tx, { phone: account.phone, ip: ctx.request.ip, succeeded: false });
      await recordPasswordLoginFailure(tx, account.id);
      await recordAuthSourceFailure(tx, { config: ctx.config, request: ctx.request });
      await auditFailure(tx, ctx, REGENERATE_ACTION, account.id, 'UNAUTHENTICATED', account.id);
      return { kind: 'failure', errorCode: 'UNAUTHENTICATED' };
    }
    if (!(await verifyPassword(input.password, passwordRow.password_hash))) {
      await insertPasswordAttempt(tx, { phone: account.phone, ip: ctx.request.ip, succeeded: false });
      await recordPasswordLoginFailure(tx, account.id);
      await recordAuthSourceFailure(tx, { config: ctx.config, request: ctx.request });
      await auditFailure(tx, ctx, REGENERATE_ACTION, account.id, 'UNAUTHENTICATED', account.id);
      return { kind: 'failure', errorCode: 'UNAUTHENTICATED' };
    }
    const state = await getMfaState(tx, account.id);
    if (
      !state ||
      state.totpEnabledAt === null ||
      state.totpSuspendedAt !== null ||
      !state.totpSecretCiphertext ||
      state.totpBindingVersion === null
    ) {
      await recordAuthSourceFailure(tx, { config: ctx.config, request: ctx.request });
      await auditFailure(tx, ctx, REGENERATE_ACTION, account.id, 'STATE_CONFLICT', account.id);
      return { kind: 'failure', errorCode: 'STATE_CONFLICT' };
    }
    if (isMfaLocked(state)) {
      await auditFailure(tx, ctx, REGENERATE_ACTION, account.id, 'RATE_LIMITED', account.id);
      return { kind: 'failure', errorCode: 'RATE_LIMITED' };
    }
    const nowMs = Date.now();
    if (!Number.isFinite(nowMs) || nowMs <= 0) {
      throw new AppError('INTERNAL_ERROR', '服务器时间不可用');
    }
    let secret: string;
    try {
      secret = ring.decryptSecret(state.totpSecretCiphertext, {
        accountId: account.id,
        version: state.totpBindingVersion,
      });
    } catch (error) {
      mapFactorError(error);
    }
    const step = verifyStep(secret, input.code, nowMs);
    if (step === null) {
      await insertPasswordAttempt(tx, { phone: account.phone, ip: ctx.request.ip, succeeded: false });
      await recordPasswordLoginFailure(tx, account.id);
      await recordAuthSourceFailure(tx, { config: ctx.config, request: ctx.request });
      await auditFailure(tx, ctx, REGENERATE_ACTION, account.id, 'UNAUTHENTICATED', account.id);
      return { kind: 'failure', errorCode: 'UNAUTHENTICATED' };
    }
    const claimed = await claimTotpStep(tx, {
      accountId: account.id,
      expectedCredentialVersion: state.credentialVersion,
      step,
    });
    if (!claimed) {
      await insertPasswordAttempt(tx, { phone: account.phone, ip: ctx.request.ip, succeeded: false });
      await recordPasswordLoginFailure(tx, account.id);
      await recordAuthSourceFailure(tx, { config: ctx.config, request: ctx.request });
      await auditFailure(tx, ctx, REGENERATE_ACTION, account.id, 'UNAUTHENTICATED', account.id);
      return { kind: 'failure', errorCode: 'UNAUTHENTICATED' };
    }
    let regenerated: Awaited<ReturnType<typeof regenerateRecoveryCodes>>;
    try {
      regenerated = await regenerateRecoveryCodes(tx, {
        accountId: account.id,
        sessionId: session.sessionId,
      });
    } catch (error) {
      mapMfaSessionError(error, '当前会话或账号状态不允许重新生成恢复码');
    }
    const touchedSuccess = await touchSession(tx, {
      sessionId: session.sessionId,
      accountId: session.id,
      touch: true,
    });
    if (!touchedSuccess.valid) {
      throw new AppError('UNAUTHENTICATED', '运维会话无效或已过期');
    }
    await auditEvent(tx, ctx, {
      action: REGENERATE_ACTION,
      actorId: account.id,
      sessionId: session.sessionId,
      objectType: 'admin_session',
      objectId: session.sessionId,
    });
    return { kind: 'ok', recoveryCodes: regenerated.recoveryCodes };
  });

  if (result.kind === 'failure') {
    markFailureAuditRecorded(ctx.request);
    if (result.errorCode === 'RATE_LIMITED') throw rateLimited(result.retryAfterSeconds);
    if (result.errorCode === 'STATE_CONFLICT') {
      throw new AppError('STATE_CONFLICT', '当前账号状态不允许重新生成恢复码');
    }
    throw unauthenticated();
  }
  return { recoveryCodes: result.recoveryCodes };
}

/** 7) 本人全部下线：只撤销该开发者账号全部 admin_session/挑战/待绑定，不触碰员工会话。 */
export async function logoutAllDeveloperMfa(
  ctx: DeveloperMfaAuthContext,
): Promise<DeveloperMfaLogoutAllOutput> {
  // route-scope 对账要求：非 publicAccess 端点必须校验契约 domain + action。
  const session = await requireAdminScope(
    requireDb(ctx.database),
    ctx.request,
    'api_integration.read',
  );
  assertMfaEnabled(ctx);
  markMfaNoStore(ctx.reply);
  const database = requireDb(ctx.database);

  const result = await database.transaction(async (tx) => {
    const account = await lockAccountGrantRow(tx, session.id);
    if (!account || account.status !== 'active') {
      await auditFailure(tx, ctx, LOGOUT_ALL_ACTION, session.id, 'UNAUTHENTICATED', session.id);
      return { kind: 'invalid' as const };
    }
    const touched = await touchSession(tx, {
      sessionId: session.sessionId,
      accountId: session.id,
      touch: false,
    });
    if (!touched.valid) {
      await auditFailure(tx, ctx, LOGOUT_ALL_ACTION, session.id, 'UNAUTHENTICATED', session.id);
      return { kind: 'invalid' as const };
    }
    try {
      await logoutAllSessions(tx, {
        sessionId: session.sessionId,
        accountId: session.id,
      });
    } catch (error) {
      mapMfaSessionError(error, '当前会话状态不允许退出全部设备');
    }
    await auditEvent(tx, ctx, {
      action: LOGOUT_ALL_ACTION,
      actorId: session.id,
      sessionId: session.sessionId,
      objectType: 'admin_session',
      objectId: session.sessionId,
    });
    return { kind: 'ok' as const };
  });
  if (result.kind === 'invalid') {
    markFailureAuditRecorded(ctx.request);
    throw unauthenticated();
  }
  clearMfaChallengeCookies(ctx.reply);
  appendClearAdminSessionCookie(ctx.reply);
  return { ok: true };
}

/** 8) 仅当前账号的脱敏安全提醒（固定类别与时间，最多 20 条）；只读不延长空闲时间。 */
export async function getDeveloperMfaSecurityEvents(
  ctx: DeveloperMfaAuthContext,
): Promise<DeveloperMfaSecurityEventsOutput> {
  // route-scope 对账要求：非 publicAccess 端点必须校验契约 domain + action。
  const session = await requireAdminScope(
    requireDb(ctx.database),
    ctx.request,
    'api_integration.read',
  );
  assertMfaEnabled(ctx);
  markMfaNoStore(ctx.reply);
  const database = requireDb(ctx.database);
  const parsedQuery = DeveloperMfaEmptyQuerySchema.safeParse(ctx.request.query ?? {});
  if (!parsedQuery.success) throw new AppError('VALIDATION_FAILED', '查询参数不合法');

  const result = await database.transaction(async (tx) => {
    const touched = await touchSession(tx, {
      sessionId: session.sessionId,
      accountId: session.id,
      touch: false,
    });
    if (!touched.valid) {
      await auditFailure(
        tx,
        ctx,
        SECURITY_EVENTS_ACTION,
        session.id,
        'UNAUTHENTICATED',
        session.id,
      );
      return { kind: 'invalid' as const };
    }
    const items = await listSecurityEvents(tx, session.id);
    await auditEvent(tx, ctx, {
      action: SECURITY_EVENTS_ACTION,
      actorId: session.id,
      sessionId: session.sessionId,
      objectType: 'admin_account',
      objectId: session.id,
    });
    return { kind: 'ok' as const, items };
  });
  if (result.kind === 'invalid') {
    markFailureAuditRecorded(ctx.request);
    throw unauthenticated();
  }
  return { items: result.items };
}
