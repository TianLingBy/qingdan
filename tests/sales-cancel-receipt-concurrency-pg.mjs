// E 单取消 vs 收款/退款并发验收（真实 PostgreSQL 18 隔离库 qingdan_perm_night；低权应用连接 + 管理员连接仅造数）。
// 覆盖两个方向：余额 25 时并发「取消 + 退款 -25」、余额 0 时并发「取消 + 收款 25 / 取消 + 退款 -25」。
// 不变式：取消成功时余额必须为 0；绝不出现已取消且余额非零；不会自动生成退款；并发只留合法台账。只使用合成数据。
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { buildApp } from '../apps/api/dist/app.js';
import { loadConfig } from '../apps/api/dist/platform/config.js';
import { createPgDatabase } from '../apps/api/dist/platform/db/client.js';
import { DEMO_IDS, seed } from '../apps/api/dist/platform/db/seed.js';

const ADMIN_URL = process.env.QINGDAN_SALES_ADMIN_DB ?? process.env.QINGDAN_PERMISSION_ADMIN_DB;
const APP_URL = process.env.QINGDAN_SALES_APP_DB ?? process.env.QINGDAN_PERMISSION_APP_DB;
assert.ok(ADMIN_URL && APP_URL, '缺少 QINGDAN_SALES_*_DB（或 QINGDAN_PERMISSION_*_DB）');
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
    LOGIN_CODE_PEPPER: 'synthetic-sales-concurrency-pepper',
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
  return `req-sales-conc-${prefix}-${sequence}`;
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
    `INSERT INTO product (id, tenant_id, company_id, product_no, name, aliases, unit)
     VALUES ($1, $2, $3, NULL, '并发验收销售商品', '{}', '件')`,
    [productId, DEMO_IDS.tenantId, DEMO_IDS.companyId],
  );
  await adminDb.query(
    `INSERT INTO inventory_batch
       (id, tenant_id, company_id, product_id, batch_no, locked_unit_cost,
        inbound_qty, referenced_qty, in_transit_qty, pending_execution_qty, custodian_id)
     VALUES ($1, $2, $3, $4, $5, '10', '100', '0', '0', '0', $6)`,
    [batchId, DEMO_IDS.tenantId, DEMO_IDS.companyId, productId, `SALES-CONC-${Date.now()}`, DEMO_IDS.ownerEmployeeId],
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

  async function createOrder(tag) {
    const created = await app.inject({
      method: 'POST',
      url: '/api/v1/sales-orders',
      headers: headers({ 'x-request-id': rid(`${tag}-create`) }),
      payload: {
        companyId: DEMO_IDS.companyId,
        customerId,
        handlerId: DEMO_IDS.ownerEmployeeId,
        lines: [{ productId, batchIds: [batchId], qty: '1', unitPrice: '15', amount: '15' }],
      },
    });
    assert.equal(created.statusCode, 201, `建 E 单失败 ${created.statusCode}: ${created.body.slice(0, 300)}`);
    return created.json();
  }

  async function addReceipt(orderId, payload, tag) {
    const response = await app.inject({
      method: 'POST',
      url: `/api/v1/sales-orders/${orderId}/receipts`,
      headers: headers({ 'x-request-id': rid(tag) }),
      payload: { occurredAt: new Date().toISOString(), remark: tag, ...payload },
    });
    return response;
  }

  async function stateOf(orderId) {
    const row = await adminDb.query(
      `SELECT o.status, o.version,
              trim_scale(COALESCE((SELECT SUM(r.amount) FROM sales_receipt r WHERE r.sales_order_id = o.id), 0)) AS balance
         FROM sales_order o WHERE o.id = $1::uuid`,
      [orderId],
    );
    const rows = await adminDb.query(
      `SELECT trim_scale(amount) AS amount FROM sales_receipt WHERE sales_order_id = $1::uuid ORDER BY occurred_at, id`,
      [orderId],
    );
    return {
      status: row.rows[0]?.status,
      version: Number(row.rows[0]?.version),
      balance: String(row.rows[0]?.balance ?? '0'),
      receiptAmounts: rows.rows.map((r) => String(r.amount)),
    };
  }

  function assertNeverCancelledWithNonZero(state, label) {
    if (state.status === '已取消') {
      assert.equal(Number(state.balance), 0, `${label}: 已取消单余额必须为 0，实际 ${state.balance}`);
    }
  }

  // 方向 1：余额 25，并发取消 + 退款 -25 → 要么退款先到账后取消成功（已取消且余额 0），
  // 要么取消先锁到余额 25 被拒（仍进行中）后退款到账（余额 0）；退款不得被吞。
  {
    const order = await createOrder('balance25');
    const paid = await addReceipt(order.id, { direction: '收款', amount: '25', method: '线下转账' }, 'balance25-pay');
    assert.equal(paid.statusCode, 201, `登记收款失败 ${paid.statusCode}: ${paid.body.slice(0, 200)}`);
    const [cancelRes, refundRes] = await Promise.all([
      app.inject({
        method: 'POST',
        url: `/api/v1/sales-orders/${order.id}/cancel`,
        headers: headers({ 'if-match': `"${order.version}"`, 'x-request-id': rid('balance25-cancel') }),
      }),
      addReceipt(order.id, { direction: '退款', amount: '-25', method: '原路退款' }, 'balance25-refund'),
    ]);
    assert.equal(refundRes.statusCode, 201, `退款应成功 201，实际 ${refundRes.statusCode}: ${refundRes.body.slice(0, 200)}`);
    assert.ok([200, 422].includes(cancelRes.statusCode), `取消状态码应 200/422，实际 ${cancelRes.statusCode}`);
    if (cancelRes.statusCode === 200) {
      assert.equal(cancelRes.json().status, '已取消');
      assert.equal(cancelRes.json().version, order.version + 1);
    } else {
      assert.equal(cancelRes.json().code, 'VALIDATION_FAILED');
      assert.equal(cancelRes.json().details?.reason, 'has_receipt_balance');
    }
    const state = await stateOf(order.id);
    assertNeverCancelledWithNonZero(state, '方向1');
    assert.equal(Number(state.balance), 0, `方向1 最终余额应为 0，实际 ${state.balance}`);
    assert.deepEqual(state.receiptAmounts, ['25', '-25'], '方向1 台账应只有原始收款与本次退款，不自动补退款');
    if (state.status === '已取消') {
      assert.equal(cancelRes.statusCode, 200);
    } else {
      assert.equal(state.status, '进行中');
      assert.equal(cancelRes.statusCode, 422);
    }
    console.log('方向1 结果', JSON.stringify({ cancel: cancelRes.statusCode, refund: refundRes.statusCode, state }));
  }

  // 方向 2：余额 0，并发取消 + 收款 25 → 要么取消先成功（随后收款被已取消拒绝），
  // 要么收款先入账（随后取消因余额 25 被拒）；绝不取消一个带余额的单。
  {
    const order = await createOrder('balance0-pay');
    const [cancelRes, payRes] = await Promise.all([
      app.inject({
        method: 'POST',
        url: `/api/v1/sales-orders/${order.id}/cancel`,
        headers: headers({ 'if-match': `"${order.version}"`, 'x-request-id': rid('balance0-pay-cancel') }),
      }),
      addReceipt(order.id, { direction: '收款', amount: '25', method: '线下转账' }, 'balance0-pay-receipt'),
    ]);
    const state = await stateOf(order.id);
    assertNeverCancelledWithNonZero(state, '方向2');
    assert.ok([200, 422].includes(cancelRes.statusCode), `取消状态码应 200/422，实际 ${cancelRes.statusCode}`);
    assert.ok([201, 422].includes(payRes.statusCode), `收款状态码应 201/422，实际 ${payRes.statusCode}`);
    if (cancelRes.statusCode === 200) {
      assert.equal(cancelRes.json().status, '已取消');
      assert.equal(payRes.statusCode, 422, '取消成功后收款必须被拒');
      assert.deepEqual(state.receiptAmounts, []);
      assert.equal(state.balance, '0');
    } else {
      assert.equal(cancelRes.json().code, 'VALIDATION_FAILED');
      assert.equal(cancelRes.json().details?.reason, 'has_receipt_balance');
      assert.equal(payRes.statusCode, 201, '收款先到账时取消必须被余额挡住');
      assert.equal(state.status, '进行中');
      assert.deepEqual(state.receiptAmounts, ['25']);
      assert.equal(state.balance, '25');
    }
    console.log('方向2 结果', JSON.stringify({ cancel: cancelRes.statusCode, pay: payRes.statusCode, state }));
  }

  // 方向 3：余额 0，并发取消 + 退款 -25 → 负余额同样不能取消；要么取消成功并拒绝退款，要么退款先入账则取消被拒。
  {
    const order = await createOrder('balance0-refund');
    const [cancelRes, refundRes] = await Promise.all([
      app.inject({
        method: 'POST',
        url: `/api/v1/sales-orders/${order.id}/cancel`,
        headers: headers({ 'if-match': `"${order.version}"`, 'x-request-id': rid('balance0-refund-cancel') }),
      }),
      addReceipt(order.id, { direction: '退款', amount: '-25', method: '原路退款' }, 'balance0-refund-row'),
    ]);
    const state = await stateOf(order.id);
    assertNeverCancelledWithNonZero(state, '方向3');
    assert.ok([200, 422].includes(cancelRes.statusCode), `取消状态码应 200/422，实际 ${cancelRes.statusCode}`);
    assert.ok([201, 422].includes(refundRes.statusCode), `退款状态码应 201/422，实际 ${refundRes.statusCode}`);
    if (cancelRes.statusCode === 200) {
      assert.equal(state.status, '已取消');
      assert.equal(refundRes.statusCode, 422, '取消成功后退款必须被拒');
      assert.deepEqual(state.receiptAmounts, []);
      assert.equal(state.balance, '0');
    } else {
      assert.equal(cancelRes.json().details?.reason, 'has_receipt_balance');
      assert.equal(refundRes.statusCode, 201, '退款先入账时取消必须被非零余额挡住');
      assert.equal(state.status, '进行中');
      assert.deepEqual(state.receiptAmounts, ['-25']);
      assert.equal(Number(state.balance), -25);
    }
    console.log('方向3 结果', JSON.stringify({ cancel: cancelRes.statusCode, refund: refundRes.statusCode, state }));
  }

  console.log(
    JSON.stringify({
      ok: true,
      checks: [
        'balance25-cancel-vs-refund-no-cancel-with-balance',
        'balance0-cancel-vs-receipt-one-winner',
        'balance0-cancel-vs-refund-nonzero-blocks-cancel',
        'no-auto-refund',
      ],
    }),
  );
  console.log('SALES_CANCEL_RECEIPT_CONCURRENCY_PG_PASS');
} finally {
  await app.close().catch(() => undefined);
  await appConn.database.close().catch(() => undefined);
  await adminConn.database.close().catch(() => undefined);
}
