// 客户退货并发验收（真实 PostgreSQL 18 隔离库 qingdan_perm_night；低权应用连接 + 管理员连接仅造数）。
// 场景：原销售单同商品同批次实际出库 5，两个并发请求各退 5 → 只允许 1 个成功（201），另 1 个 422，
// 且不得产生第二条退货明细或额外库存流水。只使用合成数据。
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { buildApp } from '../apps/api/dist/app.js';
import { loadConfig } from '../apps/api/dist/platform/config.js';
import { createPgDatabase } from '../apps/api/dist/platform/db/client.js';
import { DEMO_IDS, seed } from '../apps/api/dist/platform/db/seed.js';

const ADMIN_URL = process.env.QINGDAN_RETURN_ADMIN_DB;
const APP_URL = process.env.QINGDAN_RETURN_APP_DB;
assert.ok(ADMIN_URL && APP_URL, '缺少 QINGDAN_RETURN_ADMIN_DB / QINGDAN_RETURN_APP_DB');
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
    LOGIN_CODE_PEPPER: 'synthetic-return-concurrency-pepper',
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
  return `req-return-conc-${prefix}-${sequence}`;
}

try {
  await seed(adminDb);
  const customerId = randomUUID();
  const productId = randomUUID();
  const batchId = randomUUID();
  await adminDb.query(
    `INSERT INTO customer (id, tenant_id, company_id, customer_no, name) VALUES ($1, $2, $3, NULL, '并发验收客户')`,
    [customerId, DEMO_IDS.tenantId, DEMO_IDS.companyId],
  );
  await adminDb.query(
    `INSERT INTO product (id, tenant_id, company_id, product_no, name, aliases, unit) VALUES ($1, $2, $3, NULL, '并发验收商品', '{}', '件')`,
    [productId, DEMO_IDS.tenantId, DEMO_IDS.companyId],
  );
  await adminDb.query(
    `INSERT INTO inventory_batch
       (id, tenant_id, company_id, product_id, batch_no, locked_unit_cost,
        inbound_qty, referenced_qty, in_transit_qty, pending_execution_qty, custodian_id)
     VALUES ($1, $2, $3, $4, $5, '10', '10', '0', '0', '0', $6)`,
    [batchId, DEMO_IDS.tenantId, DEMO_IDS.companyId, productId, `CONC-${Date.now()}`, DEMO_IDS.ownerEmployeeId],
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
    url: '/api/v1/sales-orders',
    headers: headers(),
    payload: {
      companyId: DEMO_IDS.companyId,
      customerId,
      handlerId: DEMO_IDS.ownerEmployeeId,
      lines: [{ productId, batchIds: [batchId], qty: '5', unitPrice: '15', amount: '75' }],
    },
  });
  assert.equal(created.statusCode, 201, `建 E 单失败 ${created.statusCode}: ${created.body.slice(0, 300)}`);
  const order = created.json();
  const shipped = await app.inject({
    method: 'POST',
    url: `/api/v1/sales-orders/${order.id}/ship`,
    headers: headers({ 'if-match': `"${order.version}"` }),
  });
  assert.equal(shipped.statusCode, 200, `出库失败 ${shipped.statusCode}: ${shipped.body.slice(0, 300)}`);
  const completed = await app.inject({
    method: 'POST',
    url: `/api/v1/sales-orders/${order.id}/complete`,
    headers: headers({ 'if-match': `"${shipped.json().version}"` }),
  });
  assert.equal(completed.statusCode, 200, `签收失败 ${completed.statusCode}: ${completed.body.slice(0, 300)}`);

  const returnPayload = {
    companyId: DEMO_IDS.companyId,
    originalSalesOrderId: order.id,
    returnType: '退货退款',
    refundMode: '原路退款',
    lines: [{ productId, batchIds: [batchId], qty: '5', unitPrice: '15', amount: '75' }],
    refundAmount: '75',
  };
  const makeReturn = (tag) =>
    app.inject({
      method: 'POST',
      url: '/api/v1/customer-returns',
      headers: headers(),
      payload: { ...returnPayload, requestId: rid(tag) },
    });
  const [first, second] = await Promise.all([makeReturn('a'), makeReturn('b')]);
  const statuses = [first.statusCode, second.statusCode].sort((a, b) => a - b);
  assert.deepEqual(statuses, [201, 422], `并发退货期望 [201,422]，实际 ${JSON.stringify(statuses)}`);
  const rejected = first.statusCode === 422 ? first : second;
  const rejectedBody = rejected.json();
  assert.equal(rejectedBody.code, 'VALIDATION_FAILED', `失败响应码期望 VALIDATION_FAILED，实际 ${rejectedBody.code}`);
  assert.match(rejectedBody.message, /累计退货数量超过原销售单该批次实际出库数量/);

  const rows = await adminDb.query(
    `SELECT rl.qty::text AS qty, rl.return_id AS return_id
       FROM customer_return_line rl
       JOIN customer_return r ON r.id = rl.return_id
      WHERE r.original_sales_order_id = $1::uuid AND r.status <> '已取消'`,
    [order.id],
  );
  assert.equal(rows.rows.length, 1, `并发后应只有 1 条有效退货明细，实际 ${rows.rows.length}`);
  assert.equal(Number(rows.rows[0].qty), 5, `有效退货数量期望 5，实际 ${rows.rows[0].qty}`);
  const flows = await adminDb.query(
    `SELECT count(*)::int AS n FROM inventory_flow WHERE source_doc_type = 'E' AND source_doc_id = $1::uuid`,
    [order.id],
  );
  assert.equal(flows.rows[0].n, 1, `原单出库流水不应被并发请求新增，实际 ${flows.rows[0].n} 条`);

  console.log(
    JSON.stringify({
      ok: true,
      checks: ['concurrent-one-success-one-422', 'rejected-code-VALIDATION_FAILED', 'single-active-return-line', 'no-extra-outbound-flow'],
      statuses,
    }),
  );
  console.log('CUSTOMER_RETURN_CONCURRENCY_PG_PASS');
} finally {
  await app.close().catch(() => undefined);
  await appConn.database.close().catch(() => undefined);
  await adminConn.database.close().catch(() => undefined);
}
