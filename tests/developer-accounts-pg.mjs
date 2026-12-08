// 在 integration job 的一次性 PG18 上运行；绝不接受业务数据库名。
import assert from "node:assert/strict";
import { randomUUID, randomInt } from "node:crypto";
import { createRequire } from "node:module";
import { createPgDatabase } from "../apps/api/dist/platform/db/client.js";
import { setAdminAccountStatus } from "../apps/api/dist/modules/developer/accounts.js";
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
  // 两名维护者同时停用自己；名册上必须恰好留下一个可恢复账号的人。
  const actors = [];
  for (let i = 0; i < 2; i++) {
    const accountId = randomUUID(),
      sessionId = randomUUID(),
      requestId = randomUUID();
    await b.query(
      "INSERT INTO admin_account(id,name,phone,can_update) VALUES($1,'测试维护者',$2,true)",
      [accountId, "19" + String(randomInt(100000000, 1000000000))],
    );
    await b.query(
      "INSERT INTO admin_session(id,account_id,token_hash,expires_at) VALUES ($1,$2,$3,now()+interval '1 hour')",
      [sessionId, accountId, randomUUID()],
    );
    actors.push({ accountId, sessionId, requestId });
  }
  const runtimeUrl = new URL(conn);
  runtimeUrl.searchParams.set("options", "-c role=qingdan_app");
  const { database } = createPgDatabase(runtimeUrl.toString());
  try {
    const results = await Promise.allSettled(
      actors.map((actor) =>
        setAdminAccountStatus(database, actor, actor.accountId, "disabled", 1),
      ),
    );
    assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
    assert.equal(
      results.find((r) => r.status === "rejected")?.reason?.code,
      "STATE_CONFLICT",
    );
    const {
      rows: [counts],
    } = await b.query(
      `SELECT count(*) FILTER (WHERE a.status='active' AND s.revoked_at IS NULL)::int AS active,
      count(*) FILTER (WHERE a.status='disabled' AND s.revoked_at IS NOT NULL)::int AS revoked
      FROM admin_account a JOIN admin_session s ON s.account_id=a.id WHERE a.id=ANY($1::uuid[])`,
      [actors.map((actor) => actor.accountId)],
    );
    assert.deepEqual(counts, { active: 1, revoked: 1 });
  } finally {
    await database.close();
  }
  console.log(
    "PG18: phone collisions, runtime grants, concurrent last-maintainer protection and revocation passed",
  );
} finally {
  await Promise.allSettled([a.end(), b.end()]);
}
