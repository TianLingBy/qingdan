import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { DEMO_IDS as ids, seed } from '../../platform/db/seed.js';
import { createTestDatabase, type TestDatabase } from '../../testing/pglite.js';
import { aggregateFullLoss } from '../processing/services/loss-aggregate.js';
import { resolveCommissionRate } from '../settlement/repo.js';

let test: TestDatabase;
beforeAll(async () => {
  test = await createTestDatabase();
  await seed(test.database);
});
afterAll(async () => { await test.database.close(); });

it('损耗与提成按业务日期计算，即使数据库的本地日历已落后一天', async () => {
  vi.stubEnv('APP_TIMEZONE', 'Pacific/Kiritimati');
  try {
    await test.database.transaction(async tx => {
      await tx.query("SET LOCAL TIME ZONE 'Etc/GMT+12'");
      const processor = await tx.query<{ id: string }>(
        'INSERT INTO processor (id, tenant_id, company_id, name) VALUES (gen_random_uuid(),$1,$2,$3) RETURNING id',
        [ids.tenantId, ids.companyId, '跨日加工厂'],
      );
      await tx.query(
        `INSERT INTO processing_order (id, tenant_id, company_id, order_no, processor_id, handler_id,
           input_qty, status, loss_amount, updated_at)
         VALUES (gen_random_uuid(),$1,$2,'B-TZ',$3,$4,1,'已完成',17,'2026-03-31 10:00:00+00')`,
        [ids.tenantId, ids.companyId, processor.rows[0]!.id, ids.ownerEmployeeId],
      );
      const companyIds = [ids.companyId];
      const loss = await aggregateFullLoss(tx, { tenantId: ids.tenantId, companyIds,
        periodStart: '2026-04-01', periodEnd: '2026-04-01' });
      expect(loss.lossAmount).toBe('17');
      await tx.query(
        `INSERT INTO commission_rate (id, tenant_id, company_id, employee_id, rate, effective_from, created_by)
         VALUES (gen_random_uuid(),$1,$2,$3,0.12,(now() AT TIME ZONE 'Pacific/Kiritimati')::date,$3)`,
        [ids.tenantId, ids.companyId, ids.managerEmployeeId],
      );
      expect(await resolveCommissionRate({ tx, tenantId: ids.tenantId, companyIds },
        ids.companyId, ids.managerEmployeeId)).toBe('0.12');
    });
  } finally {
    vi.unstubAllEnvs();
  }
});
