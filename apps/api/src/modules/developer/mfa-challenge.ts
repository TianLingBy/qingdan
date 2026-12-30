// #659 公网运维 MFA 挑战共享辅助：
//   - 独立挑战 Cookie 与浏览器绑定 Cookie（Secure / HttpOnly / SameSite=Strict / 无 Domain）；
//   - 原始随机令牌只出现在 Cookie，数据库只存 SHA-256 摘要；
//   - 按挑战 Cookie 查当前挑战、按受控初始化原截止校验可用性；
//   - MFA 密钥环缺失时 fail-closed，SQL 状态错误映射为固定 AppError 文案（不回显敏感输入）。
//
// 供阶段 3C 的挑战切换约定：
//   * 正常已绑定账号密码/首改后返回 totp_required，挑战用途为 totp_verify（暂停恢复为 recovery）；
//   * 从 totp_verify 选择恢复时，在同一事务内先校验当前挑战，再 createChallenge(purpose='recovery')
//     轮换为新恢复挑战（旧挑战随之撤销），随后把该恢复挑战令牌交给 consumeRecoveryCode；成功后
//     消费一码并取得 origin=recovery 的 enrollment 新挑战令牌写入 Cookie；恢复码错误时对恢复挑战
//     调用 failChallenge 让失败计数随事务提交，且必须把已轮换的恢复挑战 Cookie 返回给客户端重试。
import { randomBytes } from 'node:crypto';
import { AppError } from '@qingdan/contracts';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { parseCookieHeader } from '../../platform/auth/principal.js';
import type { AppConfig } from '../../platform/config.js';
import type { SqlClient } from '../../platform/db/client.js';
import type { DeveloperMfaKeyRing } from './mfa-factors.js';
import {
  hashMfaBrowserBinding,
  hashMfaChallengeToken,
  type MfaChallengePurpose,
  type MfaInitialization,
} from './mfa-state.js';

export const MFA_CHALLENGE_COOKIE_NAME = 'qingdan_developer_mfa_challenge';
export const MFA_BROWSER_COOKIE_NAME = 'qingdan_developer_mfa_browser';
export const MFA_CHALLENGE_COOKIE_PATH = '/api/v1/developer/auth';
export const MFA_CHALLENGE_COOKIE_MAX_AGE_SECONDS = 300;

const TOKEN_PATTERN = /^[0-9a-f]{64}$/;

export interface MfaRequestBinding {
  readonly challengeToken?: string;
  readonly browserToken?: string;
  readonly browserHash?: string;
}

export interface MfaChallengeRecord {
  readonly tokenHash: string;
  readonly accountId: string;
  readonly credentialVersion: number;
  readonly purpose: MfaChallengePurpose;
  readonly origin: 'standard' | 'recovery';
  readonly browserHash: string;
  readonly expiresAt: string;
  readonly consumedAt: string | null;
  readonly revokedAt: string | null;
}

function toIso(value: Date | string): string {
  const date = value instanceof Date ? value : new Date(String(value));
  return Number.isNaN(date.getTime()) ? String(value) : date.toISOString();
}

function cookieHeaderValue(request: Pick<FastifyRequest, 'headers'>): string | undefined {
  const raw = request.headers.cookie;
  if (Array.isArray(raw)) return raw.join('; ');
  return raw;
}

export function readMfaRequestBinding(
  request: Pick<FastifyRequest, 'headers'>,
): MfaRequestBinding {
  const header = cookieHeaderValue(request);
  const rawChallenge = parseCookieHeader(header, MFA_CHALLENGE_COOKIE_NAME);
  const rawBrowser = parseCookieHeader(header, MFA_BROWSER_COOKIE_NAME);
  const challengeToken =
    rawChallenge && TOKEN_PATTERN.test(rawChallenge) ? rawChallenge : undefined;
  const browserToken = rawBrowser && TOKEN_PATTERN.test(rawBrowser) ? rawBrowser : undefined;
  return {
    challengeToken,
    browserToken,
    browserHash: browserToken === undefined ? undefined : hashMfaBrowserBinding(browserToken),
  };
}

export function requireMfaRequestBinding(request: Pick<FastifyRequest, 'headers'>): {
  readonly challengeToken: string;
  readonly browserToken: string;
  readonly browserHash: string;
} {
  const binding = readMfaRequestBinding(request);
  if (!binding.challengeToken || !binding.browserToken || !binding.browserHash) {
    throw new AppError('UNAUTHENTICATED', '运维验证挑战无效');
  }
  return {
    challengeToken: binding.challengeToken,
    browserToken: binding.browserToken,
    browserHash: binding.browserHash,
  };
}

/** 密码登录成功后建立挑战：沿用已有合法浏览器绑定 Cookie，没有则新建；明文只放 Cookie。 */
export function resolveMfaBrowserBinding(request: Pick<FastifyRequest, 'headers'>): {
  readonly browserToken: string;
  readonly browserHash: string;
  readonly created: boolean;
} {
  const existing = readMfaRequestBinding(request).browserToken;
  const browserToken = existing ?? randomBytes(32).toString('hex');
  return {
    browserToken,
    browserHash: hashMfaBrowserBinding(browserToken),
    created: existing === undefined,
  };
}

function serializeCookie(name: string, value: string, maxAgeSeconds: number): string {
  return (
    `${name}=${value}; Path=${MFA_CHALLENGE_COOKIE_PATH}; ` +
    `Max-Age=${maxAgeSeconds}; HttpOnly; SameSite=Strict; Secure`
  );
}

