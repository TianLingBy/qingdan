import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../../app.js';
import { testConfig } from '../../platform/config.js';
import { createTestDatabase, type TestDatabase } from '../../testing/pglite.js';

/**
 * 补充回归（夜班复核）：1 位老板 + 6 位同一零权限岗位的普通员工。
 * 单独给其中一人加个人覆盖，不得影响同岗位另五人；岗位权限仍为空。
 */

const PUBLIC_BASE_URL = 'https://qingdan.example';
const TENANT = '01900000-0000-7000-8000-000000002001';
const COMPANY = '01900000-0000-7000-8000-000000002002';
const POSITION = '01900000-0000-7000-8000-000000002003';
const OWNER = '01900000-0000-7000-8000-000000002011';
const EMPLOYEES = [
  '01900000-0000-7000-8000-000000002021',
  '01900000-0000-7000-8000-000000002022',
  '01900000-0000-7000-8000-000000002023',
  '01900000-0000-7000-8000-000000002024',
  '01900000-0000-7000-8000-000000002025',
  '01900000-0000-7000-8000-000000002026',
] as const;
const PHONES = [
  '13900002001',
  '13900002002',
  '13900002003',
  '13900002004',
  '13900002005',
  '13900002006',
  '13900002007',
] as const;

interface MeBody {
  employeeId: string;
  scope: Array<{ domain: string; actions: string[] }>;
}

async function login(app: FastifyInstance, phone: string, requestId: string): Promise<string> {
  const response = await app.inject({
    method: 'POST',
    url: '/api/v1/auth/login',
    headers: { 'x-request-id': requestId },
    payload: { phone, code: '000000' },
  });
  expect(response.statusCode).toBe(200);
  return String(response.headers['set-cookie']).split(';')[0]!;
}

describe('同岗位六人零授权：单独个人授权不影响另五人', () => {
  let test: TestDatabase;
  let app: FastifyInstance;
  let ownerCookie: string;
  const cookies: string[] = [];

  async function meOf(cookie: string, requestId: string): Promise<MeBody> {
    const response = await app.inject({
      method: 'GET',
      url: '/api/v1/auth/me',
      headers: { cookie, 'x-request-id': requestId },
    });
    expect(response.statusCode).toBe(200);
    return response.json() as MeBody;
  }

  function patchPermissions(
    cookie: string,
    employeeId: string,
    overrides: ReadonlyArray<{ domain: string; action: string; granted: boolean }>,
    requestId: string,
  ) {
    return app.inject({
      method: 'PATCH',
      url: `/api/v1/employees/${employeeId}/permissions`,
      headers: { cookie, origin: PUBLIC_BASE_URL, 'x-request-id': requestId },
      payload: { overrides },
    });
  }

  beforeAll(async () => {
    test = await createTestDatabase();
    await test.database.query(
      `INSERT INTO tenant (id, name, status) VALUES ($1, '同岗合成租户', '启用')`,
      [TENANT],
    );
    await test.database.query(
      `INSERT INTO company (id, tenant_id, name, code, level, status)
       VALUES ($1, $2, '同岗合成公司', '3001', 1, '启用')`,
      [COMPANY, TENANT],
    );
    await test.database.query(
      `INSERT INTO position (id, tenant_id, name, kind, is_system, scope, status, preset_key)
       VALUES ($1, $2, '零权限同岗', '自定义', false, '租户级', '启用', NULL)`,
      [POSITION, TENANT],
    );
    await test.database.query(
      `INSERT INTO employee (id, tenant_id, employee_no, phone, name, status, is_owner)
       VALUES ($1, $2, '000000', $3, '同岗合成老板', '在职', true)`,
      [OWNER, TENANT, PHONES[0]],
    );
    for (let index = 0; index < EMPLOYEES.length; index += 1) {
      const employeeId = EMPLOYEES[index]!;
      await test.database.query(
        `INSERT INTO employee (id, tenant_id, employee_no, phone, name, status, is_owner)
         VALUES ($1, $2, $3, $4, $5, '在职', false)`,
        [employeeId, TENANT, `00000${index + 1}`, PHONES[index + 1], `同岗合成员工${index + 1}`],
      );
      await test.database.query(
        `INSERT INTO employee_company_position (tenant_id, employee_id, company_id, position_id)
         VALUES ($1, $2, $3, $4)`,
        [TENANT, employeeId, COMPANY, POSITION],
      );
    }
    app = buildApp({
      config: testConfig({ publicBaseUrl: PUBLIC_BASE_URL }),
      database: test.database,
      requestIdFactory: () => 'req-same-position-fallback',
    });
    await app.ready();
    ownerCookie = await login(app, PHONES[0], 'req-same-pos-login-owner');
    for (let index = 0; index < EMPLOYEES.length; index += 1) {
      cookies.push(await login(app, PHONES[index + 1], `req-same-pos-login-${index + 1}`));
    }
  });

  afterAll(async () => {
    await app.close();
    await test.database.close();
  });

  it('初始六人同岗全部零授权；单独授一人后仅该员工生效，另五人仍空、岗位模板仍空', async () => {
    const positionPermsBefore = await test.database.query<{ count: string }>(
      `SELECT count(*)::text AS count FROM position_permission WHERE position_id = $1`,
      [POSITION],
    );
    expect(positionPermsBefore.rows[0]!.count).toBe('0');

    for (let index = 0; index < EMPLOYEES.length; index += 1) {
      const me = await meOf(cookies[index]!, `req-same-pos-init-${index}`);
      expect(me.scope).toEqual([]);
    }

    const granted = await patchPermissions(
      ownerCookie,
      EMPLOYEES[0],
      [{ domain: 'sales', action: 'view_price', granted: true }],
      'req-same-pos-grant-one',
    );
    expect(granted.statusCode).toBe(204);

    const firstMe = await meOf(cookies[0]!, 'req-same-pos-granted-me');
    expect(firstMe.scope).toEqual([{ domain: 'sales', actions: ['view_price'] }]);
    for (let index = 1; index < EMPLOYEES.length; index += 1) {
      const me = await meOf(cookies[index]!, `req-same-pos-other-${index}`);
      expect(me.scope).toEqual([]);
    }

    const readback = await app.inject({
      method: 'GET',
      url: `/api/v1/employees/${EMPLOYEES[0]}/permissions`,
      headers: { cookie: ownerCookie, 'x-request-id': 'req-same-pos-readback' },
    });
    expect(readback.statusCode).toBe(200);
    expect(readback.json()).toEqual({
      items: [{ domain: 'sales', action: 'view_price', granted: true }],
    });

    const positionPermsAfter = await test.database.query<{ count: string }>(
      `SELECT count(*)::text AS count FROM position_permission WHERE position_id = $1`,
      [POSITION],
    );
    expect(positionPermsAfter.rows[0]!.count).toBe('0');
    const overrides = await test.database.query<{ employee_id: string }>(
      `SELECT employee_id FROM employee_permission_override WHERE tenant_id = $1`,
      [TENANT],
    );
    expect(overrides.rows.map((row) => row.employee_id)).toEqual([EMPLOYEES[0]]);

    const revoked = await patchPermissions(
      ownerCookie,
      EMPLOYEES[0],
      [{ domain: 'sales', action: 'view_price', granted: false }],
      'req-same-pos-revoke-one',
    );
    expect(revoked.statusCode).toBe(204);
    for (let index = 0; index < EMPLOYEES.length; index += 1) {
      const me = await meOf(cookies[index]!, `req-same-pos-after-revoke-${index}`);
      expect(me.scope).toEqual([]);
    }
  });
});
