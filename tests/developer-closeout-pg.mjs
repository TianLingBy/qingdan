// #600 收尾：开发者改名真实 PG18 回归（专属库 qingdan_developer_closeout_ci）。
// owner/ops 仅 fixture；app（qingdan_app）与 writer（qingdan_tenant_writer）为真实调用身份。
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { createPgDatabase } from '../apps/api/dist/platform/db/client.js';
const { Client } = createRequire(new URL('../apps/api/package.json', import.meta.url))('pg');

const conn = process.env.QINGDAN_DEVELOPER_CLOSEOUT_TEST_DB;
assert(
  conn && new URL(conn).pathname === '/qingdan_developer_closeout_ci',
  'requires dedicated qingdan_developer_closeout_ci',
);
const appUrl = new URL(conn);
appUrl.searchParams.set('options', '-c role=qingdan_app');
const writerUrl = new URL(conn);
writerUrl.searchParams.set('options', '-c role=qingdan_tenant_writer');

const ops = new Client({ connectionString: conn }); // owner/fixture，不执行写函数
await ops.connect();
const appDb = createPgDatabase(appUrl.toString());
const writerDb = createPgDatabase(writerUrl.toString());
const app = appDb.database;
const writer = writerDb.database;
const opsQ = (sql, params) => ops.query(sql, params);
const phones = ['18900013001', '18900013002', '18900013003', '18900013004', '18900013005'];
const hash = () => randomBytes(16).toString('hex');

