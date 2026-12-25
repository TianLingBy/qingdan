import { AppError } from '@qingdan/contracts';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { withTenant } from '../../../platform/auth/tenant-context.js';
import { DEMO_IDS, seed } from '../../../platform/db/seed.js';
import {
  createTestDatabase,
  type TestDatabase,
} from '../../../testing/pglite.js';
import { inventoryServices } from './ports.js';
import {
  createBatch,
  inspectBatches,
  transferBatches,
  type CreateBatchCommand,
} from './stock-flow.js';

const OTHER_COMPANY_ID = '01900000-0000-7000-8000-000000000099';
const PRODUCT_ID = '01900000-0000-7000-8000-000000000101';
const OTHER_PRODUCT_ID = '01900000-0000-7000-8000-000000000102';
const SOURCE_DOC_ID = '01900000-0000-7000-8000-000000000111';
const TRADE_ORDER_ID = '01900000-0000-7000-8000-000000000121';
const SECOND_TRADE_ORDER_ID = '01900000-0000-7000-8000-000000000122';

const BASE_COMMAND: CreateBatchCommand = {
  tenantId: DEMO_IDS.tenantId,
  companyId: DEMO_IDS.companyId,
  productId: PRODUCT_ID,
  qty: '12.5',
  lockedUnitCost: '8.25',
  custodianId: DEMO_IDS.ownerEmployeeId,
  handledBy: DEMO_IDS.warehouseEmployeeId,
  sourceDocType: 'A',
  sourceDocId: SOURCE_DOC_ID,
};

async function insertProduct(
  test: TestDatabase,
  id: string,
  companyId: string,
  productNo: string,
  name: string,
): Promise<void> {
  await test.database.query(
    `INSERT INTO product
       (id, tenant_id, company_id, product_no, name, aliases, specification, unit)
     VALUES ($1, $2, $3, $4, $5, '{}', NULL, '件')`,
    [id, DEMO_IDS.tenantId, companyId, productNo, name],
  );
}

async function countRows(
  test: TestDatabase,
  table: 'inventory_batch' | 'inventory_flow',
): Promise<number> {
  const result = await test.database.query<{ count: number }>(
    `SELECT count(*)::int AS count FROM ${table} WHERE tenant_id = $1`,
    [DEMO_IDS.tenantId],
  );
  return result.rows[0]?.count ?? 0;
}

async function expectAppError(
  promise: Promise<unknown>,
  code: string,
): Promise<void> {
  await expect(promise).rejects.toBeInstanceOf(AppError);
  await expect(promise).rejects.toMatchObject({ code });
}

