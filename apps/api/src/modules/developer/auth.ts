import { AdminLoginInputSchema, AdminSendCodeInputSchema, AppError } from '@qingdan/contracts';
import { randomBytes, randomInt, randomUUID, timingSafeEqual } from 'node:crypto';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { markFailureAuditRecorded } from '../../platform/audit/writer.js';
import { parseCookieHeader } from '../../platform/auth/principal.js';
import { hashSessionToken } from '../../platform/auth/session-store.js';
import type { AppConfig } from '../../platform/config.js';
import type { Database } from '../../platform/db/client.js';
import { requestIdFor } from '../../platform/http/request-id.js';
import type { SmsSender } from '../../platform/sms/tencent.js';
import { hashLoginCode } from '../platform/usecases/send-code.js';
import { auditDeveloper } from './accounts.js';
import { projectDeveloperIdentity } from './identity-projection.js';
import { getMfaState, touchSession } from './mfa-state.js';

const AUTH = 'api_integration.admin_auth';
export const ADMIN_SESSION_COOKIE_NAME = 'qingdan_admin_session';
/** #659 阶段 5 前端手动操作保活契约：仅前台用户交互触发的请求显式携带该头与 manual。 */
export const DEVELOPER_INTERACTION_HEADER = 'X-Developer-Interaction';
export const DEVELOPER_INTERACTION_VALUE = 'manual';
const KEEPALIVE_DENIED_OPERATIONS: ReadonlySet<string> = new Set([
  'api_integration.admin_auth.me',
  'api_integration.admin_auth.security_events',
]);
export type DeveloperSessionAuthConfig = Pick<
  AppConfig,
  | 'nodeEnv'
  | 'publicBaseUrl'
  | 'developerBaseUrl'
  | 'developerMfaKeyRing'
  | 'developerMfaKeyFile'
  | 'developerMfaKeyStatus'
>;
const DAY_SECONDS = 86400;
type Scope =
  | 'api_integration.read'
  | 'api_integration.create'
  | 'api_integration.update'
  | 'developer_customer_accounts.read'
  | 'developer_customer_accounts.create'
  | 'developer_customer_accounts.update'
  | 'developer_tenants.create'
  | 'developer_tenants.update'
  | 'developer_access.read'
  | 'developer_access.update'
  | 'developer_employee_login.read'
  | 'developer_employee_password.update'
  | 'developer_overview.read'
  | 'developer_audit.read'
  | 'developer_business.read';
