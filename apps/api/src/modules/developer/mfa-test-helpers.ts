// #659 运维 MFA 测试辅助（仅测试文件引用；不进入生产入口，不输出任何凭据/验证材料）。
import { randomBytes, randomUUID } from 'node:crypto';
import type { FastifyInstance, LightMyRequestResponse } from 'fastify';
import { Secret, TOTP } from 'otpauth';
import type { Database } from '../../platform/db/client.js';
import { ADMIN_SESSION_COOKIE_NAME } from './auth.js';
import {
  MFA_BROWSER_COOKIE_NAME,
  MFA_CHALLENGE_COOKIE_NAME,
} from './mfa-challenge.js';
import { DeveloperMfaKeyRing } from './mfa-factors.js';
import { DEVICE_MARKER_COOKIE_NAME } from './mfa-session.js';

export {
  ADMIN_SESSION_COOKIE_NAME,
  DEVICE_MARKER_COOKIE_NAME,
  MFA_BROWSER_COOKIE_NAME,
  MFA_CHALLENGE_COOKIE_NAME,
};

export function createMfaTestKeyRing(): DeveloperMfaKeyRing {
  return new DeveloperMfaKeyRing({
    activeVersion: 1,
    keys: [{ version: 1, key: randomBytes(32) }],
  });
}

/** 测试夹具：给手工会话账号补齐已绑定 MFA 状态（仅合成占位密文，不解密、不用于登录）。 */
export async function ensureSyntheticVerifiedMfaState(
  db: Database,
  accountId: string,
): Promise<number> {
  await db.query(
    `INSERT INTO admin_mfa_state
       (admin_account_id, credential_version, totp_secret_ciphertext, totp_key_version,
        totp_binding_version, totp_enabled_at)
     VALUES ($1, 1, 'qdmfa1.synthetic-fixture', 1, 1, now())
     ON CONFLICT (admin_account_id) DO NOTHING`,
    [accountId],
  );
  const result = await db.query<{ credential_version: number }>(
    'SELECT credential_version FROM admin_mfa_state WHERE admin_account_id = $1',
    [accountId],
  );
  return Number(result.rows[0]?.credential_version ?? 1);
}

/** 测试夹具：插入一条真实通过会话校验（已验证时点/凭据版本/当前活动）的运维会话。 */
export async function insertVerifiedAdminSessionFixture(
  db: Database,
  input: { readonly accountId: string; readonly tokenHash: string; readonly sessionId?: string },
): Promise<string> {
  const credentialVersion = await ensureSyntheticVerifiedMfaState(db, input.accountId);
  const sessionId = input.sessionId ?? randomUUID();
  await db.query(
    `INSERT INTO admin_session
       (id, account_id, token_hash, expires_at, mfa_verified_at, mfa_credential_version, last_activity_at)
     VALUES ($1, $2, $3, now() + interval '1 day', now(), $4, now())`,
    [sessionId, input.accountId, input.tokenHash, credentialVersion],
  );
  return sessionId;
}

export function setCookiesOf(response: { headers: Record<string, unknown> }): string[] {
  const raw = response.headers['set-cookie'];
  if (Array.isArray(raw)) return raw.map(String);
  if (typeof raw !== 'string' || raw.length === 0) return [];
  return raw.split(/,\s*(?=qingdan_[A-Za-z0-9_]+=)/);
}

export function cookiePairOf(
  response: { headers: Record<string, unknown> },
  name: string,
): string {
  for (const item of setCookiesOf(response)) {
    if (item.startsWith(`${name}=`)) return item.split(';')[0] ?? '';
  }
  return '';
}

export function cookieAttrOf(
  response: { headers: Record<string, unknown> },
  name: string,
): string | undefined {
  return setCookiesOf(response).find((item) => item.startsWith(`${name}=`));
}

export function updateCookieJar(
  jar: Map<string, string>,
  response: { headers: Record<string, unknown> },
): string[] {
  const cookies = setCookiesOf(response);
  for (const item of cookies) {
    const pair = item.split(';')[0] ?? '';
    const index = pair.indexOf('=');
    if (index <= 0) continue;
    const name = pair.slice(0, index);
    const value = pair.slice(index + 1);
    if (/Max-Age=0\b/i.test(item) || value === '') jar.delete(name);
    else jar.set(name, value);
  }
  return cookies;
}

export function jarCookieHeader(jar: Map<string, string>): string {
  return [...jar.entries()].map(([name, value]) => `${name}=${value}`).join('; ');
}

