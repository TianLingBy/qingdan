// #600 W3：开发者在指定轻单客户下新建普通员工——真实 PostgreSQL 18 + 应用角色 qingdan_app 验证。
// 专用库 qingdan_employee_create_ci；fixture 走管理连接，被测用例全部用应用角色执行。
// 说明：HTTP 路由级验收在 apps/api/src/modules/developer/customer-employee-routes.test.ts（app.inject，PGlite）；
// 本脚本只补「真实 PG18 + 真实角色/RLS/权限」这一层，避免只在超级用户下绿灯。
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { createPgDatabase } from "../apps/api/dist/platform/db/client.js";

const conn = process.env.QINGDAN_EMPLOYEE_CREATE_TEST_DB;
assert(
  conn && new URL(conn).pathname === "/qingdan_employee_create_ci",
  "requires dedicated qingdan_employee_create_ci",
);

const { Client } = createRequire(new URL("../apps/api/package.json", import.meta.url))("pg");
const a = new Client({ connectionString: conn });
await a.connect();
const b = new Client({ connectionString: conn });
await b.connect();
const runtimeUrl = new URL(conn);
runtimeUrl.searchParams.set("options", "-c role=qingdan_app");
const appRole = createPgDatabase(runtimeUrl.toString());

const TA = randomUUID();
const TB = randomUUID();
const CA1 = randomUUID();
const CA2 = randomUUID();
const CA_DISABLED = randomUUID();
const CB = randomUUID();
const PA1 = randomUUID();
const PA_DISABLED = randomUUID();
const PB = randomUUID();
const EMP_B = randomUUID();
const EXISTING_PHONE = "18900008001";
const token = (c) => c.repeat(64);
// 生产认证只存 cookie 的 sha256（hashSessionToken / auth_resolve_session），
// fixture 必须写同一形态的哈希，不能写明文，否则第一次解析就是 UNAUTHENTICATED。
const hash = (t) => createHash("sha256").update(t).digest("hex");
const requestOf = (cookie) => ({ headers: { cookie }, auditSource: "api" });

