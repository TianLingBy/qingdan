import { randomBytes, randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../../app.js';
import { hashPassword } from '../../platform/auth/password.js';
import { hashSessionToken } from '../../platform/auth/session-store.js';
import { testConfig } from '../../platform/config.js';
import { createTestDatabase, type TestDatabase } from '../../testing/pglite.js';
import { resetDeveloperPassword } from './developer-password-ops.js';
import { generateTotpSecret } from './mfa-factors.js';
import {
  ADMIN_SESSION_COOKIE_NAME,
  MFA_BROWSER_COOKIE_NAME,
  MFA_CHALLENGE_COOKIE_NAME,
  createMfaTestKeyRing,
  jarCookieHeader,
  totpCode,
  updateCookieJar,
} from './mfa-test-helpers.js';

const ORIGIN = 'https://admin.example';
const TEMP_PASSWORD = '合成来源限流初始密码9';
const FINAL_PASSWORD = '合成来源限流正式密码10';
const RING = createMfaTestKeyRing();
const SOURCE_LIMIT = 30;
const FAKE_CHALLENGE_COOKIE =
  `${MFA_CHALLENGE_COOKIE_NAME}=${'a'.repeat(64)}; ${MFA_BROWSER_COOKIE_NAME}=${'b'.repeat(64)}`;

let test: TestDatabase;
let app: FastifyInstance;
let trustedProxyApp: FastifyInstance;
let phoneSeq = 0;

function nextPhone(): string {
  phoneSeq += 1;
  return '137' + String(30000000 + phoneSeq).padStart(8, '0');
}

function prodConfig(overrides: Partial<ReturnType<typeof testConfig>> = {}) {
  return testConfig({
    nodeEnv: 'production',
    publicBaseUrl: ORIGIN,
    developerBaseUrl: ORIGIN,
    developerPasswordLoginEnabled: true,
    employeePasswordLoginEnabled: false,
    developerMfaKeyRing: RING,
    developerMfaKeyFile: 'synthetic-source-limit-key',
    developerMfaKeyStatus: 'ready',
    ...overrides,
  });
}

type InjectOptions = Parameters<FastifyInstance['inject']>[0];

function authPost(
  ip: string,
  path: string,
  payload: unknown,
  options: { cookie?: string; headers?: Record<string, string>; target?: FastifyInstance } = {},
) {
  const target = options.target ?? app;
  return target.inject({
    method: 'POST',
    url: `/api/v1/developer/auth${path}`,
    remoteAddress: ip,
    headers: {
      origin: ORIGIN,
      ...(options.cookie ? { cookie: options.cookie } : {}),
      ...(options.headers ?? {}),
    },
    ...(payload === undefined ? {} : { payload: payload as Record<string, unknown> }),
  } as InjectOptions);
}

async function postWithJar(
  jar: Map<string, string>,
  ip: string,
  path: string,
  payload: unknown,
  options: { headers?: Record<string, string>; target?: FastifyInstance } = {},
) {
  const response = await authPost(ip, path, payload, {
    cookie: jar.size > 0 ? jarCookieHeader(jar) : undefined,
    ...options,
  });
  updateCookieJar(jar, response);
  return response;
}

async function insertAdmin(options: { canCreate?: boolean } = {}): Promise<{ id: string; phone: string }> {
  const id = randomUUID();
  const phone = nextPhone();
  await test.database.query(
    `INSERT INTO admin_account (id, name, phone, status, can_create)
     VALUES ($1, '合成来源限流运维', $2, 'active', $3)`,
    [id, phone, options.canCreate ?? false],
  );
  return { id, phone };
}

async function seedUnboundAdmin(password = TEMP_PASSWORD) {
  const account = await insertAdmin();
  await resetDeveloperPassword(test.database, {
    adminAccountId: account.id,
    password,
    ttlMinutes: 30,
  });
  return { ...account, password };
}

async function seedBoundAdmin(options: { canCreate?: boolean } = {}) {
  const account = await insertAdmin(options);
  const secret = generateTotpSecret();
  const ciphertext = RING.encryptSecret(secret, { accountId: account.id, version: 1 });
  await test.database.query(
    `INSERT INTO admin_mfa_state
       (admin_account_id, credential_version, totp_secret_ciphertext, totp_key_version,
        totp_binding_version, totp_enabled_at)
     VALUES ($1, 1, $2, 1, 1, now())`,
    [account.id, ciphertext],
  );
  const passwordHash = await hashPassword(FINAL_PASSWORD);
  await test.database.query(
    `INSERT INTO admin_password (admin_account_id, password_hash, must_change_password)
     VALUES ($1, $2, false)`,
    [account.id, passwordHash],
  );
  return { ...account, secret, password: FINAL_PASSWORD };
}

async function seedVerifiedSession(account: { id: string }): Promise<string> {
  const token = randomBytes(32).toString('hex');
  const sessionId = randomUUID();
  await test.database.query(
    `INSERT INTO admin_session
       (id, account_id, token_hash, expires_at, mfa_verified_at, mfa_credential_version, last_activity_at)
     VALUES ($1, $2, $3, now() + interval '8 hours', now(), 1, now())`,
    [sessionId, account.id, hashSessionToken(token)],
  );
  return `${ADMIN_SESSION_COOKIE_NAME}=${token}`;
}

interface SourceRow {
  source_hash: string;
  window_started_at: Date | string;
  expires_at: Date | string;
  failure_count: number;
  last_failed_at: Date | string;
}

async function sourceRows(): Promise<SourceRow[]> {
  return (
    await test.database.query<SourceRow>(
      `SELECT source_hash, window_started_at, expires_at, failure_count, last_failed_at
         FROM public.admin_mfa_source_throttle
        ORDER BY source_hash`,
    )
  ).rows;
}

async function sourceRowByHash(sourceHash: string): Promise<SourceRow | undefined> {
  return (
    await test.database.query<SourceRow>(
      `SELECT source_hash, window_started_at, expires_at, failure_count, last_failed_at
         FROM public.admin_mfa_source_throttle WHERE source_hash=$1`,
      [sourceHash],
    )
  ).rows[0];
}

async function newSourceRow(before: readonly SourceRow[]): Promise<SourceRow> {
  const beforeHashes = new Set(before.map((row) => row.source_hash));
  const rows = (await sourceRows()).filter((row) => !beforeHashes.has(row.source_hash));
  expect(rows).toHaveLength(1);
  return rows[0]!;
}

async function auditRowsForRequestIds(requestIds: readonly string[]) {
  return (
    await test.database.query<{
      action: string;
      result: string;
      error_code: string | null;
      changes: string | null;
      actor_id: string;
      ip: string | null;
    }>(
      `SELECT action, result, error_code, changes::text AS changes, actor_id, ip
         FROM audit_log WHERE request_id = ANY($1::text[]) ORDER BY occurred_at, id`,
      [requestIds],
    )
  ).rows;
}

async function failureAttemptIds(
  ip: string,
  count: number,
  options: { headers?: Record<string, string>; path?: string; payload?: (index: number) => unknown } = {},
) {
  const requestIds: string[] = [];
  for (let index = 0; index < count; index += 1) {
    const requestId = 'req-source-' + randomUUID();
    requestIds.push(requestId);
    const payload =
      options.payload?.(index) ??
      ({ phone: nextPhone(), password: 'wrong-password-source' } as unknown);
    const response = await authPost(ip, options.path ?? '/password/login', payload, {
      headers: { 'x-request-id': requestId, ...(options.headers ?? {}) },
    });
    expect(response.statusCode, `${index}:${response.body}`).toBe(401);
  }
  return requestIds;
}

beforeAll(async () => {
  test = await createTestDatabase();
  app = buildApp({
    database: test.database,
    config: prodConfig(),
    logger: false,
    smsSender: { async sendLoginCode() {} },
  });
  trustedProxyApp = buildApp({
    database: test.database,
    config: prodConfig({ trustProxy: true }),
    logger: false,
    smsSender: { async sendLoginCode() {} },
  });
  await Promise.all([app.ready(), trustedProxyApp.ready()]);
});

afterAll(async () => {
  await Promise.all([app?.close(), trustedProxyApp?.close()]);
  await test?.database.close();
});

describe('#659 4C 运维认证可信来源失败节流与连续失败提醒', () => {
  it('按 Fastify request.ip 统一做带密钥摘要桶：不自行解析转发头、不存原始 IP、事件与审计脱敏', async () => {
    const before = await sourceRows();
    const firstIp = '198.51.100.10';
    const firstRequestId = 'req-source-' + randomUUID();
    const first = await authPost(
      firstIp,
      '/password/login',
      { phone: nextPhone(), password: 'wrong-password-source-1' },
      { headers: { 'x-request-id': firstRequestId, 'x-forwarded-for': '203.0.113.10' } },
    );
    expect(first.statusCode).toBe(401);
    const row = await newSourceRow(before);
    expect(row.source_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(row.source_hash).not.toContain(firstIp);
    expect(JSON.stringify(row)).not.toContain(firstIp);
    expect(JSON.stringify(row)).not.toContain('203.0.113.10');
    expect(row.failure_count).toBe(1);

    // trustProxy=false：不同 X-Forwarded-For 仍按真实连接地址落入同一桶。
    const second = await authPost(
      firstIp,
      '/password/login',
      { phone: nextPhone(), password: 'wrong-password-source-2' },
      { headers: { 'x-forwarded-for': '203.0.113.99' } },
    );
    expect(second.statusCode).toBe(401);
    expect((await sourceRowByHash(row.source_hash))?.failure_count).toBe(2);
    expect((await sourceRows()).length).toBe(before.length + 1);

    // trustProxy=true：由 Fastify 依可信代理处理 request.ip，本模块不读转发头。
    const beforeTrusted = await sourceRows();
    const viaProxyA = await authPost(
      '198.51.100.11',
      '/password/login',
      { phone: nextPhone(), password: 'wrong-password-source-3' },
      { target: trustedProxyApp, headers: { 'x-forwarded-for': '203.0.113.11' } },
    );
    expect(viaProxyA.statusCode).toBe(401);
    const trustedRow = await newSourceRow(beforeTrusted);
    expect(trustedRow.failure_count).toBe(1);
    const viaProxyB = await authPost(
      '198.51.100.12',
      '/password/login',
      { phone: nextPhone(), password: 'wrong-password-source-4' },
      { target: trustedProxyApp, headers: { 'x-forwarded-for': '203.0.113.11' } },
    );
    expect(viaProxyB.statusCode).toBe(401);
    expect((await sourceRowByHash(trustedRow.source_hash))?.failure_count).toBe(2);
    expect((await sourceRows()).length).toBe(beforeTrusted.length + 1);

    const audit = await auditRowsForRequestIds([firstRequestId]);
    expect(audit).toHaveLength(1);
    expect(audit[0]?.result).toBe('fail');
    expect(audit[0]?.ip).toBeNull();
    const serializedAudit = JSON.stringify(audit);
    expect(serializedAudit).not.toContain(firstIp);
    expect(serializedAudit).not.toContain('203.0.113.10');
    expect(serializedAudit).not.toContain('wrong-password-source-1');
    expect(first.body).not.toContain(firstIp);
    expect(serializedAudit).not.toContain('x-forwarded-for');
  });

  it('已知账号密码 5 次失败只记录一次本人 login_failure_burst；未知账号无事件且不泄露存在性', async () => {
    const known = await seedUnboundAdmin();
    const knownIp = '198.51.100.20';
    for (let index = 0; index < 5; index += 1) {
      const res = await authPost(knownIp, '/password/login', {
        phone: known.phone,
        password: 'wrong-known-password',
      });
      expect(res.statusCode).toBe(401);
      expect(res.body).not.toContain(known.phone);
      expect(res.body).not.toContain('wrong-known-password');
      expect(res.body).not.toContain(knownIp);
    }
    const events = await test.database.query<{ category: string }>(
      `SELECT category FROM admin_mfa_security_event WHERE admin_account_id=$1`,
      [known.id],
    );
    expect(events.rows.filter((row) => row.category === 'login_failure_burst')).toHaveLength(1);
    const attempts = await test.database.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM admin_password_login_attempt
        WHERE phone=$1 AND succeeded=false`,
      [known.phone],
    );
    expect(attempts.rows[0]?.n).toBe(5);
    const knownBlockedId = 'req-source-' + randomUUID();
    const knownBlocked = await authPost(
      knownIp,
      '/password/login',
      { phone: known.phone, password: known.password },
      { headers: { 'x-request-id': knownBlockedId } },
    );
    expect(knownBlocked.statusCode).toBe(429);
    expect(knownBlocked.json()).toMatchObject({ code: 'RATE_LIMITED' });
    const knownBlockedAudit = await auditRowsForRequestIds([knownBlockedId]);
    expect(knownBlockedAudit).toHaveLength(1);
    expect(knownBlockedAudit[0]?.ip).toBeNull();
    expect(JSON.stringify(knownBlockedAudit)).not.toContain(knownIp);

    // 未知账号：5 次同样 401，不生成任何本人事件，6 次同样 429；响应与脱敏审计不泄露手机号/密码/IP。
    const unknownPhone = nextPhone();
    const unknownIp = '198.51.100.21';
    const unknownRequestIds: string[] = [];
    for (let index = 0; index < 5; index += 1) {
      const requestId = 'req-source-' + randomUUID();
      unknownRequestIds.push(requestId);
      const res = await authPost(
        unknownIp,
        '/password/login',
        { phone: unknownPhone, password: 'wrong-unknown-password' },
        { headers: { 'x-request-id': requestId } },
      );
      expect(res.statusCode).toBe(401);
      expect(res.body).not.toContain(unknownPhone);
      expect(res.body).not.toContain('wrong-unknown-password');
      expect(res.body).not.toContain(unknownIp);
    }
    const unknownBlocked = await authPost(unknownIp, '/password/login', {
      phone: unknownPhone,
      password: 'wrong-unknown-password',
    });
    expect(unknownBlocked.statusCode).toBe(429);
    const unknownBody = unknownBlocked.json() as {
      code: string;
      message: string;
      details?: { retryAfterSeconds?: number };
    };
    const knownBody = knownBlocked.json() as {
      code: string;
      message: string;
      details?: { retryAfterSeconds?: number };
    };
    expect({ code: unknownBody.code, message: unknownBody.message, details: unknownBody.details }).toEqual({
      code: knownBody.code,
      message: knownBody.message,
      details: knownBody.details,
    });
    const allEvents = await test.database.query<{ n: number }>(
      'SELECT count(*)::int AS n FROM admin_mfa_security_event',
    );
    expect(allEvents.rows[0]?.n).toBe(1);
    const audit = await auditRowsForRequestIds([...unknownRequestIds]);
    expect(audit).toHaveLength(5);
    expect(audit.every((row) => row.actor_id === 'platform:anonymous')).toBe(true);
    const serialized = JSON.stringify(audit);
    expect(serialized).not.toContain(unknownPhone);
    expect(serialized).not.toContain('wrong-unknown-password');
    expect(serialized).not.toContain(unknownIp);
    expect(serialized).not.toContain('x-forwarded-for');
  });

  it('来源节流统一覆盖密码/首改、动态码验证、恢复、换批与敏感写再验证；重开挑战不清零，过期可恢复', async () => {
    const sourceIp = '198.51.100.30';
    const before = await sourceRows();

    // 1) 密码登录失败。
    const firstLoginFail = await authPost(sourceIp, '/password/login', {
      phone: nextPhone(),
      password: 'wrong-source-password',
    });
    expect(firstLoginFail.statusCode).toBe(401);
    const row = await newSourceRow(before);
    const sourceHash = row.source_hash;
    let expectedCount = 1;
    const expectCount = async () => {
      expect((await sourceRowByHash(sourceHash))?.failure_count, `expected ${expectedCount}`).toBe(
        expectedCount,
      );
    };

    // 2) 首改缺失挑战失败。
    const changeFail = await authPost(sourceIp, '/password/change', {
      newPassword: FINAL_PASSWORD,
    });
    expect(changeFail.statusCode).toBe(401);
    expectedCount += 1;
    await expectCount();

    // 3) 动态码验证失败；已绑定账号可正常拿到挑战（成功不计失败）。
    const bound = await seedBoundAdmin({ canCreate: true });
    const jar = new Map<string, string>();
    const login = await postWithJar(jar, sourceIp, '/password/login', {
      phone: bound.phone,
      password: bound.password,
    });
    expect(login.statusCode, login.body).toBe(200);
    expect(login.json()).toEqual({ status: 'totp_required' });
    const currentCode = totpCode(bound.secret);
    const wrongCode = currentCode === '000000' ? '111111' : '000000';
    const verifyFail = await postWithJar(jar, sourceIp, '/mfa/verify', { code: wrongCode });
    expect(verifyFail.statusCode).toBe(401);
    expectedCount += 1;
    await expectCount();
    const stateAfterVerify = await test.database.query<{ failed_attempts: number }>(
      'SELECT failed_attempts FROM admin_mfa_state WHERE admin_account_id=$1',
      [bound.id],
    );
    expect(stateAfterVerify.rows[0]?.failed_attempts).toBe(1);

    // 重新登录重开挑战：账号失败计数与来源失败计数都不清零。
    const loginAgain = await postWithJar(jar, sourceIp, '/password/login', {
      phone: bound.phone,
      password: bound.password,
    });
    expect(loginAgain.statusCode, loginAgain.body).toBe(200);
    await expectCount();
    const stateAfterReopen = await test.database.query<{ failed_attempts: number }>(
      'SELECT failed_attempts FROM admin_mfa_state WHERE admin_account_id=$1',
      [bound.id],
    );
    expect(stateAfterReopen.rows[0]?.failed_attempts).toBe(1);

    // 4) 恢复码失败。
    const recoverFail = await postWithJar(jar, sourceIp, '/mfa/recover', {
      recoveryCode: 'RECOVERY-0001',
    });
    expect(recoverFail.statusCode).toBe(401);
    expectedCount += 1;
    await expectCount();

    // 5) 恢复码换批失败（错误密码）。
    const sessionCookie = await seedVerifiedSession(bound);
    const regenerateFail = await authPost(
      sourceIp,
      '/mfa/regenerate',
      { password: 'wrong-regenerate-password', code: currentCode },
      { cookie: sessionCookie },
    );
    expect(regenerateFail.statusCode).toBe(401);
    expectedCount += 1;
    await expectCount();

    // 6) 敏感写再验证失败（错误动态码），业务数据不写入。
    const blockedPhone = nextPhone();
    const stepUpFail = await app.inject({
      method: 'POST',
      url: '/api/v1/admin-accounts',
      remoteAddress: sourceIp,
      headers: {
        origin: ORIGIN,
        cookie: sessionCookie,
        'x-developer-totp': wrongCode,
      },
      payload: { name: '来源节流不写', phone: blockedPhone },
    } as InjectOptions);
    expect(stepUpFail.statusCode).toBe(401);
    expect(
      (await test.database.query('SELECT 1 FROM admin_account WHERE phone=$1', [blockedPhone])).rows,
    ).toHaveLength(0);
    expectedCount += 1;
    await expectCount();

    // 补足到精确阈值 30 次失败。
    const remainingIds = await failureAttemptIds(sourceIp, SOURCE_LIMIT - expectedCount);
    expect(remainingIds).toHaveLength(SOURCE_LIMIT - expectedCount);
    expectedCount = SOURCE_LIMIT;
    await expectCount();
    expect((await sourceRows()).filter((item) => item.source_hash === sourceHash)).toHaveLength(1);

    // 达到阈值后，所有覆盖入口统一 429，且不再累加失败计数、不执行验证/写业务。
    const blockedLogin = await authPost(sourceIp, '/password/login', {
      phone: bound.phone,
      password: bound.password,
    });
    expect(blockedLogin.statusCode).toBe(429);
    expect(blockedLogin.json()).toMatchObject({ code: 'RATE_LIMITED' });
    const blockedChange = await authPost(sourceIp, '/password/change', {
      newPassword: FINAL_PASSWORD,
    });
    expect(blockedChange.statusCode).toBe(429);
    const blockedVerify = await postWithJar(new Map(), sourceIp, '/mfa/verify', { code: wrongCode });
    expect(blockedVerify.statusCode).toBe(429);
    const blockedRecover = await authPost(
      sourceIp,
      '/mfa/recover',
      { recoveryCode: 'RECOVERY-0001' },
      { cookie: FAKE_CHALLENGE_COOKIE },
    );
    expect(blockedRecover.statusCode).toBe(429);
    const blockedRegenerate = await authPost(
      sourceIp,
      '/mfa/regenerate',
      { password: bound.password, code: currentCode },
      { cookie: sessionCookie },
    );
    expect(blockedRegenerate.statusCode).toBe(429);
    const blockedStepUpPhone = nextPhone();
    const blockedStepUp = await app.inject({
      method: 'POST',
      url: '/api/v1/admin-accounts',
      remoteAddress: sourceIp,
      headers: {
        origin: ORIGIN,
        cookie: sessionCookie,
        'x-developer-totp': currentCode,
      },
      payload: { name: '来源阻断不写', phone: blockedStepUpPhone },
    } as InjectOptions);
    expect(blockedStepUp.statusCode).toBe(429);
    expect(
      (await test.database.query('SELECT 1 FROM admin_account WHERE phone=$1', [blockedStepUpPhone]))
        .rows,
    ).toHaveLength(0);
    await expectCount();
    const stateAfterBlocked = await test.database.query<{ failed_attempts: number }>(
      'SELECT failed_attempts FROM admin_mfa_state WHERE admin_account_id=$1',
      [bound.id],
    );
    expect(stateAfterBlocked.rows[0]?.failed_attempts).toBe(3);

    // 固定窗口过期后可恢复；成功请求清理过期行，不把失败计数带入下一窗口。
    await test.database.query(
      `UPDATE public.admin_mfa_source_throttle
          SET window_started_at = now() - interval '11 minutes',
              expires_at = now() - interval '1 second'
        WHERE source_hash=$1`,
      [sourceHash],
    );
    const recovered = await authPost(sourceIp, '/password/login', {
      phone: bound.phone,
      password: bound.password,
    });
    expect(recovered.statusCode, recovered.body).toBe(200);
    expect(recovered.json()).toEqual({ status: 'totp_required' });
    expect(await sourceRowByHash(sourceHash)).toBeUndefined();

    // 覆盖率链路产生的审计全部脱敏：含来源 IP/密码/动态码都不进入新增事件与审计。
    const audits = await test.database.query<{ changes: string | null; ip: string | null }>(
      `SELECT changes::text AS changes, ip FROM audit_log WHERE action LIKE 'api_integration.admin_auth.%' OR action='api_integration.admin_account.create'`,
    );
    const serialized = JSON.stringify(audits.rows);
    for (const secret of [sourceIp, 'wrong-source-password', 'wrong-regenerate-password', wrongCode, currentCode]) {
      expect(serialized).not.toContain(secret);
    }
    const events = await test.database.query<{ n: number }>(
      'SELECT count(*)::int AS n FROM admin_mfa_security_event',
    );
    expect(JSON.stringify(events.rows)).not.toContain(sourceIp);
  });

  it('同出口多账号日常容错：8 个账号各 3 次失败不触发来源限流，单账号仍按 5 次/15 分钟锁定', async () => {
    const sourceIp = '198.51.100.40';
    const before = await sourceRows();
    const accounts = [];
    for (let index = 0; index < 8; index += 1) {
      accounts.push(await seedUnboundAdmin());
    }
    for (const account of accounts) {
      for (let attempt = 0; attempt < 3; attempt += 1) {
        const res = await authPost(sourceIp, '/password/login', {
          phone: account.phone,
          password: 'wrong-shared-office',
        });
        expect(res.statusCode).toBe(401);
      }
    }
    const row = await newSourceRow(before);
    expect(row.failure_count).toBe(24);
    const eventsAfter24 = await test.database.query<{ n: number }>(
      'SELECT count(*)::int AS n FROM admin_mfa_security_event',
    );
    const eventBaseline = eventsAfter24.rows[0]?.n ?? 0;

    // 第一个账号再失败 2 次达到个人 5 次/15 分钟：只记一次本人事件，个人随后 429，其他账号不受牵连。
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const res = await authPost(sourceIp, '/password/login', {
        phone: accounts[0]!.phone,
        password: 'wrong-shared-office',
      });
      expect(res.statusCode).toBe(401);
    }
    expect((await sourceRowByHash(row.source_hash))?.failure_count).toBe(26);
    const burst = await test.database.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM admin_mfa_security_event
        WHERE admin_account_id=$1 AND category='login_failure_burst'`,
      [accounts[0]!.id],
    );
    expect(burst.rows[0]?.n).toBe(1);
    const accountLocked = await authPost(sourceIp, '/password/login', {
      phone: accounts[0]!.phone,
      password: accounts[0]!.password,
    });
    expect(accountLocked.statusCode).toBe(429);
    expect((await sourceRowByHash(row.source_hash))?.failure_count).toBe(26);
    const otherUser = await authPost(sourceIp, '/password/login', {
      phone: accounts[1]!.phone,
      password: 'wrong-shared-office',
    });
    expect(otherUser.statusCode).toBe(401);
    expect((await sourceRowByHash(row.source_hash))?.failure_count).toBe(27);
    const eventsAfterAccountBurst = await test.database.query<{ n: number }>(
      'SELECT count(*)::int AS n FROM admin_mfa_security_event',
    );
    expect(eventsAfterAccountBurst.rows[0]?.n).toBe(eventBaseline + 1);

    await failureAttemptIds(sourceIp, SOURCE_LIMIT - 27);
    expect((await sourceRowByHash(row.source_hash))?.failure_count).toBe(SOURCE_LIMIT);
    const sourceBlocked = await authPost(sourceIp, '/password/login', {
      phone: accounts[2]!.phone,
      password: accounts[2]!.password,
    });
    expect(sourceBlocked.statusCode).toBe(429);
    expect(sourceBlocked.json()).toMatchObject({ code: 'RATE_LIMITED' });
  });

  it('并发失败原子累计不越过阈值；失败/阻断请求不在事件、审计与来源表中留下原始 IP', async () => {
    const sourceIp = '198.51.100.50';
    const before = await sourceRows();
    await failureAttemptIds(sourceIp, SOURCE_LIMIT - 4);
    const row = await newSourceRow(before);
    expect(row.failure_count).toBe(SOURCE_LIMIT - 4);

    const concurrent = await Promise.all(
      Array.from({ length: 8 }, (_, index) => {
        const requestId = 'req-source-concurrent-' + randomUUID();
        return authPost(
          sourceIp,
          '/password/login',
          { phone: nextPhone(), password: 'wrong-concurrent-password' },
          { headers: { 'x-request-id': requestId } },
        ).then((response) => ({ statusCode: response.statusCode, requestId, body: response.body }));
      }),
    );
    const unauthenticated = concurrent.filter((item) => item.statusCode === 401);
    const limited = concurrent.filter((item) => item.statusCode === 429);
    expect(unauthenticated).toHaveLength(4);
    expect(limited).toHaveLength(4);
    expect((await sourceRowByHash(row.source_hash))?.failure_count).toBe(SOURCE_LIMIT);
    expect((await sourceRows()).filter((item) => item.source_hash === row.source_hash)).toHaveLength(1);

    const audit = await auditRowsForRequestIds([
      ...unauthenticated.map((item) => item.requestId),
      ...limited.map((item) => item.requestId),
    ]);
    const serialized = JSON.stringify({ rows: audit, body: concurrent.map((item) => item.body) });
    expect(serialized).not.toContain(sourceIp);
    expect(serialized).not.toContain('wrong-concurrent-password');
    expect(serialized).not.toContain('x-request-id');
    const events = await test.database.query<{ category: string }>(
      'SELECT category FROM admin_mfa_security_event',
    );
    expect(JSON.stringify(events.rows)).not.toContain(sourceIp);
  });
});
