// 内部交易 N 单到货确认并发验收（真实 PostgreSQL 18 隔离库 qingdan_perm_night；低权应用连接 + 管理员连接仅造数）。
// 场景：发出批次 100，N 单发 30 后两个并发到货确认（同一 If-Match、同一显式商品映射）→ 只允许 1 个成功（200），
// 另 1 个 409 VERSION_CONFLICT；只产生一条拆批（30）且原批剩 70，不写物理库存流水。只使用合成数据。
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { buildApp } from '../apps/api/dist/app.js';
import { loadConfig } from '../apps/api/dist/platform/config.js';
import { createPgDatabase } from '../apps/api/dist/platform/db/client.js';
import { DEMO_IDS, seed } from '../apps/api/dist/platform/db/seed.js';

const ADMIN_URL = process.env.QINGDAN_TRADE_ADMIN_DB ?? process.env.QINGDAN_PERMISSION_ADMIN_DB;
const APP_URL = process.env.QINGDAN_TRADE_APP_DB ?? process.env.QINGDAN_PERMISSION_APP_DB;
assert.ok(ADMIN_URL && APP_URL, '缺少 QINGDAN_TRADE_*_DB（或 QINGDAN_PERMISSION_*_DB）');
for (const url of [ADMIN_URL, APP_URL]) {
  assert.equal(new URL(url).pathname, '/qingdan_perm_night', '只允许在专用隔离库 qingdan_perm_night 运行');
}

const PUBLIC_BASE_URL = 'http://127.0.0.1:3111';
const adminConn = createPgDatabase(ADMIN_URL);
const appConn = createPgDatabase(APP_URL);
const adminDb = adminConn.database;
const appDb = appConn.database;
const app = buildApp({
  config: loadConfig({
    NODE_ENV: 'development',
    DATABASE_URL: APP_URL,
    LOG_LEVEL: 'silent',
    LOGIN_DEV_CODE: '000000',
    LOGIN_CODE_PEPPER: 'synthetic-trade-concurrency-pepper',
    LOGIN_CODE_TTL_MINUTES: '5',
    SESSION_TTL_DAYS: '1',
    APP_TIMEZONE: 'Asia/Shanghai',
    PUBLIC_BASE_URL,
    TRUST_PROXY: 'false',
  }),
  database: appDb,
  logger: false,
});

let sequence = 0;
function rid(prefix) {
  sequence += 1;
  return `req-trade-conc-${prefix}-${sequence}`;
}

