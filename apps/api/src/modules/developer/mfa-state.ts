import type { DeveloperMfaSecurityEventCategory } from '@qingdan/contracts';
import { createHash, randomBytes } from 'node:crypto';
import type { SqlClient } from '../../platform/db/client.js';
import {
  generateRecoveryCodes,
  hashRecoveryCode,
  verifyRecoveryCode,
} from './mfa-factors.js';

/**
 * #659 公网运维双重验证状态事务（阶段 2B）：
 *
 * - 所有写操作都经迁移里的固定 SECURITY DEFINER 事务函数，调用方必须传入同一事务 `tx`，
 *   从而与平台审计/业务复核同事务提交或回滚；不在本模块内开启嵌套事务或写日志；
 * - 挑战令牌/浏览器绑定/设备标记只以 SHA-256 十六进制摘要进入数据库；
 *   挑战明文令牌只在 `createChallenge` 返回值中出现一次，由调用方写入 HttpOnly Cookie；
 * - 受控初始化/人工重置函数不授予 qingdan_app，只能由高权 CLI 调用；
 * - 绝不返回或记录验证器密钥明文、恢复码明文（除生成/绑定交付的一次性返回）、原始设备标记或哈希；
 * - 所有时间戳返回 ISO 字符串；错误只含固定数据库错误码/安全文案。
 */

export const MFA_CHALLENGE_PURPOSES = [
  'password_change',
  'enrollment',
  'totp_verify',
  'recovery',
  'enrollment_ack',
] as const;
export type MfaChallengePurpose = (typeof MFA_CHALLENGE_PURPOSES)[number];

export const MFA_CHALLENGE_TTL_SECONDS = 300;
export const MFA_SESSION_IDLE_MINUTES = 30;
export const MFA_SESSION_ABSOLUTE_HOURS = 8;
export const MFA_MAX_CHALLENGE_FAILURES = 5;
export const MFA_FAILURE_LOCK_MINUTES = 15;

export interface MfaInitialCredential {
  readonly accountId: string;
  readonly credentialVersion: number;
  readonly expiresAt: string;
}

export interface MfaInitialization {
  readonly accountId: string;
  readonly credentialVersion: number;
  readonly expiresAt: string;
  readonly consumedAt: string | null;
}

export interface MfaIdentityState {
  readonly accountId: string;
  readonly credentialVersion: number;
  readonly totpSecretCiphertext: string | null;
  readonly totpKeyVersion: number | null;
  readonly totpBindingVersion: number | null;
  readonly totpEnabledAt: string | null;
  readonly totpSuspendedAt: string | null;
  readonly lastUsedStep: number | null;
  readonly lastUsedStepAt: string | null;
  readonly failedAttempts: number;
  readonly lastFailedAt: string | null;
  readonly lockedUntil: string | null;
}

export interface MfaChallengeView {
  readonly tokenHash: string;
  readonly accountId: string;
  readonly credentialVersion: number;
  readonly purpose: MfaChallengePurpose;
  readonly browserHash: string;
  readonly expiresAt: string;
}

export interface IssuedChallenge extends MfaChallengeView {
  /** 仅本次返回的挑战明文令牌；调用方只能写入独立 HttpOnly/Secure/SameSite=Strict Cookie。 */
  readonly token: string;
}

export interface ChallengeFailureResult {
  readonly challengeInvalid: boolean;
  readonly challengeFailures: number;
  readonly accountFailures: number;
  readonly lockedUntil: string | null;
}

export interface PendingEnrollment {
  readonly ciphertext: string;
  readonly keyVersion: number;
  readonly bindingVersion: number;
  readonly credentialVersion: number;
  readonly challengeTokenHash: string;
}

export interface EnrollmentResult {
  readonly batchId: string;
  readonly recoveryCodes: string[];
  readonly rebound: boolean;
  readonly bindingVersion: number;
  readonly ackChallenge: IssuedChallenge;
}

