import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { AppError } from '@qingdan/contracts';
import { testConfig } from '../../platform/config.js';
import { hashPassword } from '../../platform/auth/password.js';
import { createTestDatabase, type TestDatabase } from '../../testing/pglite.js';
import { loginAdmin, sendAdminCode } from './auth.js';
import { resetDeveloperPassword } from './developer-password-ops.js';
import { DeveloperMfaKeyRing, generateTotpSecret } from './mfa-factors.js';
import {
  MFA_BROWSER_COOKIE_NAME,
  MFA_CHALLENGE_COOKIE_NAME,
} from './mfa-challenge.js';
import {
  changeDeveloperPassword,
  developerPasswordLogin,
  type DeveloperPasswordContext,
} from './password-auth.js';

const ORIGIN = 'https://admin.example';
const TEMP_PASSWORD = '合成开发者初始密码9';
const FINAL_PASSWORD = '合成开发者正式密码9';

let test: TestDatabase;

const RING = new DeveloperMfaKeyRing({
  activeVersion: 1,
  keys: [{ version: 1, key: randomBytes(32) }],
});

function authConfig(overrides: Partial<ReturnType<typeof testConfig>> = {}) {
  return testConfig({
    nodeEnv: 'test',
    developerPasswordLoginEnabled: true,
    developerMfaKeyRing: RING,
    developerMfaKeyFile: 'synthetic-key-file',
    developerMfaKeyStatus: 'ready',
    ...overrides,
  });
}

interface ReplyCapture {
  readonly reply: FastifyReply;
  readonly headers: Map<string, unknown>;
}

function createReply(): ReplyCapture {
  const headers = new Map<string, unknown>();
  const reply = {
    header(name: string, value: unknown) {
      headers.set(name.toLowerCase(), value);
      return reply;
    },
  } as unknown as FastifyReply;
  return { reply, headers };
}

function makeContext(options: {
  readonly body: unknown;
  readonly cookie?: string;
  readonly config?: ReturnType<typeof testConfig>;
  readonly requestId?: string;
}): { readonly ctx: DeveloperPasswordContext; readonly reply: ReplyCapture } {
  const reply = createReply();
  const request = {
    body: options.body,
    headers: options.cookie ? { cookie: options.cookie } : {},
    ip: '127.0.0.1',
    requestId: options.requestId ?? randomUUID(),
    id: options.requestId ?? randomUUID(),
    auditSource: 'api',
    log: { error() {}, warn() {}, info() {} },
  } as unknown as FastifyRequest;
  return {
    ctx: {
      database: test.database,
      config: options.config ?? authConfig(),
      request,
      reply: reply.reply,
    },
    reply,
  };
}

function setCookiesOf(headers: Map<string, unknown>): string[] {
  const raw = headers.get('set-cookie');
  if (Array.isArray(raw)) return raw.map(String);
  return typeof raw === 'string' ? [raw] : [];
}

function cookieValue(setCookies: readonly string[], name: string): string | undefined {
  for (const item of setCookies) {
    const pair = item.split(';')[0] ?? '';
    if (pair.startsWith(`${name}=`)) return pair.slice(name.length + 1);
  }
  return undefined;
}

function cookieHeader(setCookies: readonly string[]): string {
  return setCookies
    .map((item) => item.split(';')[0] ?? '')
    .filter(Boolean)
    .join('; ');
}

async function runLogin(
  phone: string,
  password: string,
  options: { readonly cookie?: string; readonly config?: ReturnType<typeof testConfig> } = {},
) {
  const { ctx, reply } = makeContext({
    body: { phone, password },
    cookie: options.cookie,
    config: options.config,
  });
  const result = await developerPasswordLogin(ctx);
  return { result, reply, setCookies: setCookiesOf(reply.headers) };
}

async function runChange(
  newPassword: string,
  cookie: string | undefined,
  bodyOverride?: unknown,
  options: { readonly config?: ReturnType<typeof testConfig> } = {},
) {
  const { ctx, reply } = makeContext({
    body: bodyOverride ?? { newPassword },
    cookie,
    config: options.config,
  });
  const result = await changeDeveloperPassword(ctx);
  return { result, reply, setCookies: setCookiesOf(reply.headers) };
}

async function insertAdmin(phone: string, status: 'active' | 'disabled' = 'active'): Promise<string> {
  const id = randomUUID();
  await test.database.query(
    `INSERT INTO admin_account (id, name, phone, status) VALUES ($1, '合成管理员', $2, $3)`,
    [id, phone, status],
  );
  return id;
}

let phoneSeq = 0;
function nextPhone(): string {
  phoneSeq += 1;
  return '135' + String(30000000 + phoneSeq).padStart(8, '0');
}

