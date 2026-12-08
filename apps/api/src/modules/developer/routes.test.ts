import type { FastifyInstance } from 'fastify';
import { randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../../app.js';
import { createSession, hashSessionToken } from '../../platform/auth/session-store.js';
import { testConfig } from '../../platform/config.js';
import { DEMO_IDS, seed } from '../../platform/db/seed.js';
import { createTestDatabase, type TestDatabase } from '../../testing/pglite.js';
import { bootstrapAdmin } from './accounts-ops.js';

describe('开发者 HTTP 入口 #597', () => {
  const origin = 'https://qingdan.example';
  const url = '/api/v1/admin-accounts';
  let test: TestDatabase;
  let app: FastifyInstance;
  let employeeCookie: string;
  let adminId: string;
  let adminCookie: string;
  const bearer = randomBytes(32).toString('hex');
  async function sessionCookie(id: string): Promise<string> {
    const token = randomBytes(32).toString('hex');
    await test.database.query(`INSERT INTO admin_session (id,account_id,token_hash,expires_at)
      VALUES ($1,$2,$3,now()+interval '1 day')`, [randomUUID(), id, hashSessionToken(token)]);
    return 'qingdan_admin_session=' + token;
  }

  beforeAll(async () => {
    test = await createTestDatabase();
    await seed(test.database);
    const employee = await createSession(test.database, { tenantId: DEMO_IDS.tenantId,
      employeeId: DEMO_IDS.ownerEmployeeId, ttlDays: 1 });
    employeeCookie = 'qingdan_session=' + employee.token;
    await test.database.query(`INSERT INTO api_token(id,tenant_id,employee_id,name,scope,token_hash,status,created_by)
      VALUES ($1,$2,$3,'test',$4::jsonb,$5,'active',$3)`, [randomUUID(), DEMO_IDS.tenantId, DEMO_IDS.ownerEmployeeId,
      JSON.stringify([{domain:'api_integration',actions:['read','create','update']}]), hashSessionToken(bearer)]);
    adminId = await bootstrapAdmin(test.database, '首次开通', '13900000971');
    adminCookie = await sessionCookie(adminId);
    app = buildApp({ database: test.database, config: testConfig({ publicBaseUrl: origin }) });
    await app.ready();
  });
  afterAll(async () => { await app?.close(); await test?.database.close(); });

  it('普通凭据能访问业务 me，但不能查看控制台目录或控制台 me', async () => {
    const headers = { cookie: employeeCookie };
    expect((await app.inject({url: '/api/v1/auth/me', headers})).statusCode).toBe(200);
    for (const credential of [headers, {authorization: 'Bearer ' + bearer}]) {
      // 用既有 Token 列表验证凭证真实有效且具有 api_integration.read。
      expect((await app.inject({url: '/api/v1/api-tokens', headers: credential})).statusCode).toBe(200);
      for (const path of [url, '/api/v1/developer/auth/me']) {
        expect((await app.inject({url: path, headers: credential})).statusCode).toBe(401);
      }
    }
  });
  it('控制台 cookie 不能访问业务公司；跨源写与混用 bearer 均拒绝', async () => {
    expect((await app.inject({url: '/api/v1/companies', headers: {cookie: adminCookie}})).statusCode).toBe(401);
    expect((await app.inject({url, headers: {cookie: adminCookie, authorization: 'Bearer '+bearer}})).statusCode).toBe(401);
    expect((await app.inject({url, method: 'POST', headers: {cookie: adminCookie},
      payload: {name:'错',phone:'13900000979'}})).statusCode).toBe(403);
  });
  it('名册 DTO、授权、游标、强版本、审计，以及停用再启用不复活旧会话', async () => {
    const headers = { origin, cookie: adminCookie };
    const create = (payload: Record<string,string>, cookie = adminCookie) =>
      app.inject({url, method: 'POST', headers: {origin,cookie}, payload});
    const payload = {name:'只读',phone:'13900000972'};
    const made = await create(payload);
    expect(made.statusCode, made.body).toBe(201);
    expect(made.headers.etag).toBe('"1"');
    expect(made.json()).toMatchObject({name:'只读',status:'active',phone:'139****0972',version:1});
    expect(made.body).not.toContain(payload.phone);
    const id = made.json().id as string;
    const reader = await sessionCookie(id);
    expect((await create(payload)).statusCode).toBe(409);
    const denied = await create({name:'再建',phone:'13900000973'}, reader);
    expect(denied.statusCode).toBe(403);
    expect((await create({...payload, can_create:'true'})).statusCode).toBe(422);
    const read = await app.inject({url: url+'?limit=1', headers: {cookie:reader}});
    expect(read.statusCode).toBe(200);
    expect(read.json().items).toHaveLength(1);
    const next = await app.inject({url, query:{limit:'1',cursor:read.json().nextCursor}, headers});
    expect(next.json().items).toHaveLength(1);
    expect(new Set([read.json().items[0].id,next.json().items[0].id])).toEqual(new Set([adminId,id]));
    const patch = (status: string, etag?: string, cookie = adminCookie, target = id) =>
      app.inject({url: url+'/'+target, method:'PATCH', headers:{origin,cookie,...(etag ? {'if-match':etag} : {})}, payload:{status}});
    expect((await patch('disabled','"1"',reader)).statusCode).toBe(403);
    expect((await patch('disabled','"1"',adminCookie,adminId)).statusCode).toBe(409);
    expect((await patch('disabled')).statusCode).toBe(428);
    expect((await patch('disabled','W/"1"')).statusCode).toBe(409);
    expect((await patch('disabled','"1"')).headers.etag).toBe('"2"');
    expect((await patch('active','"1"')).statusCode).toBe(409);
    expect((await patch('active','"2"')).statusCode).toBe(200);
    expect((await app.inject({url,headers:{cookie:reader}})).statusCode).toBe(401);
    const {rows} = await test.database.query(`SELECT actor_type,tenant_id,actor_id,credential_id FROM audit_log WHERE
      action='api_integration.admin_account.create' AND result='fail' AND error_code='FORBIDDEN'
      AND request_id=$1`, [denied.headers['x-request-id']]);
    expect(rows).toEqual([{actor_type:'platform',tenant_id:null,actor_id:'platform:'+id,credential_id:expect.any(String)}]);
  });
  it('匿名跨源登录被拒，不下发控制台会话', async () => {
    const res = await app.inject({method: 'POST', url: '/api/v1/developer/auth/login',
      headers: {origin: 'https://other.example'}, payload: { phone: '13812345678', code: '000000' }});
    expect(res.statusCode).toBe(403);
    expect(res.headers['set-cookie']).toBeUndefined();
  });
});