function safeErrorSummary(response: LightMyRequestResponse): string {
  try {
    const body = response.json() as { code?: unknown; message?: unknown };
    return `${String(body.code ?? '')} ${String(body.message ?? '')}`;
  } catch {
    return 'non-json';
  }
}

function expectStatus(
  response: LightMyRequestResponse,
  expected: number,
  label: string,
): void {
  if (response.statusCode !== expected) {
    throw new Error(
      `${label}: expected HTTP ${expected}, got ${response.statusCode} (${safeErrorSummary(response)})`,
    );
  }
}

export interface MfaTestClient {
  readonly jar: Map<string, string>;
  cookieHeader(): string;
  post(path: string, payload?: unknown): Promise<LightMyRequestResponse>;
  get(path: string): Promise<LightMyRequestResponse>;
}

export function createMfaTestClient(
  app: FastifyInstance,
  origin: string,
  existingJar?: Map<string, string>,
): MfaTestClient {
  const jar = existingJar ?? new Map<string, string>();
  const base = '/api/v1/developer/auth';
  const post = async (path: string, payload?: unknown) => {
    const response = await app.inject({
      method: 'POST',
      url: `${base}${path}`,
      headers: {
        origin,
        ...(jar.size > 0 ? { cookie: jarCookieHeader(jar) } : {}),
      },
      ...(payload === undefined ? {} : { payload: payload as Record<string, unknown> }),
    });
    updateCookieJar(jar, response);
    return response;
  };
  const get = async (path: string) => {
    const response = await app.inject({
      method: 'GET',
      url: `${base}${path}`,
      headers: {
        origin,
        ...(jar.size > 0 ? { cookie: jarCookieHeader(jar) } : {}),
      },
    });
    updateCookieJar(jar, response);
    return response;
  };
  return { jar, cookieHeader: () => jarCookieHeader(jar), post, get };
}

export function totpCode(secret: string, timestamp = Date.now()): string {
  return new TOTP({
    secret: Secret.fromBase32(secret),
    algorithm: 'SHA1',
    digits: 6,
    period: 30,
  }).generate({ timestamp });
}

/**
 * 取一个当前服务端可接受且尚未使用的动态码时间戳：
 * 优先当前时间步；若该时间步已用于本账号，则使用相邻下一步（必要时等到窗口推进）。
 */
export async function nextTotpTimestamp(db: Database, accountId: string): Promise<number> {
  const periodMs = 30_000;
  const currentStep = Math.floor(Date.now() / periodMs);
  const result = await db.query<{ last_used_step: string | number | null }>(
    'SELECT last_used_step FROM admin_mfa_state WHERE admin_account_id = $1',
    [accountId],
  );
  const raw = result.rows[0]?.last_used_step;
  const lastStep = raw === null || raw === undefined ? null : Number(raw);
  if (lastStep !== null && lastStep > currentStep) {
    const waitMs = lastStep * periodMs - Date.now() + 50;
    if (waitMs > 0) await new Promise<void>((resolve) => setTimeout(resolve, waitMs));
  }
  const nowStep = Math.floor(Date.now() / periodMs);
  const targetStep = lastStep !== null && lastStep >= nowStep ? lastStep + 1 : nowStep;
  if (targetStep > nowStep + 1) {
    throw new Error('TOTP 相邻时间步窗口已用尽，请等待下一时间步');
  }
  return targetStep * periodMs;
}

export interface DeveloperEnrollmentFlow {
  readonly jar: Map<string, string>;
  readonly cookieHeader: string;
  readonly sessionCookiePair: string;
  readonly identity: {
    readonly status: 'ok';
    readonly id: string;
    readonly name: string;
    readonly scopes: string[];
  };
  readonly secret: string;
  readonly otpauthUri: string;
  readonly recoveryCodes: string[];
  readonly loginResponse: LightMyRequestResponse;
  readonly changeResponse: LightMyRequestResponse;
  readonly setupResponse: LightMyRequestResponse;
  readonly verifyResponse: LightMyRequestResponse;
  readonly ackResponse: LightMyRequestResponse;
}