async function seedUnboundAdmin(
  password = TEMP_PASSWORD,
  ttlMinutes = 30,
): Promise<{ readonly id: string; readonly phone: string }> {
  const phone = nextPhone();
  const id = await insertAdmin(phone);
  await resetDeveloperPassword(test.database, {
    adminAccountId: id,
    password,
    ttlMinutes,
  });
  return { id, phone };
}

async function seedBoundAdmin(options: {
  readonly suspended?: boolean;
  readonly mustChange?: boolean;
  readonly password?: string;
} = {}): Promise<{
  readonly id: string;
  readonly phone: string;
  readonly secret: string;
  readonly ciphertext: string;
  readonly recoveryIds: string[];
}> {
  const phone = nextPhone();
  const id = await insertAdmin(phone);
  const secret = generateTotpSecret();
  const ciphertext = RING.encryptSecret(secret, { accountId: id, version: 1 });
  await test.database.query(
    `INSERT INTO admin_mfa_state
       (admin_account_id, credential_version, totp_secret_ciphertext, totp_key_version,
        totp_binding_version, totp_enabled_at, totp_suspended_at)
     VALUES ($1, 1, $2, 1, 1, now(), CASE WHEN $3 THEN now() ELSE NULL END)`,
    [id, ciphertext, options.suspended === true],
  );
  const batchId = randomUUID();
  const recoveryIds: string[] = [];
  for (const index of [0, 1]) {
    const recoveryId = randomUUID();
    recoveryIds.push(recoveryId);
    await test.database.query(
      `INSERT INTO admin_mfa_recovery_code (id, admin_account_id, batch_id, code_hash)
       VALUES ($1, $2, $3, $4)`,
      [recoveryId, id, batchId, `scrypt$synthetic-mfa-auth-${index}`],
    );
  }
  const passwordHash = await hashPassword(options.password ?? TEMP_PASSWORD);
  await test.database.query(
    `INSERT INTO admin_password
       (admin_account_id, password_hash, must_change_password, password_expires_at)
     VALUES ($1, $2, $3, CASE WHEN $3 THEN now() + interval '30 minutes' ELSE NULL END)`,
    [id, passwordHash, options.mustChange !== false],
  );
  return { id, phone, secret, ciphertext, recoveryIds };
}

async function initExpiryText(accountId: string): Promise<string | null> {
  const result = await test.database.query<{ value: string | null }>(
    `SELECT to_char(expires_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS value
       FROM admin_mfa_initialization WHERE admin_account_id=$1`,
    [accountId],
  );
  return result.rows[0]?.value ?? null;
}

beforeAll(async () => {
  test = await createTestDatabase();
});

afterAll(async () => {
  await test?.database.close();
});