export interface RecoveryConsumeResult {
  readonly codeId: string;
  readonly remainingCodes: number;
  readonly enrollmentChallenge: IssuedChallenge;
}

export interface SessionVerificationResult {
  readonly verifiedAt: string;
  readonly isNewDevice: boolean;
}

export interface SessionTouchResult {
  readonly valid: boolean;
  readonly sessionId?: string;
  readonly verifiedAt?: string;
  readonly lastActivityAt?: string;
  readonly expiresAt?: string;
  readonly credentialVersion?: number;
}

export interface MfaSecurityEvent {
  readonly category: DeveloperMfaSecurityEventCategory;
  readonly occurredAt: string;
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

export function hashMfaChallengeToken(token: string): string {
  return sha256Hex(token);
}

export function createChallengeToken(): { readonly token: string; readonly tokenHash: string } {
  const token = randomBytes(32).toString('hex');
  return { token, tokenHash: sha256Hex(token) };
}

export function hashMfaBrowserBinding(binding: string): string {
  return sha256Hex(binding);
}

export function hashMfaDeviceMarker(marker: string): string {
  return sha256Hex(marker);
}

/** 下一次绑定的独立 AAD 版本：与可推进的密码凭据版本分离，只随重新绑定递增。 */
export function nextMfaBindingVersion(
  state: Pick<MfaIdentityState, 'totpBindingVersion'> | null,
): number {
  return (state?.totpBindingVersion ?? 0) + 1;
}

function toIso(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  const date = value instanceof Date ? value : new Date(String(value));
  return Number.isNaN(date.getTime()) ? String(value) : date.toISOString();
}

function toNumberOrNull(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  const number = typeof value === 'bigint' ? Number(value) : Number(value);
  return Number.isSafeInteger(number) ? number : null;
}

function parseJsonValue<T>(value: unknown): T | null {
  if (value === null || value === undefined) return null;
  if (typeof value === 'string') {
    try {
      return JSON.parse(value) as T;
    } catch {
      return null;
    }
  }
  return value as T;
}

async function callJson<T>(tx: SqlClient, sql: string, params: readonly unknown[]): Promise<T | null> {
  const result = await tx.query<{ result: unknown }>(sql, params);
  return parseJsonValue<T>(result.rows[0]?.result);
}

interface InitialCredentialRaw {
  accountId: string;
  credentialVersion: number;
  expiresAt: string;
}

async function issueInitialCredentialInternal(
  tx: SqlClient,
  functionName: 'developer_mfa_issue_initial_credential' | 'developer_mfa_controlled_reset',
  input: { readonly accountId: string; readonly ttlMinutes?: number },
): Promise<MfaInitialCredential> {
  const raw = await callJson<InitialCredentialRaw>(
    tx,
    `SELECT public.${functionName}($1::uuid, $2::integer) AS result`,
    [input.accountId, input.ttlMinutes ?? 60],
  );
  if (!raw) throw new Error('MFA_INITIAL_CREDENTIAL_FAILED');
  return {
    accountId: raw.accountId,
    credentialVersion: Number(raw.credentialVersion),
    expiresAt: toIso(raw.expiresAt) ?? '',
  };
}

/** 受控 CLI：为未绑定账号发放初始凭据截止与凭据版本（不授予 qingdan_app）。 */
export function issueInitialCredential(
  tx: SqlClient,
  input: { readonly accountId: string; readonly ttlMinutes?: number },
): Promise<MfaInitialCredential> {
  return issueInitialCredentialInternal(tx, 'developer_mfa_issue_initial_credential', input);
}

/** 受控 CLI：人工核验后重置全部 MFA 状态并重新发放初始凭据（不授予 qingdan_app）。 */
export function controlledResetMfa(
  tx: SqlClient,
  input: { readonly accountId: string; readonly ttlMinutes?: number },
): Promise<MfaInitialCredential> {
  return issueInitialCredentialInternal(tx, 'developer_mfa_controlled_reset', input);
}

export async function advanceCredentialVersion(
  tx: SqlClient,
  input: { readonly accountId: string; readonly expectedVersion: number },
): Promise<{
  readonly credentialVersion: number;
  readonly initializationExpiresAt: string | null;
  readonly initializationConsumedAt: string | null;
}> {
  const raw = await callJson<{
    credentialVersion: number;
    initializationExpiresAt: string | null;
    initializationConsumedAt: string | null;
  }>(tx, 'SELECT public.developer_mfa_advance_credential_version($1::uuid, $2::integer) AS result', [
    input.accountId,
    input.expectedVersion,
  ]);
  if (!raw) throw new Error('MFA_CREDENTIAL_ADVANCE_FAILED');
  return {
    credentialVersion: Number(raw.credentialVersion),
    initializationExpiresAt: toIso(raw.initializationExpiresAt),
    initializationConsumedAt: toIso(raw.initializationConsumedAt),
  };
}

export async function getMfaState(tx: SqlClient, accountId: string): Promise<MfaIdentityState | null> {
  const result = await tx.query<{
    admin_account_id: string;
    credential_version: number;
    totp_secret_ciphertext: string | null;
    totp_key_version: number | null;
    totp_binding_version: number | null;
    totp_enabled_at: Date | string | null;
    totp_suspended_at: Date | string | null;
    last_used_step: string | number | null;
    last_used_step_at: Date | string | null;
    failed_attempts: number;
    last_failed_at: Date | string | null;
    locked_until: Date | string | null;
  }>(
    `SELECT admin_account_id, credential_version, totp_secret_ciphertext, totp_key_version, totp_binding_version,
            totp_enabled_at, totp_suspended_at, last_used_step, last_used_step_at,
            failed_attempts, last_failed_at, locked_until
       FROM public.admin_mfa_state WHERE admin_account_id = $1`,
    [accountId],
  );
  const row = result.rows[0];
  if (!row) return null;
  return {
    accountId: row.admin_account_id,
    credentialVersion: Number(row.credential_version),
    totpSecretCiphertext: row.totp_secret_ciphertext,
    totpKeyVersion: row.totp_key_version === null ? null : Number(row.totp_key_version),
    totpBindingVersion:
      row.totp_binding_version === null ? null : Number(row.totp_binding_version),
    totpEnabledAt: toIso(row.totp_enabled_at),
    totpSuspendedAt: toIso(row.totp_suspended_at),
    lastUsedStep: toNumberOrNull(row.last_used_step),
    lastUsedStepAt: toIso(row.last_used_step_at),
    failedAttempts: Number(row.failed_attempts),
    lastFailedAt: toIso(row.last_failed_at),
    lockedUntil: toIso(row.locked_until),
  };
}

export async function getMfaInitialization(
  tx: SqlClient,
  accountId: string,
): Promise<MfaInitialization | null> {
  const result = await tx.query<{
    admin_account_id: string;
    credential_version: number;
    expires_at: Date | string;
    consumed_at: Date | string | null;
  }>(
    `SELECT admin_account_id, credential_version, expires_at, consumed_at
       FROM public.admin_mfa_initialization WHERE admin_account_id = $1`,
    [accountId],
  );
  const row = result.rows[0];
  if (!row) return null;
  return {
    accountId: row.admin_account_id,
    credentialVersion: Number(row.credential_version),
    expiresAt: toIso(row.expires_at) ?? '',
    consumedAt: toIso(row.consumed_at),
  };
}

export async function createChallenge(
  tx: SqlClient,
  input: {
    readonly accountId: string;
    readonly credentialVersion: number;
    readonly purpose: MfaChallengePurpose;
    readonly browserHash: string;
    readonly token?: string;
  },
): Promise<IssuedChallenge> {
  const token = input.token ?? randomBytes(32).toString('hex');
  const tokenHash = hashMfaChallengeToken(token);
  const result = await tx.query<{ expires_at: Date | string }>(
    `SELECT public.developer_mfa_create_challenge($1::text, $2::uuid, $3::integer, $4::text, $5::text) AS expires_at`,
    [tokenHash, input.accountId, input.credentialVersion, input.purpose, input.browserHash],
  );
  return {
    token,
    tokenHash,
    accountId: input.accountId,
    credentialVersion: input.credentialVersion,
    purpose: input.purpose,
    browserHash: input.browserHash,
    expiresAt: toIso(result.rows[0]?.expires_at) ?? '',
  };
}

export async function validateChallenge(
  tx: SqlClient,
  input: {
    readonly token: string;
    readonly accountId: string;
    readonly credentialVersion: number;
    readonly purpose: MfaChallengePurpose;
    readonly browserHash: string;
    readonly consume?: boolean;
  },
): Promise<MfaChallengeView | null> {
  const tokenHash = hashMfaChallengeToken(input.token);
  const raw = await callJson<{
    tokenHash: string;
    accountId: string;
    credentialVersion: number;
    purpose: MfaChallengePurpose;
    browserHash: string;
    expiresAt: string;
  }>(
    tx,
    `SELECT public.developer_mfa_validate_challenge($1::text, $2::uuid, $3::integer, $4::text, $5::text, $6::boolean) AS result`,
    [
      tokenHash,
      input.accountId,
      input.credentialVersion,
      input.purpose,
      input.browserHash,
      input.consume === true,
    ],
  );
  if (!raw) return null;
  return {
    tokenHash: raw.tokenHash,
    accountId: raw.accountId,
    credentialVersion: Number(raw.credentialVersion),
    purpose: raw.purpose,
    browserHash: raw.browserHash,
    expiresAt: toIso(raw.expiresAt) ?? '',
  };
}

export async function failChallenge(
  tx: SqlClient,
  input: {
    readonly token: string;
    readonly accountId: string;
    readonly browserHash: string;
    readonly purpose: MfaChallengePurpose;
  },
): Promise<ChallengeFailureResult | null> {
  const raw = await callJson<{
    challengeInvalid: boolean;
    challengeFailures: number;
    accountFailures: number;
    lockedUntil: string | null;
  }>(
    tx,
    'SELECT public.developer_mfa_fail_challenge($1::text, $2::uuid, $3::text, $4::text) AS result',
    [hashMfaChallengeToken(input.token), input.accountId, input.browserHash, input.purpose],
  );
  if (!raw) return null;
  return {
    challengeInvalid: raw.challengeInvalid === true,
    challengeFailures: Number(raw.challengeFailures),
    accountFailures: Number(raw.accountFailures),
    lockedUntil: toIso(raw.lockedUntil),
  };
}

export async function cancelChallenge(
  tx: SqlClient,
  input: { readonly token: string; readonly accountId: string; readonly browserHash: string },
): Promise<boolean> {
  const result = await tx.query<{ cancelled: boolean }>(
    'SELECT public.developer_mfa_cancel_challenge($1::text, $2::uuid, $3::text) AS cancelled',
    [hashMfaChallengeToken(input.token), input.accountId, input.browserHash],
  );
  return result.rows[0]?.cancelled === true;
}

export async function setPendingEnrollment(
  tx: SqlClient,
  input: {
    readonly token: string;
    readonly accountId: string;
    readonly credentialVersion: number;
    readonly browserHash: string;
    readonly ciphertext: string;
    readonly keyVersion: number;
    readonly bindingVersion: number;
  },
): Promise<{
  readonly accountId: string;
  readonly credentialVersion: number;
  readonly keyVersion: number;
  readonly bindingVersion: number;
  readonly expiresAt: string;
}> {
  const raw = await callJson<{
    accountId: string;
    credentialVersion: number;
    keyVersion: number;
    bindingVersion: number;
    expiresAt: string;
  }>(
    tx,
    `SELECT public.developer_mfa_set_pending_enrollment($1::text, $2::uuid, $3::integer, $4::text, $5::text, $6::integer, $7::integer) AS result`,
    [
      hashMfaChallengeToken(input.token),
      input.accountId,
      input.credentialVersion,
      input.browserHash,
      input.ciphertext,
      input.keyVersion,
      input.bindingVersion,
    ],
  );
  if (!raw) throw new Error('MFA_PENDING_ENROLLMENT_FAILED');
  return {
    accountId: raw.accountId,
    credentialVersion: Number(raw.credentialVersion),
    keyVersion: Number(raw.keyVersion),
    bindingVersion: Number(raw.bindingVersion),
    expiresAt: toIso(raw.expiresAt) ?? '',
  };
}

export async function getPendingEnrollment(
  tx: SqlClient,
  accountId: string,
): Promise<PendingEnrollment | null> {
  const result = await tx.query<{
    pending_secret_ciphertext: string;
    pending_key_version: number;
    pending_binding_version: number;
    credential_version: number;
    challenge_token_hash: string;
  }>(
    `SELECT pending_secret_ciphertext, pending_key_version, pending_binding_version, credential_version, challenge_token_hash
       FROM public.admin_mfa_enrollment WHERE admin_account_id = $1`,
    [accountId],
  );
  const row = result.rows[0];
  if (!row) return null;
  return {
    ciphertext: row.pending_secret_ciphertext,
    keyVersion: Number(row.pending_key_version),
    bindingVersion: Number(row.pending_binding_version),
    credentialVersion: Number(row.credential_version),
    challengeTokenHash: row.challenge_token_hash,
  };
}

export async function completeEnrollment(
  tx: SqlClient,
  input: {
    readonly token: string;
    readonly accountId: string;
    readonly credentialVersion: number;
    readonly browserHash: string;
    readonly step: number;
  },
): Promise<EnrollmentResult> {
  const recoveryCodes = generateRecoveryCodes();
  const hashes = await Promise.all(recoveryCodes.map((code) => hashRecoveryCode(code)));
  const ack = createChallengeToken();
  const raw = await callJson<{
    batchId: string;
    recoveryCount: number;
    rebound: boolean;
    bindingVersion: number;
    ackTokenHash: string;
    ackExpiresAt: string;
  }>(
    tx,
    `SELECT public.developer_mfa_complete_enrollment($1::text, $2::uuid, $3::integer, $4::text, $5::bigint, $6::text[], $7::text) AS result`,
    [
      hashMfaChallengeToken(input.token),
      input.accountId,
      input.credentialVersion,
      input.browserHash,
      input.step,
      hashes,
      ack.tokenHash,
    ],
  );
  if (!raw) throw new Error('MFA_ENROLLMENT_FAILED');
  return {
    batchId: raw.batchId,
    recoveryCodes,
    rebound: raw.rebound === true,
    bindingVersion: Number(raw.bindingVersion),
    ackChallenge: {
      token: ack.token,
      tokenHash: ack.tokenHash,
      accountId: input.accountId,
      credentialVersion: input.credentialVersion,
      purpose: 'enrollment_ack',
      browserHash: input.browserHash,
      expiresAt: toIso(raw.ackExpiresAt) ?? '',
    },
  };
}

export async function claimTotpStep(
  tx: SqlClient,
  input: { readonly accountId: string; readonly expectedCredentialVersion: number; readonly step: number },
): Promise<boolean> {
  const result = await tx.query<{ claimed: boolean }>(
    'SELECT public.developer_mfa_claim_totp_step($1::uuid, $2::integer, $3::bigint) AS claimed',
    [input.accountId, input.expectedCredentialVersion, input.step],
  );
  return result.rows[0]?.claimed === true;
}

export interface MfaAccountFailureResult {
  readonly failedAttempts: number;
  readonly lockedUntil: string | null;
}

/** 敏感写二次确认等无独立挑战行的失败计数：同一账号级失败计数与 15 分钟锁定。 */
export async function recordMfaAccountFailure(
  tx: SqlClient,
  accountId: string,
): Promise<MfaAccountFailureResult | null> {
  const raw = await callJson<{ failedAttempts: number; lockedUntil: string | null }>(
    tx,
    'SELECT public.developer_mfa_fail_account_attempt($1::uuid) AS result',
    [accountId],
  );
  if (!raw) return null;
  return {
    failedAttempts: Number(raw.failedAttempts),
    lockedUntil: toIso(raw.lockedUntil),
  };
}

export interface PasswordFailureBurstResult {
  readonly failureCount: number;
  readonly burstRecorded: boolean;
}

/**
 * 已知账号密码失败第 5 次时记录一次本人 login_failure_burst（4C）；
 * 只依据既有失败尝试窗口计数，幂等落在恰好 5 次，不接收原始 IP。
 */
export async function recordPasswordLoginFailure(
  tx: SqlClient,
  accountId: string,
): Promise<PasswordFailureBurstResult | null> {
  const raw = await callJson<{ failureCount: number; burstRecorded: boolean }>(
    tx,
    'SELECT public.developer_mfa_record_password_failure($1::uuid) AS result',
    [accountId],
  );
  if (!raw) return null;
  return {
    failureCount: Number(raw.failureCount),
    burstRecorded: raw.burstRecorded === true,
  };
}

export async function consumeRecoveryCode(
  tx: SqlClient,
  input: {
    readonly accountId: string;
    readonly expectedCredentialVersion: number;
    readonly recoveryCode: string;
    readonly token: string;
    readonly browserHash: string;
  },
): Promise<RecoveryConsumeResult | null> {
  const candidates = await tx.query<{ id: string; code_hash: string }>(
    `SELECT id, code_hash
       FROM public.admin_mfa_recovery_code
      WHERE admin_account_id = $1 AND consumed_at IS NULL AND revoked_at IS NULL
      ORDER BY created_at, id`,
    [input.accountId],
  );
  for (const row of candidates.rows) {
    if (!(await verifyRecoveryCode(input.recoveryCode, row.code_hash))) continue;
    const nextChallenge = createChallengeToken();
    const raw = await callJson<{
      codeId: string;
      remainingCodes: number;
      batchId: string;
      challengeTokenHash: string;
      challengeExpiresAt: string;
    }>(
      tx,
      'SELECT public.developer_mfa_consume_recovery_code($1::uuid, $2::uuid, $3::integer, $4::text, $5::text, $6::text) AS result',
      [
        input.accountId,
        row.id,
        input.expectedCredentialVersion,
        hashMfaChallengeToken(input.token),
        input.browserHash,
        nextChallenge.tokenHash,
      ],
    );
    if (!raw) return null;
    return {
      codeId: raw.codeId,
      remainingCodes: Number(raw.remainingCodes),
      enrollmentChallenge: {
        token: nextChallenge.token,
        tokenHash: nextChallenge.tokenHash,
        accountId: input.accountId,
        credentialVersion: input.expectedCredentialVersion,
        purpose: 'enrollment',
        browserHash: input.browserHash,
        expiresAt: toIso(raw.challengeExpiresAt) ?? '',
      },
    };
  }
  return null;
}

/** 只有 completeEnrollment 生成的 enrollment_ack 挑战可在此原子消费一次；过期不改变已绑定状态。 */
export async function ackEnrollment(
  tx: SqlClient,
  input: {
    readonly token: string;
    readonly accountId: string;
    readonly credentialVersion: number;
    readonly browserHash: string;
  },
): Promise<{ readonly ackedAt: string } | null> {
  const raw = await callJson<{
    tokenHash: string;
    accountId: string;
    credentialVersion: number;
    ackedAt: string;
  }>(
    tx,
    'SELECT public.developer_mfa_consume_enrollment_ack($1::text, $2::uuid, $3::integer, $4::text) AS result',
    [hashMfaChallengeToken(input.token), input.accountId, input.credentialVersion, input.browserHash],
  );
  if (!raw) return null;
  return { ackedAt: toIso(raw.ackedAt) ?? '' };
}

export async function regenerateRecoveryCodes(
  tx: SqlClient,
  input: { readonly accountId: string; readonly sessionId: string },
): Promise<{ readonly batchId: string; readonly recoveryCodes: string[] }> {
  const recoveryCodes = generateRecoveryCodes();
  const hashes = await Promise.all(recoveryCodes.map((code) => hashRecoveryCode(code)));
  const result = await tx.query<{ batch_id: string }>(
    `SELECT public.developer_mfa_replace_recovery_codes($1::uuid, $2::uuid, $3::text[]) AS batch_id`,
    [input.accountId, input.sessionId, hashes],
  );
  const batchId = result.rows[0]?.batch_id;
  if (!batchId) throw new Error('MFA_RECOVERY_REGENERATE_FAILED');
  return { batchId: String(batchId), recoveryCodes };
}

export async function verifySession(
  tx: SqlClient,
  input: {
    readonly sessionId: string;
    readonly accountId: string;
    readonly credentialVersion: number;
    readonly deviceMarker?: string;
  },
): Promise<SessionVerificationResult> {
  const deviceHash = input.deviceMarker === undefined ? null : hashMfaDeviceMarker(input.deviceMarker);
  const raw = await callJson<{ verifiedAt: string; isNewDevice: boolean }>(
    tx,
    'SELECT public.developer_mfa_verify_session($1::uuid, $2::uuid, $3::integer, $4::text) AS result',
    [input.sessionId, input.accountId, input.credentialVersion, deviceHash],
  );
  if (!raw) throw new Error('MFA_SESSION_VERIFY_FAILED');
  return {
    verifiedAt: toIso(raw.verifiedAt) ?? '',
    isNewDevice: raw.isNewDevice === true,
  };
}

export async function touchSession(
  tx: SqlClient,
  input: { readonly sessionId: string; readonly accountId: string; readonly touch?: boolean },
): Promise<SessionTouchResult> {
  const raw = await callJson<{
    valid: boolean;
    sessionId?: string;
    verifiedAt?: string;
    lastActivityAt?: string;
    expiresAt?: string;
    credentialVersion?: number;
  }>(
    tx,
    'SELECT public.developer_mfa_touch_session($1::uuid, $2::uuid, $3::boolean) AS result',
    [input.sessionId, input.accountId, input.touch === true],
  );
  if (!raw || raw.valid !== true) return { valid: false };
  return {
    valid: true,
    sessionId: raw.sessionId,
    verifiedAt: toIso(raw.verifiedAt) ?? undefined,
    lastActivityAt: toIso(raw.lastActivityAt) ?? undefined,
    expiresAt: toIso(raw.expiresAt) ?? undefined,
    credentialVersion: raw.credentialVersion === undefined ? undefined : Number(raw.credentialVersion),
  };
}

export async function logoutAllSessions(
  tx: SqlClient,
  input: { readonly sessionId: string; readonly accountId: string },
): Promise<{ readonly revokedSessions: number }> {
  const raw = await callJson<{ revokedSessions: number }>(
    tx,
    'SELECT public.developer_mfa_logout_all($1::uuid, $2::uuid) AS result',
    [input.sessionId, input.accountId],
  );
  if (!raw) throw new Error('MFA_LOGOUT_ALL_FAILED');
  return { revokedSessions: Number(raw.revokedSessions) };
}

export async function listSecurityEvents(
  tx: SqlClient,
  accountId: string,
): Promise<MfaSecurityEvent[]> {
  const result = await tx.query<{
    category: DeveloperMfaSecurityEventCategory;
    occurred_at: Date | string;
  }>(
    `SELECT category, occurred_at
       FROM public.admin_mfa_security_event
      WHERE admin_account_id = $1
      ORDER BY occurred_at DESC, id DESC
      LIMIT 20`,
    [accountId],
  );
  return result.rows.map((row) => ({
    category: row.category,
    occurredAt: toIso(row.occurred_at) ?? '',
  }));
}
