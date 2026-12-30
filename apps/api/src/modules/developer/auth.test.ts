import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../../app.js';
import { testConfig } from '../../platform/config.js';
import type { Database } from '../../platform/db/client.js';
import { createTestDatabase } from '../../testing/pglite.js';
import type { FastifyInstance } from 'fastify';
import { hashLoginCode } from '../platform/usecases/send-code.js';
import { randomUUID } from 'node:crypto';

const origin = 'https://admin.example';
// 非生产环境保留原短信登录回归；生产环境的两入口停用在本文件末尾单独断言。
const config = testConfig({ nodeEnv: 'test', publicBaseUrl: origin });
const phones = Array.from({ length: 8 }, (_, i) => `1390000000${i}`);
const path = '/api/v1/developer/auth';

describe('开发者专属登录凭证', () => {
  let app: FastifyInstance;
  let db: Database;
  const delivered = new Map<string, string>();
  let releaseSms!: () => void;
  const delayedSms = new Promise<void>((resolve) => {
    releaseSms = resolve;
  });
  const post = (route: string, payload: Record<string, string> = {}, cookie = '') =>
    app.inject({ method: 'POST', url: `${path}/${route}`, headers: { origin, cookie }, payload });
  const send = (phone: string) => post('code', { phone });
  const login = (phone: string, code: string) => post('login', { phone, code });
  const waitActive = (phone: string) =>
    expect
      .poll(
        async () =>
          (await db.query('SELECT id FROM admin_login_code WHERE phone=$1 AND consumed_at IS NULL', [phone]))
            .rows.length,
      )
      .toBe(1);

  beforeAll(async () => {
    db = (await createTestDatabase()).database;
    for (const phone of phones.slice(0, 7)) {
      await db.query("INSERT INTO admin_account (id, name, phone, status) VALUES ($1,'测试',$2,'active')", [
        randomUUID(),
        phone,
      ]);
    }
    app = buildApp({
      database: db,
      config,
      logger: false,
      smsSender: {
        async sendLoginCode({ phone, code }) {
          delivered.set(phone, code);
          if (phone === phones[5]) throw Error(`不得向外转发：${phone} ${code}`);
          if (phone === phones[6]) await delayedSms;
        },
      },
    });
    await app.ready();
  });
  afterAll(async () => {
    await app?.close();
    await db?.close();
  });

  it('短信失败、未知、正常号的发码响应和频控一致，失败码不可登录', async () => {
    for (const phone of [phones[0]!, phones[5]!, phones[7]!]) {
      const response = await send(phone);
      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({ sent: true });
      expect((await send(phone)).statusCode).toBe(429);
    }
    expect(delivered.has(phones[7]!)).toBe(false);
    expect((await login(phones[5]!, delivered.get(phones[5]!)!)).statusCode).toBe(401);
  });

  it('登录只认独立 OTP 表，员工验证码和开发固定码不直通', async () => {
    const phone = phones[1]!;
    await db.query(
      "INSERT INTO login_code (id, phone, purpose, code_hash, expires_at) VALUES ($1,$2,'login',$3,now()+interval '1 hour')",
      [randomUUID(), phone, hashLoginCode(phone, '543210', config.loginCodePepper)],
    );
    expect((await login(phone, '543210')).statusCode).toBe(401);
    const devApp = buildApp({ database: db, config: testConfig({ publicBaseUrl: origin }) });
    try {
      const res = await devApp.inject({
        method: 'POST',
        url: path + '/login',
        headers: { origin },
        payload: { phone, code: config.loginDevCode },
      });
      expect(res.statusCode).toBe(401);
    } finally {
      await devApp.close();
    }
  });

  it('并发消费至多签一份控制台 cookie，不能作员工凭证，登出撤销旧 cookie', async () => {
    const phone = phones[2]!;
    await send(phone);
    await waitActive(phone);
    const code = delivered.get(phone)!;
    const replies = await Promise.all([login(phone, code), login(phone, code)]);
    expect(replies.map((r) => r.statusCode).sort()).toEqual([200, 401]);
    const logged = replies.find((r) => r.statusCode === 200)!;
    expect(logged.json()).toEqual({ id: expect.any(String), name: '测试', scopes: ['api_integration.read'] });
    const raw = String(logged.headers['set-cookie']);
    expect(raw).toMatch(/^qingdan_admin_session=[0-9a-f]{64};/);
    for (const attr of ['HttpOnly', 'SameSite=']) expect(raw).toContain(attr);
    const cookie = raw.split(';')[0]!;
    expect((await app.inject({ url: path + '/me', headers: { cookie } })).statusCode).toBe(200);
    expect((await app.inject({ url: '/api/v1/auth/me', headers: { cookie } })).statusCode).toBe(401);
    expect((await post('logout', {}, cookie)).headers['set-cookie']).toContain('Max-Age=0');
    expect((await app.inject({ url: path + '/me', headers: { cookie } })).statusCode).toBe(401);
  });

  it('连续五次错误、验证码到期都不能换取会话', async () => {
    const phone = phones[3]!;
    await send(phone);
    await waitActive(phone);
    const code = delivered.get(phone)!;
    for (let i = 0; i < 5; i++)
      expect((await login(phone, code === '111111' ? '222222' : '111111')).statusCode).toBe(401);
    expect((await login(phone, code)).statusCode).toBe(401);
    const expired = phones[4]!;
    await send(expired);
    await waitActive(expired);
    await db.query('UPDATE admin_login_code SET expires_at=now() WHERE phone=$1', [expired]);
    expect((await login(expired, delivered.get(expired)!)).statusCode).toBe(401);
  });

  it('不等网关回包才响应；发码期间停用再启用，延迟到达的码不能登录', async () => {
    const phone = phones[6]!;
    const replies = await Promise.all([send(phone), send(phone)]);
    expect(replies.map((r) => r.statusCode).sort()).toEqual([200, 429]);
    await expect.poll(() => delivered.has(phone)).toBe(true);
    for (const status of ['disabled', 'active']) {
      await db.query('UPDATE admin_account SET status=$1, version=version+1 WHERE phone=$2', [status, phone]);
    }
    releaseSms();
    expect((await login(phone, delivered.get(phone)!)).statusCode).toBe(401);
  });

  it('应用数据库角色可签发；过期会话和混合凭据不认可，审计不含秘密', async () => {
    const phone = '13900000018';
    await db.query('INSERT INTO admin_account(id,name,phone) VALUES ($1,$2,$3)', [
      randomUUID(),
      '应用',
      phone,
    ]);
    await db.exec('SET ROLE qingdan_app');
    let cookie: string;
    try {
      expect((await send(phone)).statusCode).toBe(200);
      await waitActive(phone);
      const res = await login(phone, delivered.get(phone)!);
      expect(res.statusCode).toBe(200);
      cookie = String(res.headers['set-cookie']).split(';')[0]!;
      expect(
        (await app.inject({ url: path + '/me', headers: { cookie, authorization: 'Bearer business' } }))
          .statusCode,
      ).toBe(401);
    } finally {
      await db.exec('RESET ROLE');
    }
    await db.query(
      'UPDATE admin_session SET expires_at=now() WHERE account_id=(SELECT id FROM admin_account WHERE phone=$1)',
      [phone],
    );
    expect((await app.inject({ url: path + '/me', headers: { cookie } })).statusCode).toBe(401);
    const { rows } = await db.query(
      "SELECT actor_id,object_id,credential_id,changes FROM audit_log WHERE action='api_integration.admin_auth.login' AND actor_type='platform'",
    );
    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows) {
      expect(row.actor_id).toMatch(/^platform:(anonymous|[a-f0-9-]{36})$/);
      expect(row.changes).toBeNull();
    }
    expect(JSON.stringify(rows)).not.toContain(phone);
    expect(JSON.stringify(rows)).not.toContain(cookie.split('=')[1]);
  });

  it('生产环境运维短信发送与登录两入口一律停用（403、无 Cookie、不落码）', async () => {
    const prodApp = buildApp({
      database: db,
      config: testConfig({ nodeEnv: 'production', publicBaseUrl: origin }),
      logger: false,
    });
    await prodApp.ready();
    const prodPhone = '13900000019';
    const sessionsBefore = (
      await db.query<{ n: number }>('SELECT count(*)::int AS n FROM admin_session')
    ).rows[0]!.n;
    try {
      const send = await prodApp.inject({
        method: 'POST',
        url: path + '/code',
        headers: { origin },
        payload: { phone: prodPhone },
      });
      expect(send.statusCode).toBe(403);
      expect(send.json()).toMatchObject({ code: 'FORBIDDEN' });
      expect(
        (await db.query('SELECT 1 FROM admin_login_code WHERE phone=$1', [prodPhone])).rows,
      ).toHaveLength(0);
      const smsLogin = await prodApp.inject({
        method: 'POST',
        url: path + '/login',
        headers: { origin },
        payload: { phone: prodPhone, code: '000000' },
      });
      expect(smsLogin.statusCode).toBe(403);
      expect(smsLogin.json()).toMatchObject({ code: 'FORBIDDEN' });
      expect(smsLogin.headers['set-cookie']).toBeUndefined();
      expect(
        (await db.query<{ n: number }>('SELECT count(*)::int AS n FROM admin_session')).rows[0]!.n,
      ).toBe(sessionsBefore);
    } finally {
      await prodApp.close();
    }
  });
});
