import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { SqlClient } from '../../platform/db/client.js';
import { createTestDatabase, type TestDatabase } from '../../testing/pglite.js';
import { purgeAdminLoginCodes } from './retention.js';

/**
 * 只按 created_at 判断，满 24 小时（含恰好 24 小时）整行删除；
 * 验证码过期但记录未满 24 小时必须保留；重复运行无副作用；
 * 已登记（名册里有）与未知号码写入的记录处理一致；新记录不受影响。
 */
describe('admin_login_code 24 小时清理', () => {
  let test: TestDatabase;
  const registered = '13900000201';
  const unknown = '13900000202';
  const insert = (tx: SqlClient, phone: string, createdOffset: string) =>
    tx.query(
      `INSERT INTO admin_login_code (id,phone,code_hash,expires_at,created_at)
       VALUES ($1,$2,'合成摘要',now()+interval '5 minutes',now()+$3::interval)`,
      [randomUUID(), phone, createdOffset],
    );
  const count = async (tx: SqlClient, phone: string) =>
    (await tx.query<{ n: number }>('SELECT count(*)::int AS n FROM admin_login_code WHERE phone=$1', [phone]))
      .rows[0]!.n;

  beforeAll(async () => {
    test = await createTestDatabase();
    await test.database.query("INSERT INTO admin_account (id,name,phone,status) VALUES ($1,'已登记',$2,'active')", [
      randomUUID(),
      registered,
    ]);
  });
  afterAll(async () => {
    await test.database.close();
  });

  it('同一事务的固定时刻：24h 前 1 秒保留、恰好 24h 与 24h 后 1 秒删除，两类号码一致，重复运行清 0', async () => {
    await test.database.transaction(async (tx) => {
      // created_at 相对数据库当前事务时钟。
      for (const phone of [registered, unknown]) {
        await insert(tx, phone, '-24 hours - 1 second'); // 23:59:59 前 → 保留
        await insert(tx, phone, '-24 hours'); // 恰好 24h → 删除
        await insert(tx, phone, '-24 hours + 1 second'); // 超过 24h → 删除
      }
      expect(await count(tx, registered)).toBe(3);
      expect(await count(tx, unknown)).toBe(3);

      expect(await purgeAdminLoginCodes(tx)).toBe(4);
      expect(await count(tx, registered)).toBe(1);
      expect(await count(tx, unknown)).toBe(1);
      // 保留的正是 24h 前 1 秒那条；未知号码同样处理。
      expect(
        (
          await tx.query<{ secs: number }>(
            "SELECT round(extract(epoch FROM now()-created_at))::int AS secs FROM admin_login_code WHERE phone=$1",
            [registered],
          )
        ).rows[0]!.secs,
      ).toBe(86399);
      expect(
        (
          await tx.query<{ secs: number }>(
            "SELECT round(extract(epoch FROM now()-created_at))::int AS secs FROM admin_login_code WHERE phone=$1",
            [unknown],
          )
        ).rows[0]!.secs,
      ).toBe(86399);

      // 重复运行无副作用。
      expect(await purgeAdminLoginCodes(tx)).toBe(0);
      expect(await count(tx, registered)).toBe(1);
      expect(await count(tx, unknown)).toBe(1);
    });
  });

  it('验证码早已过期但记录未满 24 小时仍保留（失效不等于清除），新记录不受影响', async () => {
    await test.database.transaction(async (tx) => {
      const expired = randomUUID();
      await tx.query(
        `INSERT INTO admin_login_code (id,phone,code_hash,expires_at,created_at)
         VALUES ($1,$2,'合成摘要',now()-interval '3 hours',now()-interval '1 hour')`,
        [expired, registered],
      );
      await insert(tx, unknown, '0 seconds'); // 新记录
      expect(await purgeAdminLoginCodes(tx)).toBe(0);
      expect(await count(tx, registered)).toBe(2); // 86400 秒前的旧保留行 + 本条
      expect(await count(tx, unknown)).toBe(2); // 24h+1s 的保留行 + 新记录
      const fresh = await tx.query('SELECT 1 FROM admin_login_code WHERE phone=$1 AND created_at > now()-interval \'1 minute\'', [unknown]);
      expect(fresh.rows.length).toBe(1);
    });
  });
});
