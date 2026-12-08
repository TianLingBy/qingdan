// #600 整户生命周期（开户 / 整户停用恢复）真实 PostgreSQL 18 回归。
// 专用库 qingdan_tenant_lifecycle_ci；owner 连接仅 fixture 与检查，调用身份是
// qingdan_app（读/审计）与 qingdan_tenant_writer（固定整户写函数），两者互不继承。
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { createPgDatabase } from '../apps/api/dist/platform/db/client.js';
import { withTenant } from '../apps/api/dist/platform/auth/tenant-context.js';
import { takeEmployeeNo } from '../apps/api/dist/platform/numbering/service.js';
const { Client } = createRequire(new URL('../apps/api/package.json', import.meta.url))('pg');

const conn = process.env.QINGDAN_TENANT_LIFECYCLE_TEST_DB;
assert(conn && new URL(conn).pathname === '/qingdan_tenant_lifecycle_ci', 'requires dedicated qingdan_tenant_lifecycle_ci');
const appUrl = new URL(conn);
appUrl.searchParams.set('options', '-c role=qingdan_app');
const writerUrl = new URL(conn);
writerUrl.searchParams.set('options', '-c role=qingdan_tenant_writer');
const owner = new Client({ connectionString: conn });
await owner.connect();
const appDb = createPgDatabase(appUrl.toString());
const writerDb = createPgDatabase(writerUrl.toString());
const numbers = ['18900012001', '18900012002', '18900012003', '18900012004', '18900012005', '18900012006'];

const app = appDb.database;
const writer = writerDb.database;
const ownerQ = (sql, params) => owner.query(sql, params);

