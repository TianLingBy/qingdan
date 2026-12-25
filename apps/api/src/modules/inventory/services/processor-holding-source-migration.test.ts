import { randomUUID } from 'node:crypto';
import { copyFile, mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DEMO_IDS, seed } from '../../../platform/db/seed.js';
import { loadMigrationFiles, MIGRATIONS_DIR, runMigrations } from '../../../platform/db/migrate.js';
import { createTestDatabase, type TestDatabase } from '../../../testing/pglite.js';

/**
 * #645 补修迁移：只回填能从来源单据精确确认的 B 单 materials 在途，
 * 不伪造旧 held_by_processor_id / 无来源聚合存量。
 */
describe('processor holding source migration（历史数据回填口径）', () => {
  let test: TestDatabase;
  let tempDir: string;
  const processorId = randomUUID();
  const productId = randomUUID();
  const materialBatchId = randomUUID();
  const legacyBatchId = randomUUID();
  const aggregateOnlyBatchId = randomUUID();
  const orderId = randomUUID();

  beforeAll(async () => {
    tempDir = await mkdtemp(path.join(tmpdir(), 'qingdan-holding-migration-'));
    const files = await readdir(MIGRATIONS_DIR);
    for (const file of files) {
      if (!file.endsWith('.sql')) continue;
      if (file === '20261225000200_processor_holding_sources.sql') continue;
      await copyFile(path.join(MIGRATIONS_DIR, file), path.join(tempDir, file));
    }
    test = await createTestDatabase({ migrate: false });
    await runMigrations(test.database, { dir: tempDir });
    await seed(test.database);
    await test.database.query(
      `INSERT INTO processor (id, tenant_id, company_id, processor_no, name, contact_name)
       VALUES ($1, $2, $3, NULL, '迁移测试加工厂', NULL)`,
      [processorId, DEMO_IDS.tenantId, DEMO_IDS.companyId],
    );
    await test.database.query(
      `INSERT INTO product
         (id, tenant_id, company_id, product_no, name, aliases, unit)
       VALUES ($1, $2, $3, NULL, '迁移测试材料', '{}', '件')`,
      [productId, DEMO_IDS.tenantId, DEMO_IDS.companyId],
    );
    await test.database.query(
      `INSERT INTO inventory_batch
         (id, tenant_id, company_id, product_id, batch_no, locked_unit_cost,
          inbound_qty, referenced_qty, in_transit_qty, outbound_transit_qty,
          pending_execution_qty, held_by_processor_id, custodian_id)
       VALUES ($1, $3, $4, $5, 'MIG-B-001', '10', '100', '0', '100', '100', '0', $6, $7),
              ($2, $3, $4, $5, 'MIG-B-002', '10', '50', '0', '0', '0', '0', $6, $7),
              ($8, $3, $4, $5, 'MIG-B-003', '10', '30', '0', '0', '0', '0', $6, $7)`,
      [
        materialBatchId,
        legacyBatchId,
        DEMO_IDS.tenantId,
        DEMO_IDS.companyId,
        productId,
        processorId,
        DEMO_IDS.ownerEmployeeId,
        aggregateOnlyBatchId,
      ],
    );
    await test.database.query(
      `INSERT INTO processing_order
         (id, tenant_id, company_id, order_no, processor_id, handler_id, input_qty,
          status, transit_stage)
       VALUES ($1, $2, $3, 'B-MIG-001', $4, $5, '100', '在途', 'materials')`,
      [orderId, DEMO_IDS.tenantId, DEMO_IDS.companyId, processorId, DEMO_IDS.ownerEmployeeId],
    );
    await test.database.query(
      `INSERT INTO processing_order_material_batch
         (id, tenant_id, company_id, order_id, line_no, batch_id, qty)
       VALUES ($1, $2, $3, $4, 1, $5, '100')`,
      [
        randomUUID(),
        DEMO_IDS.tenantId,
        DEMO_IDS.companyId,
        orderId,
        materialBatchId,
      ],
    );
    // 场景 2：历史无来源聚合存量（仅聚合行，不应被伪造来源明细）
    await test.database.query(
      `INSERT INTO inventory_batch_processor_holding
         (tenant_id, company_id, batch_id, processor_id, qty)
       VALUES ($1, $2, $3, $4, '30'),
              ($1, $2, $5, $4, '100')`,
      [
        DEMO_IDS.tenantId,
        DEMO_IDS.companyId,
        aggregateOnlyBatchId,
        processorId,
        materialBatchId,
      ],
    );
  });

  afterAll(async () => {
    await test?.database.close();
    if (tempDir) await rm(tempDir, { recursive: true, force: true });
  });

  it('回填在途 B 单来源与聚合、已有聚合计不翻倍、历史无依据存量不伪造', async () => {
    const report = await runMigrations(test.database);
    expect(report.applied).toContain('20261225000200_processor_holding_sources.sql');
    expect((await loadMigrationFiles()).some((file) => file.id === '20261225000200_processor_holding_sources.sql')).toBe(true);

    const sourceRows = await test.database.query<{
      batch_id: string;
      source_doc_id: string;
      qty: string;
      consumed_qty: string;
    }>(
      `SELECT batch_id::text AS batch_id,
              source_doc_id::text AS source_doc_id,
              trim_scale(qty) AS qty,
              trim_scale(consumed_qty) AS consumed_qty
         FROM inventory_batch_processor_holding_source
        ORDER BY batch_id`,
    );
    expect(sourceRows.rows).toEqual([
      {
        batch_id: materialBatchId,
        source_doc_id: orderId,
        qty: '100',
        consumed_qty: '0',
      },
    ]);

    const holdingRows = await test.database.query<{
      batch_id: string;
      qty: string;
    }>(
      `SELECT batch_id::text AS batch_id, trim_scale(qty) AS qty
         FROM inventory_batch_processor_holding
        ORDER BY batch_id, processor_id`,
      [],
    );
    expect(holdingRows.rows).toEqual(
      expect.arrayContaining([
        { batch_id: materialBatchId, qty: '100' },
        { batch_id: aggregateOnlyBatchId, qty: '30' },
      ]),
    );
    expect(holdingRows.rows).toHaveLength(2);
    expect(holdingRows.rows.find((row) => row.batch_id === legacyBatchId)).toBeUndefined();

    const legacy = await test.database.query<{ held_by_processor_id: string | null }>(
      `SELECT held_by_processor_id::text AS held_by_processor_id
         FROM inventory_batch
        WHERE id = $1::uuid`,
      [legacyBatchId],
    );
    expect(legacy.rows[0]?.held_by_processor_id).toBe(processorId);
  });
});
