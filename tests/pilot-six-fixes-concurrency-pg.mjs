// 试点六项修复并发验收（#645；真实 PostgreSQL 18 专用隔离库 qingdan_pilot_six_ci；
// 低权应用连接 + 管理员连接仅造数/校验，全部为合成数据）。
//
// 场景：
//   1) 盘点并发审批：批次可用 100，两张盘点单账面 100 / 实盘 90 同时审批
//      → 只允许 1 张批准成功（200），另 1 张明确冲突（409 STOCKTAKE_BOOK_QTY_CHANGED）；
//      最终批次入库/可用 90，只有 1 条盘点流水、1 张已批准、1 张仍待审批。
//   2) N 单并发发货（批次 100、已有 E 单待执行占用 40）：
//      两张 N 单各发 60 同时发货 → 只允许 1 张成功（200），另 1 张 409；
//      成功单到货确认后原批剩余 40（仍保留待执行占用 40），拆出 60 可追溯原批与 N 单。
//
// 运行前：目标隔离库必须已经由管理员跑完 apps/api/migrations 全部迁移；本脚本不建库、不跑迁移，
// 也不允许连接任何非 qingdan_pilot_six_ci 的库。仅在有真实 PG18 的环境由验收方运行：
//   QINGDAN_PILOT_SIX_ADMIN_DB=postgres://.../qingdan_pilot_six_ci \
//   QINGDAN_PILOT_SIX_APP_DB=postgres://.../qingdan_pilot_six_ci \
//   node tests/pilot-six-fixes-concurrency-pg.mjs
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { buildApp } from '../apps/api/dist/app.js';
import { loadConfig } from '../apps/api/dist/platform/config.js';
import { createPgDatabase } from '../apps/api/dist/platform/db/client.js';
import { DEMO_IDS, seed } from '../apps/api/dist/platform/db/seed.js';

const ADMIN_URL = process.env.QINGDAN_PILOT_SIX_ADMIN_DB;
const APP_URL = process.env.QINGDAN_PILOT_SIX_APP_DB;
assert.ok(
  ADMIN_URL && APP_URL,
  '缺少 QINGDAN_PILOT_SIX_ADMIN_DB / QINGDAN_PILOT_SIX_APP_DB',
);
for (const url of [ADMIN_URL, APP_URL]) {
  assert.equal(
    new URL(url).pathname,
    '/qingdan_pilot_six_ci',
    '只允许在专用隔离库 qingdan_pilot_six_ci 运行',
  );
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
    LOGIN_CODE_PEPPER: 'synthetic-pilot-six-concurrency-pepper',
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
  return `req-pilot-six-conc-${prefix}-${sequence}`;
}

async function scalar(sql, params) {
  const result = await adminDb.query(sql, params);
  return result.rows[0];
}