try {
  assert.equal((await app.query('SELECT current_user AS u')).rows[0].u, 'qingdan_app');
  assert.equal((await writer.query('SELECT current_user AS u')).rows[0].u, 'qingdan_tenant_writer');
  assert.equal((await opsQ('SELECT current_user AS u')).rows[0].u, 'postgres');

  // 五 scope 授权列 + 会话：owner 只准备 fixture。
  const accountId = randomUUID();
  const sessionId = randomUUID();
  await opsQ(
    `INSERT INTO admin_account(id,name,phone,can_read_customer_accounts,can_create_customer_accounts,
       can_update_customer_accounts,can_create_tenants,can_update_tenants)
     VALUES ($1,'收尾开发',$2,true,true,true,true,true)`,
    [accountId, phones[0]],
  );
  await opsQ(
    "INSERT INTO admin_session(id,account_id,token_hash,expires_at) VALUES ($1,$2,$3,now()+interval '1 hour')",
    [sessionId, accountId, hash()],
  );
  const five = (
    await opsQ(
      `SELECT can_read_customer_accounts AS r, can_create_customer_accounts AS c,
              can_update_customer_accounts AS u, can_create_tenants AS tc, can_update_tenants AS tu
         FROM admin_account WHERE id=$1`,
      [accountId],
    )
  ).rows[0];
  assert.deepEqual(five, { r: true, c: true, u: true, tc: true, tu: true });

  const open = async (name, phone) =>
    (
      await writer.query(
        "SELECT developer_create_customer_full($1::uuid,$2::uuid,$3,$3,$4,$5,'req-open','api') AS r",
        [accountId, sessionId, name, phone, name + '公司'],
      )
    ).rows[0].r;
  const a = await open('客户甲', phones[1]);
  const b = await open('对照客户', phones[2]);

  // 另一位 owner：客户改名只能同步首位 owner，其他 owner 不动。
  const secondOwner = randomUUID();
  await opsQ(
    `INSERT INTO employee(id,tenant_id,employee_no,name,phone,status,is_owner,version)
     VALUES ($1,$2,'000002','第二老板',$3,'在职',true,1)`,
    [secondOwner, a.tenantId, phones[3]],
  );
  await opsQ(
    `INSERT INTO employee(id,tenant_id,employee_no,name,phone,status,is_owner,version)
     VALUES ($1,$2,'000003','普通员工',$3,'停用',false,2)`,
    [randomUUID(), a.tenantId, phones[4]],
  );
  const stable = (
    await opsQ(
      `SELECT (SELECT name FROM company WHERE tenant_id=$1 ORDER BY code LIMIT 1) AS company_name,
              (SELECT phone FROM employee WHERE id=$2) AS owner_phone`,
      [a.tenantId, a.owner.id],
    )
  ).rows[0];
  assert.equal(stable.company_name, '客户甲公司');
  const bBefore = (await opsQ('SELECT name,version FROM tenant WHERE id=$1', [b.tenantId])).rows[0];

  const renamed = (
    await writer.query(
      "SELECT developer_rename_tenant($1::uuid,$2::uuid,$3::uuid,'客户甲改名',1,'req-r1','api') AS r",
      [accountId, sessionId, a.tenantId],
    )
  ).rows[0].r;
  assert.deepEqual(renamed, { tenantId: a.tenantId, name: '客户甲改名', version: 2 });
  const after = (
    await opsQ(
      `SELECT t.name AS tenant_name,t.version,
              (SELECT name FROM employee WHERE id=$2) AS primary_name,
              (SELECT name FROM employee WHERE id=$3) AS second_name,
              (SELECT version FROM employee WHERE id=$3) AS second_version,
              (SELECT name FROM employee WHERE tenant_id=t.id AND is_owner=false ORDER BY employee_no LIMIT 1) AS employee_name,
              (SELECT status FROM employee WHERE tenant_id=t.id AND is_owner=false ORDER BY employee_no LIMIT 1) AS employee_status
         FROM tenant t WHERE t.id=$1`,
      [a.tenantId, a.owner.id, secondOwner],
    )
  ).rows[0];
  assert.deepEqual(after, {
    tenant_name: '客户甲改名',
    version: 2,
    primary_name: '客户甲改名',
    second_name: '第二老板',
    second_version: 1,
    employee_name: '普通员工',
    employee_status: '停用',
  });
  assert.deepEqual(
    (
      await opsQ(
        `SELECT (SELECT name FROM company WHERE tenant_id=$1 ORDER BY code LIMIT 1) AS company_name,
                (SELECT phone FROM employee WHERE id=$2) AS owner_phone`,
        [a.tenantId, a.owner.id],
      )
    ).rows[0],
    stable,
  );
  assert.deepEqual((await opsQ('SELECT name,version FROM tenant WHERE id=$1', [b.tenantId])).rows[0], bBefore);

  // 员工：普通员工可改；owner（含第二位）一律 42501；冲突 40001 不留部分修改。
  const employee = (
    await opsQ("SELECT id,version FROM employee WHERE tenant_id=$1 AND is_owner=false LIMIT 1", [a.tenantId])
  ).rows[0];
  const empRenamed = (
    await writer.query(
      "SELECT developer_rename_employee($1::uuid,$2::uuid,$3::uuid,$4::uuid,'普通员工改名',$5,'req-e1','api') AS r",
      [accountId, sessionId, a.tenantId, employee.id, employee.version],
    )
  ).rows[0].r;
  assert.equal(empRenamed.name, '普通员工改名');
  await assert.rejects(
    writer.query(
      "SELECT developer_rename_employee($1::uuid,$2::uuid,$3::uuid,$4::uuid,'非法改老板',$5,'req-e2','api')",
      [accountId, sessionId, a.tenantId, a.owner.id, a.owner.version],
    ),
    (e) => e.code === '42501',
  );
  await assert.rejects(
    writer.query(
      "SELECT developer_rename_tenant($1::uuid,$2::uuid,$3::uuid,'冲突改名',1,'req-r2','api')",
      [accountId, sessionId, a.tenantId],
    ),
    (e) => e.code === '40001',
  );
  assert.deepEqual(
    (await opsQ('SELECT name,version FROM tenant WHERE id=$1', [a.tenantId])).rows[0],
    { name: '客户甲改名', version: 2 },
  );

  // 同会话撤权：改列立即生效，无需重新登录。
  await opsQ('UPDATE admin_account SET can_update_tenants=false WHERE id=$1', [accountId]);
  await assert.rejects(
    writer.query(
      "SELECT developer_rename_tenant($1::uuid,$2::uuid,$3::uuid,'撤权改名',2,'req-r3','api')",
      [accountId, sessionId, a.tenantId],
    ),
    (e) => e.code === '42501',
  );
  await opsQ('UPDATE admin_account SET can_update_tenants=true, can_update_customer_accounts=false WHERE id=$1', [
    accountId,
  ]);
  await assert.rejects(
    writer.query(
      "SELECT developer_rename_employee($1::uuid,$2::uuid,$3::uuid,$4::uuid,'撤权改员工',$5,'req-e3','api')",
      [accountId, sessionId, a.tenantId, employee.id, empRenamed.version],
    ),
    (e) => e.code === '42501',
  );
  await opsQ('UPDATE admin_session SET revoked_at=now() WHERE id=$1', [sessionId]);
  await assert.rejects(
    writer.query(
      "SELECT developer_rename_tenant($1::uuid,$2::uuid,$3::uuid,'撤销会话改名',2,'req-r4','api')",
      [accountId, sessionId, a.tenantId],
    ),
    (e) => e.code === '42501',
  );

  // 角色边界：app 无固定函数执行权；writer 有。
  const privs = (
    await opsQ(
      `SELECT has_function_privilege('qingdan_app','developer_rename_tenant(uuid,uuid,uuid,text,int,text,text)','EXECUTE') AS app_tenant,
              has_function_privilege('qingdan_tenant_writer','developer_rename_tenant(uuid,uuid,uuid,text,int,text,text)','EXECUTE') AS writer_tenant,
              has_function_privilege('qingdan_app','developer_rename_employee(uuid,uuid,uuid,uuid,text,int,text,text)','EXECUTE') AS app_employee,
              has_function_privilege('qingdan_tenant_writer','developer_rename_employee(uuid,uuid,uuid,uuid,text,int,text,text)','EXECUTE') AS writer_employee`,
    )
  ).rows[0];
  assert.deepEqual(privs, {
    app_tenant: false,
    writer_tenant: true,
    app_employee: false,
    writer_employee: true,
  });

  console.log(
    'PG18 closeout passed: five scopes + same-session revocation, customer/primary-owner rename sync, second owner/employee/company/phone/other tenant unchanged, employee cannot rename owner, 40001 no partial, app/writer boundary',
  );
} finally {
  await Promise.allSettled([ops.end(), appDb.database.close(), writerDb.database.close()]);
}
