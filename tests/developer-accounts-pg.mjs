// 在 integration job 的一次性 PG18 上运行；绝不接受业务数据库名。
import assert from "node:assert/strict";
import { randomUUID, randomInt } from "node:crypto";
import { createRequire } from "node:module";
import { createPgDatabase } from "../apps/api/dist/platform/db/client.js";
import { buildApp } from "../apps/api/dist/app.js";
import {
  protectLastMaintainer,
  setAdminAccountStatus,
} from "../apps/api/dist/modules/developer/accounts.js";
import { testConfig } from "../apps/api/dist/platform/config.js";
import { purgeAdminLoginCodes } from "../apps/api/dist/modules/developer/retention.js";
const { Client } = createRequire(
  new URL("../apps/api/package.json", import.meta.url),
)("pg");
const conn = process.env.QINGDAN_DEVELOPER_TEST_DB;
assert(
  conn && new URL(conn).pathname === "/qingdan_developer_ci",
  "requires dedicated qingdan_developer_ci",
);
const tenant = randomUUID();
const a = new Client({ connectionString: conn }),
  b = new Client({ connectionString: conn });
await a.connect();
try {
  await b.connect();
  assert.equal(
    (await a.query("select current_database() as name")).rows[0].name,
    "qingdan_developer_ci",
  );
  await a.query("insert into tenant(id,name) values($1,'测试租户')", [tenant]);
  await a.query("SET ROLE qingdan_app");
  const addAdmin = (db, phone) =>
    db.query("insert into admin_account(id,name,phone) values($1,$2,$3)", [
      randomUUID(),
      "测试账号",
      phone,
    ]);
  const addEmployee = (db, phone) =>
    db.query(
      "insert into employee(id,tenant_id,name,employee_no,phone) values($1,$2,$3,$4,$5)",
      [
        randomUUID(),
        tenant,
        "测试员工",
        String(randomInt(100000, 1000000)),
        phone,
      ],
    );
  // 各抢一次先手：第二种身份必被唯一约束拒绝，不能靠两个跨表 SELECT 检查。
  for (const developerFirst of [true, false]) {
    const phone = "19" + String(randomInt(100000000, 1000000000));
    const [first, second] = developerFirst ? [a, b] : [b, a];
    const [winner, loser] = developerFirst
      ? [addAdmin, addEmployee]
      : [addEmployee, addAdmin];
    await first.query("BEGIN");
    await winner(first, phone);
    const pending = assert.rejects(
      loser(second, phone),
      (e) =>
        e.code === "23505" && e.constraint === "developer_phone_claim_pkey",
    );
    await first.query("COMMIT");
    await pending;
  }
  const rights = await a.query(`select
    has_column_privilege(current_user,'admin_account','can_create','UPDATE') as can_escalate_create,
    has_column_privilege(current_user,'admin_account','can_update','INSERT') as can_seed_update,
    has_table_privilege(current_user,'developer_phone_claim','DELETE') as can_remove_claim`);
  assert.deepEqual(rights.rows[0], {
    can_escalate_create: false,
    can_seed_update: false,
    can_remove_claim: false,
  });
  const runtimeUrl = new URL(conn);
  runtimeUrl.searchParams.set("options", "-c role=qingdan_app");
  // 真实低权 PG 直接调用已有 protectLastMaintainer：唯一启用维护者必须被拒绝
  // STATE_CONFLICT，且保护函数只读不改账号；验证后清理夹具以免干扰后续并发场景。
  const soleMaintainerId = randomUUID();
  await b.query(
    "INSERT INTO admin_account(id,name,phone,can_update) VALUES($1,'合成唯一维护者',$2,true)",
    [soleMaintainerId, "19" + String(randomInt(100000000, 1000000000))],
  );
  assert.equal(
    (
      await b.query(
        "SELECT count(*)::int AS n FROM admin_account WHERE id<>$1 AND status='active' AND can_update",
        [soleMaintainerId],
      )
    ).rows[0].n,
    0,
    "合成库此时应只有这一名启用维护者",
  );
  const { database: soleDatabase } = createPgDatabase(runtimeUrl.toString());
  try {
    assert.equal(
      (await soleDatabase.query("SELECT current_user AS u")).rows[0].u,
      "qingdan_app",
    );
    await assert.rejects(
      soleDatabase.transaction((tx) => protectLastMaintainer(tx, soleMaintainerId)),
      (e) => e?.code === "STATE_CONFLICT" && e?.message?.includes("至少一名"),
    );
  } finally {
    await soleDatabase.close();
  }
  const {
    rows: [soleAfter],
  } = await b.query("SELECT status, version FROM admin_account WHERE id=$1", [
    soleMaintainerId,
  ]);
  assert.deepEqual(soleAfter, { status: "active", version: 1 });
  await b.query("UPDATE admin_account SET status='disabled' WHERE id=$1", [
    soleMaintainerId,
  ]);

  // 两名维护者同时停用自己：D113 一律拒绝 STATE_CONFLICT，账号、版本、会话与审计零副作用。
  const actors = [];
  for (let i = 0; i < 2; i++) {
    const accountId = randomUUID(),
      sessionId = randomUUID(),
      requestId = randomUUID(),
      phone = "19" + String(randomInt(100000000, 1000000000));
    await b.query(
      "INSERT INTO admin_account(id,name,phone,can_update) VALUES($1,'测试维护者',$2,true)",
      [accountId, phone],
    );
    await b.query(
      "INSERT INTO admin_session(id,account_id,token_hash,expires_at) VALUES ($1,$2,$3,now()+interval '1 hour')",
      [sessionId, accountId, randomUUID()],
    );
    await b.query(
      `INSERT INTO admin_login_code(id,phone,code_hash,expires_at,created_at,request_ip)
       VALUES ($1,$2,'合成摘要',now()+interval '5 minutes',now(),'198.51.100.30')`,
      [randomUUID(), phone],
    );
    actors.push({ accountId, sessionId, requestId, phone });
  }
  const actorIds = actors.map((actor) => actor.accountId);
  const snapshotActors = () =>
    b.query(
      `SELECT a.id, a.status, a.version, s.revoked_at,
              (s.revoked_at IS NULL AND s.expires_at > now()) AS session_valid
         FROM admin_account a JOIN admin_session s ON s.account_id=a.id
        WHERE a.id=ANY($1::uuid[]) ORDER BY a.id`,
      [actorIds],
    );
  const beforeSelfDisable = await snapshotActors();
  const { database } = createPgDatabase(runtimeUrl.toString());
  try {
    const selfResults = await Promise.allSettled(
      actors.map((actor) =>
        setAdminAccountStatus(database, actor, actor.accountId, "disabled", 1),
      ),
    );
    assert.equal(selfResults.length, 2);
    assert.deepEqual(
      selfResults.map((result) => result.status),
      ["rejected", "rejected"],
    );
    for (const result of selfResults) {
      assert.equal(result.reason?.code, "STATE_CONFLICT");
    }
    const afterSelfDisable = await snapshotActors();
    assert.deepEqual(afterSelfDisable.rows, beforeSelfDisable.rows);
    assert.equal(
      afterSelfDisable.rows.every(
        (row) =>
          row.status === "active" &&
          row.version === 1 &&
          row.revoked_at === null &&
          row.session_valid === true,
      ),
      true,
    );
    const {
      rows: [counts],
    } = await b.query(
      `SELECT count(*) FILTER (WHERE a.status='active' AND s.revoked_at IS NULL)::int AS active,
      count(*) FILTER (WHERE a.status='disabled' AND s.revoked_at IS NOT NULL)::int AS revoked
      FROM admin_account a JOIN admin_session s ON s.account_id=a.id WHERE a.id=ANY($1::uuid[])`,
      [actorIds],
    );
    assert.deepEqual(counts, { active: 2, revoked: 0 });
    const {
      rows: [selfAudit],
    } = await b.query(
      "SELECT count(*)::int AS n FROM audit_log WHERE request_id=ANY($1::text[])",
      [actors.map((actor) => actor.requestId)],
    );
    assert.equal(selfAudit.n, 0);
    const { rows: selfCodes } = await b.query(
      "SELECT consumed_at FROM admin_login_code WHERE phone=ANY($1::text[]) ORDER BY phone",
      [actors.map((actor) => actor.phone)],
    );
    assert.equal(selfCodes.length, 2);
    assert.equal(selfCodes.every((row) => row.consumed_at === null), true);

    // 同一对维护者并发互停对方（非本人）：恰好一次成功；另一方排队后因账号/会话已被
    // 前序事务撤销，在事务内 authorize 阶段以 UNAUTHENTICATED 拒绝，而非泛泛的“失败”。
    const mutualResults = await Promise.allSettled([
      setAdminAccountStatus(database, actors[0], actors[1].accountId, "disabled", 1),
      setAdminAccountStatus(database, actors[1], actors[0].accountId, "disabled", 1),
    ]);
    assert.equal(
      mutualResults.filter((result) => result.status === "fulfilled").length,
      1,
    );
    const winnerIndex = mutualResults.findIndex(
      (result) => result.status === "fulfilled",
    );
    const loserIndex = mutualResults.findIndex(
      (result) => result.status === "rejected",
    );
    assert.deepEqual([winnerIndex, loserIndex].sort((x, y) => x - y), [0, 1]);
    assert.equal(mutualResults[loserIndex].reason?.code, "UNAUTHENTICATED");
    const winnerActor = actors[winnerIndex];
    const loserActor = actors[loserIndex];
    const winnerResult = mutualResults[winnerIndex].value;
    assert.equal(winnerResult.id, loserActor.accountId);
    assert.equal(winnerResult.status, "disabled");
    assert.equal(winnerResult.version, 2);
    const {
      rows: mutualRows,
    } = await b.query(
      `SELECT a.id, a.status, a.version, s.revoked_at,
              (s.revoked_at IS NULL AND s.expires_at > now()) AS session_valid
         FROM admin_account a JOIN admin_session s ON s.account_id=a.id
        WHERE a.id=ANY($1::uuid[]) ORDER BY a.id`,
      [actorIds],
    );
    const mutualById = new Map(mutualRows.map((row) => [row.id, row]));
    const winnerRow = mutualById.get(winnerActor.accountId);
    const loserRow = mutualById.get(loserActor.accountId);
    assert.equal(winnerRow.status, "active");
    assert.equal(winnerRow.version, 1);
    assert.equal(winnerRow.revoked_at, null);
    assert.equal(winnerRow.session_valid, true);
    assert.equal(loserRow.status, "disabled");
    assert.equal(loserRow.version, 2);
    assert.equal(loserRow.revoked_at === null, false);
    assert.equal(loserRow.session_valid, false);
    const {
      rows: [finalCounts],
    } = await b.query(
      `SELECT count(*) FILTER (WHERE a.status='active' AND s.revoked_at IS NULL)::int AS active,
      count(*) FILTER (WHERE a.status='disabled' AND s.revoked_at IS NOT NULL)::int AS revoked
      FROM admin_account a JOIN admin_session s ON s.account_id=a.id WHERE a.id=ANY($1::uuid[])`,
      [actorIds],
    );
    assert.deepEqual(finalCounts, { active: 1, revoked: 1 });
  } finally {
    await database.close();
  }
  // ---- 验证码清理（B1/B2/B3）：无参函数、应用角色权限、24h 边界、限流与员工链路不受影响 ----
  const insertCode = (db, phone, createdOffset, ip) =>
    db.query(
      `INSERT INTO admin_login_code (id,phone,code_hash,expires_at,created_at,request_ip)
       VALUES ($1,$2,'合成摘要',now()+interval '5 minutes',now()+$3::interval,$4)`,
      [randomUUID(), phone, createdOffset, ip],
    );
  const boundaryPhone = "13900000401"; // 已登记
  const unknownPhone = "13900000402"; // 未知号码，写入形态一致
  await b.query("insert into admin_account(id,name,phone) values($1,'测试清理',$2)", [
    randomUUID(),
    boundaryPhone,
  ]);
  // 同一事务的固定数据库时刻：24h-1s 保留；恰好 24h、24h+1s 删除；两类号码一致。
  await a.query("BEGIN");
  let purgedBoundary;
  for (const phone of [boundaryPhone, unknownPhone]) {
    await insertCode(a, phone, "-24 hours + 1 second", "198.51.100.1");
    await insertCode(a, phone, "-24 hours", "198.51.100.2");
    await insertCode(a, phone, "-24 hours - 1 second", "198.51.100.3");
  }
  purgedBoundary = (await a.query("SELECT admin_login_code_purge() AS purged")).rows[0].purged;
  assert.equal(purgedBoundary, 4);
  // 在事务内断言实际剩余行：每条保留行的年龄恰为 86399 秒。
  const kept = await a.query(
    `SELECT phone, round(extract(epoch FROM now()-created_at))::int AS secs
     FROM admin_login_code WHERE phone=ANY($1) ORDER BY phone`,
    [[boundaryPhone, unknownPhone]],
  );
  assert.deepEqual(
    kept.rows.map((row) => [row.phone, row.secs]),
    [
      [boundaryPhone, 86399],
      [unknownPhone, 86399],
    ],
  );
  // 应用层入口（无参、按数据库时钟）重复运行无副作用。
  assert.equal(await purgeAdminLoginCodes(a), 0);
  await a.query("COMMIT");
  // 权限：应用角色能执行无参清理，但没有 admin_login_code 表 DELETE；PUBLIC 无执行权。
  const grants = await a.query(`SELECT
    has_table_privilege('admin_login_code','DELETE') AS can_delete_rows,
    has_function_privilege('admin_login_code_purge()','EXECUTE') AS can_purge,
    (SELECT coalesce(bool_or(grantee = 0 AND privilege_type = 'EXECUTE'), false)
       FROM pg_proc p, aclexplode(p.proacl) acl WHERE p.proname='admin_login_code_purge') AS public_can_purge`);
  assert.deepEqual(grants.rows[0], {
    can_delete_rows: false,
    can_purge: true,
    public_can_purge: false,
  });
  // 员工验证码与会话不受清理影响（只删 admin_login_code）。
  await a.query(
    `INSERT INTO login_code (id,phone,purpose,code_hash,expires_at,created_at)
     VALUES ($1,'13900000403','login','合成摘要',now()-interval '1 hour',now()-interval '25 hours')`,
    [randomUUID()],
  );
  const sessionBefore = (await a.query("SELECT count(*)::int AS n FROM admin_session")).rows[0].n;
  await a.query("SELECT admin_login_code_purge()");
  assert.equal(
    (await a.query("SELECT count(*)::int AS n FROM login_code WHERE phone='13900000403'")).rows[0].n,
    1,
  );
  assert.equal((await a.query("SELECT count(*)::int AS n FROM admin_session")).rows[0].n, sessionBefore);
  // 真实发码路径：已到日上限的号码在清理后仍 429；未知号码与已登记一致地受理。
  const limitedPhone = "13900000404";
  await b.query("insert into admin_account(id,name,phone) values($1,'测试限流',$2)", [
    randomUUID(),
    limitedPhone,
  ]);
  for (let i = 0; i < 10; i++) await insertCode(b, limitedPhone, "-1 hour", "198.51.100.10");
  for (let i = 0; i < 3; i++) await insertCode(b, limitedPhone, "-25 hours", "198.51.100.11");
  // 证据 1（HTTP 冒烟，连接身份=迁移角色）：buildApp 的 schema-guard 要读 schema_migrations，
  // qingdan_app 无该表读权限（实测 SQLSTATE 42501）；因此这份 HTTP 冒烟只证明路由与限流行为，
  // 不冒充应用角色。应用角色的真实发码用例见下方证据 2。
  const legacySmsConfig = testConfig({
    nodeEnv: "test",
    publicBaseUrl: "https://admin.example",
  });
  const productionSmsConfig = testConfig({
    nodeEnv: "production",
    publicBaseUrl: "https://admin.example",
  });
  const purgeDb = createPgDatabase(conn); // 应用实例用迁移角色起（schema-guard 需读 schema_migrations）；应用角色权限单独用 a 断言
  try {
    assert.equal(await purgeAdminLoginCodes(a), 3); // 应用角色（无表 DELETE）执行无参清理，只删 3 条超 24h 的
    const app = buildApp({
      database: purgeDb.database,
      // 旧短信限额/清理/未知号码受理断言移到非生产且未配置 MFA 的旧兼容环境。
      config: legacySmsConfig,
      logger: false,
      smsSender: { async sendLoginCode() {} },
    });
    await app.ready();
    const sendCode = (phone) =>
      app.inject({
        method: "POST",
        url: "/api/v1/developer/auth/code",
        headers: { origin: "https://admin.example" },
        payload: { phone },
      });
    assert.equal((await sendCode(limitedPhone)).statusCode, 429); // 日上限仍生效，清理未重置计数
    assert.equal((await sendCode(unknownPhone)).statusCode, 200); // 未知号码正常受理
    assert.equal(
      (await a.query("SELECT count(*)::int AS n FROM admin_login_code WHERE phone=$1", [unknownPhone]))
        .rows[0].n,
      2,
    );
    await app.close();

    // 生产环境两个旧运维短信入口：明确 403，不调用短信、不落码、不发会话。
    const prodPhone = "13900000407";
    await b.query(
      "insert into admin_account(id,name,phone) values($1,'测试生产短信停用',$2)",
      [randomUUID(), prodPhone],
    );
    await insertCode(b, prodPhone, "-1 hour", "198.51.100.31");
    const prodCodeBefore = (
      await b.query("SELECT count(*)::int AS n FROM admin_login_code WHERE phone=$1", [prodPhone])
    ).rows[0].n;
    const prodUnconsumedBefore = (
      await b.query(
        "SELECT count(*)::int AS n FROM admin_login_code WHERE phone=$1 AND consumed_at IS NULL",
        [prodPhone],
      )
    ).rows[0].n;
    const prodSessionBefore = (
      await b.query("SELECT count(*)::int AS n FROM admin_session")
    ).rows[0].n;
    let productionSmsCalls = 0;
    const productionApp = buildApp({
      database: purgeDb.database,
      config: productionSmsConfig,
      logger: false,
      smsSender: {
        async sendLoginCode() {
          productionSmsCalls += 1;
        },
      },
    });
    await productionApp.ready();
    try {
      for (const [path, payload] of [
        ["/api/v1/developer/auth/code", { phone: prodPhone }],
        ["/api/v1/developer/auth/login", { phone: prodPhone, code: "123456" }],
      ]) {
        const res = await productionApp.inject({
          method: "POST",
          url: path,
          headers: { origin: "https://admin.example" },
          payload,
        });
        assert.equal(res.statusCode, 403, `${path} 生产必须明确 403`);
        assert.equal(res.json().code, "FORBIDDEN");
      }
    } finally {
      await productionApp.close();
    }
    assert.equal(productionSmsCalls, 0, "生产停用短信不得调用短信网关");
    assert.equal(
      (
        await b.query("SELECT count(*)::int AS n FROM admin_login_code WHERE phone=$1", [
          prodPhone,
        ])
      ).rows[0].n,
      prodCodeBefore,
      "生产停用短信不得落新验证码",
    );
    assert.equal(
      (
        await b.query(
          "SELECT count(*)::int AS n FROM admin_login_code WHERE phone=$1 AND consumed_at IS NULL",
          [prodPhone],
        )
      ).rows[0].n,
      prodUnconsumedBefore,
      "生产停用短信不得消费既有验证码",
    );
    assert.equal(
      (await b.query("SELECT count(*)::int AS n FROM admin_session")).rows[0].n,
      prodSessionBefore,
      "生产停用短信不得签发会话",
    );
  } finally {
    await purgeDb.database.close();
  }
  // 证据 2（应用角色真实发码用例，假短信端口）：连接身份必须是 qingdan_app，直接调用旧兼容发码
  // usecase sendAdminCode（routes.ts 的同一处理函数），不启动 buildApp，因而不需要扩大正式库授权、
  // 不绕过也不禁用 schema-guard。清理前后都拒绝已到日上限的号码，窗口内记录不被清掉。
  const appRoleDb = createPgDatabase(runtimeUrl.toString());
  try {
    assert.equal(
      (await appRoleDb.database.query("SELECT current_user AS u")).rows[0].u,
      "qingdan_app",
    );
    const { sendAdminCode, loginAdmin } = await import("../apps/api/dist/modules/developer/auth.js");
    const appPhone = "13900000406";
    await b.query("insert into admin_account(id,name,phone) values($1,'测试应用角色限流',$2)", [
      randomUUID(),
      appPhone,
    ]);
    for (let i = 0; i < 10; i++) await insertCode(b, appPhone, "-1 hour", "198.51.100.20");
    for (let i = 0; i < 2; i++) await insertCode(b, appPhone, "-25 hours", "198.51.100.21");
    const smsSender = { async sendLoginCode() {} };
    const send = (phone) =>
      sendAdminCode({
        database: appRoleDb.database,
        // 旧限额/清理/真实低权发码断言在非生产且未配置 MFA 的兼容环境运行。
        config: legacySmsConfig,
        smsSender,
        request: {
          id: "pg-app-request",
          requestId: "pg-app-request",
          body: { phone },
          ip: "198.51.100.9",
          headers: {},
          auditSource: "api",
          log: { error() {} },
        },
        reply: { header() {}, raw: { once() {} } },
      });
    await assert.rejects(send(appPhone), (e) => e.code === "RATE_LIMITED"); // 清理前：日上限
    assert.equal(await purgeAdminLoginCodes(appRoleDb.database), 2); // 应用角色执行无参清理，只删超 24h 的 2 条
    assert.equal(
      (
        await appRoleDb.database.query(
          "SELECT count(*)::int AS n FROM admin_login_code WHERE phone=$1 AND created_at > now()-interval '24 hours'",
          [appPhone],
        )
      ).rows[0].n,
      10,
    );
    await assert.rejects(send(appPhone), (e) => e.code === "RATE_LIMITED"); // 清理后：仍按真实发码用例限流
    assert.equal(
      (await appRoleDb.database.query("SELECT has_table_privilege('admin_login_code','DELETE') AS d")).rows[0].d,
      false,
    );

    // 低权 qingdan_app 直接调用生产配置的两个旧短信 usecase 也必须在入口被拒绝，
    // 不调用短信、不落/不消费验证码、不签发运维会话。
    const prodUsecaseCodeBefore = (
      await b.query("SELECT count(*)::int AS n FROM admin_login_code WHERE phone=$1", [appPhone])
    ).rows[0].n;
    const prodUsecaseUnconsumedBefore = (
      await b.query(
        "SELECT count(*)::int AS n FROM admin_login_code WHERE phone=$1 AND consumed_at IS NULL",
        [appPhone],
      )
    ).rows[0].n;
    const prodUsecaseSessionBefore = (
      await b.query("SELECT count(*)::int AS n FROM admin_session")
    ).rows[0].n;
    let prodUsecaseSmsCalls = 0;
    const prodUsecaseSmsSender = {
      async sendLoginCode() {
        prodUsecaseSmsCalls += 1;
      },
    };
    const prodRequest = (body) => ({
      id: "pg-app-prod-request",
      requestId: "pg-app-prod-request",
      body,
      ip: "198.51.100.9",
      headers: {},
      auditSource: "api",
      log: { error() {} },
    });
    const prodReply = { header() {}, raw: { once() {} } };
    await assert.rejects(
      sendAdminCode({
        database: appRoleDb.database,
        config: productionSmsConfig,
        smsSender: prodUsecaseSmsSender,
        request: prodRequest({ phone: appPhone }),
        reply: prodReply,
      }),
      (e) => e.code === "FORBIDDEN",
    );
    await assert.rejects(
      loginAdmin({
        database: appRoleDb.database,
        config: productionSmsConfig,
        request: prodRequest({ phone: appPhone, code: "123456" }),
        reply: prodReply,
      }),
      (e) => e.code === "FORBIDDEN",
    );
    assert.equal(prodUsecaseSmsCalls, 0, "低权生产 usecase 不得调用短信");
    assert.equal(
      (
        await b.query("SELECT count(*)::int AS n FROM admin_login_code WHERE phone=$1", [
          appPhone,
        ])
      ).rows[0].n,
      prodUsecaseCodeBefore,
      "低权生产 usecase 不得落新验证码",
    );
    assert.equal(
      (
        await b.query(
          "SELECT count(*)::int AS n FROM admin_login_code WHERE phone=$1 AND consumed_at IS NULL",
          [appPhone],
        )
      ).rows[0].n,
      prodUsecaseUnconsumedBefore,
      "低权生产 usecase 不得消费既有验证码",
    );
    assert.equal(
      (await b.query("SELECT count(*)::int AS n FROM admin_session")).rows[0].n,
      prodUsecaseSessionBefore,
      "低权生产 usecase 不得签发运维会话",
    );
  } finally {
    await appRoleDb.database.close();
  }
  console.log(
    "PG18: phone collisions, runtime grants, concurrent last-maintainer protection, revocation, verification-code 24h purge (boundary, PUBLIC/grant checks, rate-limit after purge, employee tables untouched), legacy non-prod/non-MFA SMS rate-limit/unknown-phone acceptance, app-role (qingdan_app) send-code usecase rejects daily limit before/after purge, production code+login endpoints 403 with no SMS/code/session and low-priv sendAdminCode/loginAdmin production rejection passed",
  );
} finally {
  await Promise.allSettled([a.end(), b.end()]);
}