describe('inventory createBatch（#136 / #137）', () => {
  let test: TestDatabase;

  beforeAll(async () => {
    test = await createTestDatabase();
    await seed(test.database);
    await test.database.query(
      `INSERT INTO company (id, tenant_id, name, code, level, status)
       VALUES ($1, $2, '第二公司', '0002', 1, '启用')`,
      [OTHER_COMPANY_ID, DEMO_IDS.tenantId],
    );
    // D112：拆批新批的 split_order_id 有外键，先落两张真实 N 单做追溯对象。
    await test.database.query(
      `INSERT INTO internal_trade_order
         (id, tenant_id, company_id, from_company_id, to_company_id, order_no,
          handler_id, status, internal_price)
       VALUES ($1, $2, $3, $3, $4, 'N-SPLIT-UNIT-0001', $5, '已完成', '10'),
              ($6, $2, $3, $3, $4, 'N-SPLIT-UNIT-0002', $5, '已完成', '10')`,
      [
        TRADE_ORDER_ID,
        DEMO_IDS.tenantId,
        DEMO_IDS.companyId,
        OTHER_COMPANY_ID,
        DEMO_IDS.ownerEmployeeId,
        SECOND_TRADE_ORDER_ID,
      ],
    );
    await insertProduct(
      test,
      PRODUCT_ID,
      DEMO_IDS.companyId,
      'P-001',
      '成品苹果',
    );
    await insertProduct(
      test,
      OTHER_PRODUCT_ID,
      OTHER_COMPANY_ID,
      'P-002',
      '二司商品',
    );
  }, 60_000);

  afterAll(async () => {
    await test.database.close();
  });

  // 拆批测试会在共享库留下接收方新批；每个用例后清掉，避免下一用例按单号反查出多条。
  afterEach(async () => {
    await test.database.query(
      `DELETE FROM inventory_batch
        WHERE tenant_id = $1 AND split_from_batch_id IS NOT NULL`,
      [DEMO_IDS.tenantId],
    );
  });

  it('同事务创建批次与正数入库流水，返回服务端批号和保管人', async () => {
    const receipt = await withTenant(test.database, DEMO_IDS.tenantId, (tx) =>
      createBatch(tx, BASE_COMMAND),
    );

    expect(receipt.batchNo).toMatch(/^PB-0001-\d{8}-0001$/);
    expect(receipt).toMatchObject({
      availableQty: '12.5',
      custodianId: DEMO_IDS.ownerEmployeeId,
    });

    const batch = await test.database.query<{
      product_id: string;
      batch_no: string;
      locked_unit_cost: string;
      inbound_qty: string;
      available_qty: string;
      custodian_id: string;
    }>(
      `SELECT product_id,
              batch_no,
              trim_scale(locked_unit_cost) AS locked_unit_cost,
              trim_scale(inbound_qty) AS inbound_qty,
              trim_scale(available_qty) AS available_qty,
              custodian_id
         FROM inventory_batch
        WHERE id = $1::uuid`,
      [receipt.batchId],
    );
    expect(batch.rows[0]).toEqual({
      product_id: PRODUCT_ID,
      batch_no: receipt.batchNo,
      locked_unit_cost: '8.25',
      inbound_qty: '12.5',
      available_qty: '12.5',
      custodian_id: DEMO_IDS.ownerEmployeeId,
    });

    const flows = await test.database.query<{
      delta: string;
      source_doc_type: string;
      source_doc_id: string;
      handled_by: string;
    }>(
      `SELECT trim_scale(delta) AS delta, source_doc_type, source_doc_id, handled_by
         FROM inventory_flow
        WHERE batch_id = $1::uuid`,
      [receipt.batchId],
    );
    expect(flows.rows).toEqual([
      {
        delta: '12.5',
        source_doc_type: 'A',
        source_doc_id: SOURCE_DOC_ID,
        handled_by: DEMO_IDS.warehouseEmployeeId,
      },
    ]);
  });

  it('批号按公司月流水原子递增，不重复', async () => {
    const [first, second] = await Promise.all([
      withTenant(test.database, DEMO_IDS.tenantId, (tx) =>
        createBatch(tx, {
          ...BASE_COMMAND,
          qty: '1',
          sourceDocId: SOURCE_DOC_ID,
        }),
      ),
      withTenant(test.database, DEMO_IDS.tenantId, (tx) =>
        createBatch(tx, {
          ...BASE_COMMAND,
          qty: '1',
          sourceDocId: SOURCE_DOC_ID,
        }),
      ),
    ]);

    expect(first.batchNo).not.toBe(second.batchNo);
    expect([first.batchNo, second.batchNo].sort()).toEqual([
      expect.stringMatching(/^PB-0001-\d{8}-0002$/),
      expect.stringMatching(/^PB-0001-\d{8}-0003$/),
    ]);
  });

  it('StockFlowPort.createBatch 已接线到真实库存服务', async () => {
    const receipt = await withTenant(test.database, DEMO_IDS.tenantId, (tx) =>
      inventoryServices.stockFlow!.createBatch(tx, BASE_COMMAND),
    );

    expect(receipt.batchNo).toMatch(/^PB-0001-\d{8}-\d{4}$/);
    expect(receipt).toMatchObject({
      availableQty: '12.5',
      custodianId: DEMO_IDS.ownerEmployeeId,
    });
  });

  it('商品必须属于同一租户与公司', async () => {
    const before = await countRows(test, 'inventory_batch');
    await expectAppError(
      withTenant(test.database, DEMO_IDS.tenantId, (tx) =>
        createBatch(tx, { ...BASE_COMMAND, productId: OTHER_PRODUCT_ID }),
      ),
      'VALIDATION_FAILED',
    );
    expect(await countRows(test, 'inventory_batch')).toBe(before);
  });

  it('数量必须大于 0，锁定单价不得为负，校验失败不落批次或流水', async () => {
    const beforeBatches = await countRows(test, 'inventory_batch');
    const beforeFlows = await countRows(test, 'inventory_flow');

    await expectAppError(
      withTenant(test.database, DEMO_IDS.tenantId, (tx) =>
        createBatch(tx, { ...BASE_COMMAND, qty: '0' }),
      ),
      'VALIDATION_FAILED',
    );
    await expectAppError(
      withTenant(test.database, DEMO_IDS.tenantId, (tx) =>
        createBatch(tx, { ...BASE_COMMAND, lockedUnitCost: '-0.01' }),
      ),
      'VALIDATION_FAILED',
    );

    expect(await countRows(test, 'inventory_batch')).toBe(beforeBatches);
    expect(await countRows(test, 'inventory_flow')).toBe(beforeFlows);
  });

  it('调用方事务失败时批次、流水与取号一起回滚', async () => {
    const beforeBatches = await countRows(test, 'inventory_batch');
    const beforeFlows = await countRows(test, 'inventory_flow');

    await expect(
      withTenant(test.database, DEMO_IDS.tenantId, async (tx) => {
        await createBatch(tx, { ...BASE_COMMAND, qty: '3' });
        throw new Error('force rollback');
      }),
    ).rejects.toThrow('force rollback');

    expect(await countRows(test, 'inventory_batch')).toBe(beforeBatches);
    expect(await countRows(test, 'inventory_flow')).toBe(beforeFlows);
  });
  it('returns batch number, available quantity and locked unit cost for the requested company', async () => {
    const created = await withTenant(test.database, DEMO_IDS.tenantId, (tx) =>
      createBatch(tx, BASE_COMMAND),
    );
    const result = await inspectBatches(test.database, {
      tenantId: DEMO_IDS.tenantId,
      companyId: DEMO_IDS.companyId,
      batchIds: [created.batchId],
    });

    expect(result).toHaveLength(1);
    expect(result[0]).toMatchObject({
      batchId: created.batchId,
      availableQty: '12.5',
      lockedUnitCost: '8.25',
    });
  });

  it('rejects a batch belonging to another company', async () => {
    const created = await withTenant(test.database, DEMO_IDS.tenantId, (tx) =>
      createBatch(tx, BASE_COMMAND),
    );
    await expect(
      inspectBatches(test.database, {
        tenantId: DEMO_IDS.tenantId,
        companyId: OTHER_COMPANY_ID,
        batchIds: [created.batchId],
      }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('P1-02 拆批：只扣本单数量，原批号/归属/可用余量不动，接收公司得到唯一新批号', async () => {
    const created = await withTenant(test.database, DEMO_IDS.tenantId, (tx) =>
      createBatch(tx, BASE_COMMAND),
    );
    await test.database.query(
      `UPDATE inventory_batch SET in_transit_qty = 5, outbound_transit_qty = 5
        WHERE id = $1::uuid AND company_id = $2::uuid`,
      [created.batchId, DEMO_IDS.companyId],
    );

    await withTenant(test.database, DEMO_IDS.tenantId, (tx) =>
      transferBatches(tx, {
        tenantId: DEMO_IDS.tenantId,
        fromCompanyId: DEMO_IDS.companyId,
        toCompanyId: OTHER_COMPANY_ID,
        transfers: [{ batchId: created.batchId, qty: '5', productId: OTHER_PRODUCT_ID }],
        orderId: TRADE_ORDER_ID,
      }),
    );

    const from = await test.database.query<{
      company_id: string;
      batch_no: string;
      inbound_qty: string;
      in_transit_qty: string;
      available_qty: string;
      split_from_batch_id: string | null;
      split_order_id: string | null;
    }>(
      `SELECT company_id, batch_no,
              trim_scale(inbound_qty) AS inbound_qty,
              trim_scale(in_transit_qty) AS in_transit_qty,
              trim_scale(available_qty) AS available_qty,
              split_from_batch_id::text AS split_from_batch_id,
              split_order_id::text AS split_order_id
         FROM inventory_batch WHERE id = $1::uuid`,
      [created.batchId],
    );
    expect(from.rows[0]).toEqual({
      company_id: DEMO_IDS.companyId,
      batch_no: created.batchNo,
      inbound_qty: '7.5',
      in_transit_qty: '0',
      available_qty: '7.5',
      split_from_batch_id: null,
      split_order_id: null,
    });

    const to = await test.database.query<{
      id: string;
      company_id: string;
      product_id: string;
      batch_no: string;
      locked_unit_cost: string;
      inbound_qty: string;
      available_qty: string;
      custodian_id: string;
      split_from_batch_id: string;
      split_order_id: string;
    }>(
      `SELECT id::text AS id, company_id, product_id::text AS product_id, batch_no,
              trim_scale(locked_unit_cost) AS locked_unit_cost,
              trim_scale(inbound_qty) AS inbound_qty,
              trim_scale(available_qty) AS available_qty,
              custodian_id::text AS custodian_id,
              split_from_batch_id::text AS split_from_batch_id,
              split_order_id::text AS split_order_id
         FROM inventory_batch
        WHERE tenant_id = $1 AND split_from_batch_id = $2::uuid`,
      [DEMO_IDS.tenantId, created.batchId],
    );
    expect(to.rows).toHaveLength(1);
    const newBatch = to.rows[0]!;
    expect(newBatch).toMatchObject({
      company_id: OTHER_COMPANY_ID,
      product_id: OTHER_PRODUCT_ID,
      locked_unit_cost: '8.25',
      inbound_qty: '5',
      available_qty: '5',
      custodian_id: DEMO_IDS.ownerEmployeeId,
      split_from_batch_id: created.batchId,
      split_order_id: TRADE_ORDER_ID,
    });
    expect(newBatch.batch_no).toMatch(/^PB-0002-\d{8}-\d{4}$/);
    expect(newBatch.batch_no).not.toBe(created.batchNo);

    const byOrder = await test.database.query<{ id: string }>(
      `SELECT id::text AS id FROM inventory_batch
        WHERE tenant_id = $1 AND split_order_id = $2::uuid`,
      [DEMO_IDS.tenantId, TRADE_ORDER_ID],
    );
    expect(byOrder.rows.map((row) => row.id)).toEqual([newBatch.id]);

    // N 单是所有权转移，不写物理出入库流水：原批仍只有建批那一条，新批 0 条。
    const flows = await test.database.query<{ batch_id: string; total: string }>(
      `SELECT batch_id::text AS batch_id, count(*)::text AS total
         FROM inventory_flow
        WHERE batch_id = ANY($1::uuid[])
        GROUP BY batch_id`,
      [[created.batchId, newBatch.id]],
    );
    expect(flows.rows).toEqual([{ batch_id: created.batchId, total: '1' }]);
  });

  it('P1-02 同源两单分别收货：批次号唯一、数量与追溯互不串单', async () => {
    const created = await withTenant(test.database, DEMO_IDS.tenantId, (tx) =>
      createBatch(tx, { ...BASE_COMMAND, qty: '100' }),
    );
    await test.database.query(
      `UPDATE inventory_batch SET in_transit_qty = 15, outbound_transit_qty = 15
        WHERE id = $1::uuid AND company_id = $2::uuid`,
      [created.batchId, DEMO_IDS.companyId],
    );

    for (const [orderId, qty] of [
      [TRADE_ORDER_ID, '10'],
      [SECOND_TRADE_ORDER_ID, '5'],
    ] as const) {
      await withTenant(test.database, DEMO_IDS.tenantId, (tx) =>
        transferBatches(tx, {
          tenantId: DEMO_IDS.tenantId,
          fromCompanyId: DEMO_IDS.companyId,
          toCompanyId: OTHER_COMPANY_ID,
          transfers: [{ batchId: created.batchId, qty, productId: OTHER_PRODUCT_ID }],
          orderId,
        }),
      );
    }

    const from = await test.database.query<{
      company_id: string;
      batch_no: string;
      inbound_qty: string;
      in_transit_qty: string;
      available_qty: string;
    }>(
      `SELECT company_id, batch_no,
              trim_scale(inbound_qty) AS inbound_qty,
              trim_scale(in_transit_qty) AS in_transit_qty,
              trim_scale(available_qty) AS available_qty
         FROM inventory_batch WHERE id = $1::uuid`,
      [created.batchId],
    );
    expect(from.rows[0]).toEqual({
      company_id: DEMO_IDS.companyId,
      batch_no: created.batchNo,
      inbound_qty: '85',
      in_transit_qty: '0',
      available_qty: '85',
    });

    const splitBatches = await test.database.query<{
      batch_no: string;
      inbound_qty: string;
      split_order_id: string;
    }>(
      `SELECT batch_no,
              trim_scale(inbound_qty) AS inbound_qty,
              split_order_id::text AS split_order_id
         FROM inventory_batch
        WHERE tenant_id = $1 AND split_from_batch_id = $2::uuid
        ORDER BY inbound_qty`,
      [DEMO_IDS.tenantId, created.batchId],
    );
    expect(splitBatches.rows).toEqual([
      { batch_no: expect.stringMatching(/^PB-0002-\d{8}-\d{4}$/), inbound_qty: '5', split_order_id: SECOND_TRADE_ORDER_ID },
      { batch_no: expect.stringMatching(/^PB-0002-\d{8}-\d{4}$/), inbound_qty: '10', split_order_id: TRADE_ORDER_ID },
    ]);
    expect(new Set(splitBatches.rows.map((row) => row.batch_no)).size).toBe(2);

    for (const [orderId, qty] of [
      [TRADE_ORDER_ID, '10'],
      [SECOND_TRADE_ORDER_ID, '5'],
    ] as const) {
      const byOrder = await test.database.query<{ inbound_qty: string }>(
        `SELECT trim_scale(inbound_qty) AS inbound_qty
           FROM inventory_batch
          WHERE tenant_id = $1 AND split_order_id = $2::uuid`,
        [DEMO_IDS.tenantId, orderId],
      );
      expect(byOrder.rows).toEqual([{ inbound_qty: qty }]);
    }
  });

  it('P1-02 拆批目标商品必须属于接收公司且未合并；错误映射在写批次前整笔拒绝', async () => {
    const created = await withTenant(test.database, DEMO_IDS.tenantId, (tx) =>
      createBatch(tx, { ...BASE_COMMAND, qty: '10' }),
    );
    await test.database.query(
      `UPDATE inventory_batch SET in_transit_qty = 4, outbound_transit_qty = 4
        WHERE id = $1::uuid AND company_id = $2::uuid`,
      [created.batchId, DEMO_IDS.companyId],
    );

    // 直接复用源公司商品 id（旧缺陷）必须被拒，不能生成接收公司看不到的批次。
    await expect(
      withTenant(test.database, DEMO_IDS.tenantId, (tx) =>
        transferBatches(tx, {
          tenantId: DEMO_IDS.tenantId,
          fromCompanyId: DEMO_IDS.companyId,
          toCompanyId: OTHER_COMPANY_ID,
          transfers: [{ batchId: created.batchId, qty: '4', productId: PRODUCT_ID }],
          orderId: TRADE_ORDER_ID,
        }),
      ),
    ).rejects.toMatchObject({
      code: 'VALIDATION_FAILED',
      details: { reason: 'INVALID_TARGET_PRODUCT', field: 'productMappings' },
    });

    const mergedId = '01900000-0000-7000-8000-000000000103';
    await insertProduct(test, mergedId, OTHER_COMPANY_ID, 'P-009', '已合并商品');
    await test.database.query(
      `UPDATE product SET merged_into_id = $1::uuid WHERE id = $2::uuid`,
      [OTHER_PRODUCT_ID, mergedId],
    );
    // 目标 mergedId 已合并到 OTHER_PRODUCT_ID，不能再被选作收货商品。
    try {
      await expect(
        withTenant(test.database, DEMO_IDS.tenantId, (tx) =>
          transferBatches(tx, {
            tenantId: DEMO_IDS.tenantId,
            fromCompanyId: DEMO_IDS.companyId,
            toCompanyId: OTHER_COMPANY_ID,
            transfers: [{ batchId: created.batchId, qty: '4', productId: mergedId }],
            orderId: TRADE_ORDER_ID,
          }),
        ),
      ).rejects.toMatchObject({
        code: 'VALIDATION_FAILED',
        details: { reason: 'MERGED_TARGET_PRODUCT', field: 'productMappings' },
      });
    } finally {
      await test.database.query(`DELETE FROM product WHERE id = $1::uuid`, [mergedId]);
    }

    const from = await test.database.query<{ in_transit_qty: string; inbound_qty: string }>(
      `SELECT trim_scale(in_transit_qty) AS in_transit_qty,
              trim_scale(inbound_qty) AS inbound_qty
         FROM inventory_batch WHERE id = $1::uuid`,
      [created.batchId],
    );
    expect(from.rows[0]).toEqual({ in_transit_qty: '4', inbound_qty: '10' });
    const splitCount = await test.database.query<{ count: number }>(
      `SELECT count(*)::int AS count FROM inventory_batch
        WHERE tenant_id = $1 AND split_from_batch_id = $2::uuid`,
      [DEMO_IDS.tenantId, created.batchId],
    );
    expect(splitCount.rows[0]?.count).toBe(0);
  });

  it('P1-02 在途不足时整笔拒绝，原批不变且不产生拆批', async () => {
    const created = await withTenant(test.database, DEMO_IDS.tenantId, (tx) =>
      createBatch(tx, BASE_COMMAND),
    );
    await test.database.query(
      `UPDATE inventory_batch SET in_transit_qty = 2, outbound_transit_qty = 2
        WHERE id = $1::uuid AND company_id = $2::uuid`,
      [created.batchId, DEMO_IDS.companyId],
    );

    await expect(
      withTenant(test.database, DEMO_IDS.tenantId, (tx) =>
        transferBatches(tx, {
          tenantId: DEMO_IDS.tenantId,
          fromCompanyId: DEMO_IDS.companyId,
          toCompanyId: OTHER_COMPANY_ID,
          transfers: [{ batchId: created.batchId, qty: '3', productId: OTHER_PRODUCT_ID }],
          orderId: TRADE_ORDER_ID,
        }),
      ),
    ).rejects.toMatchObject({ code: 'VERSION_CONFLICT' });

    const result = await test.database.query<{
      company_id: string;
      inbound_qty: string;
      in_transit_qty: string;
      available_qty: string;
    }>(
      `SELECT company_id,
              trim_scale(inbound_qty) AS inbound_qty,
              trim_scale(in_transit_qty) AS in_transit_qty,
              trim_scale(available_qty) AS available_qty
         FROM inventory_batch WHERE id = $1::uuid`,
      [created.batchId],
    );
    expect(result.rows[0]).toEqual({
      company_id: DEMO_IDS.companyId,
      inbound_qty: '12.5',
      in_transit_qty: '2',
      available_qty: '10.5',
    });
    const splitCount = await test.database.query<{ count: number }>(
      `SELECT count(*)::int AS count FROM inventory_batch
        WHERE tenant_id = $1 AND split_from_batch_id = $2::uuid`,
      [DEMO_IDS.tenantId, created.batchId],
    );
    expect(splitCount.rows[0]?.count).toBe(0);
  });

  it('P1-02 原批有待执行占用时仍可只拆本单在途量，原批保留占用与余量', async () => {
    const created = await withTenant(test.database, DEMO_IDS.tenantId, (tx) =>
      createBatch(tx, BASE_COMMAND),
    );
    await test.database.query(
      `UPDATE inventory_batch
          SET in_transit_qty = 3, outbound_transit_qty = 3, pending_execution_qty = 1
        WHERE id = $1::uuid AND company_id = $2::uuid`,
      [created.batchId, DEMO_IDS.companyId],
    );

    await withTenant(test.database, DEMO_IDS.tenantId, (tx) =>
      transferBatches(tx, {
        tenantId: DEMO_IDS.tenantId,
        fromCompanyId: DEMO_IDS.companyId,
        toCompanyId: OTHER_COMPANY_ID,
        transfers: [{ batchId: created.batchId, qty: '3', productId: OTHER_PRODUCT_ID }],
        orderId: TRADE_ORDER_ID,
      }),
    );

    const original = await test.database.query<{
      company_id: string;
      inbound_qty: string;
      in_transit_qty: string;
      pending_execution_qty: string;
      available_qty: string;
    }>(
      `SELECT company_id, trim_scale(inbound_qty) AS inbound_qty,
              trim_scale(in_transit_qty) AS in_transit_qty,
              trim_scale(pending_execution_qty) AS pending_execution_qty,
              trim_scale(available_qty) AS available_qty
         FROM inventory_batch WHERE id = $1::uuid`,
      [created.batchId],
    );
    expect(original.rows[0]).toEqual({
      company_id: DEMO_IDS.companyId,
      inbound_qty: '9.5',
      in_transit_qty: '0',
      pending_execution_qty: '1',
      available_qty: '8.5',
    });
    const split = await test.database.query<{ inbound_qty: string; available_qty: string }>(
      `SELECT trim_scale(inbound_qty) AS inbound_qty,
              trim_scale(available_qty) AS available_qty
         FROM inventory_batch
        WHERE tenant_id = $1 AND split_from_batch_id = $2::uuid`,
      [DEMO_IDS.tenantId, created.batchId],
    );
    expect(split.rows).toEqual([{ inbound_qty: '3', available_qty: '3' }]);
  });

  it('P1-02 新批写入失败时事务整体回滚，原批不出现半扣减', async () => {
    const created = await withTenant(test.database, DEMO_IDS.tenantId, (tx) =>
      createBatch(tx, { ...BASE_COMMAND, qty: '10' }),
    );
    await test.database.query(
      `UPDATE inventory_batch SET in_transit_qty = 4, outbound_transit_qty = 4
        WHERE id = $1::uuid AND company_id = $2::uuid`,
      [created.batchId, DEMO_IDS.companyId],
    );

    // split_order_id 外键不存在：原批已 UPDATE 后新批 INSERT 才失败，正好验证回滚。
    await expect(
      withTenant(test.database, DEMO_IDS.tenantId, (tx) =>
        transferBatches(tx, {
          tenantId: DEMO_IDS.tenantId,
          fromCompanyId: DEMO_IDS.companyId,
          toCompanyId: OTHER_COMPANY_ID,
          transfers: [{ batchId: created.batchId, qty: '4', productId: OTHER_PRODUCT_ID }],
          orderId: '01900000-0000-7000-8000-000000000199',
        }),
      ),
    ).rejects.toThrow(/foreign key constraint/);

    const from = await test.database.query<{
      company_id: string;
      inbound_qty: string;
      in_transit_qty: string;
      available_qty: string;
    }>(
      `SELECT company_id,
              trim_scale(inbound_qty) AS inbound_qty,
              trim_scale(in_transit_qty) AS in_transit_qty,
              trim_scale(available_qty) AS available_qty
         FROM inventory_batch WHERE id = $1::uuid`,
      [created.batchId],
    );
    expect(from.rows[0]).toEqual({
      company_id: DEMO_IDS.companyId,
      inbound_qty: '10',
      in_transit_qty: '4',
      available_qty: '6',
    });
    const splitCount = await test.database.query<{ count: number }>(
      `SELECT count(*)::int AS count FROM inventory_batch
        WHERE tenant_id = $1 AND split_from_batch_id = $2::uuid`,
      [DEMO_IDS.tenantId, created.batchId],
    );
    expect(splitCount.rows[0]?.count).toBe(0);
  });
});
