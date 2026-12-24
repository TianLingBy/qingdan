import { randomUUID } from 'node:crypto';
import { createPgDatabase, type SqlClient } from './client.js';
import { takeDocumentNo } from '../numbering/service.js';
import { grantDualIdentity } from '../../modules/developer/dual-identity-ops.js';

/**
 * L3 真 PostgreSQL 集成检查（D57③ / #103）。
 *
 * 只在真实 PostgreSQL 上跑：`QINGDAN_TEST_DB`（或 `DATABASE_URL`）指向一个**可清空**的测试库，
 * 脚本自己迁移、造数，不依赖 PGlite。CI 的 `integration (ubuntu-latest, PostgreSQL 18)` job 会调用它。
 *
 * 覆盖五件事（都是 PGlite 测不出或测不准的）：
 *   1. 并发取号不重号（单行原子自增在真并发下成立）；
 *   2. 批次行锁（`FOR UPDATE` 真的把第二个写者挡住，而不是「看起来像」）；
 *   3. RLS 跨租户不可见（`SET ROLE qingdan_app` + `app.tenant_id`，未设置时 fail-closed）；
 *   4. 生成列（`remaining_qty` / `available_qty` 由库计算，应用层写它们必须被拒绝）；
 *   5. D15 触发器（0027）：跨公司商品的采购单明细在真 PG 上也被拒，同公司仍可写。
 *
 * 任何一条断言失败都以非 0 退出，并打印 `FAIL <用例>：<细节>`。
 */

const databaseUrl = process.env.QINGDAN_TEST_DB ?? process.env.DATABASE_URL;
if (!databaseUrl) {
  console.log('SKIP db-concurrency：未设置 QINGDAN_TEST_DB / DATABASE_URL（本机没有真 PG 时属预期）。');
  process.exit(0);
}

let failures = 0;
let passed = 0;

function ok(name: string): void {
  passed += 1;
  console.log(`PASS ${name}`);
}

function fail(name: string, detail: unknown): void {
  failures += 1;
  const message = detail instanceof Error ? `${detail.message}` : String(detail);
  console.log(`FAIL ${name}：${message}`);
}

async function check(name: string, fn: () => Promise<void>): Promise<void> {
  try {
    await fn();
    ok(name);
  } catch (error) {
    fail(name, error);
  }
}

function assert(condition: boolean, message: string): void {
  if (!condition) throw new Error(message);
}

function sqlStateOf(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null) return undefined;
  const code = (error as { code?: unknown }).code;
  return typeof code === 'string' ? code : undefined;
}