/** 完整首次绑定 HTTP 流：密码登录 -> 首改 -> setup -> verify -> ack 才取得会话。 */
export async function completeDeveloperPasswordEnrollment(input: {
  readonly app: FastifyInstance;
  readonly origin: string;
  readonly phone: string;
  readonly tempPassword: string;
  readonly finalPassword: string;
}): Promise<DeveloperEnrollmentFlow> {
  const client = createMfaTestClient(input.app, input.origin);
  const loginResponse = await client.post('/password/login', {
    phone: input.phone,
    password: input.tempPassword,
  });
  expectStatus(loginResponse, 200, 'password login');
  if ((loginResponse.json() as { status?: string }).status !== 'password_change_required') {
    throw new Error('password login did not return password_change_required');
  }
  const changeResponse = await client.post('/password/change', {
    newPassword: input.finalPassword,
  });
  expectStatus(changeResponse, 200, 'password change');
  if ((changeResponse.json() as { status?: string }).status !== 'enrollment_required') {
    throw new Error('password change did not return enrollment_required');
  }
  const setupResponse = await client.post('/mfa/setup', {});
  expectStatus(setupResponse, 200, 'mfa setup');
  const setup = setupResponse.json() as { secret: string; otpauthUri: string };
  const verifyResponse = await client.post('/mfa/verify', {
    code: totpCode(setup.secret),
  });
  expectStatus(verifyResponse, 200, 'mfa verify');
  const verifyBody = verifyResponse.json() as {
    status?: string;
    recoveryCodes?: string[];
  };
  if (verifyBody.status !== 'enrollment_ack_required' || !Array.isArray(verifyBody.recoveryCodes)) {
    throw new Error('mfa verify did not return enrollment_ack_required');
  }
  const ackResponse = await client.post('/mfa/ack', { confirmed: true });
  expectStatus(ackResponse, 200, 'mfa ack');
  const identity = ackResponse.json() as DeveloperEnrollmentFlow['identity'];
  if (identity.status !== 'ok') throw new Error('mfa ack did not return ok identity');
  const sessionCookiePair = cookiePairOf(ackResponse, ADMIN_SESSION_COOKIE_NAME);
  if (!sessionCookiePair) throw new Error('mfa ack did not issue admin session cookie');
  return {
    jar: client.jar,
    cookieHeader: client.cookieHeader(),
    sessionCookiePair,
    identity,
    secret: setup.secret,
    otpauthUri: setup.otpauthUri,
    recoveryCodes: verifyBody.recoveryCodes,
    loginResponse,
    changeResponse,
    setupResponse,
    verifyResponse,
    ackResponse,
  };
}

export interface DeveloperBoundLoginFlow {
  readonly jar: Map<string, string>;
  readonly cookieHeader: string;
  readonly sessionCookiePair: string;
  readonly identity: {
    readonly status: 'ok';
    readonly id: string;
    readonly name: string;
    readonly scopes: string[];
  };
  readonly loginResponse: LightMyRequestResponse;
  readonly changeResponse?: LightMyRequestResponse;
  readonly verifyResponse: LightMyRequestResponse;
}

/** 已绑定账号用密码登录（必要时先强改）并通过原验证器动态码签发独立会话。 */
export async function completeDeveloperBoundLogin(input: {
  readonly app: FastifyInstance;
  readonly origin: string;
  readonly db: Database;
  readonly accountId: string;
  readonly phone: string;
  readonly password: string;
  readonly finalPassword?: string;
  readonly secret: string;
}): Promise<DeveloperBoundLoginFlow> {
  const client = createMfaTestClient(input.app, input.origin);
  const loginResponse = await client.post('/password/login', {
    phone: input.phone,
    password: input.password,
  });
  expectStatus(loginResponse, 200, 'bound password login');
  let changeResponse: LightMyRequestResponse | undefined;
  const loginStatus = (loginResponse.json() as { status?: string }).status;
  if (loginStatus === 'password_change_required') {
    changeResponse = await client.post('/password/change', {
      newPassword: input.finalPassword ?? input.password,
    });
    expectStatus(changeResponse, 200, 'bound password change');
    if ((changeResponse.json() as { status?: string }).status !== 'totp_required') {
      throw new Error('bound password change did not return totp_required');
    }
  } else if (loginStatus !== 'totp_required') {
    throw new Error(`bound password login unexpected status ${String(loginStatus)}`);
  }
  const timestamp = await nextTotpTimestamp(input.db, input.accountId);
  const verifyResponse = await client.post('/mfa/verify', {
    code: totpCode(input.secret, timestamp),
  });
  expectStatus(verifyResponse, 200, 'bound mfa verify');
  const identity = verifyResponse.json() as DeveloperBoundLoginFlow['identity'];
  if (identity.status !== 'ok') throw new Error('bound mfa verify did not return ok identity');
  const sessionCookiePair = cookiePairOf(verifyResponse, ADMIN_SESSION_COOKIE_NAME);
  if (!sessionCookiePair) throw new Error('bound mfa verify did not issue admin session cookie');
  return {
    jar: client.jar,
    cookieHeader: client.cookieHeader(),
    sessionCookiePair,
    identity,
    loginResponse,
    ...(changeResponse ? { changeResponse } : {}),
    verifyResponse,
  };
}