try {
  await seed(adminDb);
  await app.ready();

  const login = await app.inject({
    method: 'POST',
    url: '/api/v1/auth/login',
    headers: { 'x-request-id': rid('login') },
    payload: { phone: '10000000001', code: '000000' },
  });
  assert.equal(login.statusCode, 200, `登录失败 ${login.statusCode}`);
  const cookie = String(login.headers['set-cookie'] ?? '').split(';')[0] ?? '';
  assert.ok(cookie.startsWith('qingdan_session='), '未拿到会话 cookie');
  const headers = (extra = {}) => ({
    cookie,
    origin: PUBLIC_BASE_URL,
    'x-request-id': rid('write'),
    ...extra,
  });

  // -------------------------------------------------------------------------
  // 场景 1：并发盘点审批
  // -------------------------------------------------------------------------
  const stockProductId = randomUUID();
  const stockBatchId = randomUUID();
  await adminDb.query(
    `INSERT INTO product (id, tenant_id, company_id, product_no, name, aliases, unit)
     VALUES ($1, $2, $3, NULL, '并发盘点商品', '{}', '件')`,
    [stockProductId, DEMO_IDS.tenantId, DEMO_IDS.companyId],
  );
  await adminDb.query(
    `INSERT INTO inventory_batch
       (id, tenant_id, company_id, product_id, batch_no, locked_unit_cost,
        inbound_qty, referenced_qty, in_transit_qty, outbound_transit_qty,
        pending_execution_qty, custodian_id)
     VALUES ($1, $2, $3, $4, $5, '10', '100', '0', '0', '0', '0', $6)`,
    [
      stockBatchId,
      DEMO_IDS.tenantId,
      DEMO_IDS.companyId,
      stockProductId,
      `PILOT6-STOCK-${Date.now()}`,
      DEMO_IDS.ownerEmployeeId,
    ],
  );

  const createStocktake = async () => {
    const response = await app.inject({
      method: 'POST',
      url: '/api/v1/stocktakes/decreases',
      headers: headers(),
      payload: {
        companyId: DEMO_IDS.companyId,
        batchId: stockBatchId,
        bookQty: '100',
        actualQty: '90',
        remark: '试点2并发盘点',
      },
    });
    assert.equal(
      response.statusCode,
      201,
      `创建盘点单失败 ${response.statusCode}: ${response.body.slice(0, 300)}`,
    );
    return response.json();
  };
  const [stocktakeA, stocktakeB] = await Promise.all([createStocktake(), createStocktake()]);
  const approveStocktake = (id) =>
    app.inject({
      method: 'POST',
      url: `/api/v1/stocktakes/${id}/approve`,
      headers: headers({ 'if-match': '"1"', 'x-reason': '试点2并发审批' }),
    });
  const [approveA, approveB] = await Promise.all([
    approveStocktake(stocktakeA.id),
    approveStocktake(stocktakeB.id),
  ]);
  const approveStatuses = [approveA.statusCode, approveB.statusCode].sort((a, b) => a - b);
  assert.deepEqual(
    approveStatuses,
    [200, 409],
    `并发盘点审批期望 [200,409]，实际 ${JSON.stringify(approveStatuses)}`,
  );
  const rejectedApproval = approveA.statusCode === 409 ? approveA : approveB;
  const rejectedBody = rejectedApproval.json();
  assert.equal(rejectedBody.code, 'VERSION_CONFLICT');
  assert.equal(rejectedBody.details?.reason, 'STOCKTAKE_BOOK_QTY_CHANGED');
  assert.match(rejectedBody.message, /刷新/);
  assert.match(rejectedBody.message, /重新盘点/);

  const stockBatch = await scalar(
    `SELECT trim_scale(inbound_qty) AS inbound_qty,
            trim_scale(available_qty) AS available_qty,
            version
       FROM inventory_batch WHERE id = $1::uuid`,
    [stockBatchId],
  );
  assert.deepEqual(stockBatch, { inbound_qty: '90', available_qty: '90', version: 2 });
  const stocktakeRows = await adminDb.query(
    `SELECT id::text AS id, status, version
       FROM inventory_stocktake
      WHERE batch_id = $1::uuid
      ORDER BY id`,
    [stockBatchId],
  );
  assert.equal(stocktakeRows.rows.filter((row) => row.status === '已批准').length, 1);
  assert.equal(stocktakeRows.rows.filter((row) => row.status === '待审批').length, 1);
  assert.deepEqual(
    stocktakeRows.rows.filter((row) => row.status === '待审批').map((row) => row.version),
    [1],
  );
  const stockFlows = await scalar(
    `SELECT count(*)::int AS n
       FROM inventory_flow
      WHERE source_doc_type = 'stocktake'
        AND source_doc_id = ANY($1::uuid[])`,
    [[stocktakeA.id, stocktakeB.id]],
  );
  assert.equal(stockFlows.n, 1, `并发盘点只能落 1 条流水，实际 ${stockFlows.n}`);

  // -------------------------------------------------------------------------
  // 场景 2：批次已有待执行占用 40 时并发 N 发货 + 到货
  // -------------------------------------------------------------------------
  const toCompanyId = randomUUID();
  const customerId = randomUUID();
  const sourceProductId = randomUUID();
  const targetProductId = randomUUID();
  const nBatchId = randomUUID();
  await adminDb.query(
    `INSERT INTO company (id, tenant_id, name, code, level, status)
     VALUES ($1, $2, '并发验收接收公司', '0002', 1, '启用')`,
    [toCompanyId, DEMO_IDS.tenantId],
  );
  await adminDb.query(
    `INSERT INTO customer (id, tenant_id, company_id, customer_no, name)
     VALUES ($1, $2, $3, NULL, '并发占用来客户')`,
    [customerId, DEMO_IDS.tenantId, DEMO_IDS.companyId],
  );
  await adminDb.query(
    `INSERT INTO product (id, tenant_id, company_id, product_no, name, aliases, unit)
     VALUES ($1, $2, $3, NULL, '并发 N 发出商品', '{}', '件')`,
    [sourceProductId, DEMO_IDS.tenantId, DEMO_IDS.companyId],
  );
  await adminDb.query(
    `INSERT INTO product (id, tenant_id, company_id, product_no, name, aliases, unit)
     VALUES ($1, $2, $3, NULL, '并发 N 接收商品', '{}', '件')`,
    [targetProductId, DEMO_IDS.tenantId, toCompanyId],
  );
  await adminDb.query(
    `INSERT INTO inventory_batch
       (id, tenant_id, company_id, product_id, batch_no, locked_unit_cost,
        inbound_qty, referenced_qty, in_transit_qty, outbound_transit_qty,
        pending_execution_qty, custodian_id)
     VALUES ($1, $2, $3, $4, $5, '10', '100', '0', '0', '0', '0', $6)`,
    [
      nBatchId,
      DEMO_IDS.tenantId,
      DEMO_IDS.companyId,
      sourceProductId,
      `PILOT6-N-${Date.now()}`,
      DEMO_IDS.ownerEmployeeId,
    ],
  );

  // 用 E 单占用 40，模拟「批次 100、待执行占用 40」
  const eOrder = await app.inject({
    method: 'POST',
    url: '/api/v1/sales-orders',
    headers: headers(),
    payload: {
      companyId: DEMO_IDS.companyId,
      customerId,
      handlerId: DEMO_IDS.ownerEmployeeId,
      lines: [
        {
          productId: sourceProductId,
          batchIds: [nBatchId],
          qty: '40',
          unitPrice: '10',
          amount: '400',
        },
      ],
    },
  });
  assert.equal(
    eOrder.statusCode,
    201,
    `建 E 单占用失败 ${eOrder.statusCode}: ${eOrder.body.slice(0, 300)}`,
  );
  const reserved = await scalar(
    `SELECT trim_scale(pending_execution_qty) AS pending_execution_qty,
            trim_scale(available_qty) AS available_qty
       FROM inventory_batch WHERE id = $1::uuid`,
    [nBatchId],
  );
  assert.deepEqual(reserved, { pending_execution_qty: '40', available_qty: '60' });

  const createNOrder = async () => {
    const response = await app.inject({
      method: 'POST',
      url: '/api/v1/internal-trade-orders',
      headers: headers(),
      payload: {
        fromCompanyId: DEMO_IDS.companyId,
        toCompanyId,
        handlerId: DEMO_IDS.ownerEmployeeId,
        lines: [
          {
            productId: sourceProductId,
            batchIds: [nBatchId],
            qty: '60',
            unitPrice: '15',
            amount: '900',
          },
        ],
        internalPrice: '600',
      },
    });
    assert.equal(
      response.statusCode,
      201,
      `建 N 单失败 ${response.statusCode}: ${response.body.slice(0, 300)}`,
    );
    return response.json();
  };
  const [nOrderA, nOrderB] = await Promise.all([createNOrder(), createNOrder()]);
  const dispatchN = (id) =>
    app.inject({
      method: 'POST',
      url: `/api/v1/internal-trade-orders/${id}/dispatch`,
      headers: headers({ 'if-match': '"1"' }),
      payload: { confirm: true },
    });
  const [dispatchA, dispatchB] = await Promise.all([
    dispatchN(nOrderA.id),
    dispatchN(nOrderB.id),
  ]);
  const dispatchStatuses = [dispatchA.statusCode, dispatchB.statusCode].sort((a, b) => a - b);
  assert.deepEqual(
    dispatchStatuses,
    [200, 409],
    `并发 N 发货期望 [200,409]，实际 ${JSON.stringify(dispatchStatuses)}`,
  );
  const shipped = dispatchA.statusCode === 200 ? dispatchA.json() : dispatchB.json();
  const rejectedDispatch = dispatchA.statusCode === 409 ? dispatchA : dispatchB;
  assert.equal(rejectedDispatch.json().code, 'VERSION_CONFLICT');

  const afterDispatch = await scalar(
    `SELECT trim_scale(inbound_qty) AS inbound_qty,
            trim_scale(pending_execution_qty) AS pending_execution_qty,
            trim_scale(in_transit_qty) AS in_transit_qty,
            trim_scale(outbound_transit_qty) AS outbound_transit_qty,
            trim_scale(available_qty) AS available_qty
       FROM inventory_batch WHERE id = $1::uuid`,
    [nBatchId],
  );
  assert.deepEqual(afterDispatch, {
    inbound_qty: '100',
    pending_execution_qty: '40',
    in_transit_qty: '60',
    outbound_transit_qty: '60',
    available_qty: '0',
  });

  // 成功单到货确认：原批只扣本单 60，保留剩余 40 与待执行占用 40；拆批 60 可追溯。
  const received = await app.inject({
    method: 'POST',
    url: `/api/v1/internal-trade-orders/${shipped.id}/receive`,
    headers: headers({ 'if-match': '"2"' }),
    payload: {
      confirm: true,
      productMappings: [{ sourceProductId, targetProductId }],
    },
  });
  assert.equal(
    received.statusCode,
    200,
    `N 单到货失败 ${received.statusCode}: ${received.body.slice(0, 300)}`,
  );
  const afterReceive = await scalar(
    `SELECT trim_scale(inbound_qty) AS inbound_qty,
            trim_scale(pending_execution_qty) AS pending_execution_qty,
            trim_scale(in_transit_qty) AS in_transit_qty,
            trim_scale(outbound_transit_qty) AS outbound_transit_qty,
            trim_scale(available_qty) AS available_qty
       FROM inventory_batch WHERE id = $1::uuid`,
    [nBatchId],
  );
  assert.deepEqual(afterReceive, {
    inbound_qty: '40',
    pending_execution_qty: '40',
    in_transit_qty: '0',
    outbound_transit_qty: '0',
    available_qty: '0',
  });
  const splitBatch = await scalar(
    `SELECT company_id::text AS company_id,
            trim_scale(inbound_qty) AS inbound_qty,
            trim_scale(available_qty) AS available_qty,
            trim_scale(outbound_transit_qty) AS outbound_transit_qty,
            split_from_batch_id::text AS split_from_batch_id,
            split_order_id::text AS split_order_id
       FROM inventory_batch
      WHERE tenant_id = $1 AND split_order_id = $2::uuid`,
    [DEMO_IDS.tenantId, shipped.id],
  );
  assert.deepEqual(splitBatch, {
    company_id: toCompanyId,
    inbound_qty: '60',
    available_qty: '60',
    outbound_transit_qty: '0',
    split_from_batch_id: nBatchId,
    split_order_id: shipped.id,
  });

  const orderStates = await adminDb.query(
    `SELECT id::text AS id, status, version
       FROM internal_trade_order
      WHERE id = ANY($1::uuid[])
      ORDER BY id`,
    [[nOrderA.id, nOrderB.id]],
  );
  assert.equal(orderStates.rows.filter((row) => row.status === '已完成').length, 1);
  assert.equal(orderStates.rows.filter((row) => row.status === '进行中').length, 1);
  assert.equal(orderStates.rows.find((row) => row.id === shipped.id)?.status, '已完成');
  assert.equal(orderStates.rows.find((row) => row.id === shipped.id)?.version, 3);
  assert.equal(
    orderStates.rows.filter((row) => row.status === '进行中')[0]?.version,
    1,
  );

  console.log(
    JSON.stringify({
      ok: true,
      checks: [
        'concurrent-stocktake-one-200-one-409',
        'stocktake-book-qty-changed-conflict',
        'stocktake-final-90-single-flow-single-approved',
        'concurrent-n-dispatch-one-200-one-409',
        'n-after-dispatch-pending40-transit60-outbound60-available0',
        'n-receive-residual40-pending40-split60-traceable',
      ],
      approveStatuses,
      dispatchStatuses,
    }),
  );
  console.log('PILOT_SIX_FIXES_CONCURRENCY_PG_PASS');
} finally {
  await app.close().catch(() => undefined);
  await appConn.database.close().catch(() => undefined);
  await adminConn.database.close().catch(() => undefined);
}
