// #600 B2c：轻单客户账号目录在真实 PostgreSQL 18 + 应用角色（qingdan_app）下的验证。
// 专用库 qingdan_customer_accounts_ci；fixture 用专用管理连接，被测查询/鉴权/审计全部用应用角色。
// 不接受高权限 HTTP 绿灯冒充运行账号绿灯：HTTP 不在本脚本里启动。
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { createPgDatabase } from "../apps/api/dist/platform/db/client.js";
import { listTenantDirectory, listTenantEmployees } from "../apps/api/dist/modules/developer/customer-directory.js";
import { requireAdminScope } from "../apps/api/dist/modules/developer/auth.js";
import { auditDeveloper } from "../apps/api/dist/modules/developer/accounts.js";
import { takeEmployeeNo } from "../apps/api/dist/platform/numbering/service.js";
const { Client } = createRequire(new URL("../apps/api/package.json", import.meta.url))("pg");

const conn = process.env.QINGDAN_CUSTOMER_ACCOUNTS_TEST_DB;
assert(
  conn && new URL(conn).pathname === "/qingdan_customer_accounts_ci",
  "requires dedicated qingdan_customer_accounts_ci",
);

const hash = (token) => createHash("sha256").update(token).digest("hex");
const requestOf = (cookie) => ({ headers: { cookie }, auditSource: "api" });
const T1 = randomUUID(), T2 = randomUUID();
const E = {
  t1Owner: randomUUID(), t1Member: randomUUID(), t2Owner: randomUUID(),
};
// 合成测试号码，非真实账号。
const PHONES = ["18900001001", "18900001002", "18900001003", "18900001004", "18900001005"];