describe('开发者密码入口与首改：挑战、Cookie 与下一步', () => {
  it('未绑定初始凭据首次登录只建立 password_change 挑战；Cookie 独立安全、原始随机值不入库且不签发会话', async () => {
    const { id, phone } = await seedUnboundAdmin();
    const login = await runLogin(phone, TEMP_PASSWORD);
    expect(login.result).toEqual({ status: 'password_change_required' });
    expect(Object.keys(login.result)).toEqual(['status']);
    expect(login.setCookies).toHaveLength(2);
    const challengeCookie = login.setCookies.find((item) =>
      item.startsWith(`${MFA_CHALLENGE_COOKIE_NAME}=`),
    )!;
    const browserCookie = login.setCookies.find((item) =>
      item.startsWith(`${MFA_BROWSER_COOKIE_NAME}=`),
    )!;
    expect(challengeCookie).toBeDefined();
    expect(browserCookie).toBeDefined();
    for (const cookie of [challengeCookie, browserCookie]) {
      expect(cookie).toContain('HttpOnly');
      expect(cookie).toContain('Secure');
      expect(cookie).toContain('SameSite=Strict');
      expect(cookie).toContain('Path=/api/v1/developer/auth');
      expect(cookie).toContain('Max-Age=300');
      expect(cookie).not.toContain('Domain=');
    }
    expect(login.reply.headers.get('cache-control')).toBe('no-store');
    expect(login.reply.headers.get('vary')).toBe('Cookie');
    expect(setCookiesOf(login.reply.headers).some((item) => item.startsWith('qingdan_admin_session='))).toBe(false);
    const challengeToken = cookieValue(login.setCookies, MFA_CHALLENGE_COOKIE_NAME)!;
    const browserToken = cookieValue(login.setCookies, MFA_BROWSER_COOKIE_NAME)!;
    expect(challengeToken).toMatch(/^[0-9a-f]{64}$/);
    expect(browserToken).toMatch(/^[0-9a-f]{64}$/);
    expect(challengeToken).not.toBe(browserToken);

    const challenges = await test.database.query<{
      token_hash: string;
      browser_hash: string;
      purpose: string;
      credential_version: number;
      expires_at: Date | string;
      revoked_at: Date | string | null;
    }>(
      `SELECT token_hash, browser_hash, purpose, credential_version, expires_at, revoked_at
         FROM admin_mfa_challenge WHERE admin_account_id=$1`,
      [id],
    );
    expect(challenges.rows).toHaveLength(1);
    const row = challenges.rows[0]!;
    expect(row.purpose).toBe('password_change');
    expect(row.credential_version).toBe(1);
    expect(row.revoked_at).toBeNull();
    expect(row.token_hash).toBe(createHash('sha256').update(challengeToken).digest('hex'));
    expect(row.browser_hash).toBe(createHash('sha256').update(browserToken).digest('hex'));
    expect(JSON.stringify(row)).not.toContain(challengeToken);
    expect(JSON.stringify(row)).not.toContain(browserToken);
    const ttlMs = new Date(String(row.expires_at)).getTime() - Date.now();
    expect(ttlMs).toBeGreaterThan(4 * 60_000);
    expect(ttlMs).toBeLessThan(6 * 60_000);

    expect(
      (await test.database.query('SELECT 1 FROM admin_session WHERE account_id=$1', [id])).rows,
    ).toHaveLength(0);
    expect(
      (await test.database.query('SELECT 1 FROM admin_password_login_attempt WHERE phone=$1 AND succeeded=true', [phone])).rows,
    ).toHaveLength(1);
    const audit = await test.database.query<{ actor_id: string; changes: unknown }>(
      `SELECT actor_id, changes FROM audit_log WHERE action='api_integration.admin_auth.password_login'`,
    );
    expect(audit.rows.some((event) => event.actor_id === `platform:${id}`)).toBe(true);
    const serialized = JSON.stringify(audit.rows);
    expect(serialized).not.toContain(phone);
    expect(serialized).not.toContain(TEMP_PASSWORD);
    expect(serialized).not.toContain(challengeToken);
    expect(serialized).not.toContain(browserToken);
    expect(serialized).not.toContain('Cookie');
  });

  it('首改只收 newPassword，禁止复用旧密码；成功后推进版本、保留初始化原截止并返回 enrollment_required 新挑战', async () => {
    const { id, phone } = await seedUnboundAdmin();
    const initialExpiry = await initExpiryText(id);
    const login = await runLogin(phone, TEMP_PASSWORD);
    expect(login.result.status).toBe('password_change_required');
    const oldCookie = cookieHeader(login.setCookies);
    const oldChallengeToken = cookieValue(login.setCookies, MFA_CHALLENGE_COOKIE_NAME)!;
    const oldBrowserToken = cookieValue(login.setCookies, MFA_BROWSER_COOKIE_NAME)!;

    await expect(runChange(TEMP_PASSWORD, oldCookie)).rejects.toMatchObject({
      code: 'VALIDATION_FAILED',
    });
    expect(
      (await test.database.query<{ must_change_password: boolean }>(
        'SELECT must_change_password FROM admin_password WHERE admin_account_id=$1',
        [id],
      )).rows[0]?.must_change_password,
    ).toBe(true);
    const stillLive = await test.database.query<{ revoked_at: Date | string | null }>(
      'SELECT revoked_at FROM admin_mfa_challenge WHERE admin_account_id=$1',
      [id],
    );
    expect(stillLive.rows[0]?.revoked_at).toBeNull();

    await expect(
      runChange(FINAL_PASSWORD, oldCookie, {
        newPassword: FINAL_PASSWORD,
        phone,
        currentPassword: TEMP_PASSWORD,
      }),
    ).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });

    const changed = await runChange(FINAL_PASSWORD, oldCookie);
    expect(changed.result).toEqual({ status: 'enrollment_required' });
    expect(changed.setCookies).toHaveLength(2);
    const newChallengeToken = cookieValue(changed.setCookies, MFA_CHALLENGE_COOKIE_NAME)!;
    const newBrowserToken = cookieValue(changed.setCookies, MFA_BROWSER_COOKIE_NAME)!;
    expect(newChallengeToken).not.toBe(oldChallengeToken);
    expect(newBrowserToken).toBe(oldBrowserToken);
    expect(changed.setCookies.some((item) => item.startsWith('qingdan_admin_session='))).toBe(false);

    const password = await test.database.query<{
      password_hash: string;
      must_change_password: boolean;
      password_expires_at: Date | string | null;
    }>(
      `SELECT password_hash, must_change_password, password_expires_at
         FROM admin_password WHERE admin_account_id=$1`,
      [id],
    );
    expect(password.rows[0]?.password_hash).toMatch(/^scrypt\$/);
    expect(password.rows[0]?.password_hash).not.toContain(FINAL_PASSWORD);
    expect(password.rows[0]?.must_change_password).toBe(false);
    expect(password.rows[0]?.password_expires_at).toBeNull();

    const state = await test.database.query<{ credential_version: number }>(
      'SELECT credential_version FROM admin_mfa_state WHERE admin_account_id=$1',
      [id],
    );
    expect(state.rows[0]?.credential_version).toBe(2);
    expect(await initExpiryText(id)).toBe(initialExpiry);
    const init = await test.database.query<{ credential_version: number; consumed_at: Date | string | null }>(
      'SELECT credential_version, consumed_at FROM admin_mfa_initialization WHERE admin_account_id=$1',
      [id],
    );
    expect(init.rows[0]?.credential_version).toBe(2);
    expect(init.rows[0]?.consumed_at).toBeNull();

    const challenges = await test.database.query<{
      token_hash: string;
      browser_hash: string;
      purpose: string;
      credential_version: number;
      revoked_at: Date | string | null;
    }>(
      `SELECT token_hash, browser_hash, purpose, credential_version, revoked_at
         FROM admin_mfa_challenge WHERE admin_account_id=$1 ORDER BY issued_at, token_hash`,
      [id],
    );
    expect(challenges.rows).toHaveLength(2);
    const oldRow = challenges.rows.find((row) => row.token_hash === createHash('sha256').update(oldChallengeToken).digest('hex'));
    const newRow = challenges.rows.find((row) => row.token_hash === createHash('sha256').update(newChallengeToken).digest('hex'));
    expect(oldRow?.revoked_at !== null && oldRow?.revoked_at !== undefined).toBe(true);
    expect(newRow?.purpose).toBe('enrollment');
    expect(newRow?.credential_version).toBe(2);
    expect(newRow?.revoked_at).toBeNull();
    expect(newRow?.browser_hash).toBe(createHash('sha256').update(oldBrowserToken).digest('hex'));
    expect(
      (await test.database.query('SELECT 1 FROM admin_session WHERE account_id=$1', [id])).rows,
    ).toHaveLength(0);

    const audit = await test.database.query<{ changes: unknown }>(
      `SELECT changes FROM audit_log WHERE action='api_integration.admin_auth.password_change'`,
    );
    expect(audit.rows.length).toBeGreaterThan(0);
    const serialized = JSON.stringify(audit.rows);
    expect(serialized).not.toContain(TEMP_PASSWORD);
    expect(serialized).not.toContain(FINAL_PASSWORD);
    expect(serialized).not.toContain(phone);
    expect(serialized).not.toContain(newChallengeToken);

    await expect(runLogin(phone, TEMP_PASSWORD)).rejects.toMatchObject({ code: 'UNAUTHENTICATED' });
    const resume = await runLogin(phone, FINAL_PASSWORD);
    expect(resume.result).toEqual({ status: 'enrollment_required' });
    expect(resume.setCookies).toHaveLength(2);
  });

  it('挑战超时或浏览器不匹配拒绝首改并提交撤销；两标签只允许最新挑战', async () => {
    const first = await seedUnboundAdmin();
    const loginA = await runLogin(first.phone, TEMP_PASSWORD);
    const cookieA = cookieHeader(loginA.setCookies);
    const loginB = await runLogin(first.phone, TEMP_PASSWORD);
    const tokenB = cookieValue(loginB.setCookies, MFA_CHALLENGE_COOKIE_NAME)!;

    await expect(runChange(FINAL_PASSWORD, cookieA)).rejects.toMatchObject({
      code: 'UNAUTHENTICATED',
    });
    await expect(
      runChange(
        FINAL_PASSWORD,
        `${MFA_CHALLENGE_COOKIE_NAME}=${tokenB}; ${MFA_BROWSER_COOKIE_NAME}=${'0'.repeat(64)}`,
      ),
    ).rejects.toMatchObject({ code: 'UNAUTHENTICATED' });
  });

  it('首改遇到挑战过期时拒绝且撤销过期挑战；错误浏览器 Cookie 不得串用', async () => {
    const { id, phone } = await seedUnboundAdmin();
    const login = await runLogin(phone, TEMP_PASSWORD);
    const cookie = cookieHeader(login.setCookies);
    const challengeToken = cookieValue(login.setCookies, MFA_CHALLENGE_COOKIE_NAME)!;
    await test.database.query(
      `UPDATE admin_mfa_challenge
          SET issued_at = now() - interval '10 minutes',
              expires_at = now() - interval '5 minutes'
        WHERE token_hash=$1`,
      [createHash('sha256').update(challengeToken).digest('hex')],
    );
    await expect(runChange(FINAL_PASSWORD, cookie)).rejects.toMatchObject({
      code: 'UNAUTHENTICATED',
    });
    expect(
      (await test.database.query<{ revoked_at: Date | string | null }>(
        'SELECT revoked_at FROM admin_mfa_challenge WHERE admin_account_id=$1',
        [id],
      )).rows[0]?.revoked_at !== null,
    ).toBe(true);
    expect(
      (await test.database.query<{ must_change_password: boolean }>(
        'SELECT must_change_password FROM admin_password WHERE admin_account_id=$1',
        [id],
      )).rows[0]?.must_change_password,
    ).toBe(true);

    const other = await seedUnboundAdmin();
    const otherLogin = await runLogin(other.phone, TEMP_PASSWORD);
    const otherToken = cookieValue(otherLogin.setCookies, MFA_CHALLENGE_COOKIE_NAME)!;
    const otherBrowser = cookieValue(otherLogin.setCookies, MFA_BROWSER_COOKIE_NAME)!;
    const mismatched = `${MFA_CHALLENGE_COOKIE_NAME}=${otherToken}; ${MFA_BROWSER_COOKIE_NAME}=${'1'.repeat(64)};`;
    await expect(runChange(FINAL_PASSWORD, mismatched)).rejects.toMatchObject({
      code: 'UNAUTHENTICATED',
    });
    expect(otherBrowser).toMatch(/^[0-9a-f]{64}$/);
  });

  it('初始化原截止已过期时首改拒绝且不改密码；密码登录也不得无初始化进入绑定', async () => {
    const expired = await seedUnboundAdmin();
    const initialLogin = await runLogin(expired.phone, TEMP_PASSWORD);
    const cookie = cookieHeader(initialLogin.setCookies);
    await test.database.query(
      `UPDATE admin_mfa_initialization
          SET created_at = now() - interval '10 minutes',
              expires_at = now() - interval '5 minutes'
        WHERE admin_account_id=$1`,
      [expired.id],
    );
    await expect(runChange(FINAL_PASSWORD, cookie)).rejects.toMatchObject({
      code: 'STATE_CONFLICT',
    });
    const password = await test.database.query<{ must_change_password: boolean; password_hash: string }>(
      'SELECT must_change_password, password_hash FROM admin_password WHERE admin_account_id=$1',
      [expired.id],
    );
    expect(password.rows[0]?.must_change_password).toBe(true);

    await expect(runLogin(expired.phone, TEMP_PASSWORD)).rejects.toMatchObject({
      code: 'UNAUTHENTICATED',
    });
    expect(
      (await test.database.query('SELECT 1 FROM admin_session WHERE account_id=$1', [expired.id])).rows,
    ).toHaveLength(0);
  });

  it('密码登录失败计数与失败审计实际提交，达到 5 次后限流且错误不回显输入', async () => {
    const { id, phone } = await seedUnboundAdmin();
    for (let index = 0; index < 5; index += 1) {
      await expect(runLogin(phone, '错误密码合成值-9')).rejects.toMatchObject({
        code: 'UNAUTHENTICATED',
      });
    }
    const attempts = await test.database.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM admin_password_login_attempt
        WHERE phone=$1 AND succeeded=false`,
      [phone],
    );
    expect(attempts.rows[0]?.n).toBe(5);
    await expect(runLogin(phone, TEMP_PASSWORD)).rejects.toMatchObject({
      code: 'RATE_LIMITED',
    });
    expect(
      (await test.database.query('SELECT 1 FROM admin_mfa_challenge WHERE admin_account_id=$1', [id])).rows,
    ).toHaveLength(0);
    expect(
      (await test.database.query('SELECT 1 FROM admin_session WHERE account_id=$1', [id])).rows,
    ).toHaveLength(0);
    const audit = await test.database.query<{ actor_id: string; changes: unknown }>(
      `SELECT actor_id, changes FROM audit_log WHERE action='api_integration.admin_auth.password_login' AND result='fail'`,
    );
    expect(audit.rows.length).toBeGreaterThanOrEqual(5);
    const serialized = JSON.stringify(audit.rows);
    expect(serialized).not.toContain(phone);
    expect(serialized).not.toContain(TEMP_PASSWORD);
    expect(serialized).not.toContain('错误密码合成值-9');
  });
});

describe('已绑定账号的普通密码重置与首改保留原第二因素；暂停恢复不自动解绑', () => {
  it('已绑定账号重置密码后首改仍返回 totp_required，保留密文/绑定版本/恢复码且不签会话', async () => {
    const bound = await seedBoundAdmin({ mustChange: false });
    const reset = await resetDeveloperPassword(test.database, {
      adminAccountId: bound.id,
      password: TEMP_PASSWORD,
      ttlMinutes: 30,
    });
    expect(reset.mfaBindingPreserved).toBe(true);
    expect(reset.credentialVersion).toBe(2);
    const login = await runLogin(bound.phone, TEMP_PASSWORD);
    expect(login.result).toEqual({ status: 'password_change_required' });
    const cookie = cookieHeader(login.setCookies);
    const changed = await runChange(FINAL_PASSWORD, cookie);
    expect(changed.result).toEqual({ status: 'totp_required' });
    expect(changed.setCookies.some((item) => item.startsWith('qingdan_admin_session='))).toBe(false);

    const state = await test.database.query<{
      credential_version: number;
      totp_secret_ciphertext: string;
      totp_key_version: number;
      totp_binding_version: number;
      totp_enabled_at: Date | string | null;
      totp_suspended_at: Date | string | null;
    }>(
      `SELECT credential_version, totp_secret_ciphertext, totp_key_version,
              totp_binding_version, totp_enabled_at, totp_suspended_at
         FROM admin_mfa_state WHERE admin_account_id=$1`,
      [bound.id],
    );
    expect(state.rows[0]?.credential_version).toBe(3);
    expect(state.rows[0]?.totp_secret_ciphertext === bound.ciphertext).toBe(true);
    expect(state.rows[0]?.totp_binding_version).toBe(1);
    expect(state.rows[0]?.totp_enabled_at !== null).toBe(true);
    expect(state.rows[0]?.totp_suspended_at).toBeNull();
    expect(
      RING.decryptSecret(state.rows[0]!.totp_secret_ciphertext, {
        accountId: bound.id,
        version: state.rows[0]!.totp_binding_version,
      }) === bound.secret,
    ).toBe(true);
    const recovery = await test.database.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM admin_mfa_recovery_code
        WHERE admin_account_id=$1 AND consumed_at IS NULL AND revoked_at IS NULL`,
      [bound.id],
    );
    expect(recovery.rows[0]?.n).toBe(2);
    expect(
      (await test.database.query('SELECT 1 FROM admin_mfa_initialization WHERE admin_account_id=$1', [bound.id])).rows,
    ).toHaveLength(0);
    expect(
      (await test.database.query('SELECT 1 FROM admin_session WHERE account_id=$1', [bound.id])).rows,
    ).toHaveLength(0);
    const newChallenge = cookieValue(changed.setCookies, MFA_CHALLENGE_COOKIE_NAME)!;
    const challenge = await test.database.query<{
      purpose: string;
      credential_version: number;
      revoked_at: Date | string | null;
    }>(
      'SELECT purpose, credential_version, revoked_at FROM admin_mfa_challenge WHERE token_hash=$1',
      [createHash('sha256').update(newChallenge).digest('hex')],
    );
    expect(challenge.rows[0]?.purpose).toBe('totp_verify');
    expect(challenge.rows[0]?.credential_version).toBe(3);
    expect(challenge.rows[0]?.revoked_at).toBeNull();

    await expect(runLogin(bound.phone, TEMP_PASSWORD)).rejects.toMatchObject({
      code: 'UNAUTHENTICATED',
    });
    const relogin = await runLogin(bound.phone, FINAL_PASSWORD);
    expect(relogin.result).toEqual({ status: 'totp_required' });
    const loginChallengeToken = cookieValue(relogin.setCookies, MFA_CHALLENGE_COOKIE_NAME)!;
    const loginChallenge = await test.database.query<{ purpose: string }>(
      'SELECT purpose FROM admin_mfa_challenge WHERE token_hash=$1',
      [createHash('sha256').update(loginChallengeToken).digest('hex')],
    );
    expect(loginChallenge.rows[0]?.purpose).toBe('totp_verify');
  });

  it('暂停恢复状态普通重置与首改保留暂停标记/密文/恢复码，下一步只建立 recovery 挑战而非新绑定', async () => {
    const bound = await seedBoundAdmin({ suspended: true, mustChange: false });
    await resetDeveloperPassword(test.database, {
      adminAccountId: bound.id,
      password: TEMP_PASSWORD,
      ttlMinutes: 30,
    });
    const login = await runLogin(bound.phone, TEMP_PASSWORD);
    expect(login.result).toEqual({ status: 'password_change_required' });
    const changed = await runChange(FINAL_PASSWORD, cookieHeader(login.setCookies));
    expect(changed.result).toEqual({ status: 'totp_required' });
    const challengeToken = cookieValue(changed.setCookies, MFA_CHALLENGE_COOKIE_NAME)!;
    const challenge = await test.database.query<{ purpose: string; origin: string }>(
      'SELECT purpose, origin FROM admin_mfa_challenge WHERE token_hash=$1',
      [createHash('sha256').update(challengeToken).digest('hex')],
    );
    expect(challenge.rows[0]).toEqual({ purpose: 'recovery', origin: 'standard' });
    const state = await test.database.query<{
      credential_version: number;
      totp_secret_ciphertext: string;
      totp_binding_version: number;
      totp_enabled_at: Date | string | null;
      totp_suspended_at: Date | string | null;
    }>(
      `SELECT credential_version, totp_secret_ciphertext, totp_binding_version,
              totp_enabled_at, totp_suspended_at
         FROM admin_mfa_state WHERE admin_account_id=$1`,
      [bound.id],
    );
    expect(state.rows[0]?.credential_version).toBe(3);
    expect(state.rows[0]?.totp_secret_ciphertext === bound.ciphertext).toBe(true);
    expect(state.rows[0]?.totp_binding_version).toBe(1);
    expect(state.rows[0]?.totp_enabled_at !== null).toBe(true);
    expect(state.rows[0]?.totp_suspended_at !== null).toBe(true);
    expect(
      (await test.database.query('SELECT 1 FROM admin_mfa_initialization WHERE admin_account_id=$1', [bound.id])).rows,
    ).toHaveLength(0);
    expect(
      (await test.database.query('SELECT 1 FROM admin_session WHERE account_id=$1', [bound.id])).rows,
    ).toHaveLength(0);

    const relogin = await runLogin(bound.phone, FINAL_PASSWORD);
    expect(relogin.result).toEqual({ status: 'totp_required' });
    const loginChallengeToken = cookieValue(relogin.setCookies, MFA_CHALLENGE_COOKIE_NAME)!;
    const loginChallenge = await test.database.query<{ purpose: string }>(
      'SELECT purpose FROM admin_mfa_challenge WHERE token_hash=$1',
      [createHash('sha256').update(loginChallengeToken).digest('hex')],
    );
    expect(loginChallenge.rows[0]?.purpose).toBe('recovery');
  });
});