try {
  const version = (await a.query("SELECT current_setting('server_version_num')::int AS n")).rows[0].n;
  assert(version >= 180000 && version < 190000, `expect PostgreSQL 18, got server_version_num=${version}`);

  // ---- fixture（管理连接）：两户、启用/停用公司岗位、乙户已有员工、四类后台账号 ----
  await a.query("INSERT INTO tenant(id,name,status,version) VALUES ($1,'PG18甲客户','启用',1)", [TA]);
  await a.query("INSERT INTO tenant(id,name,status,version) VALUES ($1,'PG18乙客户','启用',1)", [TB]);
  await a.query("INSERT INTO company(id,tenant_id,name,code) VALUES ($1,$2,'甲公司一','0001')", [CA1, TA]);
  await a.query("INSERT INTO company(id,tenant_id,name,code) VALUES ($1,$2,'甲公司二','0002')", [CA2, TA]);
  await a.query(
    "INSERT INTO company(id,tenant_id,name,code,status) VALUES ($1,$2,'甲已停用','0003','停用')",
    [CA_DISABLED, TA],
  );
  await a.query("INSERT INTO company(id,tenant_id,name,code) VALUES ($1,$2,'乙公司','0001')", [CB, TB]);
  await a.query("INSERT INTO position(id,tenant_id,name) VALUES ($1,$2,'甲岗位一')", [PA1, TA]);
  await a.query("INSERT INTO position(id,tenant_id,name,status) VALUES ($1,$2,'甲岗位停用','停用')", [
    PA_DISABLED,
    TA,
  ]);
  await a.query("INSERT INTO position(id,tenant_id,name) VALUES ($1,$2,'乙岗位')", [PB, TB]);
  await a.query(
    `INSERT INTO employee(id,tenant_id,employee_no,name,phone,status,is_owner,version)
     VALUES ($1,$2,'990001','乙户已有员工',$3,'在职',false,1)`,
    [EMP_B, TB, EXISTING_PHONE],
  );

  const creatorId = randomUUID();
  const readerId = randomUUID();
  const rosterId = randomUUID();
  const updaterId = randomUUID();
  await a.query(
    `INSERT INTO admin_account(id,name,phone,can_create,can_update,can_read_customer_accounts,can_create_customer_accounts,can_update_customer_accounts)
     VALUES ($1,'可建员工','18900008101',false,false,true,true,false),
            ($2,'只读客户','18900008102',false,false,true,false,false),
            ($3,'旧名册维护','18900008103',true,true,false,false,false),
            ($4,'可停个人','18900008104',false,false,false,false,true)`,
    [creatorId, readerId, rosterId, updaterId],
  );
  await a.query(
    "INSERT INTO admin_session(id,account_id,token_hash,expires_at) VALUES ($1,$2,$3,now()+interval '1 hour')",
    [randomUUID(), creatorId, hash(token("a"))],
  );
  for (const [id, tokenChar] of [
    [readerId, "b"],
    [rosterId, "c"],
    [updaterId, "e"],
  ]) {
    await a.query(
      "INSERT INTO admin_session(id,account_id,token_hash,expires_at) VALUES ($1,$2,$3,now()+interval '1 hour')",
      [randomUUID(), id, hash(token(tokenChar))],
    );
  }
  await a.query(
    `INSERT INTO session(id,tenant_id,employee_id,token_hash,expires_at)
     VALUES ($1,$2,$3,$4,now()+interval '1 hour')`,
    [randomUUID(), TB, EMP_B, hash(token("d"))],
  );

  // ---- 运行身份确认 ----
  const identity = (await appRole.database.query("SELECT current_user AS u, current_database() AS d")).rows[0];
  assert.equal(identity.u, "qingdan_app");
  assert.equal(identity.d, "qingdan_employee_create_ci");

  const { createCustomerEmployee } = await import(
    "../apps/api/dist/modules/developer/customer-employee-create.js"
  );
  const { listCustomerEmployeeOptions } = await import(
    "../apps/api/dist/modules/developer/customer-employee-options.js"
  );
  const { listTenantEmployees } = await import("../apps/api/dist/modules/developer/customer-directory.js");

  const creatorReq = requestOf("qingdan_admin_session=" + token("a"));
  const readerReq = requestOf("qingdan_admin_session=" + token("b"));
  const rosterReq = requestOf("qingdan_admin_session=" + token("c"));
  const employeeReq = requestOf("qingdan_session=" + token("d"));

  // ---- 候选：只列本户启用的公司/岗位；无 create 授予/员工会话不可见 ----
  const { options } = await listCustomerEmployeeOptions(appRole.database, creatorReq, TA);
  assert.deepEqual(options, {
    companies: [
      { id: CA1, name: "甲公司一" },
      { id: CA2, name: "甲公司二" },
    ],
    positions: [{ id: PA1, name: "甲岗位一" }],
  });
  await assert.rejects(
    listCustomerEmployeeOptions(appRole.database, readerReq, TA),
    (e) => e.code === "FORBIDDEN",
  );
  await assert.rejects(
    listCustomerEmployeeOptions(appRole.database, rosterReq, TA),
    (e) => e.code === "FORBIDDEN",
  );
  await assert.rejects(
    listCustomerEmployeeOptions(appRole.database, employeeReq, TA),
    (e) => e.code === "UNAUTHENTICATED",
  );

  // ---- 新建：默认非所有者、D48 工号、全组合绑定、掩码、平台级审计 ----
  const created = await createCustomerEmployee(appRole.database, creatorReq, TA, {
    name: "PG18新员工",
    phone: "18900008201",
    companyIds: [CA1, CA2],
    positionIds: [PA1],
  });
  assert.equal(created.tenantId, TA);
  assert.equal(created.isOwner, false);
  assert.equal(created.status, "在职");
  assert.equal(created.version, 1);
  assert.equal(created.phoneMasked, "189****8201");
  assert(!JSON.stringify(created).includes("18900008201"));

  const row = (
    await a.query("SELECT tenant_id,employee_no,status,is_owner FROM employee WHERE id=$1", [created.id])
  ).rows[0];
  assert.deepEqual(row, { tenant_id: TA, employee_no: "000001", status: "在职", is_owner: false });
  const bindings = (
    await a.query("SELECT count(*)::int AS n FROM employee_company_position WHERE tenant_id=$1 AND employee_id=$2", [
      TA,
      created.id,
    ])
  ).rows[0].n;
  assert.equal(bindings, 2);

  const audit = (
    await a.query(
      "SELECT actor_type,actor_id,object_type,tenant_id FROM audit_log WHERE action='developer_customer_accounts.employee.create' AND object_id=$1",
      [created.id],
    )
  ).rows[0];
  assert.deepEqual(audit, {
    actor_type: "platform",
    actor_id: "platform:" + creatorId,
    object_type: "employee",
    tenant_id: null,
  });

  // ---- 员工路径查询看得到 ----
  const page = await listTenantEmployees(appRole.database, TA, {});
  assert(page.items.some((item) => item.id === created.id && item.version === 1));

  // ---- 重号：全平台唯一，409；无残余 ----
  const countBefore = (await a.query("SELECT count(*)::int AS n FROM employee WHERE tenant_id=$1", [TA])).rows[0].n;
  await assert.rejects(
    createCustomerEmployee(appRole.database, creatorReq, TA, {
      name: "重号",
      phone: EXISTING_PHONE,
      companyIds: [CA1],
      positionIds: [PA1],
    }),
    (e) => e.code === "STATE_CONFLICT",
  );
  assert.equal((await a.query("SELECT count(*)::int AS n FROM employee WHERE tenant_id=$1", [TA])).rows[0].n, countBefore);

  // ---- 跨户公司与岗位：404；无权限账号 403/401；都没有新行 ----
  await assert.rejects(
    createCustomerEmployee(appRole.database, creatorReq, TA, {
      name: "跨户公司",
      phone: "18900008202",
      companyIds: [CB],
      positionIds: [PA1],
    }),
    (e) => e.code === "NOT_FOUND",
  );
  await assert.rejects(
    createCustomerEmployee(appRole.database, creatorReq, TA, {
      name: "跨户岗位",
      phone: "18900008203",
      companyIds: [CA1],
      positionIds: [PB],
    }),
    (e) => e.code === "NOT_FOUND",
  );
  await assert.rejects(
    createCustomerEmployee(appRole.database, rosterReq, TA, {
      name: "旧名册越权",
      phone: "18900008204",
      companyIds: [CA1],
      positionIds: [PA1],
    }),
    (e) => e.code === "FORBIDDEN",
  );
  await assert.rejects(
    createCustomerEmployee(appRole.database, employeeReq, TA, {
      name: "员工越权",
      phone: "18900008205",
      companyIds: [CA1],
      positionIds: [PA1],
    }),
    (e) => e.code === "UNAUTHENTICATED",
  );
  assert.equal((await a.query("SELECT count(*)::int AS n FROM employee WHERE tenant_id=$1", [TA])).rows[0].n, countBefore);

  // ---- RLS：应用角色设置甲户上下文时看不到乙户员工 ----
  const rls = await appRole.database.transaction(async (tx) => {
    await tx.query("SELECT set_config('app.tenant_id', $1, true)", [TA]);
    return (await tx.query("SELECT count(*)::int AS n FROM employee WHERE tenant_id=$1", [TB])).rows[0].n;
  });
  assert.equal(rls, 0);

  // ---- 授权列不可自提 ----
  const privileges = (
    await appRole.database.query(
      `SELECT has_column_privilege(current_user,'admin_account','can_create_customer_accounts','UPDATE') AS can_grant,
              has_table_privilege(current_user,'tenant','INSERT') AS can_insert_tenant`,
    )
  ).rows[0];
  assert.deepEqual(privileges, { can_grant: false, can_insert_tenant: false });

  console.log("W3 新建员工（PG18 / qingdan_app）验证通过");
} finally {
  await appRole.database.close();
  await a.end();
  await b.end();
}
