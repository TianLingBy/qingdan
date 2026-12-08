import type { FastifyRequest } from 'fastify';
import { randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { createSession, hashSessionToken } from '../../platform/auth/session-store.js';
import { createTestDatabase, type TestDatabase } from '../../testing/pglite.js';
import { setCustomerEmployeeStatus } from './customer-employee-status.js';

/** #600 W1：客户目录个人账号停用/恢复（合成数据，测试库）。 */

let test: TestDatabase;
const T1 = randomUUID();
const T2 = randomUUID();
const T3 = randomUUID();
const EMP = {
  owner1: randomUUID(),
  owner2: randomUUID(),
  member: randomUUID(),
  t2member: randomUUID(),
  t3a: randomUUID(),
  t3b: randomUUID(),
};
let updaterId: string;
let readCookie: string;
let rosterCookie: string;
let employeeCookie: string;
let updaterCookie: string;

const request = (cookie: string) =>
  ({ headers: { cookie }, auditSource: 'api' }) as unknown as FastifyRequest;
const hash = (token: string) => hashSessionToken(token);

async function adminSession(id: string) {
  const token = randomBytes(32).toString('hex');
  await test.database.query(
    "INSERT INTO admin_session(id,account_id,token_hash,expires_at) VALUES ($1,$2,$3,now()+interval '1 day')",
    [randomUUID(), id, hash(token)],
  );
  return 'qingdan_admin_session=' + token;
}

beforeAll(async () => {
  test = await createTestDatabase();
  const db = test.database;
  await db.query("INSERT INTO tenant(id,name,status,version) VALUES ($1,'甲客户','启用',1),($2,'乙客户','停用',3),($3,'并发客户','启用',1)", [T1, T2, T3]);
  await db.query(
    `INSERT INTO employee(id,tenant_id,employee_no,name,phone,status,is_owner,version) VALUES
       ($1,$2,'000001','甲老板','18900004001','在职',true,1),
       ($3,$2,'000002','甲老板二','18900004002','在职',true,1),
       ($4,$2,'000003','甲员工','18900004003','在职',false,1),
       ($5,$6,'000001','乙员工','18900004004','在职',false,1),
       ($7,$8,'000001','并老板一','18900004005','在职',true,1),
       ($9,$8,'000002','并老板二','18900004006','在职',true,1)`,
    [EMP.owner1, T1, EMP.owner2, EMP.member, EMP.t2member, T2, EMP.t3a, T3, EMP.t3b],
  );
  updaterId = randomUUID();
  const readId = randomUUID();
  const rosterId = randomUUID();
  await db.query(
    `INSERT INTO admin_account(id,name,phone,can_create,can_update,can_read_customer_accounts,can_update_customer_accounts)
     VALUES ($1,'可停用','18900004010',false,false,false,true),
            ($2,'只读客户','18900004011',false,false,true,false),
            ($3,'旧名册维护','18900004012',true,true,false,false)`,
    [updaterId, readId, rosterId],
  );
  updaterCookie = await adminSession(updaterId);
  readCookie = await adminSession(readId);
  rosterCookie = await adminSession(rosterId);
  const employee = await createSession(db, { tenantId: T1, employeeId: EMP.member, ttlDays: 1 });
  employeeCookie = 'qingdan_session=' + employee.token;

  // 目标员工的旧凭证：两个会话、一个 API Token、一条未消费登录码。
  for (let i = 0; i < 2; i++) {
    await db.query(
      "INSERT INTO session(id,tenant_id,employee_id,token_hash,expires_at) VALUES ($1,$2,$3,$4,now()+interval '1 day')",
      [randomUUID(), T1, EMP.member, hash(randomUUID())],
    );
  }
  await db.query(
    `INSERT INTO api_token(id,tenant_id,employee_id,name,scope,token_hash,status,created_by)
     VALUES ($1,$2,$3,'旧令牌','[]'::jsonb,$4,'active',$3)`,
    [randomUUID(), T1, EMP.member, hash(randomUUID())],
  );
  await db.query(
    `INSERT INTO login_code(id,phone,code_hash,expires_at) VALUES ($1,'18900004003','h',now()+interval '5 minutes')`,
    [randomUUID()],
  );
});
afterAll(async () => {
  await test?.database.close();
});

async function statusOf(employeeId: string) {
  return (
    await test.database.query<{ status: string; version: number }>('SELECT status,version FROM employee WHERE id=$1', [
      employeeId,
    ])
  ).rows[0];
}

it('停用个人：撤销会话/令牌/登录码，不影响他人与整户状态，审计记录开发者', async () => {
  const db = test.database;
  const updated = await setCustomerEmployeeStatus(
    db,
    request(updaterCookie),
    { tenantId: T1, employeeId: EMP.member, version: 1 },
    { status: '停用' },
  );
  expect(updated).toMatchObject({ id: EMP.member, tenantId: T1, status: '停用', version: 2, isOwner: false });

  expect((await db.query("SELECT 1 FROM session WHERE employee_id=$1 AND revoked_at IS NULL", [EMP.member])).rows).toHaveLength(0);
  expect(
    (await db.query("SELECT status FROM api_token WHERE employee_id=$1", [EMP.member])).rows,
  ).toEqual([{ status: 'revoked' }]);
  expect(
    (await db.query("SELECT consumed_at FROM login_code WHERE phone='18900004003'")).rows[0]!.consumed_at,
  ).not.toBeNull();
  expect(await statusOf(EMP.owner1)).toMatchObject({ status: '在职' });
  expect((await db.query('SELECT status FROM tenant WHERE id=$1', [T1])).rows[0]).toEqual({ status: '启用' });

  const audit = (
    await db.query<{ actor_type: string; actor_id: string; object_id: string }>(
      "SELECT actor_type,actor_id,object_id FROM audit_log WHERE action='developer_customer_accounts.employee.status' AND object_id=$1 ORDER BY occurred_at DESC",
      [EMP.member],
    )
  ).rows[0];
  expect(audit).toMatchObject({ actor_type: 'platform', actor_id: 'platform:' + updaterId, object_id: EMP.member });
});

it('恢复个人：旧会话/旧令牌不复活，也不改整户状态', async () => {
  const db = test.database;
  const restored = await setCustomerEmployeeStatus(
    db,
    request(updaterCookie),
    { tenantId: T1, employeeId: EMP.member, version: 2 },
    { status: '在职' },
  );
  expect(restored).toMatchObject({ status: '在职', version: 3 });
  expect((await db.query("SELECT 1 FROM session WHERE employee_id=$1 AND revoked_at IS NULL", [EMP.member])).rows).toHaveLength(0);
  expect((await db.query("SELECT 1 FROM api_token WHERE employee_id=$1 AND status='active'", [EMP.member])).rows).toHaveLength(0);
  expect((await db.query('SELECT status FROM tenant WHERE id=$1', [T1])).rows[0]).toEqual({ status: '启用' });
});

it('旧名册/只读/员工会话都不能停用；无版本或过期版本拒绝且无局部写入', async () => {
  const db = test.database;
  for (const cookie of [readCookie, rosterCookie]) {
    await expect(
      setCustomerEmployeeStatus(db, request(cookie), { tenantId: T1, employeeId: EMP.owner1, version: 1 }, { status: '停用' }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
  }
  await expect(
    setCustomerEmployeeStatus(db, request(employeeCookie), { tenantId: T1, employeeId: EMP.owner1, version: 1 }, { status: '停用' }),
  ).rejects.toMatchObject({ code: 'UNAUTHENTICATED' });

  await expect(
    setCustomerEmployeeStatus(db, request(updaterCookie), { tenantId: T1, employeeId: EMP.member, version: 99 }, { status: '停用' }),
  ).rejects.toMatchObject({ code: 'VERSION_CONFLICT' });
  await expect(
    setCustomerEmployeeStatus(db, request(updaterCookie), { tenantId: T1, employeeId: EMP.member, version: 0 }, { status: '停用' }),
  ).rejects.toMatchObject({ code: 'VERSION_CONFLICT' });
  expect((await statusOf(EMP.member)).status).toBe('在职');
  // 跨户：乙员工不能经甲的 tenantId 操作。
  await expect(
    setCustomerEmployeeStatus(db, request(updaterCookie), { tenantId: T1, employeeId: EMP.t2member, version: 1 }, { status: '停用' }),
  ).rejects.toMatchObject({ code: 'NOT_FOUND' });
  expect((await statusOf(EMP.t2member)).status).toBe('在职');
});

it('最后一名在用所有者不可停用；多所有者可停一个', async () => {
  const db = test.database;
  const first = await setCustomerEmployeeStatus(
    db,
    request(updaterCookie),
    { tenantId: T1, employeeId: EMP.owner1, version: 1 },
    { status: '停用' },
  );
  expect(first.status).toBe('停用');
  await expect(
    setCustomerEmployeeStatus(db, request(updaterCookie), { tenantId: T1, employeeId: EMP.owner2, version: 1 }, { status: '停用' }),
  ).rejects.toMatchObject({ code: 'STATE_CONFLICT' });
  const active = await db.query("SELECT count(*)::int AS n FROM employee WHERE tenant_id=$1 AND is_owner AND status='在职'", [T1]);
  expect(active.rows[0]).toEqual({ n: 1 });
});

it('跨原停用路径：旧路径只置停用留下凭证，新后台恢复前同事务清掉且不复活', async () => {
  const db = test.database;
  const cross = randomUUID();
  const phone = '18900004007';
  await db.query(
    `INSERT INTO employee(id,tenant_id,employee_no,name,phone,status,is_owner,version)
     VALUES ($1,$2,'000004','旧路径员工',$3,'在职',false,1)`,
    [cross, T1, phone],
  );
  await db.query(
    "INSERT INTO session(id,tenant_id,employee_id,token_hash,expires_at) VALUES ($1,$2,$3,$4,now()+interval '1 day')",
    [randomUUID(), T1, cross, hash(randomUUID())],
  );
  await db.query(
    `INSERT INTO api_token(id,tenant_id,employee_id,name,scope,token_hash,status,created_by)
     VALUES ($1,$2,$3,'旧令牌2','[]'::jsonb,$4,'active',$3)`,
    [randomUUID(), T1, cross, hash(randomUUID())],
  );
  await db.query(
    `INSERT INTO login_code(id,phone,code_hash,expires_at) VALUES ($1,$2,'h2',now()+interval '5 minutes')`,
    [randomUUID(), phone],
  );
  // 旧平台停用路径：只改状态/版本，不吊销凭证（这是缺口来源）。
  await db.query(
    "UPDATE employee SET status='停用', version=version+1, disabled_at=now() WHERE id=$1 AND tenant_id=$2",
    [cross, T1],
  );

  const restored = await setCustomerEmployeeStatus(
    db,
    request(updaterCookie),
    { tenantId: T1, employeeId: cross, version: 2 },
    { status: '在职' },
  );
  expect(restored).toMatchObject({ status: '在职', version: 3 });
  expect((await db.query("SELECT 1 FROM session WHERE employee_id=$1 AND revoked_at IS NULL", [cross])).rows).toHaveLength(0);
  expect((await db.query("SELECT 1 FROM api_token WHERE employee_id=$1 AND status='active'", [cross])).rows).toHaveLength(0);
  expect((await db.query('SELECT consumed_at FROM login_code WHERE phone=$1', [phone])).rows[0]!.consumed_at).not.toBeNull();
  // 其他员工不受影响。
  expect((await statusOf(EMP.owner2)).status).toBe('在职');
});

it('同户并发停两名所有者：恰好成功一个，不能剩 0 人', async () => {
  const db = test.database;
  const results = await Promise.allSettled([
    setCustomerEmployeeStatus(db, request(updaterCookie), { tenantId: T3, employeeId: EMP.t3a, version: 1 }, { status: '停用' }),
    setCustomerEmployeeStatus(db, request(updaterCookie), { tenantId: T3, employeeId: EMP.t3b, version: 1 }, { status: '停用' }),
  ]);
  expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
  expect(results.filter((r) => r.status === 'rejected')[0]?.reason).toMatchObject({ code: 'STATE_CONFLICT' });
  const active = await db.query("SELECT count(*)::int AS n FROM employee WHERE tenant_id=$1 AND is_owner AND status='在职'", [T3]);
  expect(active.rows[0]).toEqual({ n: 1 });
});