describe('MFA 密钥缺失 fail-closed、审计失败回滚与生产运维短信停用', () => {
  it('MFA 密钥不可用绝不降级：登录与首改拒绝且不建挑战/会话/不改密码', async () => {
    const { id, phone } = await seedUnboundAdmin();
    const noKey = authConfig({ developerMfaKeyRing: null, developerMfaKeyStatus: 'missing' });
    const loginCtx = makeContext({
      body: { phone, password: TEMP_PASSWORD },
      config: noKey,
    });
    await expect(developerPasswordLogin(loginCtx.ctx)).rejects.toMatchObject({
      code: 'INTERNAL_ERROR',
    });
    expect(setCookiesOf(loginCtx.reply.headers)).toHaveLength(0);
    expect(
      (await test.database.query('SELECT 1 FROM admin_mfa_challenge WHERE admin_account_id=$1', [id])).rows,
    ).toHaveLength(0);
    expect(
      (await test.database.query('SELECT 1 FROM admin_session WHERE account_id=$1', [id])).rows,
    ).toHaveLength(0);

    const goodLogin = await runLogin(phone, TEMP_PASSWORD);
    expect(goodLogin.result.status).toBe('password_change_required');
    const cookie = cookieHeader(goodLogin.setCookies);
    const changeCtx = makeContext({
      body: { newPassword: FINAL_PASSWORD },
      cookie,
      config: noKey,
    });
    await expect(changeDeveloperPassword(changeCtx.ctx)).rejects.toMatchObject({
      code: 'INTERNAL_ERROR',
    });
    expect(setCookiesOf(changeCtx.reply.headers)).toHaveLength(0);
    expect(
      (await test.database.query<{ must_change_password: boolean }>(
        'SELECT must_change_password FROM admin_password WHERE admin_account_id=$1',
        [id],
      )).rows[0]?.must_change_password,
    ).toBe(true);
    expect(
      (await test.database.query('SELECT 1 FROM admin_session WHERE account_id=$1', [id])).rows,
    ).toHaveLength(0);
  });

  it('密码登录/首改的审计写入失败时整笔回滚：不留挑战、不改密码/版本、不设 Cookie', async () => {
    const loginAccount = await seedUnboundAdmin();
    await test.database.exec(`
      CREATE OR REPLACE FUNCTION public._test_fail_mfa_auth_audit() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.action = 'api_integration.admin_auth.password_login' THEN RAISE EXCEPTION 'AUDIT_FAIL'; END IF;
        RETURN NEW;
      END;
      $$;
      CREATE TRIGGER _test_fail_mfa_auth_audit_trg BEFORE INSERT ON public.audit_log
        FOR EACH ROW EXECUTE FUNCTION public._test_fail_mfa_auth_audit();
    `);
    try {
      const failedLogin = makeContext({
        body: { phone: loginAccount.phone, password: TEMP_PASSWORD },
      });
      await expect(developerPasswordLogin(failedLogin.ctx)).rejects.toThrow(/AUDIT_FAIL/);
      expect(setCookiesOf(failedLogin.reply.headers)).toHaveLength(0);
    } finally {
      await test.database.exec(`
        DROP TRIGGER IF EXISTS _test_fail_mfa_auth_audit_trg ON public.audit_log;
        DROP FUNCTION IF EXISTS public._test_fail_mfa_auth_audit();
      `);
    }
    expect(
      (await test.database.query('SELECT 1 FROM admin_mfa_challenge WHERE admin_account_id=$1', [loginAccount.id])).rows,
    ).toHaveLength(0);
    expect(
      (await test.database.query('SELECT 1 FROM admin_session WHERE account_id=$1', [loginAccount.id])).rows,
    ).toHaveLength(0);

    const changeAccount = await seedUnboundAdmin();
    const login = await runLogin(changeAccount.phone, TEMP_PASSWORD);
    const cookie = cookieHeader(login.setCookies);
    const oldHash = (await test.database.query<{ password_hash: string }>(
      'SELECT password_hash FROM admin_password WHERE admin_account_id=$1',
      [changeAccount.id],
    )).rows[0]!.password_hash;
    await test.database.exec(`
      CREATE OR REPLACE FUNCTION public._test_fail_mfa_change_audit() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.action = 'api_integration.admin_auth.password_change' THEN RAISE EXCEPTION 'AUDIT_FAIL'; END IF;
        RETURN NEW;
      END;
      $$;
      CREATE TRIGGER _test_fail_mfa_change_audit_trg BEFORE INSERT ON public.audit_log
        FOR EACH ROW EXECUTE FUNCTION public._test_fail_mfa_change_audit();
    `);
    try {
      const failedChange = makeContext({
        body: { newPassword: FINAL_PASSWORD },
        cookie,
      });
      await expect(changeDeveloperPassword(failedChange.ctx)).rejects.toThrow(/AUDIT_FAIL/);
      expect(setCookiesOf(failedChange.reply.headers)).toHaveLength(0);
    } finally {
      await test.database.exec(`
        DROP TRIGGER IF EXISTS _test_fail_mfa_change_audit_trg ON public.audit_log;
        DROP FUNCTION IF EXISTS public._test_fail_mfa_change_audit();
      `);
    }
    const password = await test.database.query<{ password_hash: string; must_change_password: boolean }>(
      'SELECT password_hash, must_change_password FROM admin_password WHERE admin_account_id=$1',
      [changeAccount.id],
    );
    expect(password.rows[0]?.password_hash).toBe(oldHash);
    expect(password.rows[0]?.must_change_password).toBe(true);
    expect(
      (await test.database.query<{ credential_version: number }>(
        'SELECT credential_version FROM admin_mfa_state WHERE admin_account_id=$1',
        [changeAccount.id],
      )).rows[0]?.credential_version,
    ).toBe(1);
    expect(
      (await test.database.query<{ revoked_at: Date | string | null }>(
        'SELECT revoked_at FROM admin_mfa_challenge WHERE admin_account_id=$1',
        [changeAccount.id],
      )).rows[0]?.revoked_at,
    ).toBeNull();
    expect(
      (await test.database.query('SELECT 1 FROM admin_session WHERE account_id=$1', [changeAccount.id])).rows,
    ).toHaveLength(0);
  });

  it('生产环境运维短信发送与短信登录两个入口一律停用，不写码、不调用短信、不建会话', async () => {
    const phone = nextPhone();
    const adminId = await insertAdmin(phone);
    const prodConfig = testConfig({
      nodeEnv: 'production',
      publicBaseUrl: ORIGIN,
      developerPasswordLoginEnabled: true,
      developerMfaKeyRing: RING,
      developerMfaKeyFile: 'synthetic-key-file',
      developerMfaKeyStatus: 'ready',
    });
    let senderCalls = 0;
    const smsSender = {
      async sendLoginCode() {
        senderCalls += 1;
      },
    };
    const sendReply = createReply();
    const sendRequest = {
      body: { phone },
      headers: { origin: ORIGIN },
      ip: '127.0.0.1',
      requestId: randomUUID(),
      id: randomUUID(),
      auditSource: 'api',
      log: { error() {}, warn() {}, info() {} },
    } as unknown as FastifyRequest;
    await expect(
      sendAdminCode({
        database: test.database,
        config: prodConfig,
        request: sendRequest,
        reply: sendReply.reply,
        smsSender,
      }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(senderCalls).toBe(0);
    expect(
      (await test.database.query('SELECT 1 FROM admin_login_code WHERE phone=$1', [phone])).rows,
    ).toHaveLength(0);

    const loginReply = createReply();
    const loginRequest = {
      body: { phone, code: '000000' },
      headers: { origin: ORIGIN },
      ip: '127.0.0.1',
      requestId: randomUUID(),
      id: randomUUID(),
      auditSource: 'api',
      log: { error() {}, warn() {}, info() {} },
    } as unknown as FastifyRequest;
    await expect(
      loginAdmin({
        database: test.database,
        config: prodConfig,
        request: loginRequest,
        reply: loginReply.reply,
      }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(
      (await test.database.query('SELECT 1 FROM admin_session WHERE account_id=$1', [adminId])).rows,
    ).toHaveLength(0);
    expect(setCookiesOf(loginReply.headers)).toHaveLength(0);
  });
});
