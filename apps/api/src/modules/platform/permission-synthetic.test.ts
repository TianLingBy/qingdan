import {
  ACTION_KEYS,
  BUSINESS_DOMAIN_KEYS,
  DEVELOPER_ONLY_DOMAIN_KEYS,
} from '@qingdan/contracts';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../../app.js';
import { testConfig } from '../../platform/config.js';
import { createTestDatabase, type TestDatabase } from '../../testing/pglite.js';

/**
 * 合成权限场景 API 集成测试（PGlite + 真实 buildApp / HTTP）。
 *
 * 只在独立合成租户里造数据：1 位企业所有者 + 6 位零授权普通员工（分属两家公司），
 * 另建第二租户用于跨租户隔离。全部姓名 / 手机号 / 公司 / 商品 / 批次均为合成占位数据。
 *
 * 覆盖：
 *   1. 初始权限矩阵（owner 业务全权、零授权员工 scope 为空、入口按 scope、员工不可读写覆盖 403）；
 *   2. 岗位为空时的个人授权 / 撤销，/auth/me 即时生效；
 *   3. 岗位模板变更即时生效且不波及他人、个人 granted=false/true 覆盖基线、预设岗位改名不破边界；
 *   4. 独立授权不互相放大：inventory_qty.view_price / export、purchase.view_handler / ship vs update；
 *   5. 跨租户 / 跨公司隔离、developer 专属域 422 且不落库、dryRun / 强 ETag / 版本冲突 / 审计。
 */

const PUBLIC_BASE_URL = 'https://qingdan.example';

const TENANT_A = '01990000-0000-7000-8000-000000000001';
const TENANT_B = '01990000-0000-7000-8000-000000000002';
const COMPANY_A = '01990000-0000-7000-8000-000000000101';
const COMPANY_B = '01990000-0000-7000-8000-000000000102';
const COMPANY_T2 = '01990000-0000-7000-8000-000000000103';

const POS_ZERO = '01990000-0000-7000-8000-000000000201';
const POS_T3 = '01990000-0000-7000-8000-000000000202';
const POS_FINANCE = '01990000-0000-7000-8000-000000000203';
const POS_T2 = '01990000-0000-7000-8000-000000000204';

const OWNER = '01990000-0000-7000-8000-000000000301';
const E1 = '01990000-0000-7000-8000-000000000302';
const E2 = '01990000-0000-7000-8000-000000000303';
const E3 = '01990000-0000-7000-8000-000000000304';
const E4 = '01990000-0000-7000-8000-000000000305';
const E5 = '01990000-0000-7000-8000-000000000306';
const E6 = '01990000-0000-7000-8000-000000000307';
const EMP_T2 = '01990000-0000-7000-8000-000000000308';

const PRODUCT_A = '01990000-0000-7000-8000-000000000401';
const PRODUCT_B = '01990000-0000-7000-8000-000000000402';
const SUPPLIER_A = '01990000-0000-7000-8000-000000000501';
const SUPPLIER_B = '01990000-0000-7000-8000-000000000502';
const BATCH_A = '01990000-0000-7000-8000-000000000601';
const BATCH_B = '01990000-0000-7000-8000-000000000602';

const OWNER_PHONE = '19900000001';
const E1_PHONE = '19900000002';
const E2_PHONE = '19900000003';
const E3_PHONE = '19900000004';
const E4_PHONE = '19900000005';
const E5_PHONE = '19900000006';
const E6_PHONE = '19900000007';
const T2_PHONE = '19900000008';

const HANDLER_DOMAINS = ['sales', 'purchase', 'processing', 'internal_trade'];

interface ScopeEntry {
  domain: string;
  actions: string[];
}

interface MeBody {
  employeeId: string;
  tenantId: string;
  displayName: string;
  isOwner: boolean;
  companyIds: string[];
  scope: ScopeEntry[];
  entries: Array<{ id: string; path: string; page: string; title: string; domain: string }>;
}

interface OverrideItem {
  domain: string;
  action: string;
  granted: boolean;
}

interface PermissionsBody {
  items: OverrideItem[];
}

interface PositionBody {
  id: string;
  name: string;
  presetKey: string | null;
  status: string;
  version: number;
  actions: Array<{ domain: string; actions: string[] }>;
}

interface PurchaseOrderBody {
  id: string;
  orderNo: string;
  status: string;
  version: number;
  handlerId: string | null;
}

interface AuditRow {
  action: string;
  object_type: string;
  object_id: string | null;
  result: string;
  actor_id: string;
  tenant_id: string | null;
  dry_run: boolean;
  error_code: string | null;
  changes: Record<string, unknown> | null;
}

function readHeaders(cookie: string, requestId: string): Record<string, string> {
  return { cookie, 'x-request-id': requestId };
}

/** Cookie 认证的非安全请求需要同源 Origin（D59⑧）。 */
function writeHeaders(
  cookie: string,
  requestId: string,
  extra: Record<string, string> = {},
): Record<string, string> {
  return { cookie, origin: PUBLIC_BASE_URL, 'x-request-id': requestId, ...extra };
}

function canViewHandlerFromScope(scope: MeBody['scope']): boolean {
  return scope.some(
    (entry) => HANDLER_DOMAINS.includes(entry.domain) && entry.actions.includes('view_handler'),
  );
}

/**
 * 说明：当前 `/auth/me` 返回体未下发 `canViewHandler` 字段（Principal 内部有），
 * 这里按权限引擎同口径用 scope 判定；若后续补字段则一并断言，避免放宽。
 */
function expectCanViewHandler(body: MeBody, expected: boolean): void {
  const raw = body as MeBody & { canViewHandler?: boolean };
  if (raw.canViewHandler !== undefined) {
    expect(raw.canViewHandler).toBe(expected);
  }
  expect(canViewHandlerFromScope(body.scope)).toBe(expected);
}

function expectBusinessOnlyScope(scope: MeBody['scope']): void {
  const domains = scope.map((entry) => entry.domain);
  for (const entry of scope) {
    expect(BUSINESS_DOMAIN_KEYS).toContain(entry.domain);
  }
  for (const developerDomain of DEVELOPER_ONLY_DOMAIN_KEYS) {
    expect(domains).not.toContain(developerDomain);
  }
}

