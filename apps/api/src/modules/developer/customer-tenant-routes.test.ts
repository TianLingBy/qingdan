import type { FastifyInstance } from 'fastify';
import { randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../../app.js';
import { createSession, hashSessionToken } from '../../platform/auth/session-store.js';
import { testConfig } from '../../platform/config.js';
import { DEMO_IDS, seed } from '../../platform/db/seed.js';
import { createTestDatabase, type TestDatabase } from '../../testing/pglite.js';

/** #600 A2：POST 开户 HTTP 正负例 + 开户后 employee-options 可用。 */

describe('开发者开客户 POST', () => {
  const origin = 'https://qingdan.example';
  let test: TestDatabase;
  let app: FastifyInstance;
  let noWriterApp: FastifyInstance;
  let creatorCookie: string;
  let employeeOnlyCookie: string;

  async function sessionCookie(id: string) {
    const token = randomBytes(32).toString('hex');
    await test.database.query(
      "INSERT INTO admin_session(id,account_id,token_hash,expires_at) VALUES ($1,$2,$3,now()+interval '1 day')",
      [randomUUID(), id, hashSessionToken(token)],
    );
    return 'qingdan_admin_session=' + token;
  }

  beforeAll(async () => {
    test = await createTestDatabase();
    await seed(test.database);
    const creator = randomUUID();
    const employeeOnly = randomUUID();
    await test.database.query(
      `INSERT INTO admin_account(id,name,phone,can_create_tenants,can_create_customer_accounts,can_read_customer_accounts)
       VALUES ($1,'开户员','18900009101',true,true,true), ($2,'员工管理员','18900009102',false,true,true)`,
      [creator, employeeOnly],
    );
    creatorCookie = await sessionCookie(creator);
    employeeOnlyCookie = await sessionCookie(employeeOnly);
    const config = testConfig({ publicBaseUrl: origin });
    app = buildApp({ database: test.database, tenantWriteDatabase: test.database, config });
    noWriterApp = buildApp({ database: test.database, config });
    await app.ready();
    await noWriterApp.ready();
  });
  afterAll(async () => {
    await app?.close();
    await noWriterApp?.close();
    await test?.database.close();
  });

  const body = {
    name: '合成 HTTP 客户',
    ownerName: '合成老板',
    phone: '18900009111',
    companyName: '合成首家公司',
  };
  const post = (target: FastifyInstance, cookie: string, payload: unknown) =>
    target.inject({ method: 'POST', url: '/api/v1/developer/customers', headers: { origin, cookie }, payload });

  it('未配置专用写池 → 5xx/NOT_IMPLEMENTED 拒绝且不落地', async () => {
    const res = await post(noWriterApp, creatorCookie, body);
    expect(res.json()).toMatchObject({ code: 'NOT_IMPLEMENTED' });
    expect((await test.database.query("SELECT 1 FROM tenant WHERE name=$1", [body.name])).rows).toHaveLength(0);
  });

  it('仅员工 create 授予 → 403，不落地', async () => {
    const res = await post(app, employeeOnlyCookie, body);
    expect(res.statusCode).toBe(403);
    expect((await test.database.query("SELECT 1 FROM tenant WHERE name=$1", [body.name])).rows).toHaveLength(0);
  });

  it('有整户 create + 写池 → 201 + ETag + 掩码；随后 employee-options 可选', async () => {
    const res = await post(app, creatorCookie, body);
    expect(res.statusCode, res.body).toBe(201);
    expect(res.headers.etag).toBe('"1"');
    const created = res.json() as { tenantId: string; company: { id: string }; position: { id: string }; owner: { phoneMasked: string } };
    expect(created.company.code).toBe('0001');
    expect(created.owner.phoneMasked).toBe('189****9111');
    expect(res.body).not.toContain(body.phone);

    const options = await app.inject({
      url: `/api/v1/developer/customers/${created.tenantId}/employee-options`,
      headers: { cookie: creatorCookie },
    });
    expect(options.statusCode, options.body).toBe(200);
    const opt = options.json() as { companies: Array<{ id: string; name: string }>; positions: Array<{ id: string }> };
    expect(opt.companies).toEqual([{ id: created.company.id, name: body.companyName }]);
    expect(opt.positions.some((p) => p.id === created.position.id)).toBe(true);
  });
});
