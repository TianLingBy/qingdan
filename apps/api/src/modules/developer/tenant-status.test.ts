import type { FastifyRequest } from 'fastify';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { createTestDatabase, type TestDatabase } from '../../testing/pglite.js';
import { setTenantStatus, summarizeTenant } from './tenant-status.js';

/** #600 第2片：整户暂停/恢复 + 真实统计（合成数据）。 */

let test: TestDatabase;
let updaterId: string;
let updaterCookie: string;
let readerCookie: string;
let employeeOnlyCookie: string;
const T1 = randomUUID();
const T2 = randomUUID();
const EMP = { a: randomUUID(), disabled: randomUUID(), t2: randomUUID() };
const PHONES = ['18900010001', '18900010002', '18900010003'];

const request = (cookie: string) =>
  ({ headers: { cookie }, auditSource: 'api' }) as unknown as FastifyRequest;
const hash = (t: string) => createHash('sha256').update(t).digest('hex');

async function cookieFor(id: string) {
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
  await db.query("INSERT INTO tenant(id,name,status,version) VALUES ($1,'甲户','启用',1),($2,'乙户','启用',5)", [T1, T2]);
  await db.query(
    `INSERT INTO employee(id,tenant_id,employee_no,name,phone,status,is_owner,version) VALUES
       ($1,$4,'000001','甲在职','${PHONES[0]}','在职',true,2),
       ($2,$4,'000002','甲已单停','${PHONES[1]}','停用',false,3),
       ($3,$5,'000001','乙员工','${PHONES[2]}','在职',false,1)`,
    [EMP.a, EMP.disabled, EMP.t2, T1, T2],
  );
  for (const [employee, tenant] of [[EMP.a, T1], [EMP.disabled, T1], [EMP.t2, T2]] as const) {
    await db.query(
      "INSERT INTO session(id,tenant_id,employee_id,token_hash,expires_at) VALUES ($1,$2,$3,$4,now()+interval '1 day')",
      [randomUUID(), tenant, employee, hash(randomUUID())],
    );
    await db.query(
      `INSERT INTO api_token(id,tenant_id,employee_id,name,scope,token_hash,status,created_by)
       VALUES ($1,$2,$3,'旧令牌','[]'::jsonb,$4,'active',$3)`,
      [randomUUID(), tenant, employee, hash(randomUUID())],
    );
    await db.query(
      "INSERT INTO login_code(id,phone,code_hash,expires_at) VALUES ($1,$2,'h',now()+interval '5 minutes')",
      [randomUUID(), PHONES[[EMP.a, EMP.disabled, EMP.t2].indexOf(employee)]],
    );
  }
  updaterId = randomUUID();
  const reader = randomUUID();
  const employeeOnly = randomUUID();
  await db.query(
    `INSERT INTO admin_account(id,name,phone,can_update_tenants,can_read_customer_accounts,can_create_customer_accounts)
     VALUES ($1,'整户维护','18900010011',true,false,false),
            ($2,'只读目录','18900010012',false,true,false),
            ($3,'员工管理','18900010013',false,false,true)`,
    [updaterId, reader, employeeOnly],
  );
  updaterCookie = await cookieFor(updaterId);
  readerCookie = await cookieFor(reader);
  employeeOnlyCookie = await cookieFor(employeeOnly);
});
afterAll(async () => {
  await test?.database.close();
});

async function live(employeeId: string) {
  const db = test.database;
  return {
    sessions: (await db.query('SELECT 1 FROM session WHERE employee_id=$1 AND revoked_at IS NULL', [employeeId])).rows.length,
    tokens: (await db.query("SELECT 1 FROM api_token WHERE employee_id=$1 AND status='active'", [employeeId])).rows.length,
  };
}