try {
  await seed(adminDb);
  const toCompanyId = randomUUID();
  const sourceProductId = randomUUID();
  const targetProductId = randomUUID();
  const batchId = randomUUID();
  await adminDb.query(
    `INSERT INTO company (id, tenant_id, name, code, level, status)
     VALUES ($1, $2, '并发验收接收公司', '0002', 1, '启用')`,
    [toCompanyId, DEMO_IDS.tenantId],
  );
  await adminDb.query(
    `INSERT INTO product (id, tenant_id, company_id, product_no, name, aliases, unit)
     VALUES ($1, $2, $3, NULL, '并发验收发出商品', '{}', '件')`,
    [sourceProductId, DEMO_IDS.tenantId, DEMO_IDS.companyId],
  );
  await adminDb.query(
    `INSERT INTO product (id, tenant_id, company_id, product_no, name, aliases, unit)
     VALUES ($1, $2, $3, NULL, '并发验收接收商品', '{}', '件')`,
    [targetProductId, DEMO_IDS.tenantId, toCompanyId],
  );
  await adminDb.query(
    `INSERT INTO inventory_batch
       (id, tenant_id, company_id, product_id, batch_no, locked_unit_cost,
        inbound_qty, referenced_qty, in_transit_qty, pending_execution_qty, custodian_id)
     VALUES ($1, $2, $3, $4, $5, '10', '100', '0', '0', '0', $6)`,
    [batchId, DEMO_IDS.tenantId, DEMO_IDS.companyId, sourceProductId, `TRADE-CONC-${Date.now()}`, DEMO_IDS.ownerEmployeeId],
  );
  await app.ready();

  let cookie = '';
  const headers = (extra = {}) => ({
    cookie,
    origin: PUBLIC_BASE_URL,
    'x-request-id': rid('write'),
    ...extra,
  });
  const login = await app.inject({
    method: 'POST',
    url: '/api/v1/auth/login',
    headers: { 'x-request-id': rid('login') },
    payload: { phone: '10000000001', code: '000000' },
  });
  assert.equal(login.statusCode, 200, `登录失败 ${login.statusCode}`);
  cookie = String(login.headers['set-cookie'] ?? '').split(';')[0] ?? '';
  assert.ok(cookie.startsWith('qingdan_session='), '未拿到会话 cookie');

  const created = await app.inject({
    method: 'POST',
    url: '/api/v1/internal-trade-orders',
    headers: headers(),
    payload: {
      fromCompanyId: DEMO_IDS.companyId,
      toCompanyId,
      handlerId: DEMO_IDS.ownerEmployeeId,
      lines: [{ productId: sourceProductId, batchIds: [batchId], qty: '30', unitPrice: '15', amount: '450' }],
      internalPrice: '450',
    },
  });
  assert.equal(created.statusCode, 201, `建 N 单失败 ${created.statusCode}: ${created.body.slice(0, 300)}`);
  const order = created.json();
  const dispatched = await app.inject({
    method: 'POST',
    url: `/api/v1/internal-trade-orders/${order.id}/dispatch`,
    headers: headers({ 'if-match': `"${order.version}"` }),
    payload: { confirm: true },
  });
  assert.equal(dispatched.statusCode, 200, `N 单发货失败 ${dispatched.statusCode}: ${dispatched.body.slice(0, 300)}`);
  const dispatchedOrder = dispatched.json();

  const receivePayload = {
    confirm: true,
    productMappings: [{ sourceProductId, targetProductId }],
  };
  const makeReceive = (tag) =>
    app.inject({
      method: 'POST',
      url: `/api/v1/internal-trade-orders/${order.id}/receive`,
      headers: headers({ 'if-match': `"${dispatchedOrder.version}"`, 'x-request-id': rid(tag) }),
      payload: receivePayload,
    });
  const [first, second] = await Promise.all([makeReceive('a'), makeReceive('b')]);
  const statuses = [first.statusCode, second.statusCode].sort((a, b) => a - b);
  assert.deepEqual(statuses, [200, 409], `并发到货期望 [200,409]，实际 ${JSON.stringify(statuses)}: ${first.body.slice(0, 200)} / ${second.body.slice(0, 200)}`);
  const rejected = first.statusCode === 409 ? first : second;
  assert.equal(rejected.json().code, 'VERSION_CONFLICT');

  const orderRow = await adminDb.query(
    `SELECT status, version FROM internal_trade_order WHERE id = $1::uuid`,
    [order.id],
  );
  assert.equal(orderRow.rows[0]?.status, '已完成', 'N 单应已完成');
  assert.equal(Number(orderRow.rows[0]?.version), Number(dispatchedOrder.version) + 1, 'N 单版本只推进一次');

  const splitRows = await adminDb.query(
    `SELECT company_id::text AS company_id, product_id::text AS product_id,
            trim_scale(inbound_qty) AS inbound_qty, trim_scale(available_qty) AS available_qty
       FROM inventory_batch
      WHERE tenant_id = $1 AND split_order_id = $2::uuid`,
    [DEMO_IDS.tenantId, order.id],
  );
  assert.equal(splitRows.rows.length, 1, `并发到货后应只有 1 条拆批，实际 ${splitRows.rows.length}`);
  assert.equal(splitRows.rows[0].company_id, toCompanyId);
  assert.equal(splitRows.rows[0].product_id, targetProductId);
  assert.equal(Number(splitRows.rows[0].inbound_qty), 30);
  assert.equal(Number(splitRows.rows[0].available_qty), 30);

  const sourceRow = await adminDb.query(
    `SELECT trim_scale(inbound_qty) AS inbound_qty, trim_scale(in_transit_qty) AS in_transit_qty
       FROM inventory_batch WHERE id = $1::uuid`,
    [batchId],
  );
  assert.equal(Number(sourceRow.rows[0]?.inbound_qty), 70, '原批入库量应只剩 70');
  assert.equal(Number(sourceRow.rows[0]?.in_transit_qty), 0, '原批在途应清零');

  const flows = await adminDb.query(
    `SELECT count(*)::int AS n FROM inventory_flow
      WHERE tenant_id = $1 AND source_doc_type = 'N' AND source_doc_id = $2::uuid`,
    [DEMO_IDS.tenantId, order.id],
  );
  assert.equal(flows.rows[0].n, 0, 'N 单转司不应写物理库存流水');

  console.log(
    JSON.stringify({
      ok: true,
      checks: ['concurrent-one-200-one-409', 'single-split-batch', 'source-70', 'no-physical-flow'],
      statuses,
    }),
  );
  console.log('INTERNAL_TRADE_RECEIVE_CONCURRENCY_PG_PASS');
} finally {
  await app.close().catch(() => undefined);
  await appConn.database.close().catch(() => undefined);
  await adminConn.database.close().catch(() => undefined);
}