try {
  assert.equal((await app.query('SELECT current_user AS u')).rows[0].u, 'qingdan_app');
  assert.equal((await writer.query('SELECT current_user AS u')).rows[0].u, 'qingdan_tenant_writer');

  // owner 只做 fixture。
  const creatorId = randomUUID(), creatorSession = randomUUID();
  const noPermId = randomUUID();
  const T0 = randomUUID();
  await ownerQ("INSERT INTO tenant(id,name,status,version) VALUES ($1,'fixture其他户','启用',3)", [T0]);
  await ownerQ(
    `INSERT INTO employee(id,tenant_id,employee_no,name,phone,status,is_owner,version)
     VALUES ($1,$2,'000001','其他户员工',$3,'在职',false,1)`,
    [randomUUID(), T0, numbers[2]],
  );
  await ownerQ(
    `INSERT INTO admin_account(id,name,phone,can_create_tenants,can_update_tenants)
     VALUES ($1,'生命周期员',$3,true,true), ($2,'无权员',$4,false,false)`,
    [creatorId, noPermId, numbers[0], numbers[1]],
  );
  await ownerQ(
    "INSERT INTO admin_session(id,account_id,token_hash,expires_at) VALUES ($1,$2,'h1',now()+interval '1 hour')",
    [creatorSession, creatorId],
  );

  // 角色隔离：app 无固定函数执行权，writer 有；writer 不能直接写 tenant。
  const privs = (
    await ownerQ(
      `SELECT has_function_privilege('qingdan_app','developer_create_customer_full(uuid,uuid,text,text,text,text,text,text)','EXECUTE') AS app_create,
              has_function_privilege('qingdan_app','developer_set_tenant_status(uuid,uuid,uuid,text,int,text,text)','EXECUTE') AS app_status,
              has_function_privilege('qingdan_tenant_writer','developer_create_customer_full(uuid,uuid,text,text,text,text,text,text)','EXECUTE') AS writer_create,
              has_function_privilege('qingdan_tenant_writer','developer_set_tenant_status(uuid,uuid,uuid,text,int,text,text)','EXECUTE') AS writer_status,
              has_table_privilege('qingdan_tenant_writer','tenant','INSERT') AS writer_tenant_insert`,
    )
  ).rows[0];
  assert.deepEqual(privs, {
    app_create: false, app_status: false, writer_create: true, writer_status: true, writer_tenant_insert: false,
  });

  // 开户：writer 身份调用固定函数。
  const opened = (
    await writer.query(
      "SELECT developer_create_customer_full($1::uuid,$2::uuid,'生命周期客户','生命周期老板',$3,'生命周期公司','req-open','api') AS r",
      [creatorId, creatorSession, numbers[3]],
    )
  ).rows[0].r;
  assert.equal(opened.company.code, '0001');
  assert.equal(opened.owner.employeeNo, '000001');
  const T1 = opened.tenantId;
  const zeroPerm = await ownerQ('SELECT 1 FROM position_permission WHERE position_id=$1', [opened.position.id]);
  assert.equal(zeroPerm.rows.length, 0);
  const ecp = await ownerQ(
    'SELECT 1 FROM employee_company_position WHERE employee_id=$1 AND company_id=$2',
    [opened.owner.id, opened.company.id],
  );
  assert.equal(ecp.rows.length, 1);
  assert.equal(await withTenant(app, T1, (tx) => takeEmployeeNo(tx, T1)), '000002');

  // 加一个原已单停员工 + 凭证（owner fixture）。
  const disabledEmp = randomUUID();
  await ownerQ(
    `INSERT INTO employee(id,tenant_id,employee_no,name,phone,status,is_owner,version)
     VALUES ($1,$2,'000002','原单停员工',$3,'停用',false,4)`,
    [disabledEmp, T1, numbers[4]],
  );
  for (const [emp, phone] of [[opened.owner.id, numbers[3]], [disabledEmp, numbers[4]]]) {
    await ownerQ(
      "INSERT INTO session(id,tenant_id,employee_id,token_hash,expires_at) VALUES ($1,$2,$3,$4,now()+interval '1 hour')",
      [randomUUID(), T1, emp, randomUUID()],
    );
    await ownerQ(
      `INSERT INTO api_token(id,tenant_id,employee_id,name,scope,token_hash,status,created_by)
       VALUES ($1,$2,$3,'旧令牌','[]'::jsonb,$4,'active',$3)`,
      [randomUUID(), T1, emp, randomUUID()],
    );
    await ownerQ(
      "INSERT INTO login_code(id,phone,code_hash,expires_at) VALUES ($1,$2,'h',now()+interval '5 minutes')",
      [randomUUID(), phone],
    );
  }

  // 整户停用：writer 调用；所有员工凭证撤销、个人状态不变、其他户不变、审计写入。
  await writer.query("SELECT developer_set_tenant_status($1::uuid,$2::uuid,$3::uuid,'停用',1,'req-suspend','api')", [
    creatorId, creatorSession, T1,
  ]);
  const afterSuspend = (
    await ownerQ(
      `SELECT t.status,t.version,
              (SELECT count(*)::int FROM session s WHERE s.tenant_id=t.id AND s.revoked_at IS NULL) AS live_sessions,
              (SELECT count(*)::int FROM api_token a WHERE a.tenant_id=t.id AND a.status='active') AS live_tokens,
              (SELECT count(*)::int FROM login_code lc JOIN employee e ON e.phone=lc.phone WHERE e.tenant_id=t.id AND lc.consumed_at IS NULL) AS live_codes
         FROM tenant t WHERE t.id=$1`,
      [T1],
    )
  ).rows[0];
  assert.deepEqual(afterSuspend, { status: '停用', version: 2, live_sessions: 0, live_tokens: 0, live_codes: 0 });
  assert.deepEqual(
    (await ownerQ('SELECT status,version FROM employee WHERE id=$1', [disabledEmp])).rows[0],
    { status: '停用', version: 4 },
  );
  assert.deepEqual(
    (await ownerQ('SELECT status,version FROM tenant WHERE id=$1', [T0])).rows[0],
    { status: '启用', version: 3 },
  );
  assert.equal(
    (await ownerQ("SELECT count(*)::int AS n FROM audit_log WHERE action='developer_tenants.customer.suspend' AND object_id=$1", [T1])).rows[0].n,
    1,
  );

  // 恢复：writer；个人状态/版本不变、旧凭证不复活。
  await writer.query("SELECT developer_set_tenant_status($1::uuid,$2::uuid,$3::uuid,'启用',2,'req-resume','api')", [
    creatorId, creatorSession, T1,
  ]);
  assert.deepEqual(
    (await ownerQ('SELECT status,version FROM tenant WHERE id=$1', [T1])).rows[0],
    { status: '启用', version: 3 },
  );
  assert.deepEqual(
    (await ownerQ('SELECT status,version FROM employee WHERE id=$1', [opened.owner.id])).rows[0],
    { status: '在职', version: 1 },
  );
  assert.equal(
    (await ownerQ("SELECT count(*)::int AS n FROM session WHERE tenant_id=$1 AND revoked_at IS NULL", [T1])).rows[0].n,
    0,
  );

  // 审计失败：触发器注入 → 整笔回滚（状态/凭证都不变）。
  const T2 = (
    await writer.query(
      "SELECT developer_create_customer_full($1::uuid,$2::uuid,'审计失败户','审计老板',$3,'审计公司','req-open2','api') AS r",
      [creatorId, creatorSession, numbers[5]],
    )
  ).rows[0].r;
  await ownerQ(
    "INSERT INTO session(id,tenant_id,employee_id,token_hash,expires_at) VALUES ($1,$2,$3,$4,now()+interval '1 hour')",
    [randomUUID(), T2.tenantId, T2.owner.id, randomUUID()],
  );
  await ownerQ(
    `CREATE FUNCTION _lifecycle_audit_fail() RETURNS trigger LANGUAGE plpgsql AS $$
     BEGIN IF NEW.request_id = 'req-fail' THEN RAISE EXCEPTION 'audit boom'; END IF; RETURN NEW; END $$`,
  );
  await ownerQ('CREATE TRIGGER _lifecycle_audit_fail BEFORE INSERT ON audit_log FOR EACH ROW EXECUTE FUNCTION _lifecycle_audit_fail()');
  try {
    await assert.rejects(
      writer.query("SELECT developer_set_tenant_status($1::uuid,$2::uuid,$3::uuid,'停用',1,'req-fail','api')", [
        creatorId, creatorSession, T2.tenantId,
      ]),
      /audit boom/,
    );
  } finally {
    await ownerQ('DROP TRIGGER IF EXISTS _lifecycle_audit_fail ON audit_log');
    await ownerQ('DROP FUNCTION IF EXISTS _lifecycle_audit_fail()');
  }
  assert.deepEqual(
    (await ownerQ('SELECT status,version FROM tenant WHERE id=$1', [T2.tenantId])).rows[0],
    { status: '启用', version: 1 },
  );
  assert.equal(
    (await ownerQ('SELECT count(*)::int AS n FROM session WHERE tenant_id=$1 AND revoked_at IS NULL', [T2.tenantId])).rows[0].n,
    1,
  );

  // 缺权限 / 版本冲突。
  await assert.rejects(
    writer.query("SELECT developer_create_customer_full($1::uuid,$2::uuid,'越权户','某人',$3,'越权公司','req-no','api')", [
      noPermId, creatorSession, '18900012009',
    ]),
    (e) => e.code === '42501',
  );
  await assert.rejects(
    writer.query("SELECT developer_set_tenant_status($1::uuid,$2::uuid,$3::uuid,'停用',9,'req-version','api')", [
      creatorId, creatorSession, T1,
    ]),
    (e) => e.code === '40001',
  );

  console.log('PG18 lifecycle: role isolation, atomic open (company 0001/zero-perm position/ECP/next 000002), tenant suspend/resume incl disabled employees + other tenant untouched, audit-failure rollback, 42501/40001 passed');
} finally {
  await Promise.allSettled([owner.end(), appDb.database.close(), writerDb.database.close()]);
}