it('统计：真实全户总数/在职/原单停，不受分页与搜索影响', async () => {
  const summary = await summarizeTenant(test.database, request(readerCookie), T1);
  expect(summary).toEqual({ tenantId: T1, version: 1, totalEmployees: 2, activeEmployees: 1, disabledEmployees: 1 });
  const t2 = await summarizeTenant(test.database, request(readerCookie), T2);
  expect(t2).toEqual({ tenantId: T2, version: 5, totalEmployees: 1, activeEmployees: 1, disabledEmployees: 0 });
});

it('停用整户：全户含已单停员工凭证撤销，个人状态/版本不变，其他户不动，审计记录开发者', async () => {
  const db = test.database;
  const result = await setTenantStatus(db, db, request(updaterCookie), T1, 1, { status: '停用' });
  expect(result).toEqual({ tenantId: T1, name: '甲户', status: '停用', version: 2 });
  for (const employee of [EMP.a, EMP.disabled]) {
    expect(await live(employee)).toEqual({ sessions: 0, tokens: 0 });
  }
  expect(await live(EMP.t2)).toEqual({ sessions: 1, tokens: 1 });
  const statuses = await db.query('SELECT id,status,version FROM employee WHERE tenant_id=$1 ORDER BY id', [T1]);
  expect(statuses.rows).toEqual(
    expect.arrayContaining([
      { id: EMP.a, status: '在职', version: 2 },
      { id: EMP.disabled, status: '停用', version: 3 },
    ]),
  );
  const codes = await db.query(
    `SELECT count(*)::int AS n FROM login_code WHERE phone = ANY($1) AND consumed_at IS NULL`,
    [PHONES.slice(0, 2)],
  );
  expect(codes.rows[0]).toEqual({ n: 0 });
  const audit = await db.query(
    "SELECT 1 FROM audit_log WHERE action='developer_tenants.customer.suspend' AND object_id=$1 AND actor_id=$2",
    [T1, 'platform:' + updaterId],
  );
  expect(audit.rows).toHaveLength(1);
});

it('恢复整户：不改个人状态/版本，也不复活旧凭证；旧会话仍撤销', async () => {
  const db = test.database;
  const result = await setTenantStatus(db, db, request(updaterCookie), T1, 2, { status: '启用' });
  expect(result).toEqual({ tenantId: T1, name: '甲户', status: '启用', version: 3 });
  for (const employee of [EMP.a, EMP.disabled]) expect(await live(employee)).toEqual({ sessions: 0, tokens: 0 });
  const statuses = await db.query('SELECT status,version FROM employee WHERE id=$1', [EMP.a]);
  expect(statuses.rows[0]).toEqual({ status: '在职', version: 2 });
});

it('同状态幂等：不改版本、不重复撤销新凭证', async () => {
  const db = test.database;
  await db.query(
    "INSERT INTO session(id,tenant_id,employee_id,token_hash,expires_at) VALUES ($1,$2,$3,$4,now()+interval '1 day')",
    [randomUUID(), T1, EMP.a, hash(randomUUID())],
  );
  const same = await setTenantStatus(db, db, request(updaterCookie), T1, 3, { status: '启用' });
  expect(same.version).toBe(3);
  expect((await live(EMP.a)).sessions).toBe(1);
});

it('版本冲突/无写池/无整户授权均拒绝且不改状态', async () => {
  const db = test.database;
  await expect(setTenantStatus(db, db, request(updaterCookie), T1, 1, { status: '停用' })).rejects.toMatchObject({
    code: 'VERSION_CONFLICT',
  });
  await expect(setTenantStatus(db, null, request(updaterCookie), T1, 3, { status: '停用' })).rejects.toMatchObject({
    code: 'NOT_IMPLEMENTED',
  });
  await expect(setTenantStatus(db, db, request(employeeOnlyCookie), T1, 3, { status: '停用' })).rejects.toMatchObject({
    code: 'FORBIDDEN',
  });
  expect((await db.query('SELECT status,version FROM tenant WHERE id=$1', [T1])).rows[0]).toEqual({
    status: '启用',
    version: 3,
  });
});