function csvRows(body: string): string[][] {
  const text = body.charCodeAt(0) === 0xfeff ? body.slice(1) : body;
  return text
    .split('\r\n')
    .filter(Boolean)
    .map((line) => line.split(','));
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

describe('合成权限场景：所有者 / 零授权员工 / 岗位与个人覆盖 / 独立授权 / 隔离', () => {
  let test: TestDatabase;
  let app: FastifyInstance;
  let ownerCookie: string;
  let e1Cookie: string;
  let e2Cookie: string;
  let e3Cookie: string;
  let e4Cookie: string;
  let e5Cookie: string;
  let e6Cookie: string;
  let t2Cookie: string;
  let orderC1: PurchaseOrderBody;
  let orderC2: PurchaseOrderBody;

  async function meOf(cookie: string, requestId: string): Promise<MeBody> {
    const response = await app.inject({
      method: 'GET',
      url: '/api/v1/auth/me',
      headers: readHeaders(cookie, requestId),
    });
    expect(response.statusCode).toBe(200);
    return response.json() as MeBody;
  }

  async function employeeVersion(employeeId: string): Promise<number> {
    const result = await test.database.query<{ version: number }>(
      'SELECT version FROM employee WHERE id = $1',
      [employeeId],
    );
    return result.rows[0]!.version;
  }

  async function overrideRowsOf(employeeId: string): Promise<OverrideItem[]> {
    const result = await test.database.query<OverrideItem>(
      `SELECT domain, action, granted
         FROM employee_permission_override
        WHERE employee_id = $1
        ORDER BY domain, action`,
      [employeeId],
    );
    return result.rows;
  }

  async function auditsOf(requestId: string): Promise<AuditRow[]> {
    const result = await test.database.query<AuditRow>(
      `SELECT action, object_type, object_id, result, actor_id, tenant_id,
              dry_run, error_code, changes
         FROM audit_log
        WHERE request_id = $1`,
      [requestId],
    );
    return result.rows;
  }

  async function patchOverrides(
    cookie: string,
    employeeId: string,
    overrides: ReadonlyArray<OverrideItem>,
    options: { requestId: string; ifMatch?: string; dryRun?: boolean },
  ) {
    const extra: Record<string, string> = {};
    if (options.ifMatch !== undefined) extra['if-match'] = `"${options.ifMatch}"`;
    return app.inject({
      method: 'PATCH',
      url: `/api/v1/employees/${employeeId}/permissions${options.dryRun ? '?dryRun=true' : ''}`,
      headers: writeHeaders(cookie, options.requestId, extra),
      payload: { overrides },
    });
  }

  async function getOverrides(
    cookie: string,
    employeeId: string,
    requestId: string,
  ): Promise<OverrideItem[]> {
    const response = await app.inject({
      method: 'GET',
      url: `/api/v1/employees/${employeeId}/permissions`,
      headers: readHeaders(cookie, requestId),
    });
    expect(response.statusCode).toBe(200);
    return (response.json() as PermissionsBody).items;
  }

  async function getPosition(
    cookie: string,
    positionId: string,
    requestId: string,
  ): Promise<PositionBody> {
    const response = await app.inject({
      method: 'GET',
      url: '/api/v1/positions',
      headers: readHeaders(cookie, requestId),
    });
    expect(response.statusCode).toBe(200);
    const position = (response.json() as { items: PositionBody[] }).items.find(
      (item) => item.id === positionId,
    );
    expect(position).toBeDefined();
    return position!;
  }

  async function patchPosition(
    cookie: string,
    positionId: string,
    payload: Record<string, unknown>,
    options: { requestId: string; ifMatch?: string },
  ) {
    const extra: Record<string, string> = {};
    if (options.ifMatch !== undefined) extra['if-match'] = `"${options.ifMatch}"`;
    return app.inject({
      method: 'PATCH',
      url: `/api/v1/positions/${positionId}`,
      headers: writeHeaders(cookie, options.requestId, extra),
      payload,
    });
  }

  async function createOrder(
    companyId: string,
    supplierId: string,
    handlerId: string,
    productId: string,
    requestId: string,
  ): Promise<PurchaseOrderBody> {
    const response = await app.inject({
      method: 'POST',
      url: '/api/v1/purchase-orders',
      headers: writeHeaders(ownerCookie, requestId),
      payload: {
        companyId,
        supplierId,
        handlerId,
        lines: [{ productId, qty: '1', unitPrice: '10', amount: '10' }],
        fees: [],
      },
    });
    expect(response.statusCode).toBe(201);
    return response.json() as PurchaseOrderBody;
  }

  beforeAll(async () => {
    test = await createTestDatabase();

    await test.database.query(
      `INSERT INTO tenant (id, name, status)
       VALUES ($1, '合成租户甲', '启用'), ($2, '合成租户乙', '启用')`,
      [TENANT_A, TENANT_B],
    );
    await test.database.query(
      `INSERT INTO company (id, tenant_id, name, code, level, status)
       VALUES ($1, $4, '合成公司甲', '1001', 1, '启用'),
              ($2, $4, '合成公司乙', '1002', 1, '启用'),
              ($3, $5, '合成二户公司', '2001', 1, '启用')`,
      [COMPANY_A, COMPANY_B, COMPANY_T2, TENANT_A, TENANT_B],
    );
    await test.database.query(
      `INSERT INTO position (id, tenant_id, name, kind, is_system, scope, status, preset_key)
       VALUES ($1, $5, '合成空岗', '自定义', false, '租户级', '启用', NULL),
              ($2, $5, '合成岗位甲', '自定义', false, '租户级', '启用', NULL),
              ($3, $5, '合成财务预设岗', '预设', true, '租户级', '启用', 'finance'),
              ($4, $6, '合成二户空岗', '自定义', false, '租户级', '启用', NULL)`,
      [POS_ZERO, POS_T3, POS_FINANCE, POS_T2, TENANT_A, TENANT_B],
    );
    await test.database.query(
      `INSERT INTO employee (id, tenant_id, employee_no, phone, name, status, is_owner)
       VALUES
         ($1, $9, '000001', $10, '合成老板', '在职', true),
         ($2, $9, '000002', $11, '合成员工甲', '在职', false),
         ($3, $9, '000003', $12, '合成员工乙', '在职', false),
         ($4, $9, '000004', $13, '合成员工丙', '在职', false),
         ($5, $9, '000005', $14, '合成员工丁', '在职', false),
         ($6, $9, '000006', $15, '合成员工戊', '在职', false),
         ($7, $9, '000007', $16, '合成员工己', '在职', false),
         ($8, $17, '000001', $18, '合成二户员工', '在职', false)`,
      [
        OWNER,
        E1,
        E2,
        E3,
        E4,
        E5,
        E6,
        EMP_T2,
        TENANT_A,
        OWNER_PHONE,
        E1_PHONE,
        E2_PHONE,
        E3_PHONE,
        E4_PHONE,
        E5_PHONE,
        E6_PHONE,
        TENANT_B,
        T2_PHONE,
      ],
    );

    const bindings: ReadonlyArray<readonly [string, string, string, string]> = [
      [TENANT_A, OWNER, COMPANY_A, POS_ZERO],
      [TENANT_A, E1, COMPANY_A, POS_ZERO],
      [TENANT_A, E2, COMPANY_A, POS_T3],
      [TENANT_A, E3, COMPANY_A, POS_ZERO],
      [TENANT_A, E4, COMPANY_A, POS_FINANCE],
      [TENANT_A, E5, COMPANY_B, POS_ZERO],
      [TENANT_A, E6, COMPANY_B, POS_ZERO],
      [TENANT_B, EMP_T2, COMPANY_T2, POS_T2],
    ];
    for (const [tenantId, employeeId, companyId, positionId] of bindings) {
      await test.database.query(
        `INSERT INTO employee_company_position (tenant_id, employee_id, company_id, position_id)
         VALUES ($1, $2, $3, $4)`,
        [tenantId, employeeId, companyId, positionId],
      );
    }

    await test.database.query(
      `INSERT INTO product (id, tenant_id, company_id, product_no, name, aliases, unit)
       VALUES ($1, $3, $4, 'SYN-P1', '合成商品甲', '{}', '件'),
              ($2, $3, $5, 'SYN-P2', '合成商品乙', '{}', '件')`,
      [PRODUCT_A, PRODUCT_B, TENANT_A, COMPANY_A, COMPANY_B],
    );
    await test.database.query(
      `INSERT INTO supplier (id, tenant_id, company_id, supplier_no, name)
       VALUES ($1, $3, $4, 'SYN-S1', '合成供应商甲'),
              ($2, $3, $5, 'SYN-S2', '合成供应商乙')`,
      [SUPPLIER_A, SUPPLIER_B, TENANT_A, COMPANY_A, COMPANY_B],
    );
    await test.database.query(
      `INSERT INTO inventory_batch
         (id, tenant_id, company_id, product_id, batch_no, locked_unit_cost,
          inbound_qty, referenced_qty, in_transit_qty, pending_execution_qty, custodian_id)
       VALUES ($1, $3, $4, $5, 'SYN-B1', '12.34', '10', '0', '0', '0', $8),
              ($2, $3, $6, $7, 'SYN-B2', '56.78', '20', '0', '0', '0', $8)`,
      [BATCH_A, BATCH_B, TENANT_A, COMPANY_A, PRODUCT_A, COMPANY_B, PRODUCT_B, OWNER],
    );

    app = buildApp({
      config: testConfig({ publicBaseUrl: PUBLIC_BASE_URL }),
      database: test.database,
      requestIdFactory: () => 'req-synth-fallback',
    });
    await app.ready();

    ownerCookie = await login(app, OWNER_PHONE, 'req-synth-login-owner');
    e1Cookie = await login(app, E1_PHONE, 'req-synth-login-e1');
    e2Cookie = await login(app, E2_PHONE, 'req-synth-login-e2');
    e3Cookie = await login(app, E3_PHONE, 'req-synth-login-e3');
    e4Cookie = await login(app, E4_PHONE, 'req-synth-login-e4');
    e5Cookie = await login(app, E5_PHONE, 'req-synth-login-e5');
    e6Cookie = await login(app, E6_PHONE, 'req-synth-login-e6');
    t2Cookie = await login(app, T2_PHONE, 'req-synth-login-t2');

    // C1 单经手人 = 老板；C2 单经手人 = E5（确保后续用 E6 测 ship 时 E6 不是经手人）。
    orderC1 = await createOrder(COMPANY_A, SUPPLIER_A, OWNER, PRODUCT_A, 'req-synth-order-c1');
    orderC2 = await createOrder(COMPANY_B, SUPPLIER_B, E5, PRODUCT_B, 'req-synth-order-c2');
    expect(orderC1.status).toBe('进行中');
    expect(orderC2.status).toBe('进行中');
    expect(orderC2.handlerId).toBe(E5);
    expect(orderC2.handlerId).not.toBe(E6);
  });

  afterAll(async () => {
    await app.close();
    await test.database.close();
  });

  it('初始：owner 业务全权且入口齐全；6 位员工 scope 空、只见各自公司、无权限入口', async () => {
    const owner = await meOf(ownerCookie, 'req-synth-me-owner');
    expect(owner).toMatchObject({
      employeeId: OWNER,
      tenantId: TENANT_A,
      displayName: '合成老板',
      isOwner: true,
    });
    expect([...owner.companyIds].sort()).toEqual([COMPANY_A, COMPANY_B].sort());
    expect(owner.scope).toHaveLength(BUSINESS_DOMAIN_KEYS.length);
    expect(owner.scope.map((entry) => entry.domain).sort()).toEqual(
      [...BUSINESS_DOMAIN_KEYS].sort(),
    );
    for (const entry of owner.scope) {
      expect([...entry.actions].sort()).toEqual([...ACTION_KEYS].sort());
    }
    expectBusinessOnlyScope(owner.scope);
    expectCanViewHandler(owner, true);
    expect(owner.entries).toHaveLength(20);
    expect(owner.entries.map((entry) => entry.id)).toContain('permissions');
    expect(owner.entries.map((entry) => entry.id)).toContain('employees');

    const employees: Array<[string, string, string, string]> = [
      [e1Cookie, E1, '合成员工甲', COMPANY_A],
      [e2Cookie, E2, '合成员工乙', COMPANY_A],
      [e3Cookie, E3, '合成员工丙', COMPANY_A],
      [e4Cookie, E4, '合成员工丁', COMPANY_A],
      [e5Cookie, E5, '合成员工戊', COMPANY_B],
      [e6Cookie, E6, '合成员工己', COMPANY_B],
    ];
    for (const [cookie, id, name, companyId] of employees) {
      const me = await meOf(cookie, `req-synth-me-${id.slice(-2)}`);
      expect(me).toMatchObject({
        employeeId: id,
        tenantId: TENANT_A,
        displayName: name,
        isOwner: false,
        companyIds: [companyId],
        scope: [],
      });
      expectBusinessOnlyScope(me.scope);
      expectCanViewHandler(me, false);
      expect(me.entries.map((entry) => entry.id)).toEqual(['flow']);
      expect(me.entries.map((entry) => entry.id)).not.toContain('permissions');
    }
  });

  it('零授权员工不可读写权限覆盖（GET / PATCH 均 403）', async () => {
    const employees: Array<[string, string]> = [
      [e1Cookie, E1],
      [e2Cookie, E2],
      [e3Cookie, E3],
      [e4Cookie, E4],
      [e5Cookie, E5],
      [e6Cookie, E6],
    ];
    for (const [cookie, employeeId] of employees) {
      const read = await app.inject({
        method: 'GET',
        url: `/api/v1/employees/${employeeId}/permissions`,
        headers: readHeaders(cookie, `req-synth-employee-get-${employeeId.slice(-2)}`),
      });
      expect(read.statusCode).toBe(403);
      expect(read.json()).toMatchObject({ code: 'FORBIDDEN' });

      const write = await patchOverrides(
        cookie,
        employeeId,
        [{ domain: 'sales', action: 'read', granted: true }],
        { requestId: `req-synth-employee-patch-${employeeId.slice(-2)}` },
      );
      expect(write.statusCode).toBe(403);
      expect(write.json()).toMatchObject({ code: 'FORBIDDEN' });
    }
    const rows = await test.database.query<{ count: string }>(
      'SELECT count(*)::text AS count FROM employee_permission_override WHERE tenant_id = $1',
      [TENANT_A],
    );
    expect(rows.rows[0]!.count).toBe('0');
  });

  it('岗位为空时个人授权：sales.view_price 即时生效、仅出现该项、撤销后清空', async () => {
    const before = await employeeVersion(E1);
    const grant = await patchOverrides(
      ownerCookie,
      E1,
      [{ domain: 'sales', action: 'view_price', granted: true }],
      { requestId: 'req-synth-personal-grant', ifMatch: String(before) },
    );
    expect(grant.statusCode).toBe(204);
    expect(grant.headers.etag).toBe(`"${before + 1}"`);

    // 岗位权限保持为空，差异只在个人覆盖表。
    const positionRows = await test.database.query<{ count: string }>(
      'SELECT count(*)::text AS count FROM position_permission WHERE position_id = $1',
      [POS_ZERO],
    );
    expect(positionRows.rows[0]!.count).toBe('0');
    expect(await overrideRowsOf(E1)).toEqual([
      { domain: 'sales', action: 'view_price', granted: true },
    ]);
    expect(
      await getOverrides(ownerCookie, E1, 'req-synth-personal-get-granted'),
    ).toEqual([{ domain: 'sales', action: 'view_price', granted: true }]);

    // 同一员工 cookie：/auth/me 立即出现且仅出现该项，canViewHandler=false。
    const grantedMe = await meOf(e1Cookie, 'req-synth-personal-me-granted');
    expect(grantedMe.scope).toEqual([{ domain: 'sales', actions: ['view_price'] }]);
    expectBusinessOnlyScope(grantedMe.scope);
    expectCanViewHandler(grantedMe, false);
    expect(grantedMe.companyIds).toEqual([COMPANY_A]);

    const revoke = await patchOverrides(
      ownerCookie,
      E1,
      [{ domain: 'sales', action: 'view_price', granted: false }],
      { requestId: 'req-synth-personal-revoke', ifMatch: String(before + 1) },
    );
    expect(revoke.statusCode).toBe(204);
    expect(revoke.headers.etag).toBe(`"${before + 2}"`);

    const revokedMe = await meOf(e1Cookie, 'req-synth-personal-me-revoked');
    expect(revokedMe.scope).toEqual([]);
    expectCanViewHandler(revokedMe, false);
    expect(await getOverrides(ownerCookie, E1, 'req-synth-personal-get-revoked')).toEqual([]);
    expect(await overrideRowsOf(E1)).toEqual([]);
  });

  it('岗位模板变更即时生效且不波及他人；个人 granted=false / true 覆盖基线', async () => {
    const before = await getPosition(ownerCookie, POS_T3, 'req-synth-pos-get');
    expect(before.version).toBe(1);
    expect(before.actions).toEqual([]);

    const updated = await patchPosition(
      ownerCookie,
      POS_T3,
      { actions: [{ domain: 'product', actions: ['read'] }] },
      { requestId: 'req-synth-pos-actions', ifMatch: String(before.version) },
    );
    expect(updated.statusCode).toBe(200);
    expect(updated.headers.etag).toBe(`"${before.version + 1}"`);
    expect(updated.json()).toMatchObject({
      id: POS_T3,
      version: before.version + 1,
      actions: [{ domain: 'product', actions: ['read'] }],
    });

    // 绑定该岗位的 E2 立即生效；其他岗位员工（E1）不受影响。
    expect((await meOf(e2Cookie, 'req-synth-pos-e2')).scope).toEqual([
      { domain: 'product', actions: ['read'] },
    ]);
    expect((await meOf(e1Cookie, 'req-synth-pos-e1')).scope).toEqual([]);

    // 个人覆盖：减掉基线 product.read，加上 customer.read。
    const override = await patchOverrides(
      ownerCookie,
      E2,
      [
        { domain: 'product', action: 'read', granted: false },
        { domain: 'customer', action: 'read', granted: true },
      ],
      { requestId: 'req-synth-pos-overrides' },
    );
    expect(override.statusCode).toBe(204);
    expect(await getOverrides(ownerCookie, E2, 'req-synth-pos-overrides-get')).toEqual([
      { domain: 'customer', action: 'read', granted: true },
      { domain: 'product', action: 'read', granted: false },
    ]);
    expect((await meOf(e2Cookie, 'req-synth-pos-e2-override')).scope).toEqual([
      { domain: 'customer', actions: ['read'] },
    ]);
    // 基线本身未被个人覆盖改写。
    const baseline = await test.database.query<{ domain: string; action: string }>(
      'SELECT domain, action FROM position_permission WHERE position_id = $1',
      [POS_T3],
    );
    expect(baseline.rows).toEqual([{ domain: 'product', action: 'read' }]);

    // 预设岗位改名不改变 preset_key / 边界：财务岗员工仍是受保护目标（非老板不可改）。
    const finance = await getPosition(ownerCookie, POS_FINANCE, 'req-synth-finance-get');
    const renamed = await patchPosition(
      ownerCookie,
      POS_FINANCE,
      { name: '合成财务预设岗改名' },
      { requestId: 'req-synth-finance-rename', ifMatch: String(finance.version) },
    );
    expect(renamed.statusCode).toBe(200);
    expect(renamed.json()).toMatchObject({
      id: POS_FINANCE,
      name: '合成财务预设岗改名',
      presetKey: 'finance',
      version: finance.version + 1,
    });

    // 给 E2 加上 permission.read/update（非老板调用者），尝试改财务岗 E4 → 403 TARGET_IS_FINANCE。
    const e2Manager = await patchOverrides(
      ownerCookie,
      E2,
      [
        { domain: 'permission', action: 'read', granted: true },
        { domain: 'permission', action: 'update', granted: true },
      ],
      { requestId: 'req-synth-e2-manager' },
    );
    expect(e2Manager.statusCode).toBe(204);
    const e4VersionBefore = await employeeVersion(E4);
    const deniedFinance = await patchOverrides(
      e2Cookie,
      E4,
      [{ domain: 'product', action: 'read', granted: true }],
      { requestId: 'req-synth-finance-boundary' },
    );
    expect(deniedFinance.statusCode).toBe(403);
    expect(deniedFinance.json()).toMatchObject({
      code: 'FORBIDDEN',
      details: { reason: 'TARGET_IS_FINANCE', targetEmployeeId: E4 },
    });
    expect(await overrideRowsOf(E4)).toEqual([]);
    expect(await employeeVersion(E4)).toBe(e4VersionBefore);

    // 正向对照：同一非老板调用者可改普通员工（授予项 ⊆ 自身 scope）。
    const allowed = await patchOverrides(
      e2Cookie,
      E1,
      [{ domain: 'customer', action: 'read', granted: true }],
      { requestId: 'req-synth-manager-normal' },
    );
    expect(allowed.statusCode).toBe(204);
    expect((await meOf(e1Cookie, 'req-synth-manager-normal-e1')).scope).toEqual([
      { domain: 'customer', actions: ['read'] },
    ]);

    // 清理这次正向对照的临时覆盖，避免污染后续 E1 的独立授权断言。
    const cleanup = await patchOverrides(
      ownerCookie,
      E1,
      [{ domain: 'customer', action: 'read', granted: false }],
      { requestId: 'req-synth-manager-normal-cleanup' },
    );
    expect(cleanup.statusCode).toBe(204);
    expect(await overrideRowsOf(E1)).toEqual([]);
  });

  it('独立授权：inventory_qty.view_price 看价 vs read 脱敏；不互相放大', async () => {
    // E3 只有 inventory_qty.read：能读批次但单价被脱敏。
    const grantRead = await patchOverrides(
      ownerCookie,
      E3,
      [{ domain: 'inventory_qty', action: 'read', granted: true }],
      { requestId: 'req-synth-inv-read-e3' },
    );
    expect(grantRead.statusCode).toBe(204);
    expect((await meOf(e3Cookie, 'req-synth-inv-me-e3')).scope).toEqual([
      { domain: 'inventory_qty', actions: ['read'] },
    ]);

    const masked = await app.inject({
      method: 'GET',
      url: '/api/v1/inventory/batches',
      headers: readHeaders(e3Cookie, 'req-synth-inv-list-masked'),
    });
    expect(masked.statusCode).toBe(200);
    const maskedBody = masked.json() as {
      items: Array<{ id: string; lockedUnitCost: string | null }>;
    };
    expect(maskedBody.items.map((item) => item.id)).toEqual([BATCH_A]);
    expect(maskedBody.items[0]!.lockedUnitCost).toBeNull();

    // E1 只有 inventory_qty.read + view_price：同批次看得到真实单价，且仍看不到 C2 批次。
    const grantPrice = await patchOverrides(
      ownerCookie,
      E1,
      [
        { domain: 'inventory_qty', action: 'read', granted: true },
        { domain: 'inventory_qty', action: 'view_price', granted: true },
      ],
      { requestId: 'req-synth-inv-price-e1' },
    );
    expect(grantPrice.statusCode).toBe(204);
    expect((await meOf(e1Cookie, 'req-synth-inv-me-e1')).scope).toEqual([
      { domain: 'inventory_qty', actions: ['read', 'view_price'] },
    ]);

    const priced = await app.inject({
      method: 'GET',
      url: '/api/v1/inventory/batches',
      headers: readHeaders(e1Cookie, 'req-synth-inv-list-priced'),
    });
    expect(priced.statusCode).toBe(200);
    const pricedBody = priced.json() as {
      items: Array<{ id: string; lockedUnitCost: string | null }>;
    };
    expect(pricedBody.items.map((item) => item.id)).toEqual([BATCH_A]);
    expect(pricedBody.items[0]!.lockedUnitCost).not.toBeNull();
    expect(Number(pricedBody.items[0]!.lockedUnitCost)).toBe(12.34);

    // view_price / read 不放大成 export。
    const pricedExport = await app.inject({
      method: 'GET',
      url: '/api/v1/inventory/batches/export',
      headers: readHeaders(e1Cookie, 'req-synth-inv-price-export-denied'),
    });
    expect(pricedExport.statusCode).toBe(403);
  });

  it('独立授权：inventory_qty.export 单独可用，不放大成 read / view_price', async () => {
    // E3 只有 read → export 403。
    const readOnlyExport = await app.inject({
      method: 'GET',
      url: '/api/v1/inventory/batches/export',
      headers: readHeaders(e3Cookie, 'req-synth-inv-export-read-only'),
    });
    expect(readOnlyExport.statusCode).toBe(403);

    const grantExport = await patchOverrides(
      ownerCookie,
      E4,
      [{ domain: 'inventory_qty', action: 'export', granted: true }],
      { requestId: 'req-synth-inv-export-e4' },
    );
    expect(grantExport.statusCode).toBe(204);
    expect((await meOf(e4Cookie, 'req-synth-inv-me-e4')).scope).toEqual([
      { domain: 'inventory_qty', actions: ['export'] },
    ]);

    const exported = await app.inject({
      method: 'GET',
      url: '/api/v1/inventory/batches/export',
      headers: readHeaders(e4Cookie, 'req-synth-inv-export-ok'),
    });
    expect(exported.statusCode).toBe(200);
    expect(String(exported.headers['content-type'])).toContain('text/csv');
    expect(exported.body).toContain('SYN-B1');
    expect(exported.body).not.toContain('SYN-B2');

    // 只有 export 不能反向打开列表读。
    const list = await app.inject({
      method: 'GET',
      url: '/api/v1/inventory/batches',
      headers: readHeaders(e4Cookie, 'req-synth-inv-export-list-denied'),
    });
    expect(list.statusCode).toBe(403);
  });

  it('独立授权：purchase.view_handler 不放大；采购导出经办人列按权限显示/留空', async () => {
    // 对照账号 E3：有 purchase.export + read_all，无 view_handler → 经办人列留空。
    const grantControl = await patchOverrides(
      ownerCookie,
      E3,
      [
        { domain: 'purchase', action: 'export', granted: true },
        { domain: 'purchase', action: 'read_all', granted: true },
      ],
      { requestId: 'req-synth-purchase-control' },
    );
    expect(grantControl.statusCode).toBe(204);
    const controlMe = await meOf(e3Cookie, 'req-synth-purchase-control-me');
    expect(controlMe.scope.find((entry) => entry.domain === 'purchase')?.actions).toEqual([
      'export',
      'read_all',
    ]);
    expectCanViewHandler(controlMe, false);

    const controlExport = await app.inject({
      method: 'GET',
      url: '/api/v1/purchase-orders/export',
      headers: readHeaders(e3Cookie, 'req-synth-purchase-control-export'),
    });
    expect(controlExport.statusCode).toBe(200);
    const controlRows = csvRows(controlExport.body);
    // 无 purchase.view_price 时导出会先附一行金额脱敏提示，表头需按内容定位。
    const controlHeader = controlRows.find((row) => row[0] === '单号');
    expect(controlHeader).toEqual([
      '单号',
      '日期',
      '供应商',
      '状态',
      '经办人',
      '数量合计',
      '金额合计',
    ]);
    const controlRow = controlRows.find((row) => row[0] === orderC1.orderNo);
    expect(controlRow).toBeDefined();
    expect(controlRow![4]).toBe('');
    expect(controlExport.body).not.toContain(OWNER);

    // E5 仅授 purchase.view_handler：canViewHandler 生效，但不获得 export / 其他动作。
    const grantHandler = await patchOverrides(
      ownerCookie,
      E5,
      [{ domain: 'purchase', action: 'view_handler', granted: true }],
      { requestId: 'req-synth-purchase-handler-e5' },
    );
    expect(grantHandler.statusCode).toBe(204);
    const handlerMe = await meOf(e5Cookie, 'req-synth-purchase-handler-me');
    expect(handlerMe.scope).toEqual([
      { domain: 'purchase', actions: ['view_handler'] },
    ]);
    expectCanViewHandler(handlerMe, true);
    expect(handlerMe.entries.map((entry) => entry.id)).toEqual(['flow']);

    const handlerOnlyExport = await app.inject({
      method: 'GET',
      url: '/api/v1/purchase-orders/export',
      headers: readHeaders(e5Cookie, 'req-synth-purchase-handler-export-denied'),
    });
    expect(handlerOnlyExport.statusCode).toBe(403);

    // 再补 export + read_all（保留 view_handler）：导出经办人列显示真实经手人。
    const grantHandlerExport = await patchOverrides(
      ownerCookie,
      E5,
      [
        { domain: 'purchase', action: 'export', granted: true },
        { domain: 'purchase', action: 'read_all', granted: true },
      ],
      { requestId: 'req-synth-purchase-handler-export-grant' },
    );
    expect(grantHandlerExport.statusCode).toBe(204);
    const handlerExportMe = await meOf(e5Cookie, 'req-synth-purchase-handler-export-me');
    expect(handlerExportMe.scope).toEqual([
      { domain: 'purchase', actions: ['export', 'read_all', 'view_handler'] },
    ]);
    expectCanViewHandler(handlerExportMe, true);

    const handlerExport = await app.inject({
      method: 'GET',
      url: '/api/v1/purchase-orders/export',
      headers: readHeaders(e5Cookie, 'req-synth-purchase-handler-export-ok'),
    });
    expect(handlerExport.statusCode).toBe(200);
    const handlerRows = csvRows(handlerExport.body);
    const handlerRow = handlerRows.find((row) => row[0] === orderC2.orderNo);
    expect(handlerRow).toBeDefined();
    expect(handlerRow![4]).toBe(E5);
    expect(handlerExport.body).not.toContain(orderC1.orderNo);
  });

  it('独立授权：purchase.ship 不是 update；经手人非操作人时仅 update → ship 403', async () => {
    const handlerCheck = await test.database.query<{ handler_id: string; status: string; version: number }>(
      'SELECT handler_id, status, version FROM purchase_order WHERE id = $1',
      [orderC2.id],
    );
    expect(handlerCheck.rows[0]).toMatchObject({
      handler_id: E5,
      status: '进行中',
      version: 1,
    });

    // E6 只授 purchase.update：不是本单经手人，没有 purchase.ship → ship 403。
    const grantUpdate = await patchOverrides(
      ownerCookie,
      E6,
      [{ domain: 'purchase', action: 'update', granted: true }],
      { requestId: 'req-synth-ship-update-only' },
    );
    expect(grantUpdate.statusCode).toBe(204);
    expect((await meOf(e6Cookie, 'req-synth-ship-me-update')).scope).toEqual([
      { domain: 'purchase', actions: ['update'] },
    ]);

    const shipPayload = { lines: [{ lineNo: 1, transitTo: 'warehouse' }] };
    const updateOnlyShip = await app.inject({
      method: 'POST',
      url: `/api/v1/purchase-orders/${orderC2.id}/ship`,
      headers: writeHeaders(e6Cookie, 'req-synth-ship-update-denied', { 'if-match': '"1"' }),
      payload: shipPayload,
    });
    expect(updateOnlyShip.statusCode).toBe(403);
    expect(updateOnlyShip.json()).toMatchObject({ code: 'FORBIDDEN' });

    const afterDenied = await test.database.query<{ status: string; version: number }>(
      'SELECT status, version FROM purchase_order WHERE id = $1',
      [orderC2.id],
    );
    expect(afterDenied.rows[0]).toMatchObject({ status: '进行中', version: 1 });

    // 切换为只授 purchase.ship（撤销 update 覆盖）：scope 只有 ship，ship 200。
    const switchToShip = await patchOverrides(
      ownerCookie,
      E6,
      [
        { domain: 'purchase', action: 'update', granted: false },
        { domain: 'purchase', action: 'ship', granted: true },
      ],
      { requestId: 'req-synth-ship-only' },
    );
    expect(switchToShip.statusCode).toBe(204);
    expect(await getOverrides(ownerCookie, E6, 'req-synth-ship-overrides')).toEqual([
      { domain: 'purchase', action: 'ship', granted: true },
    ]);
    expect((await meOf(e6Cookie, 'req-synth-ship-me-only')).scope).toEqual([
      { domain: 'purchase', actions: ['ship'] },
    ]);

    const shipped = await app.inject({
      method: 'POST',
      url: `/api/v1/purchase-orders/${orderC2.id}/ship`,
      headers: writeHeaders(e6Cookie, 'req-synth-ship-ok', { 'if-match': '"1"' }),
      payload: shipPayload,
    });
    expect(shipped.statusCode).toBe(200);
    expect(shipped.json()).toMatchObject({ status: '在途', version: 2 });
  });

  it('跨租户隔离：owner 对第二租户员工 GET / PATCH 权限覆盖均 404，不落库', async () => {
    const t2Me = await meOf(t2Cookie, 'req-synth-me-t2');
    expect(t2Me).toMatchObject({
      employeeId: EMP_T2,
      tenantId: TENANT_B,
      displayName: '合成二户员工',
      isOwner: false,
      companyIds: [COMPANY_T2],
      scope: [],
    });
    expect(t2Me.entries.map((entry) => entry.id)).toEqual(['flow']);

    const read = await app.inject({
      method: 'GET',
      url: `/api/v1/employees/${EMP_T2}/permissions`,
      headers: readHeaders(ownerCookie, 'req-synth-cross-tenant-get'),
    });
    expect(read.statusCode).toBe(404);

    const t2VersionBefore = await employeeVersion(EMP_T2);
    const write = await patchOverrides(
      ownerCookie,
      EMP_T2,
      [{ domain: 'sales', action: 'read', granted: true }],
      { requestId: 'req-synth-cross-tenant-patch', ifMatch: String(t2VersionBefore) },
    );
    expect(write.statusCode).toBe(404);
    expect(await overrideRowsOf(EMP_T2)).toEqual([]);
    expect(await employeeVersion(EMP_T2)).toBe(t2VersionBefore);

    const ownerList = await app.inject({
      method: 'GET',
      url: '/api/v1/employees',
      headers: readHeaders(ownerCookie, 'req-synth-cross-tenant-list'),
    });
    expect(ownerList.statusCode).toBe(200);
    const items = (ownerList.json() as { items: Array<{ id: string }> }).items;
    expect(items.map((item) => item.id)).not.toContain(EMP_T2);
  });

  it('跨公司隔离：员工列表按 companyIds 收窄；owner 可按公司筛选', async () => {
    // 清掉 E1 之前探针用的 customer / inventory 覆盖，只保留 employee.read。
    const setup = await patchOverrides(
      ownerCookie,
      E1,
      [
        { domain: 'customer', action: 'read', granted: false },
        { domain: 'inventory_qty', action: 'read', granted: false },
        { domain: 'inventory_qty', action: 'view_price', granted: false },
        { domain: 'employee', action: 'read', granted: true },
      ],
      { requestId: 'req-synth-company-setup-e1' },
    );
    expect(setup.statusCode).toBe(204);
    expect((await meOf(e1Cookie, 'req-synth-company-me-e1')).scope).toEqual([
      { domain: 'employee', actions: ['read'] },
    ]);

    const c1List = await app.inject({
      method: 'GET',
      url: '/api/v1/employees',
      headers: readHeaders(e1Cookie, 'req-synth-company-c1-list'),
    });
    expect(c1List.statusCode).toBe(200);
    const c1Ids = (c1List.json() as { items: Array<{ id: string }> }).items.map(
      (item) => item.id,
    );
    expect([...c1Ids].sort()).toEqual([OWNER, E1, E2, E3, E4].sort());
    expect(c1Ids).not.toContain(E5);
    expect(c1Ids).not.toContain(E6);

    const crossFilter = await app.inject({
      method: 'GET',
      url: `/api/v1/employees?companyId=${COMPANY_B}`,
      headers: readHeaders(e1Cookie, 'req-synth-company-cross-filter'),
    });
    expect(crossFilter.statusCode).toBe(200);
    expect((crossFilter.json() as { items: unknown[] }).items).toEqual([]);

    const ownerFilter = await app.inject({
      method: 'GET',
      url: `/api/v1/employees?companyId=${COMPANY_B}`,
      headers: readHeaders(ownerCookie, 'req-synth-company-owner-filter'),
    });
    expect(ownerFilter.statusCode).toBe(200);
    const ownerC2Ids = (ownerFilter.json() as { items: Array<{ id: string }> }).items.map(
      (item) => item.id,
    );
    expect([...ownerC2Ids].sort()).toEqual([E5, E6].sort());
  });

  it('developer 专属域不能授给业务账号：个人覆盖与岗位模板均 422 且不落库', async () => {
    const versionBefore = await employeeVersion(E2);
    const overridesBefore = await overrideRowsOf(E2);
    const deniedOverride = await patchOverrides(
      ownerCookie,
      E2,
      [{ domain: 'developer_customer_accounts', action: 'read', granted: true }],
      { requestId: 'req-synth-dev-domain-override', ifMatch: String(versionBefore) },
    );
    expect(deniedOverride.statusCode).toBe(422);
    expect(deniedOverride.json()).toMatchObject({ code: 'VALIDATION_FAILED' });
    expect(await employeeVersion(E2)).toBe(versionBefore);
    expect(await overrideRowsOf(E2)).toEqual(overridesBefore);

    const positionBefore = await getPosition(ownerCookie, POS_T3, 'req-synth-dev-pos-get');
    const deniedPosition = await patchPosition(
      ownerCookie,
      POS_T3,
      { actions: [{ domain: 'developer_tenants', actions: ['read'] }] },
      { requestId: 'req-synth-dev-domain-position', ifMatch: String(positionBefore.version) },
    );
    expect(deniedPosition.statusCode).toBe(422);
    expect(deniedPosition.json()).toMatchObject({ code: 'VALIDATION_FAILED' });
    const positionAfter = await getPosition(ownerCookie, POS_T3, 'req-synth-dev-pos-reget');
    expect(positionAfter).toMatchObject({
      version: positionBefore.version,
      actions: positionBefore.actions,
    });
  });

  it('dryRun / 强 ETag / 版本冲突 / 审计语义不回归；岗位 GET 后 PATCH ETag 递增', async () => {
    // 岗位：GET 读版本 → PATCH 强 ETag → 版本 +1。
    const positionBefore = await getPosition(ownerCookie, POS_T3, 'req-synth-etag-pos-get');
    const renamed = await patchPosition(
      ownerCookie,
      POS_T3,
      { name: '合成岗位甲改名' },
      { requestId: 'req-synth-etag-pos-patch', ifMatch: String(positionBefore.version) },
    );
    expect(renamed.statusCode).toBe(200);
    expect(renamed.headers.etag).toBe(`"${positionBefore.version + 1}"`);
    expect(renamed.json()).toMatchObject({
      name: '合成岗位甲改名',
      version: positionBefore.version + 1,
    });

    // 个人覆盖：GET 后 PATCH，ETag 版本递增；成功写审计。
    const before = await employeeVersion(E1);
    const granted = await patchOverrides(
      ownerCookie,
      E1,
      [{ domain: 'audit', action: 'read', granted: true }],
      { requestId: 'req-synth-etag-grant', ifMatch: String(before) },
    );
    expect(granted.statusCode).toBe(204);
    expect(granted.headers.etag).toBe(`"${before + 1}"`);
    expect(await employeeVersion(E1)).toBe(before + 1);

    const audits = await auditsOf('req-synth-etag-grant');
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({
      action: 'platform.permission.update',
      object_type: 'employee',
      object_id: E1,
      result: 'success',
      actor_id: OWNER,
      tenant_id: TENANT_A,
      dry_run: false,
    });
    expect(audits[0]!.changes).toMatchObject({ employeeId: E1, self: false });

    const afterGrant = await getOverrides(ownerCookie, E1, 'req-synth-etag-get-after');
    expect(afterGrant).toEqual([
      { domain: 'audit', action: 'read', granted: true },
      { domain: 'employee', action: 'read', granted: true },
    ]);

    // 旧 If-Match → 409，不落库、不改版本。
    const conflict = await patchOverrides(
      ownerCookie,
      E1,
      [{ domain: 'audit', action: 'read', granted: false }],
      { requestId: 'req-synth-etag-conflict', ifMatch: String(before) },
    );
    expect(conflict.statusCode).toBe(409);
    expect(conflict.json()).toMatchObject({ code: 'VERSION_CONFLICT' });
    expect(await employeeVersion(E1)).toBe(before + 1);
    expect(await getOverrides(ownerCookie, E1, 'req-synth-etag-get-conflict')).toEqual(
      afterGrant,
    );

    // dryRun：200 + valid=true + 不落库、不升版本，仍写 dry_run=true 审计。
    const dryRun = await patchOverrides(
      ownerCookie,
      E1,
      [{ domain: 'product', action: 'create', granted: true }],
      {
        requestId: 'req-synth-etag-dryrun',
        ifMatch: String(before + 1),
        dryRun: true,
      },
    );
    expect(dryRun.statusCode).toBe(200);
    expect(dryRun.json()).toMatchObject({
      dryRun: true,
      valid: true,
      errors: [],
      changes: [
        {
          operation: 'create',
          entity: 'employee_permission_override',
          id: 'product.create',
          before: null,
          after: { granted: true },
        },
      ],
    });
    expect(await employeeVersion(E1)).toBe(before + 1);
    expect(await getOverrides(ownerCookie, E1, 'req-synth-etag-get-dryrun')).toEqual(
      afterGrant,
    );
    const dryRunRows = await test.database.query<{ count: string }>(
      `SELECT count(*)::text AS count
         FROM employee_permission_override
        WHERE employee_id = $1 AND domain = 'product' AND action = 'create'`,
      [E1],
    );
    expect(dryRunRows.rows[0]!.count).toBe('0');
    const dryRunAudits = await auditsOf('req-synth-etag-dryrun');
    expect(dryRunAudits).toHaveLength(1);
    expect(dryRunAudits[0]).toMatchObject({
      action: 'platform.permission.update',
      object_id: E1,
      result: 'success',
      actor_id: OWNER,
      tenant_id: TENANT_A,
      dry_run: true,
    });
  });
});