const a = new Client({ connectionString: conn });
await a.connect();
const b = new Client({ connectionString: conn });
await b.connect();
const runtimeUrl = new URL(conn);
runtimeUrl.searchParams.set("options", "-c role=qingdan_app");
const appRole = createPgDatabase(runtimeUrl.toString());
const adminTokens = { granted: "a".repeat(64), roster: "b".repeat(64) };
try {
  const version = (await a.query("SELECT current_setting('server_version_num')::int AS n")).rows[0].n;
  assert(version >= 180000 && version < 190000, `expect PostgreSQL 18, got server_version_num=${version}`);

  // ---- fixture（管理连接）：两户、两后台账号、一条员工会话 ----
  await a.query("INSERT INTO tenant(id,name,status,version) VALUES ($1,'PG18甲客户','启用',1)", [T1]);
  await a.query("INSERT INTO tenant(id,name,status,version) VALUES ($1,'PG18乙客户','停用',4)", [T2]);
  await a.query(
    `INSERT INTO employee(id,tenant_id,employee_no,name,phone,status,is_owner,version)
     VALUES ($1,$2,'810001','甲老板',$3,'在职',true,2)`,
    [E.t1Owner, T1, PHONES[0]],
  );
  await a.query(
    `INSERT INTO employee(id,tenant_id,employee_no,name,phone,status,is_owner,version)
     VALUES ($1,$2,'810002','甲员工',$3,'停用',false,1)`,
    [E.t1Member, T1, PHONES[1]],
  );
  await a.query(
    `INSERT INTO employee(id,tenant_id,employee_no,name,phone,status,is_owner,version)
     VALUES ($1,$2,'820001','乙老板',$3,'在职',true,7)`,
    [E.t2Owner, T2, PHONES[2]],
  );
  const grantedId = randomUUID(), rosterId = randomUUID();
  const createAccountId = randomUUID(), createSessionId = randomUUID();
  await a.query(
    `INSERT INTO admin_account(id,name,phone,can_create,can_update,can_read_customer_accounts,can_create_customer_accounts)
     VALUES ($1,'获授客户账号',$3,false,false,true,false),
            ($2,'旧名册维护',$4,true,true,false,false),
            ($5,'获授建客户',$6,false,false,false,true)`,
    [grantedId, rosterId, PHONES[3], PHONES[4], createAccountId, "18900001006"],
  );
  await a.query(
    "INSERT INTO admin_session(id,account_id,token_hash,expires_at) VALUES ($1,$2,$3,now()+interval '1 hour')",
    [createSessionId, createAccountId, hash("d".repeat(64))],
  );
  for (const [accountId, token] of [[grantedId, adminTokens.granted], [rosterId, adminTokens.roster]]) {
    await a.query(
      "INSERT INTO admin_session(id,account_id,token_hash,expires_at) VALUES ($1,$2,$3,now()+interval '1 hour')",
      [randomUUID(), accountId, hash(token)],
    );
  }
  await a.query(
    `INSERT INTO session(id,tenant_id,employee_id,token_hash,expires_at)
     VALUES ($1,$2,$3,$4,now()+interval '1 hour')`,
    [randomUUID(), T1, E.t1Owner, hash("c".repeat(64))],
  );

  // ---- 运行身份 ----
  const identity = (await appRole.database.query("SELECT current_user AS u, current_database() AS d")).rows[0];
  assert.equal(identity.u, "qingdan_app");
  assert.equal(identity.d, "qingdan_customer_accounts_ci");

  const grantedReq = requestOf("qingdan_admin_session=" + adminTokens.granted);
  const rosterReq = requestOf("qingdan_admin_session=" + adminTokens.roster);
  const employeeReq = requestOf("qingdan_session=" + "c".repeat(64));

  // ---- 鉴权：只认独立域；旧名册权限/员工会话都不行 ----
  const grantedSession = await requireAdminScope(appRole.database, grantedReq, "developer_customer_accounts.read");
  assert(grantedSession.scopes.includes("developer_customer_accounts.read"));
  let queried = false;
  await assert.rejects(
    (async () => {
      await requireAdminScope(appRole.database, rosterReq, "developer_customer_accounts.read");
      queried = true;
    })(),
    (e) => e.code === "FORBIDDEN",
  );
  assert.equal(queried, false);
  await assert.rejects(
    requireAdminScope(appRole.database, employeeReq, "developer_customer_accounts.read"),
    (e) => e.code === "UNAUTHENTICATED",
  );

  // ---- 读取：两家租户 + owners 全量 + 指定租户员工 + 掩码 ----
  const directory = await listTenantDirectory(appRole.database, {});
  const findings = [];
  if (directory.items.length !== 2) findings.push(`tenant 目录应 2 户，实际 ${directory.items.length}`);
  const t1 = directory.items.find((t) => t.tenantId === T1);
  const t2 = directory.items.find((t) => t.tenantId === T2);
  if (t2?.status !== "停用") findings.push(`乙客户 status 应为停用，实际 ${t2?.status}`);
  if (t2?.version !== 4) findings.push(`乙客户 version 应为 4，实际 ${t2?.version}`);
  // qingdan_app 下 employee 受 FORCE RLS，未设 app.tenant_id 时策略 fail-closed → 0 行。
  if (t1?.owners.length !== 1) {
    findings.push(`甲客户 owners 应为 1，实际 ${t1?.owners.length}（employee RLS 过滤，无 SQLSTATE）`);
  }
  if (t2?.owners.length !== 1) {
    findings.push(`乙客户 owners 应为 1，实际 ${t2?.owners.length}（employee RLS 过滤，无 SQLSTATE）`);
  }
  if (t1?.owners.length === 1 && !/^189\*{4}1001$/.test(t1.owners[0].phoneMasked)) {
    findings.push(`手机号未按掩码返回：${t1.owners[0].phoneMasked}`);
  }
  if (t1 && t2) {
    assert.deepEqual(t1.owners.map((o) => o.id), [E.t1Owner]);
    assert.deepEqual(t2.owners.map((o) => o.id), [E.t2Owner]);
  }
  if (JSON.stringify(directory).includes(PHONES[0])) findings.push("目录泄露明文手机号");
  // 事务局部上下文提交后不残留：同一连接池上的下一次查询不得看到上户 app.tenant_id。
  const afterDirectory = (
    await appRole.database.query("SELECT current_setting('app.tenant_id', true) AS v")
  ).rows[0].v;
  if (afterDirectory !== null && afterDirectory !== '') findings.push(`目录读取后 app.tenant_id 残留 ${afterDirectory}`);

  const employees = await listTenantEmployees(appRole.database, T2, {});
  if (employees.items.length !== 1) {
    findings.push(`乙客户员工应为 1，实际 ${employees.items.length}（employee RLS 过滤，无 SQLSTATE）`);
  }
  if (employees.items.some((e) => e.tenantId !== T2 || e.id === E.t1Owner)) {
    findings.push("员工列表串租户");
  }
  if (employees.items.length === 1) {
    assert.deepEqual(employees.items.map((e) => e.id), [E.t2Owner]);
    assert.equal(employees.items[0].phoneMasked, "189****1003");
  }
  const afterEmployees = (
    await appRole.database.query("SELECT current_setting('app.tenant_id', true) AS v")
  ).rows[0].v;
  if (afterEmployees !== null && afterEmployees !== '') findings.push(`员工读取后 app.tenant_id 残留 ${afterEmployees}`);
  const rlsContext = (
    await appRole.database.query("SELECT current_setting('app.tenant_id', true) AS tenant_setting")
  ).rows[0];
  if (findings.length > 0) {
    console.log(
      `PG18 findings (current_user=qingdan_app, app.tenant_id=${JSON.stringify(rlsContext.tenant_setting)}):\n- ` +
        findings.join("\n- "),
    );
  }

  // ---- 审计：应用角色真实写入平台审计（无租户行），不回写业务租户日志 ----
  const requestId = randomUUID();
  await appRole.database.transaction((tx) =>
    auditDeveloper(tx, {
      actorId: grantedId,
      sessionId: grantedSession.sessionId,
      requestId,
      action: "developer_customer_accounts.directory.read",
      objectType: "tenant",
      changes: { count: directory.items.length },
    }),
  );
  const auditRow = (
    await a.query(
      "SELECT actor_type,actor_id,tenant_id::text AS tenant_id,request_id FROM audit_log WHERE action=$1 AND request_id=$2",
      ["developer_customer_accounts.directory.read", requestId],
    )
  ).rows[0];
  assert.deepEqual(auditRow, {
    actor_type: "platform",
    actor_id: "platform:" + grantedId,
    tenant_id: null,
    request_id: requestId,
  });

  // ---- 应用角色不能自己提权 ----
  const privileges = (
    await appRole.database.query(`SELECT
      has_column_privilege(current_user,'admin_account','can_read_customer_accounts','UPDATE') AS can_grant,
      has_table_privilege(current_user,'tenant','INSERT') AS can_insert_tenant,
      has_column_privilege(current_user,'admin_account','can_create','UPDATE') AS can_escalate`)
  ).rows[0];
  assert.deepEqual(privileges, { can_grant: false, can_insert_tenant: false, can_escalate: false });

  // ---- W1 真 PG18：个人停用/恢复（应用角色真实执行；跨户拒绝；双连接并发所有者保护）----
  const updaterToken = "e".repeat(64);
  const updaterId = randomUUID();
  await a.query(
    `INSERT INTO admin_account(id,name,phone,can_update_customer_accounts)
     VALUES ($1,'可停用','18900005001',true)`,
    [updaterId],
  );
  await a.query(
    "INSERT INTO admin_session(id,account_id,token_hash,expires_at) VALUES ($1,$2,$3,now()+interval '1 hour')",
    [randomUUID(), updaterId, hash(updaterToken)],
  );
  const updaterReq = requestOf("qingdan_admin_session=" + updaterToken);
  const statusPhone = "18900005002";
  const statusEmp = randomUUID();
  await a.query(
    `INSERT INTO employee(id,tenant_id,employee_no,name,phone,status,is_owner,version)
     VALUES ($1,$2,'850001','待停用员工',$3,'在职',false,1)`,
    [statusEmp, T1, statusPhone],
  );
  await a.query(
    "INSERT INTO session(id,tenant_id,employee_id,token_hash,expires_at) VALUES ($1,$2,$3,$4,now()+interval '1 day')",
    [randomUUID(), T1, statusEmp, hash(randomUUID())],
  );
  await a.query(
    `INSERT INTO api_token(id,tenant_id,employee_id,name,scope,token_hash,status,created_by)
     VALUES ($1,$2,$3,'待撤令牌','[]'::jsonb,$4,'active',$3)`,
    [randomUUID(), T1, statusEmp, hash(randomUUID())],
  );
  await a.query(
    "INSERT INTO login_code(id,phone,code_hash,expires_at) VALUES ($1,$2,'h3',now()+interval '5 minutes')",
    [randomUUID(), statusPhone],
  );
  const { setCustomerEmployeeStatus } = await import(
    "../apps/api/dist/modules/developer/customer-employee-status.js"
  );
  assert.equal((await appRole.database.query("SELECT current_user AS u")).rows[0].u, "qingdan_app");
  const disabled = await setCustomerEmployeeStatus(
    appRole.database,
    updaterReq,
    { tenantId: T1, employeeId: statusEmp, version: 1 },
    { status: "停用" },
  );
  assert.equal(disabled.status, "停用");
  const creds = (
    await a.query(
      `SELECT
        (SELECT count(*)::int FROM session WHERE employee_id=$1 AND revoked_at IS NULL) AS live_sessions,
        (SELECT count(*)::int FROM api_token WHERE employee_id=$1 AND status='active') AS live_tokens,
        (SELECT count(*)::int FROM login_code WHERE phone=$2 AND consumed_at IS NULL) AS live_codes`,
      [statusEmp, statusPhone],
    )
  ).rows[0];
  assert.deepEqual(creds, { live_sessions: 0, live_tokens: 0, live_codes: 0 });
  const restored = await setCustomerEmployeeStatus(
    appRole.database,
    updaterReq,
    { tenantId: T1, employeeId: statusEmp, version: 2 },
    { status: "在职" },
  );
  assert.equal(restored.status, "在职");
  assert.deepEqual(
    (await a.query("SELECT count(*)::int AS n FROM session WHERE employee_id=$1 AND revoked_at IS NULL", [statusEmp])).rows[0],
    { n: 0 },
  );
  // 跨户拒绝：乙租户员工不能经甲租户路径操作。
  await assert.rejects(
    setCustomerEmployeeStatus(appRole.database, updaterReq, { tenantId: T1, employeeId: E.t2Owner, version: 1 }, { status: "停用" }),
    (e) => e.code === "NOT_FOUND",
  );

  const T4 = randomUUID();
  const T4A = randomUUID();
  const T4B = randomUUID();
  await a.query("INSERT INTO tenant(id,name,status,version) VALUES ($1,'PG18并发客户','启用',1)", [T4]);
  await a.query(
    `INSERT INTO employee(id,tenant_id,employee_no,name,phone,status,is_owner,version) VALUES
       ($1,$3,'880001','并老板甲','18900005003','在职',true,1),
       ($2,$3,'880002','并老板乙','18900005004','在职',true,1)`,
    [T4A, T4B, T4],
  );
  const p1 = createPgDatabase(runtimeUrl.toString());
  const p2 = createPgDatabase(runtimeUrl.toString());
  try {
    const results = await Promise.allSettled([
      setCustomerEmployeeStatus(p1.database, updaterReq, { tenantId: T4, employeeId: T4A, version: 1 }, { status: "停用" }),
      setCustomerEmployeeStatus(p2.database, updaterReq, { tenantId: T4, employeeId: T4B, version: 1 }, { status: "停用" }),
    ]);
    assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
    assert.equal(results.find((r) => r.status === "rejected")?.reason?.code, "STATE_CONFLICT");
    assert.deepEqual(
      (await a.query("SELECT count(*)::int AS n FROM employee WHERE tenant_id=$1 AND is_owner AND status='在职'", [T4])).rows[0],
      { n: 1 },
    );
  } finally {
    await Promise.allSettled([p1.database.close(), p2.database.close()]);
  }
  const statusAudit = (
    await a.query(
      "SELECT actor_type,actor_id,object_id FROM audit_log WHERE action='developer_customer_accounts.employee.status' AND object_id=$1 ORDER BY occurred_at DESC",
      [statusEmp],
    )
  ).rows[0];
  assert.deepEqual(statusAudit, {
    actor_type: "platform",
    actor_id: "platform:" + updaterId,
    object_id: statusEmp,
  });


  // ---- B3a 真 PG18：函数内部原子性（owner 管理连接；仅证明事务/约束语义，不作为端到端授权证据）----
  const ownerDb = createPgDatabase(conn);
  const countRows = async (sql, params = []) => (await a.query(sql, params)).rows[0].n;
  const createArgs = (name, phone, requestId) => [
    createAccountId, createSessionId, name, "并发老板", phone, requestId,
  ];
  try {
    const seqBefore = await countRows("SELECT count(*)::int AS n FROM number_sequence");
    const racePhone = "18900003001";
    const raceSql = "SELECT developer_create_customer($1::uuid,$2::uuid,$3,$4,$5,$6,'api') AS r";
    const [one, two] = await Promise.allSettled([
      b.query(raceSql, createArgs("PG18并发A", racePhone, "b2c-race-a")),
      a.query(raceSql, createArgs("PG18并发B", racePhone, "b2c-race-b")),
    ]);
    const fulfilled = [one, two].filter((r) => r.status === "fulfilled");
    const rejected = [one, two].filter((r) => r.status === "rejected");
    assert.equal(fulfilled.length, 1, "两个连接同时申请同一号码只能一户成功");
    assert.equal(rejected.length, 1);
    assert.equal(rejected[0].reason.code, "23505");
    assert(
      ["employee_phone_key", "developer_phone_claim_pkey"].includes(rejected[0].reason.constraint),
      `应命中手机号约束，实际 ${rejected[0].reason.constraint}`,
    );
    const winner = fulfilled[0].value.rows[0].r;
    assert.equal(
      await countRows("SELECT count(*)::int AS n FROM tenant WHERE name IN ('PG18并发A','PG18并发B')"),
      1,
    );
    assert.equal(await countRows("SELECT count(*)::int AS n FROM employee WHERE phone=$1", [racePhone]), 1);
    assert.equal(
      await countRows(
        `SELECT count(*)::int AS n FROM tenant t WHERE t.name IN ('PG18并发A','PG18并发B')
           AND NOT EXISTS (SELECT 1 FROM employee e WHERE e.tenant_id=t.id)`,
      ),
      0,
    );
    assert.equal(await countRows("SELECT count(*)::int AS n FROM number_sequence"), seqBefore + 1);
    assert.deepEqual(
      (await a.query("SELECT scope_key,last_value FROM number_sequence WHERE tenant_id=$1", [winner.tenantId])).rows,
      [{ scope_key: "employee", last_value: 1 }],
    );
    // D48：成功开户后生产取号函数在该 tenant 的下一号必须是 000002。
    assert.equal(
      await ownerDb.database.transaction((tx) => takeEmployeeNo(tx, winner.tenantId)),
      "000002",
    );

    // 审计写失败必须把业务与工号序列一起回滚；触发器只注入一次性测试库并立即清除。
    await a.query(
      `CREATE FUNCTION _b2c_audit_fail() RETURNS trigger LANGUAGE plpgsql AS $$
       BEGIN IF NEW.request_id = 'b2c-audit-fail' THEN RAISE EXCEPTION 'audit boom'; END IF; RETURN NEW; END $$`,
    );
    await a.query(
      "CREATE TRIGGER _b2c_audit_fail BEFORE INSERT ON audit_log FOR EACH ROW EXECUTE FUNCTION _b2c_audit_fail()",
    );
    const seqBeforeFail = await countRows("SELECT count(*)::int AS n FROM number_sequence");
    try {
      await assert.rejects(
        a.query(raceSql, createArgs("PG18审计失败", "18900003002", "b2c-audit-fail")),
        /audit boom/,
      );
    } finally {
      await a.query("DROP TRIGGER IF EXISTS _b2c_audit_fail ON audit_log");
      await a.query("DROP FUNCTION IF EXISTS _b2c_audit_fail()");
    }
    assert.equal(await countRows("SELECT count(*)::int AS n FROM tenant WHERE name='PG18审计失败'"), 0);
    assert.equal(await countRows("SELECT count(*)::int AS n FROM employee WHERE phone='18900003002'"), 0);
    assert.equal(await countRows("SELECT count(*)::int AS n FROM number_sequence"), seqBeforeFail);
  } finally {
    await ownerDb.database.close();
  }

  // ---- 独立 qingdan_app 连接：特权函数与直接建户都不可用（真实授权边界，不是 owner 证据）----
  const appClient = new Client({ connectionString: runtimeUrl.toString() });
  await appClient.connect();
  try {
    assert.equal((await appClient.query("SELECT current_user AS u")).rows[0].u, "qingdan_app");
    await assert.rejects(
      appClient.query("SELECT developer_create_customer($1::uuid,$2::uuid,$3,$4,$5,$6,'api')", [
        createAccountId, createSessionId, "PG18越权", "越权老板", "18900003003", "b2c-app",
      ]),
      (e) => e.code === "42501",
    );
    await assert.rejects(
      appClient.query("INSERT INTO tenant(id,name) VALUES ($1,'PG18越权')", [randomUUID()]),
      (e) => e.code === "42501",
    );
    assert.equal(await countRows("SELECT count(*)::int AS n FROM tenant WHERE name='PG18越权'"), 0);
  } finally {
    await appClient.end();
  }

  if (findings.length > 0) {
    throw new Error(
      `PG18 qingdan_app 运行发现 ${findings.length} 项问题（不扩权、不关 RLS）：\n- ` + findings.join("\n- "),
    );
  }

  console.log(
    "PG18 app-role: directory/employees RLS via withTenant, independent scope denials, platform audit, no self-grant; owner-connection atomicity: concurrent same-phone exactly 1, next employeeNo 000002, audit-failure rollback clean; qingdan_app: no function EXECUTE / no tenant INSERT",
  );
} finally {
  await Promise.allSettled([a.end(), b.end(), appRole.database.close()]);
}
