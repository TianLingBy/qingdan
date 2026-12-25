import type { InventoryBatch, InventoryBatchDetail } from '@qingdan/contracts';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../../app.js';
import { testConfig } from '../../platform/config.js';
import { DEMO_IDS, seed } from '../../platform/db/seed.js';
import { createTestDatabase, type TestDatabase } from '../../testing/pglite.js';

/**
 * 内部交易 N 单收货商品映射 / 接收公司库存可见性。
 *
 * 回归主链路：发出公司批次 100 → N 单发 30 → 收货时显式指定接收公司商品 →
 * 接收公司库存列表 / 详情 / 导出可见，原批 70 + 拆批 30 守恒且可按 N 单追溯。
 */

const PUBLIC_BASE_URL = 'https://qingdan.example';
const OWNER_PHONE = '10000000001';
const MANAGER_PHONE = '10000000002';
const WAREHOUSE_PHONE = '10000000004';

const TO_COMPANY_ID = '01900000-0000-7000-8000-000000006501';

function readHeaders(cookie: string, requestId: string): Record<string, string> {
  return { cookie, 'x-request-id': requestId };
}

function writeHeaders(
  cookie: string,
  requestId: string,
  extra: Record<string, string> = {},
): Record<string, string> {
  return {
    cookie,
    origin: PUBLIC_BASE_URL,
    'x-request-id': requestId,
    ...extra,
  };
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

describe('内部交易 N 收货商品映射 HTTP（PGlite + seed 演示租户）', () => {
  let test: TestDatabase;
  let app: FastifyInstance;
  let ownerCookie: string;
  let managerCookie: string;
  let warehouseCookie: string;

  let sequence = 0;
  let idSequence = 650000;
  function nextRequestId(prefix: string): string {
    sequence += 1;
    return `req-internal-map-${prefix}-${sequence}`;
  }
  function nextId(): string {
    idSequence += 1;
    return `01900000-0000-7000-8000-${idSequence.toString().padStart(12, '0')}`;
  }

  async function insertProduct(
    companyId: string,
    name: string,
    productNo: string | null = null,
  ): Promise<string> {
    const id = nextId();
    await test.database.query(
      `INSERT INTO product
         (id, tenant_id, company_id, product_no, name, aliases, unit)
       VALUES ($1, $2, $3, $4, $5, '{}', '件')`,
      [id, DEMO_IDS.tenantId, companyId, productNo, name],
    );
    return id;
  }

  async function insertBatch(
    companyId: string,
    productId: string,
    qty: string,
    lockedUnitCost: string,
  ): Promise<{ id: string; batchNo: string }> {
    const id = nextId();
    sequence += 1;
    const batchNo = `MAP-${sequence}`;
    await test.database.query(
      `INSERT INTO inventory_batch
         (id, tenant_id, company_id, product_id, batch_no, locked_unit_cost,
          inbound_qty, referenced_qty, in_transit_qty, pending_execution_qty, custodian_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, '0', '0', '0', $8)`,
      [
        id,
        DEMO_IDS.tenantId,
        companyId,
        productId,
        batchNo,
        lockedUnitCost,
        qty,
        DEMO_IDS.ownerEmployeeId,
      ],
    );
    return { id, batchNo };
  }

  async function createOrder(input: {
    readonly lines: readonly {
      readonly productId: string;
      readonly batchIds: readonly string[];
      readonly qty: string;
      readonly unitPrice: string;
    }[];
  }) {
    return app.inject({
      method: 'POST',
      url: '/api/v1/internal-trade-orders',
      headers: writeHeaders(ownerCookie, nextRequestId('create')),
      payload: {
        fromCompanyId: DEMO_IDS.companyId,
        toCompanyId: TO_COMPANY_ID,
        handlerId: DEMO_IDS.ownerEmployeeId,
        lines: input.lines.map((line) => ({
          ...line,
          amount: '1',
        })),
        internalPrice: '10',
      },
    });
  }

  async function createAndDispatch(input: {
    readonly lines: readonly {
      readonly productId: string;
      readonly batchIds: readonly string[];
      readonly qty: string;
      readonly unitPrice: string;
    }[];
  }): Promise<{ id: string; version: number }> {
    const created = await createOrder(input);
    expect(created.statusCode, created.body).toBe(201);
    const order = created.json() as { id: string; version: number };
    const dispatched = await app.inject({
      method: 'POST',
      url: `/api/v1/internal-trade-orders/${order.id}/dispatch`,
      headers: writeHeaders(ownerCookie, nextRequestId('dispatch'), {
        'if-match': `"${order.version}"`,
      }),
      payload: { confirm: true },
    });
    expect(dispatched.statusCode, dispatched.body).toBe(200);
    const body = dispatched.json() as { id: string; version: number };
    return { id: body.id, version: body.version };
  }

  async function receive(
    orderId: string,
    version: number,
    productMappings: readonly { sourceProductId: string; targetProductId: string }[],
    options: { cookie?: string; ifMatch?: string | null } = {},
  ) {
    const headers = writeHeaders(
      options.cookie ?? ownerCookie,
      nextRequestId('receive'),
      options.ifMatch === null
        ? {}
        : { 'if-match': options.ifMatch ?? `"${version}"` },
    );
    return app.inject({
      method: 'POST',
      url: `/api/v1/internal-trade-orders/${orderId}/receive`,
      headers,
      payload: { confirm: true, productMappings },
    });
  }

  async function splitBatches(orderId: string) {
    const result = await test.database.query<{
      id: string;
      company_id: string;
      product_id: string;
      batch_no: string;
      locked_unit_cost: string;
      inbound_qty: string;
      available_qty: string;
      split_from_batch_id: string;
      split_order_id: string;
    }>(
      `SELECT id::text AS id, company_id, product_id::text AS product_id, batch_no,
              trim_scale(locked_unit_cost) AS locked_unit_cost,
              trim_scale(inbound_qty) AS inbound_qty,
              trim_scale(available_qty) AS available_qty,
              split_from_batch_id::text AS split_from_batch_id,
              split_order_id::text AS split_order_id
         FROM inventory_batch
        WHERE tenant_id = $1 AND split_order_id = $2::uuid
        ORDER BY batch_no`,
      [DEMO_IDS.tenantId, orderId],
    );
    return result.rows;
  }

  beforeAll(async () => {
    test = await createTestDatabase();
    await seed(test.database);
    await test.database.query(
      `INSERT INTO company (id, tenant_id, name, code, level, status)
       VALUES ($1, $2, '收货映射验收接收公司', '0002', 1, '启用')
       ON CONFLICT (id) DO NOTHING`,
      [TO_COMPANY_ID, DEMO_IDS.tenantId],
    );
    // 让纯仓管（有 internal_trade.approve）也负责接收公司，验证非经手人的审批权限路径。
    await test.database.query(
      `INSERT INTO employee_company_position (tenant_id, employee_id, company_id, position_id)
       SELECT tenant_id, employee_id, $1::uuid, position_id
         FROM employee_company_position
        WHERE tenant_id = $2 AND employee_id = $3::uuid AND company_id = $4::uuid
       ON CONFLICT (employee_id, company_id, position_id) DO NOTHING`,
      [
        TO_COMPANY_ID,
        DEMO_IDS.tenantId,
        DEMO_IDS.warehouseEmployeeId,
        DEMO_IDS.companyId,
      ],
    );
    app = buildApp({
      config: testConfig({ publicBaseUrl: PUBLIC_BASE_URL }),
      database: test.database,
      requestIdFactory: () => 'req-fallback',
    });
    await app.ready();
    ownerCookie = await login(app, OWNER_PHONE, nextRequestId('login-owner'));
    managerCookie = await login(app, MANAGER_PHONE, nextRequestId('login-manager'));
    warehouseCookie = await login(app, WAREHOUSE_PHONE, nextRequestId('login-warehouse'));
  });

  afterAll(async () => {
    await app.close();
    await test.database.close();
  });

  it('发出批次 100 发 30 收货：接收公司列表 / 详情 / 导出可见，拆批可追溯且物理库存守恒', async () => {
    const senderProductName = `发出方商品-${nextId().slice(-6)}`;
    const targetProductName = `接收方商品-${nextId().slice(-6)}`;
    const senderProductId = await insertProduct(
      DEMO_IDS.companyId,
      senderProductName,
      'MAP-SRC-001',
    );
    const targetProductId = await insertProduct(TO_COMPANY_ID, targetProductName, 'MAP-DST-001');
    const sourceBatch = await insertBatch(DEMO_IDS.companyId, senderProductId, '100', '12.5');

    const order = await createAndDispatch({
      lines: [
        {
          productId: senderProductId,
          batchIds: [sourceBatch.id],
          qty: '30',
          unitPrice: '15',
        },
      ],
    });
    const beforeReceive = await test.database.query<{
      inbound_qty: string;
      in_transit_qty: string;
      available_qty: string;
    }>(
      `SELECT trim_scale(inbound_qty) AS inbound_qty,
              trim_scale(in_transit_qty) AS in_transit_qty,
              trim_scale(available_qty) AS available_qty
         FROM inventory_batch WHERE id = $1::uuid`,
      [sourceBatch.id],
    );
    expect(beforeReceive.rows[0]).toEqual({
      inbound_qty: '100',
      in_transit_qty: '30',
      available_qty: '70',
    });

    const received = await receive(order.id, order.version, [
      { sourceProductId: senderProductId, targetProductId },
    ]);
    expect(received.statusCode, received.body).toBe(200);
    expect(received.headers.etag).toBe('"3"');
    expect(received.json()).toMatchObject({ status: '已完成', version: 3 });

    const afterSource = await test.database.query<{
      company_id: string;
      product_id: string;
      inbound_qty: string;
      in_transit_qty: string;
      available_qty: string;
    }>(
      `SELECT company_id, product_id::text AS product_id,
              trim_scale(inbound_qty) AS inbound_qty,
              trim_scale(in_transit_qty) AS in_transit_qty,
              trim_scale(available_qty) AS available_qty
         FROM inventory_batch WHERE id = $1::uuid`,
      [sourceBatch.id],
    );
    expect(afterSource.rows[0]).toEqual({
      company_id: DEMO_IDS.companyId,
      product_id: senderProductId,
      inbound_qty: '70',
      in_transit_qty: '0',
      available_qty: '70',
    });

    const splits = await splitBatches(order.id);
    expect(splits).toHaveLength(1);
    const split = splits[0]!;
    expect(split).toMatchObject({
      company_id: TO_COMPANY_ID,
      product_id: targetProductId,
      locked_unit_cost: '12.5',
      inbound_qty: '30',
      available_qty: '30',
      split_from_batch_id: sourceBatch.id,
      split_order_id: order.id,
    });
    expect(split.batch_no).not.toBe(sourceBatch.batchNo);

    // N 单是所有权转移：总入库量必须守恒（70 + 30 = 100），且不写物理出入库流水。
    const conservation = await test.database.query<{ total: string; flows: number }>(
      `SELECT trim_scale(COALESCE((SELECT SUM(inbound_qty) FROM inventory_batch
                                    WHERE tenant_id = $1 AND id IN ($2::uuid, $3::uuid)), 0)) AS total,
              (SELECT count(*)::int FROM inventory_flow
                WHERE tenant_id = $1 AND batch_id IN ($2::uuid, $3::uuid)) AS flows`,
      [DEMO_IDS.tenantId, sourceBatch.id, split.id],
    );
    expect(conservation.rows[0]).toEqual({ total: '100', flows: 0 });

    // 同事务结算草稿：成本按实际转司数量 × 锁价，销售金额来自单据行。
    const drafts = await test.database.query<{
      company_id: string;
      total_sale_amount: string;
      total_cost_amount: string;
    }>(
      `SELECT company_id,
              trim_scale(total_sale_amount) AS total_sale_amount,
              trim_scale(total_cost_amount) AS total_cost_amount
         FROM settlement_order
        WHERE source_doc_type = 'N' AND source_doc_id = $1::uuid`,
      [order.id],
    );
    expect(drafts.rows).toEqual([
      {
        company_id: TO_COMPANY_ID,
        total_sale_amount: '450',
        total_cost_amount: '375',
      },
    ]);

    // 接收公司列表：按接收公司过滤能看到；按接收方商品名也能搜到。
    const list = await app.inject({
      method: 'GET',
      url: `/api/v1/inventory/batches?companyId=${TO_COMPANY_ID}&keyword=${encodeURIComponent(targetProductName)}`,
      headers: readHeaders(ownerCookie, nextRequestId('recipient-list')),
    });
    expect(list.statusCode, list.body).toBe(200);
    const items = (list.json() as { items: InventoryBatch[] }).items;
    expect(items.map((item) => item.id)).toContain(split.id);
    const visibleSplit = items.find((item) => item.id === split.id)!;
    expect(visibleSplit).toMatchObject({
      companyId: TO_COMPANY_ID,
      productId: targetProductId,
      batchNo: split.batch_no,
    });
    expect(Number(visibleSplit.inboundQty)).toBe(30);
    expect(Number(visibleSplit.availableQty)).toBe(30);

    // 接收公司详情：商品名来自接收公司商品，并保留原批 + N 单追溯。
    const detail = await app.inject({
      method: 'GET',
      url: `/api/v1/inventory/batches/${split.id}`,
      headers: readHeaders(ownerCookie, nextRequestId('recipient-detail')),
    });
    expect(detail.statusCode, detail.body).toBe(200);
    expect(detail.json()).toMatchObject({
      id: split.id,
      companyId: TO_COMPANY_ID,
      productId: targetProductId,
      productName: targetProductName,
      splitFromBatchId: sourceBatch.id,
      splitOrderId: order.id,
    } satisfies Partial<InventoryBatchDetail>);

    // 接收公司导出：CSV 必须含新批次与接收公司商品名。
    const exported = await app.inject({
      method: 'GET',
      url: `/api/v1/inventory/batches/export?companyId=${TO_COMPANY_ID}`,
      headers: readHeaders(ownerCookie, nextRequestId('recipient-export')),
    });
    expect(exported.statusCode, exported.body).toBe(200);
    expect(exported.body).toContain(split.batch_no);
    expect(exported.body).toContain(targetProductName);
    expect(exported.body).not.toContain(sourceBatch.batchNo);

    // 发出公司列表只剩原批 70；新批属于接收公司，不重复出现在发出公司读路径。
    const senderList = await app.inject({
      method: 'GET',
      url: `/api/v1/inventory/batches?companyId=${DEMO_IDS.companyId}&keyword=${encodeURIComponent(senderProductName)}`,
      headers: readHeaders(ownerCookie, nextRequestId('sender-list')),
    });
    expect(senderList.statusCode).toBe(200);
    expect(
      (senderList.json() as { items: InventoryBatch[] }).items.map((item) => item.id),
    ).toEqual([sourceBatch.id]);
  });

  it('同名同编号也不自动合并：可显式映射已有商品，也可经现有商品接口确认新建后映射', async () => {
    const sameName = `同名商品-${nextId().slice(-6)}`;
    const senderProductId = await insertProduct(DEMO_IDS.companyId, sameName, 'SAME-001');
    const existingTargetId = await insertProduct(TO_COMPANY_ID, sameName, 'SAME-001');
    const sourceBatch = await insertBatch(DEMO_IDS.companyId, senderProductId, '20', '10');
    const order = await createAndDispatch({
      lines: [{ productId: senderProductId, batchIds: [sourceBatch.id], qty: '5', unitPrice: '12' }],
    });

    const beforeProducts = await test.database.query<{ count: number }>(
      `SELECT count(*)::int AS count FROM product WHERE tenant_id = $1 AND name = $2`,
      [DEMO_IDS.tenantId, sameName],
    );
    const received = await receive(order.id, order.version, [
      { sourceProductId: senderProductId, targetProductId: existingTargetId },
    ]);
    expect(received.statusCode, received.body).toBe(200);
    const [split] = await splitBatches(order.id);
    expect(split?.product_id).toBe(existingTargetId);
    const afterProducts = await test.database.query<{ count: number }>(
      `SELECT count(*)::int AS count FROM product WHERE tenant_id = $1 AND name = $2`,
      [DEMO_IDS.tenantId, sameName],
    );
    expect(afterProducts.rows[0]?.count).toBe(beforeProducts.rows[0]?.count);

    // 无对应商品时：用户通过现有商品接口确认新建，再显式映射新商品 id。
    const newName = `确认新建目标商品-${nextId().slice(-6)}`;
    const senderProductId2 = await insertProduct(DEMO_IDS.companyId, newName, null);
    const sourceBatch2 = await insertBatch(DEMO_IDS.companyId, senderProductId2, '8', '6');
    const order2 = await createAndDispatch({
      lines: [{ productId: senderProductId2, batchIds: [sourceBatch2.id], qty: '3', unitPrice: '9' }],
    });
    const createdProduct = await app.inject({
      method: 'POST',
      url: '/api/v1/products',
      headers: writeHeaders(ownerCookie, nextRequestId('create-target-product')),
      payload: { companyId: TO_COMPANY_ID, name: newName, unit: '件' },
    });
    expect(createdProduct.statusCode, createdProduct.body).toBe(201);
    const targetProductId = (createdProduct.json() as { id: string }).id;

    const received2 = await receive(order2.id, order2.version, [
      { sourceProductId: senderProductId2, targetProductId },
    ]);
    expect(received2.statusCode, received2.body).toBe(200);
    const [split2] = await splitBatches(order2.id);
    expect(split2).toMatchObject({
      company_id: TO_COMPANY_ID,
      product_id: targetProductId,
      inbound_qty: '3',
    });
    const createdRows = await test.database.query<{ company_id: string; count: number }>(
      `SELECT company_id, count(*)::int AS count FROM product
        WHERE tenant_id = $1 AND name = $2 GROUP BY company_id`,
      [DEMO_IDS.tenantId, newName],
    );
    expect(createdRows.rows).toEqual(
      expect.arrayContaining([
        { company_id: DEMO_IDS.companyId, count: 1 },
        { company_id: TO_COMPANY_ID, count: 1 },
      ]),
    );
    expect(createdRows.rows).toHaveLength(2);
  });

  it('缺失 / 重复 / 未知 / 跨公司 / 已合并映射与无权收货都整笔失败，不写错误库存或结算', async () => {
    const senderProductId = await insertProduct(
      DEMO_IDS.companyId,
      `检查商品-${nextId().slice(-6)}`,
      null,
    );
    const otherSenderProductId = await insertProduct(
      DEMO_IDS.companyId,
      `检查商品B-${nextId().slice(-6)}`,
      null,
    );
    const unknownSenderProductId = await insertProduct(
      DEMO_IDS.companyId,
      `检查商品C-${nextId().slice(-6)}`,
      null,
    );
    const targetProductId = await insertProduct(
      TO_COMPANY_ID,
      `检查目标-${nextId().slice(-6)}`,
      null,
    );
    const targetProductId2 = await insertProduct(
      TO_COMPANY_ID,
      `检查目标B-${nextId().slice(-6)}`,
      null,
    );
    const mergedTargetId = await insertProduct(
      TO_COMPANY_ID,
      `已合并目标-${nextId().slice(-6)}`,
      null,
    );
    await test.database.query(`UPDATE product SET merged_into_id = $1::uuid WHERE id = $2::uuid`, [
      targetProductId,
      mergedTargetId,
    ]);
    const sourceBatch = await insertBatch(DEMO_IDS.companyId, senderProductId, '50', '10');
    const sourceBatch2 = await insertBatch(DEMO_IDS.companyId, otherSenderProductId, '30', '10');
    const order = await createAndDispatch({
      lines: [
        { productId: senderProductId, batchIds: [sourceBatch.id], qty: '10', unitPrice: '15' },
        { productId: otherSenderProductId, batchIds: [sourceBatch2.id], qty: '5', unitPrice: '15' },
      ],
    });

    const snapshot = async () => {
      const source = await test.database.query<{ inbound_qty: string; in_transit_qty: string }>(
        `SELECT trim_scale(inbound_qty) AS inbound_qty,
                trim_scale(in_transit_qty) AS in_transit_qty
           FROM inventory_batch WHERE id = $1::uuid`,
        [sourceBatch.id],
      );
      const source2 = await test.database.query<{ inbound_qty: string; in_transit_qty: string }>(
        `SELECT trim_scale(inbound_qty) AS inbound_qty,
                trim_scale(in_transit_qty) AS in_transit_qty
           FROM inventory_batch WHERE id = $1::uuid`,
        [sourceBatch2.id],
      );
      const splits = await splitBatches(order.id);
      const drafts = await test.database.query<{ count: number }>(
        `SELECT count(*)::int AS count FROM settlement_order
          WHERE source_doc_type = 'N' AND source_doc_id = $1::uuid`,
        [order.id],
      );
      const status = await test.database.query<{ status: string; version: number }>(
        `SELECT status, version FROM internal_trade_order WHERE id = $1::uuid`,
        [order.id],
      );
      return {
        source: source.rows[0],
        source2: source2.rows[0],
        splitCount: splits.length,
        draftCount: drafts.rows[0]?.count,
        order: status.rows[0],
      };
    };
    const baseline = {
      source: { inbound_qty: '50', in_transit_qty: '10' },
      source2: { inbound_qty: '30', in_transit_qty: '5' },
      splitCount: 0,
      draftCount: 0,
      order: { status: '在途', version: 2 },
    };
    expect(await snapshot()).toEqual(baseline);

    const complete = [
      { sourceProductId: senderProductId, targetProductId },
      { sourceProductId: otherSenderProductId, targetProductId: targetProductId2 },
    ];

    const noMapping = await app.inject({
      method: 'POST',
      url: `/api/v1/internal-trade-orders/${order.id}/receive`,
      headers: writeHeaders(ownerCookie, nextRequestId('receive-no-mapping'), {
        'if-match': '"2"',
      }),
      payload: { confirm: true },
    });
    expect(noMapping.statusCode).toBe(422);
    expect(noMapping.json()).toMatchObject({
      code: 'VALIDATION_FAILED',
      details: { field: 'productMappings', reason: 'MISSING_PRODUCT_MAPPING' },
    });
    expect((noMapping.json() as { message: string }).message).toContain('刷新客户端');
    expect((noMapping.json() as { message: string }).message).toContain('接收公司对应商品');
    expect((noMapping.json() as { message: string }).message).not.toContain('同名');
    expect(await snapshot()).toEqual(baseline);

    const missingOneOfTwo = await receive(order.id, order.version, [complete[0]!]);
    expect(missingOneOfTwo.statusCode).toBe(422);
    expect(missingOneOfTwo.json()).toMatchObject({
      code: 'VALIDATION_FAILED',
      details: { field: 'productMappings', reason: 'MISSING_PRODUCT_MAPPING' },
    });

    // 重现旧缺陷：直接拿发出公司商品 id 当目标（即使 id 合法）必须被拒。
    const wrongCompany = await receive(order.id, order.version, [
      complete[0]!,
      { sourceProductId: otherSenderProductId, targetProductId: otherSenderProductId },
    ]);
    expect(wrongCompany.statusCode).toBe(422);
    expect(wrongCompany.json()).toMatchObject({
      code: 'VALIDATION_FAILED',
      details: { field: 'productMappings', reason: 'INVALID_TARGET_PRODUCT' },
    });
    expect(await snapshot()).toEqual(baseline);

    const merged = await receive(order.id, order.version, [
      complete[0]!,
      { sourceProductId: otherSenderProductId, targetProductId: mergedTargetId },
    ]);
    expect(merged.statusCode).toBe(422);
    expect(merged.json()).toMatchObject({
      code: 'VALIDATION_FAILED',
      details: { field: 'productMappings', reason: 'MERGED_TARGET_PRODUCT' },
    });

    const unknownSource = await receive(order.id, order.version, [
      ...complete,
      { sourceProductId: unknownSenderProductId, targetProductId },
    ]);
    expect(unknownSource.statusCode).toBe(422);
    expect(unknownSource.json()).toMatchObject({
      code: 'VALIDATION_FAILED',
      details: { reason: 'UNKNOWN_SOURCE_PRODUCT' },
    });

    const duplicateSource = await receive(order.id, order.version, [
      complete[0]!,
      complete[1]!,
      { sourceProductId: senderProductId, targetProductId },
    ]);
    expect(duplicateSource.statusCode).toBe(422);
    expect(duplicateSource.json()).toMatchObject({
      code: 'VALIDATION_FAILED',
      details: { reason: 'DUPLICATE_SOURCE_MAPPING' },
    });

    const duplicateTarget = await receive(order.id, order.version, [
      complete[0]!,
      { sourceProductId: otherSenderProductId, targetProductId },
    ]);
    expect(duplicateTarget.statusCode).toBe(422);
    expect(duplicateTarget.json()).toMatchObject({
      code: 'VALIDATION_FAILED',
      details: { reason: 'DUPLICATE_TARGET_MAPPING' },
    });
    expect(await snapshot()).toEqual(baseline);

    const noPermission = await receive(order.id, order.version, complete, {
      cookie: managerCookie,
    });
    // 经理不是本单经手人且没有 internal_trade.approve；不能借 create/update 收货。
    expect(noPermission.statusCode).toBe(403);
    expect(noPermission.json()).toMatchObject({ code: 'FORBIDDEN' });

    const noIfMatch = await receive(order.id, order.version, complete, { ifMatch: null });
    expect(noIfMatch.statusCode).toBe(428);
    expect(noIfMatch.json()).toMatchObject({ code: 'PRECONDITION_REQUIRED' });

    const stale = await receive(order.id, order.version, complete, { ifMatch: '"9"' });
    expect(stale.statusCode).toBe(409);
    expect(stale.json()).toMatchObject({ code: 'VERSION_CONFLICT' });

    // 仓管有 approve scope 可正常收货；两种源商品各自落到自己的目标商品。
    const ok = await receive(order.id, order.version, complete, { cookie: warehouseCookie });
    expect(ok.statusCode, ok.body).toBe(200);
    expect(ok.json()).toMatchObject({ status: '已完成', version: 3 });
    const splits = await splitBatches(order.id);
    expect(splits).toHaveLength(2);
    expect(
      splits.map((row) => ({
        from: row.split_from_batch_id,
        product: row.product_id,
        qty: row.inbound_qty,
      })),
    ).toEqual(
      expect.arrayContaining([
        { from: sourceBatch.id, product: targetProductId, qty: '10' },
        { from: sourceBatch2.id, product: targetProductId2, qty: '5' },
      ]),
    );
  });

  it('双批次 + 同源多批次：逐批拆分并保留各自原批，重复到货确认不会重复拆批或重复生成结算', async () => {
    const senderProductId = await insertProduct(
      DEMO_IDS.companyId,
      `双批商品-${nextId().slice(-6)}`,
      null,
    );
    const targetProductId = await insertProduct(
      TO_COMPANY_ID,
      `双批目标-${nextId().slice(-6)}`,
      null,
    );
    const batchA = await insertBatch(DEMO_IDS.companyId, senderProductId, '60', '10');
    const batchB = await insertBatch(DEMO_IDS.companyId, senderProductId, '40', '20');
    const order = await createAndDispatch({
      lines: [
        {
          productId: senderProductId,
          batchIds: [batchA.id, batchB.id],
          qty: '50',
          unitPrice: '25',
        },
      ],
    });

    const received = await receive(order.id, order.version, [
      { sourceProductId: senderProductId, targetProductId },
    ]);
    expect(received.statusCode, received.body).toBe(200);

    const sourceRows = await test.database.query<{
      id: string;
      inbound_qty: string;
      in_transit_qty: string;
    }>(
      `SELECT id::text AS id, trim_scale(inbound_qty) AS inbound_qty,
              trim_scale(in_transit_qty) AS in_transit_qty
         FROM inventory_batch
        WHERE id IN ($1::uuid, $2::uuid)
        ORDER BY id`,
      [batchA.id, batchB.id],
    );
    expect(sourceRows.rows).toEqual([
      { id: batchA.id, inbound_qty: '35', in_transit_qty: '0' },
      { id: batchB.id, inbound_qty: '15', in_transit_qty: '0' },
    ]);
    const splits = await splitBatches(order.id);
    expect(splits).toHaveLength(2);
    expect(
      splits.map((row) => ({
        from: row.split_from_batch_id,
        qty: row.inbound_qty,
        cost: row.locked_unit_cost,
        product: row.product_id,
      })),
    ).toEqual(
      expect.arrayContaining([
        { from: batchA.id, qty: '25', cost: '10', product: targetProductId },
        { from: batchB.id, qty: '25', cost: '20', product: targetProductId },
      ]),
    );
    const totalStock = await test.database.query<{ total: string }>(
      `SELECT trim_scale(SUM(inbound_qty)) AS total
         FROM inventory_batch
        WHERE tenant_id = $1 AND id = ANY($2::uuid[])`,
      [DEMO_IDS.tenantId, [batchA.id, batchB.id, ...splits.map((row) => row.id)]],
    );
    expect(totalStock.rows[0]?.total).toBe('100');

    // 重复提交同一 If-Match（模拟客户端重试 / 并发后到者）：只读状态已推进，拒绝且零副作用。
    const duplicate = await receive(order.id, order.version, [
      { sourceProductId: senderProductId, targetProductId },
    ]);
    expect(duplicate.statusCode).toBe(409);
    expect(duplicate.json()).toMatchObject({ code: 'VERSION_CONFLICT' });
    expect(await splitBatches(order.id)).toHaveLength(2);
    const drafts = await test.database.query<{ count: number }>(
      `SELECT count(*)::int AS count FROM settlement_order
        WHERE source_doc_type = 'N' AND source_doc_id = $1::uuid`,
      [order.id],
    );
    expect(drafts.rows[0]?.count).toBe(1);

    const receiverList = await app.inject({
      method: 'GET',
      url: `/api/v1/inventory/batches?companyId=${TO_COMPANY_ID}&keyword=${encodeURIComponent(splits[0]!.batch_no)}`,
      headers: readHeaders(ownerCookie, nextRequestId('dual-receiver-list')),
    });
    expect(receiverList.statusCode).toBe(200);
    expect(
      (receiverList.json() as { items: InventoryBatch[] }).items.map((item) => item.id),
    ).toEqual([splits[0]!.id]);
  });

});
