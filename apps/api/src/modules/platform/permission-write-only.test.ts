import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../../app.js';
import { testConfig } from '../../platform/config.js';
import { createTestDatabase, type TestDatabase } from '../../testing/pglite.js';

/**
 * 读写权限独立（补充回归）：调用者只有 permission.update、没有 permission.read 时：
 * - PATCH 个人覆盖仍可写（历史选填 If-Match 语义保留）；
 * - GET 个人覆盖 403（不会因为能写就顺手放宽读权限）。
 */

const PUBLIC_BASE_URL = 'https://qingdan.example';
const TENANT = '01900000-0000-7000-8000-000000003001';
const COMPANY = '01900000-0000-7000-8000-000000003002';
const WRITE_POSITION = '01900000-0000-7000-8000-000000003003';
const ZERO_POSITION = '01900000-0000-7000-8000-000000003004';
const OPERATOR = '01900000-0000-7000-8000-000000003011';
const TARGET = '01900000-0000-7000-8000-000000003012';
const OPERATOR_PHONE = '13900003001';
const TARGET_PHONE = '13900003002';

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

describe('权限覆盖读写独立：只写无读', () => {
  let test: TestDatabase;
  let app: FastifyInstance;
  let operatorCookie: string;
  let targetCookie: string;

  beforeAll(async () => {
    test = await createTestDatabase();
    await test.database.query(`INSERT INTO tenant (id, name, status) VALUES ($1, '读写独立租户', '启用')`, [TENANT]);
    await test.database.query(
      `INSERT INTO company (id, tenant_id, name, code, level, status)
       VALUES ($1, $2, '读写独立公司', '4001', 1, '启用')`,
      [COMPANY, TENANT],
    );
    await test.database.query(
      `INSERT INTO position (id, tenant_id, name, kind, is_system, scope, status, preset_key)
       VALUES ($1, $3, '只写权限岗', '自定义', false, '租户级', '启用', NULL),
              ($2, $3, '零权限岗', '自定义', false, '租户级', '启用', NULL)`,
      [WRITE_POSITION, ZERO_POSITION, TENANT],
    );
    await test.database.query(
      `INSERT INTO position_permission (tenant_id, position_id, domain, action, granted)
       VALUES ($1, $2, 'permission', 'update', true)`,
      [TENANT, WRITE_POSITION],
    );
    await test.database.query(
      `INSERT INTO employee (id, tenant_id, employee_no, phone, name, status, is_owner)
       VALUES ($1, $3, '000001', $4, '只写操作员', '在职', false),
              ($2, $3, '000002', $5, '只写目标员工', '在职', false)`,
      [OPERATOR, TARGET, TENANT, OPERATOR_PHONE, TARGET_PHONE],
    );
    await test.database.query(
      `INSERT INTO employee_company_position (tenant_id, employee_id, company_id, position_id)
       VALUES ($1, $2, $3, $4), ($1, $5, $3, $6)`,
      [TENANT, OPERATOR, COMPANY, WRITE_POSITION, TARGET, ZERO_POSITION],
    );
    app = buildApp({
      config: testConfig({ publicBaseUrl: PUBLIC_BASE_URL }),
      database: test.database,
      requestIdFactory: () => 'req-write-only-fallback',
    });
    await app.ready();
    operatorCookie = await login(app, OPERATOR_PHONE, 'req-write-only-login-op');
    targetCookie = await login(app, TARGET_PHONE, 'req-write-only-login-target');
  });

  afterAll(async () => {
    await app.close();
    await test.database.close();
  });

  it('只有 permission.update：GET 403，但 PATCH 仍可写且不需要 read；撤销也走 PATCH', async () => {
    const getDenied = await app.inject({
      method: 'GET',
      url: `/api/v1/employees/${TARGET}/permissions`,
      headers: { cookie: operatorCookie, 'x-request-id': 'req-write-only-get' },
    });
    expect(getDenied.statusCode).toBe(403);
    expect(getDenied.json()).toMatchObject({ code: 'FORBIDDEN' });

    const written = await app.inject({
      method: 'PATCH',
      url: `/api/v1/employees/${TARGET}/permissions`,
      headers: {
        cookie: operatorCookie,
        origin: PUBLIC_BASE_URL,
        'x-request-id': 'req-write-only-patch',
      },
      payload: { overrides: [{ domain: 'permission', action: 'update', granted: true }] },
    });
    expect(written.statusCode).toBe(204);
    expect(written.headers.etag).toMatch(/^"\d+"$/);

    const rows = await test.database.query<{ domain: string; action: string; granted: boolean }>(
      `SELECT domain, action, granted FROM employee_permission_override
        WHERE employee_id = $1 AND tenant_id = $2`,
      [TARGET, TENANT],
    );
    expect(rows.rows).toEqual([{ domain: 'permission', action: 'update', granted: true }]);

    const targetMe = await app.inject({
      method: 'GET',
      url: '/api/v1/auth/me',
      headers: { cookie: targetCookie, 'x-request-id': 'req-write-only-target-me' },
    });
    expect(targetMe.statusCode).toBe(200);
    expect(targetMe.json().scope).toEqual([{ domain: 'permission', actions: ['update'] }]);

    const revoked = await app.inject({
      method: 'PATCH',
      url: `/api/v1/employees/${TARGET}/permissions`,
      headers: {
        cookie: operatorCookie,
        origin: PUBLIC_BASE_URL,
        'x-request-id': 'req-write-only-revoke',
      },
      payload: { overrides: [{ domain: 'permission', action: 'update', granted: false }] },
    });
    expect(revoked.statusCode).toBe(204);
    expect(
      (
        await test.database.query<{ count: string }>(
          `SELECT count(*)::text AS count FROM employee_permission_override
            WHERE employee_id = $1 AND tenant_id = $2`,
          [TARGET, TENANT],
        )
      ).rows[0]!.count,
    ).toBe('0');
  });
});
