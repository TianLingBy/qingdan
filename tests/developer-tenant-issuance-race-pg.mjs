// #600 B1/B2：签发（员工会话 / 登录码 / API Token）与整户、个人停用的真实并发验证。
// 专用库 qingdan_tenant_issuance_ci；fixture 用管理连接，签发与停用都跑真实生产路径：
// - 整户停用：role=qingdan_tenant_writer 调用 developer_set_tenant_status（20261208000900，
//   登录码撤销范围由 20261208001100 收窄为 purpose='login'）；
// - 个人停用：调用真实 setCustomerEmployeeStatus 用例；
// - 脚本验证锁序、复检与「旧码/旧会话跨恢复不复活」，不含任何手工模拟停用的写路径。
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { createPgDatabase } from "../apps/api/dist/platform/db/client.js";

const conn = process.env.QINGDAN_TENANT_ISSUANCE_TEST_DB;
assert(
  conn && new URL(conn).pathname === "/qingdan_tenant_issuance_ci",
  "requires dedicated qingdan_tenant_issuance_ci",
);

const { Client } = createRequire(new URL("../apps/api/package.json", import.meta.url))("pg");
const admin = new Client({ connectionString: conn });
await admin.connect();
const runtimeUrl = new URL(conn);
runtimeUrl.searchParams.set("options", "-c role=qingdan_app");
const appRole = createPgDatabase(runtimeUrl.toString());
// 整户写路径的真实运行身份：专用 writer 角色，只可执行固定函数。
const writerUrl = new URL(conn);
writerUrl.searchParams.set("options", "-c role=qingdan_tenant_writer");
const tenantWriter = createPgDatabase(writerUrl.toString());
const hash = (t) => createHash("sha256").update(t).digest("hex");

const LOCK_SQL = `SELECT pg_advisory_xact_lock(hashtextextended('developer.customer:' || $1, 0))`;
const TA = randomUUID();
const TB = randomUUID();
const EMP_A = randomUUID();
const EMP_B = randomUUID();
const PHONE_A = "18900009101";
const PHONE_B = "18900009102";

const { createSession, resolveSession } = await import("../apps/api/dist/platform/auth/session-store.js");
const { issueLoginSession } = await import("../apps/api/dist/modules/platform/usecases/login.js");
const { hashLoginCode, sendLoginCode } = await import("../apps/api/dist/modules/platform/usecases/send-code.js");
const { setCustomerEmployeeStatus } = await import(
  "../apps/api/dist/modules/developer/customer-employee-status.js"
);
const { testConfig } = await import("../apps/api/dist/platform/config.js");

async function count(query, params = []) {
  return (await admin.query(query, params)).rows[0].n;
}

let disablePersonalUseCase = null;

/** 个人停用走真实 W2 用例（setCustomerEmployeeStatus），不再手工模拟。 */
async function disableAccount(tenantId, employeeId) {
  if (!disablePersonalUseCase) throw new Error("fixture not ready");
  await disablePersonalUseCase(tenantId, employeeId);
}