interface Context {
  database: Database | null;
  request: FastifyRequest;
}
interface CookieContext extends Context {
  config: AppConfig;
  reply: FastifyReply;
}
interface Account {
  id: string;
  name: string;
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
function requiredDb(database: Database | null) {
  if (!database) throw new AppError('NOT_IMPLEMENTED', '数据库未配置');
  return database;
}
function unauthenticated() {
  return new AppError('UNAUTHENTICATED', '开发者账号或凭证无效');
}
function assertAdminSmsAvailable(config: AppConfig) {
  // #659：生产环境或显式配置 MFA 时，运维短信发送/登录两个入口一律停用，员工登录不变；
  // 仅非生产且未配置 MFA 时保留合成测试短信兼容。
  if (config.nodeEnv === 'production' || isExplicitDeveloperMfaConfiguration(config)) {
    throw new AppError('FORBIDDEN', '当前环境已停用运维短信登录');
  }
}
function tokenFrom(request: FastifyRequest) {
  if (request.headers.authorization) throw unauthenticated();
  const token = parseCookieHeader(request.headers.cookie, ADMIN_SESSION_COOKIE_NAME);
  return token && /^[a-f0-9]{64}$/.test(token) ? token : undefined;
}
function setCookie(ctx: CookieContext, token: string) {
  const maxAge = token ? ctx.config.sessionTtlDays * DAY_SECONDS : 0;
  ctx.reply.header(
    'Set-Cookie',
    `${ADMIN_SESSION_COOKIE_NAME}=${token}; Path=/api/v1; Max-Age=${maxAge}; HttpOnly; SameSite=Strict; Secure`,
  );
}
const adminCodeHash = (phone: string, code: string, config: AppConfig) =>
  hashLoginCode(`admin:${phone}`, code, config.loginCodePepper);

export async function sendAdminCode(ctx: CookieContext & { smsSender: SmsSender }) {
  assertAdminSmsAvailable(ctx.config);
  const db = requiredDb(ctx.database);
  const input = AdminSendCodeInputSchema.safeParse(ctx.request.body);
  if (!input.success) throw new AppError('VALIDATION_FAILED', '手机号格式错误');
  const { phone } = input.data;
  const id = randomUUID();
  const code = String(randomInt(1_000_000)).padStart(6, '0');
  const requestId = requestIdFor(ctx.request);
  const audit = {
    actorId: 'anonymous',
    action: AUTH + '.code',
    objectType: 'admin_login_code',
    requestId,
    source: ctx.request.auditSource,
  };
  // 先占额度（未知号也一样），pending 码不能使用。外部短信调用绝不持有数据库锁。
  const account = await db.transaction(async (tx) => {
    await tx.query("SELECT pg_advisory_xact_lock(hashtextextended('admin.sms:' || $1, 0))", [phone]);
    const { rows: limits } = await tx.query<{ recent: boolean; daily: number }>(
      `SELECT coalesce(bool_or(created_at > now()-interval '60 seconds'),false) AS recent,
         count(*)::int AS daily FROM admin_login_code WHERE phone=$1 AND created_at > now()-interval '24 hours'`,
      [phone],
    );
    if (limits[0]!.recent || limits[0]!.daily >= 10) throw new AppError('RATE_LIMITED', '验证码发送过于频繁');
    const found = await tx.query<{ id: string; version: number }>(
      "SELECT id, version FROM admin_account WHERE phone=$1 AND status='active' FOR UPDATE",
      [phone],
    );
    await tx.query('UPDATE admin_login_code SET consumed_at=now() WHERE phone=$1 AND consumed_at IS NULL', [
      phone,
    ]);
    await tx.query(
      `INSERT INTO admin_login_code (id,phone,code_hash,expires_at,consumed_at,request_ip,request_id)
      VALUES ($1,$2,$3,now()+$4*interval '1 minute',now(),$5,$6)`,
      [
        id,
        phone,
        adminCodeHash(phone, code, ctx.config),
        ctx.config.loginCodeTtlMinutes,
        ctx.request.ip,
        requestId,
      ],
    );
    await auditDeveloper(tx, audit);
    return found.rows[0];
  });
  const deliver = async (account: { id: string; version: number }) => {
    let delivered = false;
    try {
      await ctx.smsSender.sendLoginCode({ phone, code, expiresMinutes: ctx.config.loginCodeTtlMinutes });
      delivered = true;
    } catch {
      // 提供商异常可能带号码和验证码：不透传、不写原始错误。
    }
    await db.transaction(async (tx) => {
      if (delivered) {
        // 发短信期间若停用再启用、重新发码或过期，旧码不能变回可用。
        const current = await tx.query(
          `SELECT id FROM admin_account
          WHERE id=$1 AND status='active' AND version=$2 FOR UPDATE`,
          [account.id, account.version],
        );
        if (current.rows.length)
          await tx.query(
            `UPDATE admin_login_code SET consumed_at=NULL
          WHERE id=$1 AND expires_at>clock_timestamp()
          AND id=(SELECT id FROM admin_login_code WHERE phone=$2 ORDER BY created_at DESC LIMIT 1)`,
            [id, phone],
          );
      }
      if (!delivered)
        await auditDeveloper(tx, {
          ...audit,
          action: AUTH + '.delivery',
          result: 'fail',
          errorCode: 'SMS_DELIVERY_FAILED',
        });
    });
  };
  // 「已受理」不等于送达。不要让远端网关的响应时间暴露名册；进程中止时码仍不可用。
  if (account)
    ctx.reply.raw.once('finish', () => {
      void deliver(account).catch(() => ctx.request.log.error({ requestId }, '控制台验证码投递未完成'));
    });
  return { sent: true as const };
}

export async function loginAdmin(ctx: CookieContext) {
  assertAdminSmsAvailable(ctx.config);
  const db = requiredDb(ctx.database);
  if (ctx.request.headers.authorization) throw unauthenticated();
  const input = AdminLoginInputSchema.safeParse(ctx.request.body);
  if (!input.success) throw new AppError('VALIDATION_FAILED', '手机号或验证码格式错误');
  const { phone, code } = input.data;
  const requestId = requestIdFor(ctx.request);
  const session = await db.transaction(async (tx) => {
    // 与停用事务锁同一账号：先拿到锁的登录会话一定被撤销；后拿到锁则不能签发。
    const {
      rows: [account],
    } = await tx.query<Account>(
      `SELECT id,name,can_create,can_update,can_read_customer_accounts,can_create_customer_accounts,
              can_update_customer_accounts,can_create_tenants,can_update_tenants,
              can_read_developer_access,can_update_developer_access,can_read_employee_login,
              can_issue_employee_password,can_read_developer_overview,can_read_developer_audit
         FROM admin_account WHERE phone=$1 AND status='active' FOR UPDATE`,
      [phone],
    );
    const {
      rows: [otp],
    } = await tx.query<{ id: string; code_hash: string }>(
      `SELECT id,code_hash FROM admin_login_code WHERE phone=$1 AND consumed_at IS NULL
       AND expires_at > clock_timestamp() AND attempts < 5 ORDER BY created_at DESC LIMIT 1 FOR UPDATE`,
      [phone],
    );
    const supplied = Buffer.from(adminCodeHash(phone, code, ctx.config), 'hex');
    const expected = Buffer.from(otp?.code_hash ?? '', 'hex');
    const valid = expected.length === supplied.length && timingSafeEqual(supplied, expected);
    const audit = {
      actorId: account?.id ?? 'anonymous',
      requestId,
      action: AUTH + '.login',
      objectType: 'admin_session',
      source: ctx.request.auditSource,
    };
    if (!valid || !otp || !account) {
      if (otp) await tx.query('UPDATE admin_login_code SET attempts=attempts+1 WHERE id=$1', [otp.id]);
      await auditDeveloper(tx, { ...audit, result: 'fail', errorCode: 'UNAUTHENTICATED' });
      return null; // 先提交试错计数和审计，再返回 401。
    }
    const token = randomBytes(32).toString('hex');
    const sessionId = randomUUID();
    await tx.query('UPDATE admin_login_code SET consumed_at=now() WHERE id=$1', [otp.id]);
    await tx.query(
      `INSERT INTO admin_session (id,account_id,token_hash,expires_at)
      VALUES ($1,$2,$3,now()+$4*interval '1 day')`,
      [sessionId, account.id, hashSessionToken(token), ctx.config.sessionTtlDays],
    );
    await auditDeveloper(tx, { ...audit, sessionId, objectId: sessionId });
    const projected = await projectDeveloperIdentity(tx, account, sessionId);
    return { token, identity: projected };
  });
  if (!session) {
    markFailureAuditRecorded(ctx.request);
    throw unauthenticated();
  }
  setCookie(ctx, session.token);
  return session.identity;
}

export function isExplicitDeveloperMfaConfiguration(
  config: Pick<
    AppConfig,
    'developerMfaKeyRing' | 'developerMfaKeyFile' | 'developerMfaKeyStatus'
  >,
): boolean {
  return (
    config.developerMfaKeyRing !== null ||
    config.developerMfaKeyFile.trim() !== '' ||
    config.developerMfaKeyStatus !== 'not_configured'
  );
}

/** 生产或显式配置 MFA 时必须验证真实已双因素验证的会话；仅非生产且未配置 MFA 保留旧兼容。 */
export function requiresVerifiedDeveloperSession(
  config: Pick<AppConfig, 'nodeEnv'> &
    Pick<AppConfig, 'developerMfaKeyRing' | 'developerMfaKeyFile' | 'developerMfaKeyStatus'>,
): boolean {
  return config.nodeEnv === 'production' || isExplicitDeveloperMfaConfiguration(config);
}

function headerString(request: FastifyRequest, name: string): string | undefined {
  const raw = request.headers[name];
  if (Array.isArray(raw)) return raw.length === 1 ? raw[0] : undefined;
  return typeof raw === 'string' ? raw : undefined;
}

function strictOriginOf(value: string | undefined): string | null {
  if (!value) return null;
  try {
    const origin = new URL(value).origin;
    return origin === 'null' ? null : origin;
  } catch {
    return null;
  }
}

function isTrustedKeepAliveOrigin(
  request: FastifyRequest,
  config: Pick<AppConfig, 'publicBaseUrl' | 'developerBaseUrl'>,
): boolean {
  const configured = strictOriginOf(config.developerBaseUrl || config.publicBaseUrl);
  if (!configured) return false;
  const candidate =
    strictOriginOf(headerString(request, 'origin')) ??
    strictOriginOf(headerString(request, 'referer'));
  return candidate === configured;
}

/**
 * 只有显式前台手动操作标记 + 严格同源来源 + 非轮询/me/提醒路由才允许更新活动时间；
 * 普通轮询、/me、安全提醒与无标记请求只校验不保活。
 */
export function shouldKeepAliveDeveloperSession(
  request: FastifyRequest,
  config: Pick<AppConfig, 'publicBaseUrl' | 'developerBaseUrl'>,
): boolean {
  const marker = headerString(request, DEVELOPER_INTERACTION_HEADER.toLowerCase());
  if (marker === undefined || marker.trim() !== DEVELOPER_INTERACTION_VALUE) return false;
  const operationId = (
    request.routeOptions?.config as { operationId?: unknown } | undefined
  )?.operationId;
  if (
    typeof operationId !== 'string' ||
    operationId === '' ||
    KEEPALIVE_DENIED_OPERATIONS.has(operationId)
  ) {
    return false;
  }
  return isTrustedKeepAliveOrigin(request, config);
}

export async function resolveAdminSession(
  database: Database | null,
  request: FastifyRequest,
  config?: DeveloperSessionAuthConfig,
) {
  const db = requiredDb(database);
  const token = tokenFrom(request);
  if (!token) throw unauthenticated();
  if (config && requiresVerifiedDeveloperSession(config)) {
    const keyRing = config.developerMfaKeyRing;
    if (!keyRing) throw unauthenticated();
    const keepAlive = shouldKeepAliveDeveloperSession(request, config);
    return db.transaction(async (tx) => {
      const sessionRows = await tx.query<{ id: string; account_id: string }>(
        'SELECT id, account_id FROM admin_session WHERE token_hash = $1',
        [hashSessionToken(token)],
      );
      const session = sessionRows.rows[0];
      if (!session) throw unauthenticated();
      const touched = await touchSession(tx, {
        sessionId: session.id,
        accountId: session.account_id,
        touch: keepAlive,
      });
      if (!touched.valid || touched.credentialVersion === undefined) throw unauthenticated();
      const state = await getMfaState(tx, session.account_id);
      if (
        !state ||
        state.totpEnabledAt === null ||
        state.totpSuspendedAt !== null ||
        state.totpKeyVersion === null ||
        state.credentialVersion !== touched.credentialVersion
      ) {
        throw unauthenticated();
      }
      let keyVersions: number[];
      try {
        keyVersions = keyRing.keyVersions;
      } catch {
        throw unauthenticated();
      }
      if (!keyVersions.includes(state.totpKeyVersion)) throw unauthenticated();
      const accountRows = await tx.query<Account>(
        `SELECT id,name,can_create,can_update,can_read_customer_accounts,can_create_customer_accounts,
                can_update_customer_accounts,can_create_tenants,can_update_tenants,
                can_read_developer_access,can_update_developer_access,can_read_employee_login,
                can_issue_employee_password,can_read_developer_overview,can_read_developer_audit
           FROM admin_account WHERE id = $1 AND status = 'active'`,
        [session.account_id],
      );
      const account = accountRows.rows[0];
      if (!account) throw unauthenticated();
      const projected = await projectDeveloperIdentity(tx, account, session.id);
      return { ...projected, sessionId: session.id };
    });
  }
  const {
    rows: [row],
  } = await db.query<Account & { session_id: string }>(
    `SELECT a.id,a.name,a.can_create,a.can_update,a.can_read_customer_accounts,a.can_create_customer_accounts,a.can_update_customer_accounts,a.can_create_tenants,a.can_update_tenants,a.can_read_developer_access,a.can_update_developer_access,a.can_read_employee_login,a.can_issue_employee_password,a.can_read_developer_overview,a.can_read_developer_audit,s.id AS session_id FROM admin_session s
     JOIN admin_account a ON a.id=s.account_id WHERE s.token_hash=$1 AND a.status='active'
     AND s.revoked_at IS NULL AND s.expires_at>clock_timestamp()`,
    [hashSessionToken(token)],
  );
  if (!row) throw unauthenticated();
  const projected = await projectDeveloperIdentity(db, row, row.session_id);
  return { ...projected, sessionId: row.session_id };
}

export async function requireAdminScope(
  database: Database | null,
  request: FastifyRequest,
  scope: Scope,
  config?: DeveloperSessionAuthConfig,
) {
  const session = request.adminSession ?? (await resolveAdminSession(database, request, config));
  if (!session.scopes.includes(scope)) throw new AppError('FORBIDDEN', '未授予该开发者操作权限', { scope });
  return session;
}

export async function getAdminMe(ctx: Context) {
  const { id, name, scopes } = await requireAdminScope(ctx.database, ctx.request, 'api_integration.read');
  return { id, name, scopes };
}

export async function logoutAdmin(ctx: CookieContext) {
  const db = requiredDb(ctx.database);
  const token = tokenFrom(ctx.request);
  if (token)
    await db.transaction(async (tx) => {
      const {
        rows: [row],
      } = await tx.query<{ id: string; account_id: string }>(
        'UPDATE admin_session SET revoked_at=now() WHERE token_hash=$1 AND revoked_at IS NULL RETURNING id,account_id',
        [hashSessionToken(token)],
      );
      if (row)
        await auditDeveloper(tx, {
          actorId: row.account_id,
          requestId: requestIdFor(ctx.request),
          action: AUTH + '.logout',
          objectType: 'admin_session',
          objectId: row.id,
          sessionId: row.id,
          source: ctx.request.auditSource,
        });
    });
  setCookie(ctx, '');
  return { ok: true as const };
}
