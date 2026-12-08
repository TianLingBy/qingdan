import type { FastifyRequest } from 'fastify';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { createTestDatabase, type TestDatabase } from '../../testing/pglite.js';
import { takeEmployeeNo } from '../../platform/numbering/service.js';
import { createCustomerAccount } from './customer-create.js';

/** #600 A2：开户用例（PGlite 单测；真实 qingdan_tenant_writer 身份由 PG18 验收）。 */

let test: TestDatabase;
let creatorId: string;
let creatorCookie: string;
let employeeOnlyCookie: string;

const request = (cookie: string) =>
  ({ headers: { cookie }, auditSource: 'api' }) as unknown as FastifyRequest;
const hash = (token: string) => createHash('sha256').update(token).digest('hex');

async function sessionCookie(id: string) {
  const token = randomBytes(32).toString('hex');
  await test.database.query(
    "INSERT INTO admin_session(id,account_id,token_hash,expires_at) VALUES ($1,$2,$3,now()+interval '1 day')",
    [randomUUID(), id, hash(token)],
  );
  return 'qingdan_admin_session=' + token;
}

beforeAll(async () => {
  test = await createTestDatabase();
  creatorId = randomUUID();
  const employeeOnly = randomUUID();
  await test.database.query(
    `INSERT INTO admin_account(id,name,phone,can_create_tenants,can_create_customer_accounts)
     VALUES ($1,'整户开户','18900009001',true,false), ($2,'员工管理','18900009002',false,true)`,
    [creatorId, employeeOnly],
  );
  creatorCookie = await sessionCookie(creatorId);
  employeeOnlyCookie = await sessionCookie(employeeOnly);
});
afterAll(async () => {
  await test?.database.close();
});

const INPUT = {
  name: '合成新客户',
  ownerName: '合成老板',
  phone: '18900009011',
  companyName: '合成首家公司',
};

it('未配置专用写池时拒绝开户且不落地任何数据', async () => {
  const db = test.database;
  const before = (await db.query<{ n: number }>('SELECT count(*)::int AS n FROM tenant')).rows[0]!.n;
  await expect(createCustomerAccount(db, null, request(creatorCookie), INPUT)).rejects.toMatchObject({
    code: 'NOT_IMPLEMENTED',
  });
  expect((await db.query<{ n: number }>('SELECT count(*)::int AS n FROM tenant')).rows[0]!.n).toBe(before);
});

it('仅员工管理 create 的账号不能开户', async () => {
  const db = test.database;
  await expect(createCustomerAccount(db, db, request(employeeOnlyCookie), INPUT)).rejects.toMatchObject({
    code: 'FORBIDDEN',
  });
  expect((await db.query("SELECT 1 FROM tenant WHERE name='合成新客户'")).rows).toHaveLength(0);
});

it('有整户 create + 专用写池：一次事务产出 tenant/公司 0001/零权限岗位/owner/ECP/工号', async () => {
  const db = test.database;
  const created = await createCustomerAccount(db, db, request(creatorCookie), INPUT);
  expect(created).toMatchObject({
    name: '合成新客户',
    status: '启用',
    version: 1,
    company: { name: '合成首家公司', code: '0001' },
    position: { name: '普通员工' },
    owner: { name: '合成老板', employeeNo: '000001', status: '在职', phoneMasked: '189****9011' },
  });
  expect(JSON.stringify(created)).not.toContain(INPUT.phone);
  const db_ = db;
  const tenant = (await db_.query('SELECT status,version FROM tenant WHERE id=$1', [created.tenantId])).rows[0];
  expect(tenant).toEqual({ status: '启用', version: 1 });
  const company = (
    await db_.query('SELECT name,code FROM company WHERE id=$1 AND tenant_id=$2', [created.company.id, created.tenantId])
  ).rows[0];
  expect(company).toEqual({ name: '合成首家公司', code: '0001' });
  const perms = await db_.query('SELECT 1 FROM position_permission WHERE position_id=$1', [created.position.id]);
  expect(perms.rows).toHaveLength(0);
  const ecp = await db_.query(
    'SELECT 1 FROM employee_company_position WHERE employee_id=$1 AND company_id=$2 AND position_id=$3',
    [created.owner.id, created.company.id, created.position.id],
  );
  expect(ecp.rows).toHaveLength(1);
  const owner = (await db_.query('SELECT is_owner,status FROM employee WHERE id=$1', [created.owner.id])).rows[0];
  expect(owner).toEqual({ is_owner: true, status: '在职' });
  expect(await db_.transaction((tx) => takeEmployeeNo(tx, created.tenantId))).toBe('000002');
  const audit = await db_.query(
    "SELECT 1 FROM audit_log WHERE action='developer_tenants.customer.create' AND object_id=$1 AND tenant_id IS NULL",
    [created.tenantId],
  );
  expect(audit.rows).toHaveLength(1);
});

it('手机号重号整笔回滚：不留半户', async () => {
  const db = test.database;
  const otherTenant = randomUUID();
  await db.query("INSERT INTO tenant(id,name,status,version) VALUES ($1,'已有户','启用',1)", [otherTenant]);
  await db.query(
    `INSERT INTO employee(id,tenant_id,employee_no,name,phone,status,is_owner,version)
     VALUES ($1,$2,'000001','占用者',$3,'在职',false,1)`,
    [randomUUID(), otherTenant, '18900009012'],
  );
  const before = (await db.query<{ n: number }>('SELECT count(*)::int AS n FROM tenant')).rows[0]!.n;
  await expect(
    createCustomerAccount(db, db, request(creatorCookie), { ...INPUT, name: '冲突客户', phone: '18900009012' }),
  ).rejects.toMatchObject({ code: 'STATE_CONFLICT', message: '手机号已被占用' });
  expect((await db.query<{ n: number }>('SELECT count(*)::int AS n FROM tenant')).rows[0]!.n).toBe(before);
  expect((await db.query("SELECT 1 FROM company WHERE name='合成首家公司' AND tenant_id NOT IN (SELECT id FROM tenant WHERE name='合成新客户')")).rows).toHaveLength(0);
});

it('共享应用角色无函数执行权，专用角色有', async () => {
  const db = test.database;
  const sig = 'developer_create_customer_full(uuid,uuid,text,text,text,text,text,text)';
  const app = (await db.query(`SELECT has_function_privilege('qingdan_app',$1,'EXECUTE') AS ok`, [sig])).rows[0] as { ok: boolean };
  const writer = (await db.query(`SELECT has_function_privilege('qingdan_tenant_writer',$1,'EXECUTE') AS ok`, [sig])).rows[0] as { ok: boolean };
  expect(app.ok).toBe(false);
  expect(writer.ok).toBe(true);
});