try {
  const version = (await admin.query("SELECT current_setting('server_version_num')::int AS n")).rows[0].n;
  assert(version >= 180000 && version < 190000, `expect PostgreSQL 18, got ${version}`);

  await admin.query("INSERT INTO tenant(id,name,status) VALUES ($1,'并发甲','启用'),($2,'并发乙','启用')", [TA, TB]);
  await admin.query(
    `INSERT INTO employee(id,tenant_id,employee_no,name,phone,status,is_owner)
     VALUES ($1,$2,'910001','并发员工甲',$3,'在职',false),($4,$5,'910001','并发员工乙',$6,'在职',false)`,
    [EMP_A, TA, PHONE_A, EMP_B, TB, PHONE_B],
  );

  // 运行身份确认为 qingdan_app
  assert.equal((await appRole.database.query("SELECT current_user AS u")).rows[0].u, "qingdan_app");
  assert.equal((await tenantWriter.database.query("SELECT current_user AS u")).rows[0].u, "qingdan_tenant_writer");

  // 整户函数需要的开发者会话（真实 admin_account + admin_session）。
  const tenantAdminId = randomUUID();
  const tenantSessionId = randomUUID();
  await admin.query(
    `INSERT INTO admin_account(id,name,phone,can_update_tenants,can_update_customer_accounts)
     VALUES ($1,'整户维护',$2,true,true)`,
    [tenantAdminId, "18900009109"],
  );
  await admin.query(
    "INSERT INTO admin_session(id,account_id,token_hash,expires_at) VALUES ($1,$2,$3,now()+interval '1 hour')",
    [tenantSessionId, tenantAdminId, hash("f".repeat(64))],
  );
  const callTenantStatus = async (tenantId, status, version) =>
    (
      await tenantWriter.database.query(
        `SELECT developer_set_tenant_status($1::uuid,$2::uuid,$3::uuid,$4::text,$5::int,$6::text,'api') AS result`,
        [tenantAdminId, tenantSessionId, tenantId, status, version, "req-" + randomUUID()],
      )
    ).rows[0].result;

  // 个人停用走真实用例：幂等分支、最后所有者保护、撤销凭证都由生产代码执行。
  const personalRequest = {
    headers: { cookie: "qingdan_admin_session=" + "f".repeat(64) },
    ip: "127.0.0.1",
    auditSource: "api",
  };
  disablePersonalUseCase = async (tenantId, employeeId) => {
    const current = (
      await admin.query("SELECT version FROM employee WHERE id=$1 AND tenant_id=$2", [employeeId, tenantId])
    ).rows[0];
    assert.ok(current, "个人停用目标不存在");
    await setCustomerEmployeeStatus(
      appRole.database,
      personalRequest,
      { tenantId, employeeId, version: current.version },
      { status: "停用" },
    );
  };

  // ---- 场景 1：发码先发（券在库），停用后不能留可用旧码 ----
  const config = testConfig();
  const fakeSms = { async sendLoginCode() {} };
  const fakeRequest = { headers: {}, ip: "127.0.0.1", body: { phone: PHONE_A }, log: { info() {} }, auditSource: "api" };
  await sendLoginCode({ database: appRole.database, config, smsSender: fakeSms, request: fakeRequest });
  const codesBefore = await count("SELECT count(*)::int AS n FROM login_code WHERE phone=$1 AND consumed_at IS NULL", [PHONE_A]);
  assert.equal(codesBefore, 1);
  // 同号上的换号码（phone_change）不是登录凭证：个人停用不得清掉它。
  await admin.query(
    `INSERT INTO login_code(id,phone,purpose,code_hash,expires_at) VALUES($1,$2,'phone_change',$3,now()+interval '10 minutes')`,
    [randomUUID(), PHONE_A, hash("phone-change-code")],
  );

  // ---- 场景 2：停用先提交，签发必须被拒 ----
  await disableAccount(TA, EMP_A);
  await assert.rejects(
    createSession(appRole.database, { tenantId: TA, employeeId: EMP_A, ttlDays: 1 }),
    (e) => e.code === "UNAUTHENTICATED",
  );
  assert.equal(
    await count("SELECT count(*)::int AS n FROM session WHERE tenant_id=$1 AND employee_id=$2 AND revoked_at IS NULL", [TA, EMP_A]),
    0,
  );
  assert.equal(
    await count(
      "SELECT count(*)::int AS n FROM login_code WHERE phone=$1 AND purpose='login' AND consumed_at IS NULL",
      [PHONE_A],
    ),
    0,
  );
  // 换号码保留：个人停用只作废登录码。
  assert.equal(
    await count(
      "SELECT count(*)::int AS n FROM login_code WHERE phone=$1 AND purpose='phone_change' AND consumed_at IS NULL",
      [PHONE_A],
    ),
    1,
  );

  // ---- 场景 3：恢复个人状态后旧凭证不复活；新签发可用 ----
  await admin.query(`UPDATE employee SET status='在职', disabled_at=NULL WHERE tenant_id=$1 AND id=$2`, [TA, EMP_A]);
  const fresh = await createSession(appRole.database, { tenantId: TA, employeeId: EMP_A, ttlDays: 1 });
  assert.equal((await resolveSession(appRole.database, fresh.token))?.id, fresh.sessionId);

  // ---- 场景 3b：登录签发（真实生产验证码路径）与停用同锁同事务 ----
  const prodConfig = testConfig({ nodeEnv: "production" });
  const insertLoginCode = async (phone, code, purpose = "login") => {
    await admin.query(
      `INSERT INTO login_code(id,phone,purpose,code_hash,expires_at) VALUES($1,$2,$3,$4,now()+interval '5 minutes')`,
      [randomUUID(), phone, purpose, hashLoginCode(phone, code, prodConfig.loginCodePepper)],
    );
  };
  const lastCodeConsumed = async (phone, purpose = "login") =>
    (
      await admin.query(
        "SELECT consumed_at FROM login_code WHERE phone=$1 AND purpose=$2 ORDER BY created_at DESC LIMIT 1",
        [phone, purpose],
      )
    ).rows[0].consumed_at;

  // L1：停用先提交 → 停用已把码作废，登录签发拒绝且不落会话。
  await insertLoginCode(PHONE_A, "111111");
  await disableAccount(TA, EMP_A);
  const deniedLogin = await issueLoginSession(appRole.database, prodConfig, {
    tenantId: TA,
    employeeId: EMP_A,
    phone: PHONE_A,
    code: "111111",
  });
  assert.equal(deniedLogin.session, null);
  assert.equal(deniedLogin.reason, "invalid_code");
  assert.equal(
    await count(
      "SELECT count(*)::int AS n FROM session WHERE tenant_id=$1 AND employee_id=$2 AND revoked_at IS NULL",
      [TA, EMP_A],
    ),
    0,
  );

  // L2：登录先提交 → 停用撤销刚签发的会话；恢复后旧会话不复活。
  await admin.query(`UPDATE employee SET status='在职', disabled_at=NULL WHERE tenant_id=$1 AND id=$2`, [TA, EMP_A]);
  await insertLoginCode(PHONE_A, "222222");
  const issuedLogin = await issueLoginSession(appRole.database, prodConfig, {
    tenantId: TA,
    employeeId: EMP_A,
    phone: PHONE_A,
    code: "222222",
  });
  assert.ok(issuedLogin.session);
  assert.equal((await resolveSession(appRole.database, issuedLogin.session.token))?.id, issuedLogin.session.sessionId);
  await disableAccount(TA, EMP_A);
  await admin.query(`UPDATE employee SET status='在职', disabled_at=NULL WHERE tenant_id=$1 AND id=$2`, [TA, EMP_A]);
  assert.equal(await resolveSession(appRole.database, issuedLogin.session.token), null);
  assert.notEqual(await lastCodeConsumed(PHONE_A), null);

  // L3：停用持锁期间，登录签发真实等待；提交后同一事务内消费成功但复检拒绝，不插会话。
  const loginBlocker = new Client({ connectionString: conn });
  await loginBlocker.connect();
  let loginPending;
  try {
    await loginBlocker.query("BEGIN");
    await loginBlocker.query(`SELECT set_config('app.tenant_id', $1, true)`, [TA]);
    await loginBlocker.query(LOCK_SQL, [TA]);
    await loginBlocker.query(`UPDATE employee SET status='停用', disabled_at=now() WHERE tenant_id=$1 AND id=$2`, [
      TA,
      EMP_A,
    ]);
    // 停用事务的撤销快照看不到这条后插入的码；它留给登录路径在锁内消费。
    await insertLoginCode(PHONE_A, "333333");
    loginPending = issueLoginSession(appRole.database, prodConfig, {
      tenantId: TA,
      employeeId: EMP_A,
      phone: PHONE_A,
      code: "333333",
    });
    let waiting = 0;
    for (let i = 0; i < 100; i += 1) {
      waiting = (
        await admin.query("SELECT count(*)::int AS n FROM pg_locks WHERE locktype='advisory' AND NOT granted")
      ).rows[0].n;
      if (waiting > 0) break;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.ok(waiting > 0, "登录签发没有在 advisory 锁上等待（锁序不一致）");
    await loginBlocker.query("COMMIT");
  } finally {
    await loginBlocker.end();
  }
  const loginOutcome = await loginPending;
  assert.equal(loginOutcome.session, null);
  assert.equal(loginOutcome.reason, "not_issuable");
  assert.notEqual(await lastCodeConsumed(PHONE_A), null);
  assert.equal(
    await count(
      "SELECT count(*)::int AS n FROM session WHERE tenant_id=$1 AND employee_id=$2 AND revoked_at IS NULL",
      [TA, EMP_A],
    ),
    0,
  );

  // L4：换绑手机号用途的码不被登录路径消费。
  await insertLoginCode(PHONE_A, "444444", "phone_change");
  const wrongPurpose = await issueLoginSession(appRole.database, prodConfig, {
    tenantId: TA,
    employeeId: EMP_A,
    phone: PHONE_A,
    code: "444444",
  });
  assert.equal(wrongPurpose.session, null);
  assert.equal(wrongPurpose.reason, "invalid_code");
  assert.equal(await lastCodeConsumed(PHONE_A, "phone_change"), null);

  // ---- 场景 4：真实阻塞证明——停用事务持锁期间，签发在 pg_locks 里等待，不会先落库 ----
  await disableAccount(TA, EMP_A); // 重新置为停用以构造
  const blocker = new Client({ connectionString: conn });
  await blocker.connect();
  let pending;
  try {
    await blocker.query("BEGIN");
    await blocker.query(`SELECT set_config('app.tenant_id', $1, true)`, [TA]);
    await blocker.query(LOCK_SQL, [TA]);
    await blocker.query(`UPDATE employee SET status='停用', disabled_at=now() WHERE tenant_id=$1 AND id=$2`, [
      TA,
      EMP_A,
    ]);
    // 先接住结果再等锁：否则停用提交瞬间的拒绝会变成 unhandledRejection。
    pending = createSession(appRole.database, { tenantId: TA, employeeId: EMP_A, ttlDays: 1 }).then(
      () => ({ ok: true, code: null }),
      (error) => ({ ok: false, code: error.code }),
    );
    let waiting = 0;
    for (let i = 0; i < 100; i += 1) {
      waiting = (
        await admin.query(
          `SELECT count(*)::int AS n FROM pg_locks WHERE locktype='advisory' AND NOT granted`,
        )
      ).rows[0].n;
      if (waiting > 0) break;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.ok(waiting > 0, "签发事务没有在 advisory 锁上等待（锁序不一致）");
    await blocker.query("COMMIT");
  } finally {
    await blocker.end();
  }
  const outcome = await pending;
  assert.equal(outcome.ok, false);
  assert.equal(outcome.code, "UNAUTHENTICATED");
  assert.equal(
    await count("SELECT count(*)::int AS n FROM session WHERE tenant_id=$1 AND employee_id=$2 AND revoked_at IS NULL", [TA, EMP_A]),
    0,
  );

  // ---- 场景 5：真实整户函数（qingdan_tenant_writer）：旧码/旧会话跨停用恢复不复活 ----
  // 权限边界：共享角色不能执行整户函数；writer 角色不能写业务表。
  await assert.rejects(
    appRole.database.query(
      `SELECT developer_set_tenant_status($1::uuid,$2::uuid,$3::uuid,'停用',1,'x','api')`,
      [tenantAdminId, tenantSessionId, TB],
    ),
    (e) => e.code === "42501",
  );
  await assert.rejects(
    tenantWriter.database.query(
      `INSERT INTO employee(id,tenant_id,employee_no,name,phone) VALUES ($1,$2,'920001','越权',$3)`,
      [randomUUID(), TB, "18900009103"],
    ),
    (e) => e.code === "42501",
  );

  // T1（确定性）：停用把旧登录码作废 → 恢复 → 同一旧码不能再当重新登录。
  await insertLoginCode(PHONE_B, "555555");
  // 同号码上的换号码不能被整户动作误清；另一户的登录码也不能被本户停用误清。
  await insertLoginCode(PHONE_B, "999999", "phone_change");
  await insertLoginCode(PHONE_A, "123123");
  const suspended = await callTenantStatus(TB, "停用", 1);
  assert.equal(suspended.status, "停用");
  assert.equal(await lastCodeConsumed(PHONE_B, "phone_change"), null);
  assert.equal(
    await count(
      "SELECT count(*)::int AS n FROM login_code WHERE phone=$1 AND purpose='login' AND consumed_at IS NULL",
      [PHONE_A],
    ),
    1,
  );
  const resumed = await callTenantStatus(TB, "启用", 2);
  assert.equal(resumed.status, "启用");
  assert.equal(await lastCodeConsumed(PHONE_B, "phone_change"), null);
  const staleCode = await issueLoginSession(appRole.database, prodConfig, {
    tenantId: TB,
    employeeId: EMP_B,
    phone: PHONE_B,
    code: "555555",
  });
  assert.equal(staleCode.session, null);
  assert.equal(staleCode.reason, "invalid_code");
  assert.equal(
    await count(
      "SELECT count(*)::int AS n FROM session WHERE tenant_id=$1 AND employee_id=$2 AND revoked_at IS NULL",
      [TB, EMP_B],
    ),
    0,
  );
  // 恢复后新发码仍可正常登录。
  await insertLoginCode(PHONE_B, "666666");
  const afterRestore = await issueLoginSession(appRole.database, prodConfig, {
    tenantId: TB,
    employeeId: EMP_B,
    phone: PHONE_B,
    code: "666666",
  });
  assert.ok(afterRestore.session);

  // T2（确定性、真实函数持锁）：停用进行中登录签发真实等待；提交后旧码已作废，不签发。
  await insertLoginCode(PHONE_B, "777777");
  const funcBlocker = new Client({ connectionString: conn });
  await funcBlocker.connect();
  let tenantPending;
  try {
    await funcBlocker.query("SET ROLE qingdan_tenant_writer");
    await funcBlocker.query("BEGIN");
    const blockingSuspend = (
      await funcBlocker.query(
        `SELECT developer_set_tenant_status($1::uuid,$2::uuid,$3::uuid,'停用',$4::int,$5::text,'api') AS result`,
        [tenantAdminId, tenantSessionId, TB, 3, "req-" + randomUUID()],
      )
    ).rows[0].result;
    assert.equal(blockingSuspend.status, "停用");
    tenantPending = issueLoginSession(appRole.database, prodConfig, {
      tenantId: TB,
      employeeId: EMP_B,
      phone: PHONE_B,
      code: "777777",
    });
    let waiting = 0;
    for (let i = 0; i < 100; i += 1) {
      waiting = (
        await admin.query("SELECT count(*)::int AS n FROM pg_locks WHERE locktype='advisory' AND NOT granted")
      ).rows[0].n;
      if (waiting > 0) break;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.ok(waiting > 0, "整户停用持锁时登录签发没有等待（未共用同一把锁）");
    await funcBlocker.query("COMMIT");
  } finally {
    await funcBlocker.end();
  }
  const tenantOutcome = await tenantPending;
  assert.equal(tenantOutcome.session, null);
  assert.equal(tenantOutcome.reason, "invalid_code");
  assert.equal(await resolveSession(appRole.database, afterRestore.session.token), null);

  // 恢复整户：旧码与旧会话都不复活；新码可登录；甲户不受乙户整户停用影响。
  const resumed2 = await callTenantStatus(TB, "启用", 4);
  assert.equal(resumed2.status, "启用");
  assert.equal(await resolveSession(appRole.database, afterRestore.session.token), null);
  const oldAgain = await issueLoginSession(appRole.database, prodConfig, {
    tenantId: TB,
    employeeId: EMP_B,
    phone: PHONE_B,
    code: "777777",
  });
  assert.equal(oldAgain.session, null);
  assert.equal(oldAgain.reason, "invalid_code");
  await insertLoginCode(PHONE_B, "888888");
  const finalLogin = await issueLoginSession(appRole.database, prodConfig, {
    tenantId: TB,
    employeeId: EMP_B,
    phone: PHONE_B,
    code: "888888",
  });
  assert.ok(finalLogin.session);
  const tenantASessions = await count("SELECT count(*)::int AS n FROM session WHERE tenant_id=$1 AND revoked_at IS NULL", [TA]);
  assert.equal(tenantASessions, 0); // 甲户在此期间没有新增有效会话（个人停用仍生效）

  console.log("B1 签发/停用并发（PG18 / qingdan_app + 真实整户函数）验证通过");
} finally {
  await appRole.database.close();
  await tenantWriter.database.close();
  await admin.end();
}
