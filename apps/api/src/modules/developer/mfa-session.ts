// #659 公网运维已双因素验证会话：
//   - 只有 verify / ack 通过后才在同一事务插入 admin_session、调用 verifySession 写验证时点与凭据版本、
//     再 projectDeveloperIdentity 投影身份；
//   - 会话 Cookie 与挑战 Cookie 分离（Secure / HttpOnly / SameSite=Strict / 无 Domain）；
//   - 独立随机设备标记只用于新设备提醒（数据库仅存摘要），绝不作为认证凭据；
//   - 会话绝对期限 8 小时、空闲 30 分钟由状态事务校验；员工 session 完全不受影响。
import { randomBytes, randomUUID } from 'node:crypto';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { parseCookieHeader } from '../../platform/auth/principal.js';
import { hashSessionToken } from '../../platform/auth/session-store.js';
import type { SqlClient } from '../../platform/db/client.js';
import { ADMIN_SESSION_COOKIE_NAME } from './auth.js';
import {
  projectDeveloperIdentity,
  type DeveloperIdentity,
  type DeveloperIdentityGrantRow,
} from './identity-projection.js';
import { appendSetCookieHeaders } from './mfa-challenge.js';
import {
  MFA_SESSION_ABSOLUTE_HOURS,
  verifySession,
} from './mfa-state.js';

export const DEVICE_MARKER_COOKIE_NAME = 'qingdan_developer_mfa_device';
export const MFA_SESSION_COOKIE_MAX_AGE_SECONDS = MFA_SESSION_ABSOLUTE_HOURS * 60 * 60;
const DEVICE_MARKER_COOKIE_MAX_AGE_SECONDS = 365 * 24 * 60 * 60;
const TOKEN_PATTERN = /^[0-9a-f]{64}$/;

export const ACCOUNT_GRANT_COLUMNS =
  'id,name,phone,status,can_create,can_update,can_read_customer_accounts,' +
  'can_create_customer_accounts,can_update_customer_accounts,can_create_tenants,can_update_tenants,' +
  'can_read_developer_access,can_update_developer_access,can_read_employee_login,' +
  'can_issue_employee_password,can_read_developer_overview,can_read_developer_audit';

export interface AccountGrantRowWithPhone extends DeveloperIdentityGrantRow {
  readonly phone: string;
  readonly status: 'active' | 'disabled';
}

export async function lockAccountGrantRow(
  tx: SqlClient,
  accountId: string,
): Promise<AccountGrantRowWithPhone | null> {
  const result = await tx.query<AccountGrantRowWithPhone>(
    `SELECT ${ACCOUNT_GRANT_COLUMNS} FROM admin_account WHERE id = $1 FOR UPDATE`,
    [accountId],
  );
  return result.rows[0] ?? null;
}

function cookieHeaderValue(request: Pick<FastifyRequest, 'headers'>): string | undefined {
  const raw = request.headers.cookie;
  if (Array.isArray(raw)) return raw.join('; ');
  return raw;
}

/** 读取已有合法设备标记，缺失/畸形时新建；明文只用于 Cookie 与本次 verifySession 哈希。 */
export function resolveDeviceMarker(
  request: Pick<FastifyRequest, 'headers'>,
): { readonly token: string; readonly created: boolean } {
  const raw = parseCookieHeader(cookieHeaderValue(request), DEVICE_MARKER_COOKIE_NAME);
  if (raw && TOKEN_PATTERN.test(raw)) return { token: raw, created: false };
  return { token: randomBytes(32).toString('hex'), created: true };
}

function sessionCookie(token: string, maxAgeSeconds: number): string {
  return (
    `${ADMIN_SESSION_COOKIE_NAME}=${token}; Path=/api/v1; Max-Age=${maxAgeSeconds}; ` +
    'HttpOnly; SameSite=Strict; Secure'
  );
}

function deviceCookie(token: string): string {
  return (
    `${DEVICE_MARKER_COOKIE_NAME}=${token}; Path=/api/v1/developer/auth; ` +
    `Max-Age=${DEVICE_MARKER_COOKIE_MAX_AGE_SECONDS}; HttpOnly; SameSite=Strict; Secure`
  );
}

export function appendAdminSessionCookie(reply: FastifyReply, token: string): void {
  appendSetCookieHeaders(reply, [
    sessionCookie(token, token === '' ? 0 : MFA_SESSION_COOKIE_MAX_AGE_SECONDS),
  ]);
}

export function appendClearAdminSessionCookie(reply: FastifyReply): void {
  appendSetCookieHeaders(reply, [sessionCookie('', 0)]);
}

export function appendDeviceMarkerCookie(reply: FastifyReply, token: string): void {
  appendSetCookieHeaders(reply, [deviceCookie(token)]);
}

/**
 * 完成验证/ack 的会话签发：插入未验证会话行 -> verifySession 写验证时点/凭据版本/设备提醒 ->
 * 投影身份。调用方负责把本函数与脱敏审计放在同一事务，事务提交后再写 Cookie。
 */
export async function createVerifiedAdminSession(
  tx: SqlClient,
  input: {
    readonly account: AccountGrantRowWithPhone;
    readonly credentialVersion: number;
    readonly deviceMarkerToken: string;
  },
): Promise<{
  readonly token: string;
  readonly sessionId: string;
  readonly identity: DeveloperIdentity;
  readonly verifiedAt: string;
  readonly isNewDevice: boolean;
}> {
  const token = randomBytes(32).toString('hex');
  const sessionId = randomUUID();
  await tx.query(
    `INSERT INTO admin_session (id, account_id, token_hash, expires_at)
     VALUES ($1, $2, $3, now() + ($4 || ' hours')::interval)`,
    [sessionId, input.account.id, hashSessionToken(token), String(MFA_SESSION_ABSOLUTE_HOURS)],
  );
  const verified = await verifySession(tx, {
    sessionId,
    accountId: input.account.id,
    credentialVersion: input.credentialVersion,
    deviceMarker: input.deviceMarkerToken,
  });
  const identity = await projectDeveloperIdentity(tx, input.account, sessionId);
  return {
    token,
    sessionId,
    identity,
    verifiedAt: verified.verifiedAt,
    isNewDevice: verified.isNewDevice,
  };
}
