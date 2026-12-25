import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DEMO_IDS, seed } from '../../../platform/db/seed.js';
import { createTestDatabase, type TestDatabase } from '../../../testing/pglite.js';
import {
  receiveTransit,
  releasePendingReservations,
  reservePendingReservations,
} from './stock-flow.js';

const PRODUCT_ID = '01900000-0000-7000-8000-000000008001';
const BATCH_ID = '01900000-0000-7000-8000-000000008002';
const BATCH_2_ID = '01900000-0000-7000-8000-000000008003';
const DOC_ID = '01900000-0000-7000-8000-000000008004';
const OTHER_DOC_ID = '01900000-0000-7000-8000-000000008005';

describe('库存待执行占用 / 释放', () => {
  let test: TestDatabase;

  beforeAll(async () => {
    test = await createTestDatabase();
    await seed(test.database);
    await test.database.query(
      `INSERT INTO product
         (id, tenant_id, company_id, product_no, name, aliases, unit)
       VALUES ($1, $2, $3, 'P-RESERVE', '占用商品', '{}', '件')
       ON CONFLICT (id) DO NOTHING`,
      [PRODUCT_ID, DEMO_IDS.tenantId, DEMO_IDS.companyId],
    );
    await test.database.query(
      `INSERT INTO inventory_batch
         (id, tenant_id, company_id, product_id, batch_no, locked_unit_cost,
          inbound_qty, referenced_qty, in_transit_qty, pending_execution_qty, custodian_id)
       VALUES
         ($1, $2, $3, $4, 'RESERVE-001', '10', '100', '0', '0', '0', $5),
         ($6, $2, $3, $4, 'RESERVE-002', '10', '50', '0', '0', '0', $5)
       ON CONFLICT (id) DO NOTHING`,
      [
        BATCH_ID,
        DEMO_IDS.tenantId,
        DEMO_IDS.companyId,
        PRODUCT_ID,
        DEMO_IDS.ownerEmployeeId,
        BATCH_2_ID,
      ],
    );
  });

  afterAll(async () => {
    await test.database.close();
  });

  async function pendingOf(batchId: string) {
    const result = await test.database.query<{
      pending_execution_qty: string;
      available_qty: string;
      version: number;
    }>(
      `SELECT trim_scale(pending_execution_qty) AS pending_execution_qty,
              trim_scale(available_qty) AS available_qty,
              version
         FROM inventory_batch
        WHERE id = $1::uuid`,
      [batchId],
    );
    return result.rows[0]!;
  }

  it('同一批次多行先累加再占用，可用量同步扣减', async () => {
    const receipt = await test.database.transaction((tx) =>
      reservePendingReservations(tx, {
        tenantId: DEMO_IDS.tenantId,
        companyId: DEMO_IDS.companyId,
        sourceDocType: 'E',
        sourceDocId: DOC_ID,
        handledBy: DEMO_IDS.ownerEmployeeId,
        lines: [
          { batchId: BATCH_ID, qty: '1.25' },
          { batchId: BATCH_ID, qty: '2.5' },
          { batchId: BATCH_2_ID, qty: '3' },
        ],
      }),
    );
    expect(receipt.lines).toEqual([
      {
        batchId: BATCH_ID,
        qty: '3.75',
        pendingAfter: '3.75',
        availableAfter: '96.25',
      },
      {
        batchId: BATCH_2_ID,
        qty: '3',
        pendingAfter: '3',
        availableAfter: '47',
      },
    ]);
    expect(await pendingOf(BATCH_ID)).toMatchObject({
      pending_execution_qty: '3.75',
      available_qty: '96.25',
    });
    expect(await pendingOf(BATCH_2_ID)).toMatchObject({
      pending_execution_qty: '3',
      available_qty: '47',
    });

    const second = await test.database.transaction((tx) =>
      reservePendingReservations(tx, {
        tenantId: DEMO_IDS.tenantId,
        companyId: DEMO_IDS.companyId,
        sourceDocType: 'B',
        sourceDocId: OTHER_DOC_ID,
        handledBy: DEMO_IDS.ownerEmployeeId,
        lines: [{ batchId: BATCH_ID, qty: '1' }],
      }),
    );
    expect(second.lines[0]).toMatchObject({
      batchId: BATCH_ID,
      pendingAfter: '4.75',
      availableAfter: '95.25',
    });
  });

  it('释放按批次精确回退；释放超额返回 409 且不改数据', async () => {
    const before = await pendingOf(BATCH_ID);
    await test.database.transaction((tx) =>
      releasePendingReservations(tx, {
        tenantId: DEMO_IDS.tenantId,
        companyId: DEMO_IDS.companyId,
        sourceDocType: 'E',
        sourceDocId: DOC_ID,
        handledBy: DEMO_IDS.ownerEmployeeId,
        lines: [{ batchId: BATCH_ID, qty: '1.75' }],
      }),
    );
    expect(await pendingOf(BATCH_ID)).toMatchObject({
      pending_execution_qty: '3',
      available_qty: '97',
    });

    const afterRelease = await pendingOf(BATCH_ID);
    await expect(
      test.database.transaction((tx) =>
        releasePendingReservations(tx, {
          tenantId: DEMO_IDS.tenantId,
          companyId: DEMO_IDS.companyId,
          sourceDocType: 'S',
          sourceDocId: OTHER_DOC_ID,
          handledBy: DEMO_IDS.ownerEmployeeId,
          lines: [{ batchId: BATCH_ID, qty: '3.01' }],
        }),
      ),
    ).rejects.toMatchObject({
      code: 'VERSION_CONFLICT',
      details: {
        reason: 'insufficient_pending_reservation',
        sourceDocType: 'S',
        sourceDocId: OTHER_DOC_ID,
      },
    });
    expect(await pendingOf(BATCH_ID)).toEqual(afterRelease);
    expect(before.version).toBeLessThan(afterRelease.version);
  });

  it('可用量不足时整批拒绝，不产生部分占用', async () => {
    const beforeBatch = await pendingOf(BATCH_ID);
    const beforeBatch2 = await pendingOf(BATCH_2_ID);
    await expect(
      test.database.transaction((tx) =>
        reservePendingReservations(tx, {
          tenantId: DEMO_IDS.tenantId,
          companyId: DEMO_IDS.companyId,
          sourceDocType: 'B',
          sourceDocId: OTHER_DOC_ID,
          handledBy: DEMO_IDS.ownerEmployeeId,
          lines: [
            { batchId: BATCH_ID, qty: '1' },
            { batchId: BATCH_2_ID, qty: '999' },
          ],
        }),
      ),
    ).rejects.toMatchObject({
      code: 'VERSION_CONFLICT',
      details: {
        reason: 'insufficient_available_qty',
        batchId: BATCH_2_ID,
      },
    });
    expect(await pendingOf(BATCH_ID)).toEqual(beforeBatch);
    expect(await pendingOf(BATCH_2_ID)).toEqual(beforeBatch2);
  });

  it('在途量可被占用：仅 5 件在途时占 5 成功、占 6 拒绝', async () => {
    await test.database.query(
      `UPDATE inventory_batch
          SET inbound_qty = 5,
              referenced_qty = 0,
              in_transit_qty = 5,
              pending_execution_qty = 0
        WHERE id = $1::uuid`,
      [BATCH_ID],
    );
    const receipt = await test.database.transaction((tx) =>
      reservePendingReservations(tx, {
        tenantId: DEMO_IDS.tenantId,
        companyId: DEMO_IDS.companyId,
        sourceDocType: 'E',
        sourceDocId: DOC_ID,
        handledBy: DEMO_IDS.ownerEmployeeId,
        lines: [{ batchId: BATCH_ID, qty: '5' }],
      }),
    );
    expect(receipt.lines[0]).toMatchObject({
      qty: '5',
      pendingAfter: '5',
      availableAfter: '0',
    });
    await expect(
      test.database.transaction((tx) =>
        reservePendingReservations(tx, {
          tenantId: DEMO_IDS.tenantId,
          companyId: DEMO_IDS.companyId,
          sourceDocType: 'E',
          sourceDocId: OTHER_DOC_ID,
          handledBy: DEMO_IDS.ownerEmployeeId,
          lines: [{ batchId: BATCH_ID, qty: '1' }],
        }),
      ),
    ).rejects.toMatchObject({
      code: 'VERSION_CONFLICT',
      details: {
        reason: 'insufficient_available_qty',
        availableQty: '0',
        inTransitQty: '5',
      },
    });
  });

  it('在途占用到货后保留：到货清零 inTransit，再占 3 成功、再占 4 拒绝', async () => {
    await test.database.query(
      `UPDATE inventory_batch
          SET inbound_qty = 7,
              referenced_qty = 0,
              in_transit_qty = 5,
              pending_execution_qty = 0
        WHERE id = $1::uuid`,
      [BATCH_ID],
    );
    await test.database.transaction((tx) =>
      reservePendingReservations(tx, {
        tenantId: DEMO_IDS.tenantId,
        companyId: DEMO_IDS.companyId,
        sourceDocType: 'E',
        sourceDocId: DOC_ID,
        handledBy: DEMO_IDS.ownerEmployeeId,
        lines: [{ batchId: BATCH_ID, qty: '3' }],
      }),
    );
    await test.database.transaction((tx) =>
      receiveTransit(tx, {
        tenantId: DEMO_IDS.tenantId,
        companyId: DEMO_IDS.companyId,
        sourceDocType: 'B',
        sourceDocId: OTHER_DOC_ID,
        handledBy: DEMO_IDS.ownerEmployeeId,
        lines: [{ batchId: BATCH_ID, qty: '5' }],
      }),
    );
    expect(await pendingOf(BATCH_ID)).toMatchObject({
      pending_execution_qty: '3',
      available_qty: '4',
    });
    await test.database.transaction((tx) =>
      reservePendingReservations(tx, {
        tenantId: DEMO_IDS.tenantId,
        companyId: DEMO_IDS.companyId,
        sourceDocType: 'E',
        sourceDocId: OTHER_DOC_ID,
        handledBy: DEMO_IDS.ownerEmployeeId,
        lines: [{ batchId: BATCH_ID, qty: '3' }],
      }),
    );
    await expect(
      test.database.transaction((tx) =>
        reservePendingReservations(tx, {
          tenantId: DEMO_IDS.tenantId,
          companyId: DEMO_IDS.companyId,
          sourceDocType: 'E',
          sourceDocId: OTHER_DOC_ID,
          handledBy: DEMO_IDS.ownerEmployeeId,
          lines: [{ batchId: BATCH_ID, qty: '4' }],
        }),
      ),
    ).rejects.toMatchObject({ code: 'VERSION_CONFLICT' });
  });

  it('B7：出库在途（B 材料发出在途）不可被待执行重复占用，仅非在途余量可占', async () => {
    const PROCESSOR_ID = '01900000-0000-7000-8000-000000008091';
    const PROC_ORDER_ID = '01900000-0000-7000-8000-000000008092';
    const OUTBOUND_BATCH_ID = '01900000-0000-7000-8000-000000008093';

    await test.database.query(
      `INSERT INTO processor (id, tenant_id, company_id, processor_no, name, contact_name)
       VALUES ($1, $2, $3, NULL, 'B7测试加工厂', '张三')
       ON CONFLICT (id) DO NOTHING`,
      [PROCESSOR_ID, DEMO_IDS.tenantId, DEMO_IDS.companyId],
    );
    await test.database.query(
      `INSERT INTO inventory_batch
         (id, tenant_id, company_id, product_id, batch_no, locked_unit_cost,
          inbound_qty, referenced_qty, in_transit_qty, outbound_transit_qty,
          pending_execution_qty, custodian_id)
       VALUES ($1, $2, $3, $4, 'RESERVE-OUTBOUND-B', '10', '10', '5', '5', '5', '0', $5)
       ON CONFLICT (id) DO NOTHING`,
      [OUTBOUND_BATCH_ID, DEMO_IDS.tenantId, DEMO_IDS.companyId, PRODUCT_ID, DEMO_IDS.ownerEmployeeId],
    );
    // 物理库存 10：5 已发出到 B 加工在途（referenced=5, in_transit=5, available=5），真实未占用只剩 0。
    await test.database.query(
      `INSERT INTO processing_order
         (id, tenant_id, company_id, order_no, processor_id, handler_id,
          input_qty, status, transit_stage)
       VALUES ($1, $2, $3, 'B-0001-20261105-8092', $4, $5, 5, '在途', 'materials')
       ON CONFLICT (id) DO NOTHING`,
      [PROC_ORDER_ID, DEMO_IDS.tenantId, DEMO_IDS.companyId, PROCESSOR_ID, DEMO_IDS.ownerEmployeeId],
    );
    await test.database.query(
      `INSERT INTO processing_order_material_batch
         (id, tenant_id, company_id, order_id, line_no, batch_id, qty)
       VALUES ($1, $2, $3, $4, 1, $5, 5)
       ON CONFLICT (order_id, line_no) DO NOTHING`,
      [
        '01900000-0000-7000-8000-000000008098',
        DEMO_IDS.tenantId,
        DEMO_IDS.companyId,
        PROC_ORDER_ID,
        OUTBOUND_BATCH_ID,
      ],
    );

    await expect(
      test.database.transaction((tx) =>
        reservePendingReservations(tx, {
          tenantId: DEMO_IDS.tenantId,
          companyId: DEMO_IDS.companyId,
          sourceDocType: 'E',
          sourceDocId: OTHER_DOC_ID,
          handledBy: DEMO_IDS.ownerEmployeeId,
          lines: [{ batchId: OUTBOUND_BATCH_ID, qty: '1' }],
        }),
      ),
    ).rejects.toMatchObject({ code: 'VERSION_CONFLICT' });

    // 收回 B 材料在途后 available 应保持非负（5）。
    await test.database.transaction((tx) =>
      receiveTransit(tx, {
        tenantId: DEMO_IDS.tenantId,
        companyId: DEMO_IDS.companyId,
        sourceDocType: 'B',
        sourceDocId: PROC_ORDER_ID,
        handledBy: DEMO_IDS.ownerEmployeeId,
        lines: [{ batchId: OUTBOUND_BATCH_ID, qty: '5' }],
      }),
    );
    expect(await pendingOf(OUTBOUND_BATCH_ID)).toMatchObject({
      pending_execution_qty: '0',
      available_qty: '5',
    });
  });

  it('B7：出库在途（N 内部交易发出在途）同样不可被待执行重复占用', async () => {
    const TO_COMPANY_ID = '01900000-0000-7000-8000-000000008094';
    const N_ORDER_ID = '01900000-0000-7000-8000-000000008095';
    const N_LINE_ID = '01900000-0000-7000-8000-000000008096';
    const N_BATCH_ID = '01900000-0000-7000-8000-000000008097';

    await test.database.query(
      `INSERT INTO company (id, tenant_id, name, code, level, status)
       VALUES ($1, $2, 'B7接收公司', '0009', 1, '启用')
       ON CONFLICT (id) DO NOTHING`,
      [TO_COMPANY_ID, DEMO_IDS.tenantId],
    );
    await test.database.query(
      `INSERT INTO inventory_batch
         (id, tenant_id, company_id, product_id, batch_no, locked_unit_cost,
          inbound_qty, referenced_qty, in_transit_qty, outbound_transit_qty,
          pending_execution_qty, custodian_id)
       VALUES ($1, $2, $3, $4, 'RESERVE-OUTBOUND-N', '10', '10', '0', '6', '6', '0', $5)
       ON CONFLICT (id) DO NOTHING`,
      [N_BATCH_ID, DEMO_IDS.tenantId, DEMO_IDS.companyId, PRODUCT_ID, DEMO_IDS.ownerEmployeeId],
    );
    // 10 在库，其中 6 处于 N 单出库在途，仅剩余 4 非在途库存可被 E 单预占。
    await test.database.query(
      `INSERT INTO internal_trade_order
         (id, tenant_id, company_id, from_company_id, to_company_id, order_no, status,
          handler_id, internal_price, in_transit_qty)
       VALUES ($1, $2, $3, $3, $4, 'N-0001-20261105-8095', '在途', $5, 10, 6)
       ON CONFLICT (id) DO NOTHING`,
      [N_ORDER_ID, DEMO_IDS.tenantId, DEMO_IDS.companyId, TO_COMPANY_ID, DEMO_IDS.ownerEmployeeId],
    );
    await test.database.query(
      `INSERT INTO internal_trade_order_line
         (id, tenant_id, company_id, order_id, line_no, product_id, qty, unit_price, amount)
       VALUES ($1, $2, $3, $4, 1, $5, 6, 10, 60)
       ON CONFLICT (id) DO NOTHING`,
      [N_LINE_ID, DEMO_IDS.tenantId, DEMO_IDS.companyId, N_ORDER_ID, PRODUCT_ID],
    );
    await test.database.query(
      `INSERT INTO internal_trade_order_line_batch
         (id, tenant_id, company_id, order_id, order_line_id, line_no, batch_id)
       VALUES ($1, $2, $3, $4, $5, 1, $6)
       ON CONFLICT (order_line_id, line_no) DO NOTHING`,
      [
        '01900000-0000-7000-8000-000000008099',
        DEMO_IDS.tenantId,
        DEMO_IDS.companyId,
        N_ORDER_ID,
        N_LINE_ID,
        N_BATCH_ID,
      ],
    );

    // 占 4 合法（非在途余额 = 4）
    const ok = await test.database.transaction((tx) =>
      reservePendingReservations(tx, {
        tenantId: DEMO_IDS.tenantId,
        companyId: DEMO_IDS.companyId,
        sourceDocType: 'E',
        sourceDocId: DOC_ID,
        handledBy: DEMO_IDS.ownerEmployeeId,
        lines: [{ batchId: N_BATCH_ID, qty: '4' }],
      }),
    );
    expect(ok.lines[0]?.pendingAfter).toBe('4');

    // 再占 1 试图侵占 N 在途的 6 → 必须拒绝
    await expect(
      test.database.transaction((tx) =>
        reservePendingReservations(tx, {
          tenantId: DEMO_IDS.tenantId,
          companyId: DEMO_IDS.companyId,
          sourceDocType: 'E',
          sourceDocId: OTHER_DOC_ID,
          handledBy: DEMO_IDS.ownerEmployeeId,
          lines: [{ batchId: N_BATCH_ID, qty: '1' }],
        }),
      ),
    ).rejects.toMatchObject({ code: 'VERSION_CONFLICT' });
  });
});