async function main(): Promise<void> {
  const { database, pool } = createPgDatabase(databaseUrl!, { max: 12 });
  try {
    // --- 造数：两张租户、各一家公司，用来验 RLS 与跨租户隔离 -----------------
    const tenantA = randomUUID();
    const tenantB = randomUUID();
    const companyA = randomUUID();
    const companyB = randomUUID();
    const productA = randomUUID();
    const productB = randomUUID();
    const employeeA = randomUUID();

    await database.transaction(async (tx) => {
      await tx.query(
        `INSERT INTO tenant (id, name, status) VALUES ($1, 'L3 租户 A', '启用'), ($2, 'L3 租户 B', '启用')`,
        [tenantA, tenantB],
      );
      await tx.query(
        `INSERT INTO company (id, tenant_id, name, code, level, status)
         VALUES ($1, $2, 'L3 公司 A', '9001', 1, '启用'), ($3, $2, 'L3 公司 B', '9002', 1, '启用')`,
        [companyA, tenantA, companyB],
      );
      await tx.query(
        `INSERT INTO employee (id, tenant_id, employee_no, phone, name, status, is_owner)
         VALUES ($1, $2, '900001', '13900000001', 'L3 仓管', '在职', false)`,
        [employeeA, tenantA],
      );
      await tx.query(
        `INSERT INTO product (id, tenant_id, company_id, name, specification, unit)
         VALUES ($1, $2, $3, 'L3 商品', '标准', '个'),
                ($4, $2, $5, 'L3 他司商品', '标准', '个')`,
        [productA, tenantA, companyA, productB, companyB],
      );
    });

    // --- 1. 并发取号：20 个独立事务同时取号，必须 20 个不同的号 ---------------
    await check('并发取号不重号（20 并发）', async () => {
      const taken = await Promise.all(
        Array.from({ length: 20 }, () =>
          database.transaction((tx: SqlClient) => takeDocumentNo(tx, 'E', companyA, new Date())),
        ),
      );
      const unique = new Set(taken);
      assert(taken.length === 20, `期望取到 20 个号，实际 ${taken.length}`);
      assert(unique.size === 20, `出现重号：${taken.join(', ')}`);
      const suffixes = taken.map((no) => Number(no.slice(-4))).sort((a, b) => a - b);
      const first = suffixes[0] ?? 0;
      assert(
        suffixes.every((value, index) => value === first + index),
        `流水号不连续：${suffixes.join(',')}`,
      );
      console.log(`  取号结果（前 3 / 共 20）：${taken.slice(0, 3).join(', ')} …`);
    });

    // --- 2. 行锁：A 事务持有 FOR UPDATE 时，B 的写必须被挡住 -------------------
    await check('批次行锁（FOR UPDATE 挡住第二个写者）', async () => {
      const batchId = randomUUID();
      await database.query(
        `INSERT INTO inventory_batch (id, tenant_id, company_id, product_id, batch_no, locked_unit_cost, inbound_qty, custodian_id)
         VALUES ($1, $2, $3, $4, 'L3-LOCK-1', 5, 10, $5)`,
        [batchId, tenantA, companyA, productA, employeeA],
      );

      let releaseHolder: () => void = () => undefined;
      const holderReleased = new Promise<void>((resolve) => {
        releaseHolder = resolve;
      });
      let lockTaken: () => void = () => undefined;
      const holderHasLock = new Promise<void>((resolve) => {
        lockTaken = resolve;
      });

      const holder = database.transaction(async (tx) => {
        await tx.query(`SELECT id FROM inventory_batch WHERE id = $1 FOR UPDATE`, [batchId]);
        lockTaken();
        await holderReleased; // 一直持有行锁，直到 B 试过写
        await tx.query(`UPDATE inventory_batch SET referenced_qty = referenced_qty + 1 WHERE id = $1`, [
          batchId,
        ]);
      });

      await holderHasLock;
      let blocked = false;
      try {
        await database.transaction(async (tx) => {
          await tx.query(`SET LOCAL statement_timeout = '400ms'`);
          await tx.query(
            `UPDATE inventory_batch SET referenced_qty = referenced_qty + 1 WHERE id = $1`,
            [batchId],
          );
        });
      } catch (error) {
        blocked = sqlStateOf(error) === '57014'; // query_canceled = statement_timeout
        if (!blocked) throw new Error(`期望被锁挡住（57014），实际错误：${String(error)}`, { cause: error });
      }
      releaseHolder();
      await holder;
      assert(blocked, '第二个写者没有被行锁挡住：FOR UPDATE 未生效');
    });

    // --- 3. RLS：qingdan_app 只能看到 app.tenant_id 对应的租户 -----------------
    await check('RLS 跨租户不可见（qingdan_app + app.tenant_id）', async () => {
      await database.query(
        `INSERT INTO inventory_batch (id, tenant_id, company_id, product_id, batch_no, locked_unit_cost, inbound_qty, custodian_id)
         VALUES ($1, $2, $3, $4, 'L3-RLS-1', 5, 5, $5)`,
        [randomUUID(), tenantA, companyA, productA, employeeA],
      );

      const visibleA = await database.transaction(async (tx) => {
        await tx.exec('SET LOCAL ROLE qingdan_app');
        await tx.query(`SELECT set_config('app.tenant_id', $1, true)`, [tenantA]);
        const result = await tx.query<{ n: string }>(
          `SELECT count(*)::text AS n FROM inventory_batch WHERE tenant_id = $1`,
          [tenantA],
        );
        return Number(result.rows[0]?.n ?? 0);
      });
      assert(visibleA >= 1, `租户 A 看不到自己的批次（RLS 过严）：${visibleA}`);

      const visibleB = await database.transaction(async (tx) => {
        await tx.exec('SET LOCAL ROLE qingdan_app');
        await tx.query(`SELECT set_config('app.tenant_id', $1, true)`, [tenantA]);
        const result = await tx.query<{ n: string }>(
          `SELECT count(*)::text AS n FROM inventory_batch WHERE tenant_id = $1`,
          [tenantB],
        );
        return Number(result.rows[0]?.n ?? 0);
      });
      assert(visibleB === 0, `跨租户可见：租户 A 看到了租户 B 的 ${visibleB} 行`);

      const noTenant = await database.transaction(async (tx) => {
        await tx.exec('SET LOCAL ROLE qingdan_app');
        const result = await tx.query<{ n: string }>(`SELECT count(*)::text AS n FROM inventory_batch`);
        return Number(result.rows[0]?.n ?? 0);
      });
      assert(noTenant === 0, `未设置 app.tenant_id 时仍能看到 ${noTenant} 行（应 fail-closed）`);
    });

    // --- 4. 生成列：库算出来的量正确，应用层写入必须被拒绝 ---------------------
    await check('生成列 remaining/available 由库计算，写入被拒', async () => {
      const batchId = randomUUID();
      await database.query(
        `INSERT INTO inventory_batch
           (id, tenant_id, company_id, product_id, batch_no, locked_unit_cost, inbound_qty, referenced_qty, in_transit_qty, pending_execution_qty, custodian_id)
         VALUES ($1, $2, $3, $4, 'L3-GEN-1', 5, 10, 3, 2, 1, $5)`,
        [batchId, tenantA, companyA, productA, employeeA],
      );
      const row = await database.query<{ remaining_qty: string; available_qty: string }>(
        `SELECT remaining_qty::text AS remaining_qty, available_qty::text AS available_qty
         FROM inventory_batch WHERE id = $1`,
        [batchId],
      );
      // amount 域在库里是 numeric(18,6)，::text 会带 6 位小数，按数值比较。
      assert(
        Number(row.rows[0]?.remaining_qty) === 7,
        `remaining_qty 期望 7，实际 ${row.rows[0]?.remaining_qty}`,
      );
      assert(
        Number(row.rows[0]?.available_qty) === 5,
        `available_qty 期望 5，实际 ${row.rows[0]?.available_qty}`,
      );

      let rejected = false;
      try {
        await database.query(`UPDATE inventory_batch SET available_qty = 0 WHERE id = $1`, [batchId]);
      } catch (error) {
        rejected = sqlStateOf(error) === '428C9' || sqlStateOf(error) === '42601';
      }
      assert(rejected, '应用层直接写 available_qty 竟然成功了：生成列保护失效');
    });

    // --- 5. D15 触发器：跨公司商品在真 PG 上也被挡（0027） -------------------
    // （原检查保留，编号不变；第 6 项在下方追加。）
    await check('D15：采购单明细跨公司商品被数据库层拒绝（真 PG 触发器）', async () => {
      const supplierId = randomUUID();
      const orderId = randomUUID();
      await database.query(
        `INSERT INTO supplier (id, tenant_id, company_id, supplier_no, name, supplied_materials)
         VALUES ($1, $2, $3, NULL, 'L3 供应商', '{}')`,
        [supplierId, tenantA, companyA],
      );
      await database.query(
        `INSERT INTO purchase_order (id, tenant_id, company_id, order_no, supplier_id, handler_id)
         VALUES ($1, $2, $3, 'L3-A-0001', $4, $5)`,
        [orderId, tenantA, companyA, supplierId, employeeA],
      );

      let crossCompanyState: string | undefined;
      try {
        await database.query(
          `INSERT INTO purchase_order_line
             (id, tenant_id, company_id, order_id, line_no, product_id, qty, unit_price, amount)
           VALUES ($1, $2, $3, $4, 1, $5, 1, 1, 1)`,
          [randomUUID(), tenantA, companyA, orderId, productB],
        );
      } catch (error) {
        crossCompanyState = sqlStateOf(error);
      }
      assert(
        crossCompanyState === '23514',
        `跨公司商品没被触发器挡住（SQLSTATE=${String(crossCompanyState)}）`,
      );

      // 同公司商品仍可写：防线不能误伤正常开单。
      await database.query(
        `INSERT INTO purchase_order_line
           (id, tenant_id, company_id, order_id, line_no, product_id, qty, unit_price, amount)
         VALUES ($1, $2, $3, $4, 2, $5, 1, 1, 1)`,
        [randomUUID(), tenantA, companyA, orderId, productA],
      );
    });

    // --- 6. 同号双身份：并发未授权只能一侧成功；显式 grant 后才可双身份；换号清授权 ---
    await check('双身份手机号：并发同号互斥、显式授权放行、换号不继承授权（真 PG 触发器）', async () => {
      const randomTail = String(Math.floor(Math.random() * 1_000_000_000)).padStart(9, '0');
      const phone = '18' + randomTail;
      const tenantDual = randomUUID();
      const employeeDual = randomUUID();
      const adminDual = randomUUID();
      await database.query(
        `INSERT INTO tenant (id, name, status) VALUES ($1, 'L3 双身份企业', '启用')`,
        [tenantDual],
      );

      const [empInsert, adminInsert] = await Promise.allSettled([
        database.query(
          `INSERT INTO employee (id, tenant_id, employee_no, phone, name, status)
           VALUES ($1, $2, '900002', $3, 'L3 双身份员工', '在职')`,
          [employeeDual, tenantDual, phone],
        ),
        database.query(
          `INSERT INTO admin_account (id, name, phone, status)
           VALUES ($1, 'L3 并发管理员', $2, 'active')`,
          [adminDual, phone],
        ),
      ]);
      const fulfilled = [empInsert, adminInsert].filter((r) => r.status === 'fulfilled');
      const rejected = [empInsert, adminInsert].filter(
        (r): r is PromiseRejectedResult => r.status === 'rejected',
      );
      assert(
        fulfilled.length === 1 && rejected.length === 1,
        `并发同号应恰好一侧成功，实际成功 ${fulfilled.length}、失败 ${rejected.length}`,
      );
      assert(
        sqlStateOf(rejected[0]!.reason) === '23505' &&
          (rejected[0]!.reason as { constraint?: string }).constraint === 'developer_phone_claim_pkey',
        `并发同号拒绝原因不对：${String((rejected[0]!.reason as Error)?.message)}`,
      );

      const employeeWon = empInsert.status === 'fulfilled';
      if (employeeWon) {
        await grantDualIdentity(database, { phone, employeeId: employeeDual });
        await database.query(
          `INSERT INTO admin_account (id, name, phone, status)
           VALUES ($1, 'L3 双身份管理员', $2, 'active')`,
          [adminDual, phone],
        );
      } else {
        await grantDualIdentity(database, { phone, adminAccountId: adminDual });
        await database.query(
          `INSERT INTO employee (id, tenant_id, employee_no, phone, name, status)
           VALUES ($1, $2, '900003', $3, 'L3 双身份员工', '在职')`,
          [employeeDual, tenantDual, phone],
        );
      }
      const grant = await database.query<{ employee_id: string; admin_account_id: string }>(
        'SELECT employee_id, admin_account_id FROM developer_dual_identity_grant WHERE phone=$1',
        [phone],
      );
      assert(
        grant.rows.length === 1 &&
          grant.rows[0]!.employee_id === employeeDual &&
          grant.rows[0]!.admin_account_id === adminDual,
        '显式授权后 grant 未绑定到两侧具体账号 id',
      );

      // 换号后旧号 grant 失效；旧号再被新账号复用时不能继承授权。
      const newPhone = '18' + String((Number(randomTail) + 1) % 1_000_000_000).padStart(9, '0');
      await database.query('UPDATE employee SET phone=$1 WHERE id=$2', [newPhone, employeeDual]);
      const stale = await database.query('SELECT 1 FROM developer_dual_identity_grant WHERE phone=$1', [
        phone,
      ]);
      assert(stale.rows.length === 0, '员工换号后旧手机号授权未失效');
      const adminStill = await database.query<{ id: string }>(
        'SELECT id FROM admin_account WHERE phone=$1',
        [phone],
      );
      assert(adminStill.rows.length === 1 && adminStill.rows[0]!.id === adminDual, '旧号管理员记录被误伤');
    });
  } finally {
    await pool.end().catch(() => undefined);
    await database.close().catch(() => undefined);
  }

  console.log(`\n结果：${passed} passed, ${failures} failed`);
  if (failures > 0) {
    console.log('FAIL db-concurrency：存在未通过的断言（见上）。');
    process.exit(1);
  }
  console.log('OK db-concurrency：真 PostgreSQL 六项检查全部通过。');
}

main().catch((error: unknown) => {
  console.error('FAIL db-concurrency：脚本异常终止', error);
  process.exit(1);
});