/** 追加响应 Cookie，避免覆盖同一响应里已设置的会话 Cookie 或挑战 Cookie。 */
export function appendSetCookieHeaders(
  reply: FastifyReply,
  cookies: readonly string[],
): void {
  if (cookies.length === 0) return;
  const getHeader = (reply as { getHeader?: (name: string) => unknown }).getHeader;
  const existingRaw =
    typeof getHeader === 'function' ? getHeader.call(reply, 'set-cookie') : undefined;
  const existing = Array.isArray(existingRaw)
    ? existingRaw.map(String)
    : typeof existingRaw === 'string'
      ? [existingRaw]
      : [];
  reply.header('Set-Cookie', [...existing, ...cookies]);
}

export function setMfaChallengeCookies(
  reply: FastifyReply,
  tokens: { readonly challengeToken: string; readonly browserToken: string },
): void {
  appendSetCookieHeaders(reply, [
    serializeCookie(
      MFA_CHALLENGE_COOKIE_NAME,
      tokens.challengeToken,
      MFA_CHALLENGE_COOKIE_MAX_AGE_SECONDS,
    ),
    serializeCookie(
      MFA_BROWSER_COOKIE_NAME,
      tokens.browserToken,
      MFA_CHALLENGE_COOKIE_MAX_AGE_SECONDS,
    ),
  ]);
}

export function clearMfaChallengeCookies(reply: FastifyReply): void {
  appendSetCookieHeaders(reply, [
    serializeCookie(MFA_CHALLENGE_COOKIE_NAME, '', 0),
    serializeCookie(MFA_BROWSER_COOKIE_NAME, '', 0),
  ]);
}

export function markMfaNoStore(reply: FastifyReply): void {
  reply.header('Cache-Control', 'no-store');
  reply.header('Vary', 'Cookie');
}

/** MFA 主密钥未就绪时直接拒绝认证，绝不降级为单因素或跳过验证。 */
export function requireDeveloperMfaKeyRing(
  config: Pick<AppConfig, 'developerMfaKeyRing'>,
): DeveloperMfaKeyRing {
  if (!config.developerMfaKeyRing) {
    throw new AppError('INTERNAL_ERROR', '运维双重验证配置不可用');
  }
  return config.developerMfaKeyRing;
}

/** 用原始挑战 Cookie 查当前挑战记录（摘要匹配）；不消费也不修改。 */
export async function findMfaChallengeByToken(
  tx: SqlClient,
  token: string,
): Promise<MfaChallengeRecord | null> {
  if (!TOKEN_PATTERN.test(token)) return null;
  const result = await tx.query<{
    token_hash: string;
    admin_account_id: string;
    credential_version: number;
    purpose: MfaChallengePurpose;
    origin: 'standard' | 'recovery';
    browser_hash: string;
    expires_at: Date | string;
    consumed_at: Date | string | null;
    revoked_at: Date | string | null;
  }>(
    `SELECT token_hash, admin_account_id, credential_version, purpose, origin, browser_hash,
            expires_at, consumed_at, revoked_at
       FROM public.admin_mfa_challenge
      WHERE token_hash = $1`,
    [hashMfaChallengeToken(token)],
  );
  const row = result.rows[0];
  if (!row) return null;
  return {
    tokenHash: row.token_hash,
    accountId: row.admin_account_id,
    credentialVersion: Number(row.credential_version),
    purpose: row.purpose,
    origin: row.origin,
    browserHash: row.browser_hash,
    expiresAt: toIso(row.expires_at),
    consumedAt: row.consumed_at === null ? null : toIso(row.consumed_at),
    revokedAt: row.revoked_at === null ? null : toIso(row.revoked_at),
  };
}

/**
 * 按数据库时钟检查受控初始化是否仍绑定该凭据版本且未消费、未过原始截止。
 * 普通改密只推进 credential_version 并保留 expires_at；本函数不延长截止。
 */
export async function findUsableMfaInitialization(
  tx: SqlClient,
  accountId: string,
  credentialVersion: number,
): Promise<MfaInitialization | null> {
  const result = await tx.query<{
    admin_account_id: string;
    credential_version: number;
    expires_at: Date | string;
    consumed_at: Date | string | null;
  }>(
    `SELECT admin_account_id, credential_version, expires_at, consumed_at
       FROM public.admin_mfa_initialization
      WHERE admin_account_id = $1
        AND credential_version = $2
        AND consumed_at IS NULL
        AND expires_at > clock_timestamp()`,
    [accountId, credentialVersion],
  );
  const row = result.rows[0];
  if (!row) return null;
  return {
    accountId: row.admin_account_id,
    credentialVersion: Number(row.credential_version),
    expiresAt: toIso(row.expires_at),
    consumedAt: row.consumed_at === null ? null : toIso(row.consumed_at),
  };
}

/** 将固定 SQLSTATE 映射成固定错误文案；未知错误原样抛出，保留审计失败回滚。 */
export function rethrowMfaStateError(
  error: unknown,
  stateMessage = '当前账号状态不允许继续验证',
): never {
  if (error instanceof AppError) throw error;
  const code =
    typeof error === 'object' && error !== null && 'code' in error
      ? String((error as { code?: unknown }).code ?? '')
      : '';
  if (code === 'P6004') throw new AppError('STATE_CONFLICT', stateMessage);
  if (code === '40001') throw new AppError('VERSION_CONFLICT', '凭据版本已变化，请重新验证');
  if (code === '22023') throw new AppError('VALIDATION_FAILED', '运维验证请求不合法');
  if (code === 'P0002') throw new AppError('UNAUTHENTICATED', '开发者账号或凭证无效');
  throw error;
}
