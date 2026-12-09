// #612 开发者主账号只读：真实 PG18 回归（专属库 qingdan_developer_read_ci）。
// owner/postgres 仅做 fixture；writer(qingdan_tenant_writer) 只能执行带审计的
// developer_read_dispatch，app(qingdan_app) 一律不能执行、也不能直接查授权表。
// 不连 HTTP，不连真实库，不写正式账号；只合成数据。
import assert from 'node:assert/strict';
import { randomBytes, randomInt, randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';

const { Client } = createRequire(new URL('../apps/api/package.json', import.meta.url))('pg');

// 强 guard：环境变量名 + 库名双重限定；库名不符直接拒绝（防误连正式库）。
const conn = process.env.QINGDAN_DEVELOPER_READ_TEST_DB;
assert(conn, 'requires QINGDAN_DEVELOPER_READ_TEST_DB');
assert.equal(new URL(conn).pathname, '/qingdan_developer_read_ci', 'requires dedicated qingdan_developer_read_ci');
const appUrl = new URL(conn);
appUrl.searchParams.set('options', '-c role=qingdan_app');
const writerUrl = new URL(conn);
writerUrl.searchParams.set('options', '-c role=qingdan_tenant_writer');

const phone = () => '189' + String(randomInt(0, 100_000_000)).padStart(8, '0');
const hash = () => randomBytes(16).toString('hex');

const ops = new Client({ connectionString: conn }); // owner/fixture，不执行读取入口
const app = new Client({ connectionString: appUrl.toString() });
const writer = new Client({ connectionString: writerUrl.toString() });
const writerTxn = new Client({ connectionString: writerUrl.toString() }); // 事务 #1：读后不提交
const revoker = new Client({ connectionString: conn }); // 另一连接：DELETE 授权并等待
const clients = [ops, app, writer, writerTxn, revoker];
for (const client of clients) await client.connect();

const opsQ = (sql, params) => ops.query(sql, params);
const call = (client, op, options = {}) => {
  const { tenant = null, company = null, selection = null, id = null, after = null, limit = null } = options;
  const requestId = options.requestId ?? randomUUID();
  return client
    .query(
      `SELECT developer_read_dispatch(
         $1::uuid,$2::uuid,$3,$4::uuid,$5::uuid,$6::uuid,$7::uuid,$8::uuid,$9::int,$10,$11
       ) AS r`,
      [accountId, sessionId, op, tenant, company, selection, id, after, limit, requestId, 'api'],
    )
    .then((result) => result.rows[0].r);
};

const accountId = randomUUID();
const secondAccountId = randomUUID(); // 并发争抢主账号的落败方
const sessionId = randomUUID();
const tenantA = randomUUID();
const tenantB = randomUUID();
const companyA1 = randomUUID();
const companyA2 = randomUUID();
const companyB1 = randomUUID();
const handlerA = randomUUID();
const handlerB = randomUUID();
// 请求号随机，避免同一专库重复跑时审计断言互相撞车。
const req = {
  a2: randomUUID(),
  b1: randomUUID(),
  lock: randomUUID(),
  afterRevoke: randomUUID(),
  afterRegrant: randomUUID(),
  auditFail: `audit-fail-${randomUUID()}`,
};
let auditTriggerInstalled = false;

try {
  assert.equal((await opsQ('SELECT current_database() AS db,current_user AS u')).rows[0].db, 'qingdan_developer_read_ci');
  assert.equal((await opsQ('SELECT current_user AS u')).rows[0].u, 'postgres');
  assert.equal((await app.query('SELECT current_user AS u')).rows[0].u, 'qingdan_app');
  assert.equal((await writer.query('SELECT current_user AS u')).rows[0].u, 'qingdan_tenant_writer');

  // ---- fixture：主账号、会话、两户三公司、三人六单（全部合成） -----------------
  await opsQ(
    `INSERT INTO admin_account(id,name,phone,can_create,can_update)
     VALUES ($1,'只读开发者',$2,false,false)`,
    [accountId, phone()],
  );
  await opsQ(
    "INSERT INTO admin_session(id,account_id,token_hash,expires_at) VALUES ($1,$2,$3,now()+interval '1 hour')",
    [sessionId, accountId, hash()],
  );
  await opsQ("INSERT INTO tenant(id,name) VALUES ($1,'只读客户甲'),($2,'只读客户乙')", [
    tenantA,
    tenantB,
  ]);
  for (const [id, tenantId, name, code] of [
    [companyA1, tenantA, '甲一公司', '0001'],
    [companyA2, tenantA, '甲二公司', '0002'],
    [companyB1, tenantB, '乙一公司', '0001'],
  ]) {
    await opsQ('INSERT INTO company(id,tenant_id,name,code) VALUES ($1,$2,$3,$4)', [id, tenantId, name, code]);
  }
  await opsQ(
    `INSERT INTO employee(id,tenant_id,employee_no,phone,name) VALUES
       ($1,$2,'000001',$3,'甲经手人'),($4,$5,'000001',$6,'乙经手人')`,
    [handlerA, tenantA, phone(), handlerB, tenantB, phone()],
  );
  await opsQ(
    `INSERT INTO customer(id,tenant_id,company_id,name) VALUES
       ($1,$2,$3,'甲一客户'),($4,$5,$6,'甲二客户'),($7,$8,$9,'乙一客户')`,
    [randomUUID(), tenantA, companyA1, randomUUID(), tenantA, companyA2, randomUUID(), tenantB, companyB1],
  );
  await opsQ(
    `INSERT INTO product(id,tenant_id,company_id,name,unit) VALUES
       ($1,$2,$3,'甲一商品','件'),($4,$5,$6,'甲二商品','件'),($7,$8,$9,'乙一商品','件')`,
    [randomUUID(), tenantA, companyA1, randomUUID(), tenantA, companyA2, randomUUID(), tenantB, companyB1],
  );
  await opsQ(
    `INSERT INTO supplier(id,tenant_id,company_id,name) VALUES ($1,$2,$3,'甲一供应商')`,
    [randomUUID(), tenantA, companyA1],
  );

  const customerOf = (tenantId, companyId) =>
    opsQ('SELECT id FROM customer WHERE tenant_id=$1 AND company_id=$2 LIMIT 1', [tenantId, companyId]).then(
      (r) => r.rows[0].id,
    );
  const productOf = (tenantId, companyId) =>
    opsQ('SELECT id FROM product WHERE tenant_id=$1 AND company_id=$2 LIMIT 1', [tenantId, companyId]).then(
      (r) => r.rows[0].id,
    );
  const supplierA1 = (await opsQ('SELECT id FROM supplier WHERE tenant_id=$1 AND company_id=$2', [tenantA, companyA1]))
    .rows[0].id;

  const orderIds = { s1: randomUUID(), s2: randomUUID(), s3: randomUUID(), s4: randomUUID() };
  for (const [id, tenantId, companyId, orderNo, handlerId] of [
    [orderIds.s1, tenantA, companyA1, 'XSA1-1', handlerA],
    [orderIds.s2, tenantA, companyA1, 'XSA1-2', handlerA],
    [orderIds.s3, tenantA, companyA2, 'XSA2-1', handlerA],
    [orderIds.s4, tenantB, companyB1, 'XSB1-1', handlerB],
  ]) {
    await opsQ(
      `INSERT INTO sales_order(id,tenant_id,company_id,order_no,customer_id,handler_id,goods_amount,total_amount)
       VALUES ($1,$2,$3,$4,$5,$6,999.99,999.99)`,
      [id, tenantId, companyId, orderNo, await customerOf(tenantId, companyId), handlerId],
    );
  }
  for (const [lineNo, qty] of [
    [1, '3'],
    [2, '1.5'],
  ]) {
    await opsQ(
      `INSERT INTO sales_order_line(id,tenant_id,company_id,order_id,line_no,product_id,qty,unit_price,amount,cost_floor)
       VALUES ($1,$2,$3,$4,$5,$6,$7,88.88,88.88,11.11)`,
      [randomUUID(), tenantA, companyA1, orderIds.s1, lineNo, await productOf(tenantA, companyA1), qty],
    );
  }

  const purchaseId = randomUUID();
  await opsQ(
    `INSERT INTO purchase_order(id,tenant_id,company_id,order_no,supplier_id,handler_id,goods_amount,total_amount)
     VALUES ($1,$2,$3,'CGA1-1',$4,$5,777.77,777.77)`,
    [purchaseId, tenantA, companyA1, supplierA1, handlerA],
  );
  await opsQ(
    `INSERT INTO purchase_order_line(id,tenant_id,company_id,order_id,line_no,product_id,qty,unit_price,amount)
     VALUES ($1,$2,$3,$4,1,$5,2.5,66.66,66.66)`,
    [randomUUID(), tenantA, companyA1, purchaseId, await productOf(tenantA, companyA1)],
  );

  const batchIds = { b1: randomUUID(), b2: randomUUID() };
  await opsQ(
    `INSERT INTO inventory_batch(id,tenant_id,company_id,product_id,batch_no,inbound_qty,referenced_qty,locked_unit_cost,custodian_id)
     VALUES ($1,$2,$3,$4,'PCA1-1',10,2,12.34,$9),($5,$6,$7,$8,'PCA2-1',5,0,56.78,$9)`,
    [
      batchIds.b1,
      tenantA,
      companyA1,
      await productOf(tenantA, companyA1),
      batchIds.b2,
      tenantA,
      companyA2,
      await productOf(tenantA, companyA2),
      handlerA,
    ],
  );

  // ---- owner 指定唯一主账号 + 逐公司授权；writer 先选户再选一家获准公司 -------
  // 单例前提：专库里不得残留别的主账号，否则下面的并发证据没有意义。
  assert.equal((await opsQ('SELECT count(*)::int AS n FROM developer_read_primary')).rows[0].n, 0);
  await opsQ(
    `INSERT INTO admin_account(id,name,phone,can_create,can_update)
     VALUES ($1,'只读开发者2',$2,false,false)`,
    [secondAccountId, phone()],
  );

  // 两个真实 PG 连接并发指定主账号：ops 事务 #1 插入后不提交；revoker 的插入
  // 必须被 #1 挡住（pg_blocking_pids 观测），#1 提交后以单例唯一约束失败。
  const primaryPid = (await ops.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
  const competitorPid = (await revoker.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
  // 兜底：即使 #1 因故不收束，竞争插入最多等 10s 就报 55P03，不会悬挂。
  await revoker.query("SET lock_timeout = '10s'");
  let primaryTxnOpen = false;
  let competitor = null;
  try {
    await ops.query('BEGIN');
    primaryTxnOpen = true;
    await opsQ('INSERT INTO developer_read_primary(account_id) VALUES ($1)', [accountId]);
    // 故意不 await；把结果统一收成 { error }，避免未处理的 rejection。
    competitor = revoker
      .query('INSERT INTO developer_read_primary(account_id) VALUES ($1)', [secondAccountId])
      .then(
        (result) => ({ result }),
        (error) => ({ error }),
      );

    let blockers = [];
    const primaryDeadline = Date.now() + 5000;
    while (!blockers.includes(primaryPid)) {
      if (Date.now() > primaryDeadline) assert.fail('第二个主账号插入未在 5s 内等待事务 #1');
      await new Promise((resolve) => setTimeout(resolve, 10)); // 仅作有界轮询间隔，不作时序证据
      blockers = (await writer.query('SELECT pg_blocking_pids($1) AS b', [competitorPid])).rows[0].b;
    }

    await ops.query('COMMIT');
    primaryTxnOpen = false;
    const { error: competingError } = await competitor;
    assert.ok(competingError, '第二个主账号插入必须失败');
    assert.equal(competingError.code, '23505');
    assert.equal(competingError.constraint, 'developer_read_primary_singleton_key');
    assert.deepEqual((await opsQ('SELECT account_id FROM developer_read_primary')).rows, [{ account_id: accountId }]);
  } finally {
    // 失败路径：先回滚 #1 释放锁，再等竞争语句收束（成功/失败/锁超时都算收束）。
    if (primaryTxnOpen) await ops.query('ROLLBACK').catch(() => undefined);
    if (competitor) await competitor;
    await revoker.query('RESET lock_timeout');
  }

  await opsQ('INSERT INTO developer_read_grant(account_id,tenant_id,company_id) VALUES ($1,$2,$3)', [
    accountId,
    tenantA,
    companyA1,
  ]);

  const tenantPick = await call(writer, 'tenant', { tenant: tenantA });
  assert.equal(tenantPick.ok, true);
  assert.equal(tenantPick.data.tenantId, tenantA);
  assert.equal(tenantPick.data.companyId, null);
  const selection = (
    await call(writer, 'company', { tenant: tenantA, company: companyA1, selection: tenantPick.data.selectionId })
  ).data.selectionId;
  assert.ok(selection, 'company selection id');

  const base = { tenant: tenantA, company: companyA1, selection };
  const ids = (items) => items.map((item) => item.id);

  // 六项正向：只回所选公司；字段严格白名单（无金额 / 价格 / 成本 / 经手人 / 客户）。
  const salesList = await call(writer, 'sales-list', { ...base, limit: 10 });
  assert.equal(salesList.ok, true);
  assert.deepEqual(ids(salesList.data.items), [orderIds.s1, orderIds.s2].sort());
  assert.ok(!ids(salesList.data.items).includes(orderIds.s3) && !ids(salesList.data.items).includes(orderIds.s4));
  assert.deepEqual(Object.keys(salesList.data.items[0]).sort(), ['id', 'number', 'status']);

  const salesDetail = await call(writer, 'sales-detail', { ...base, id: orderIds.s1 });
  assert.deepEqual(Object.keys(salesDetail.data).sort(), ['id', 'lines', 'number', 'status']);
  assert.deepEqual(salesDetail.data.lines, [
    { lineNo: 1, quantity: '3' },
    { lineNo: 2, quantity: '1.5' },
  ]);
  assert.deepEqual(Object.keys(salesDetail.data.lines[0]).sort(), ['lineNo', 'quantity']);

  const purchaseList = await call(writer, 'purchase-list', { ...base, limit: 10 });
  assert.deepEqual(ids(purchaseList.data.items), [purchaseId]);
  const purchaseDetail = await call(writer, 'purchase-detail', { ...base, id: purchaseId });
  assert.deepEqual(purchaseDetail.data.lines, [{ lineNo: 1, quantity: '2.5' }]);

  const batchList = await call(writer, 'batches-list', { ...base, limit: 10 });
  assert.deepEqual(batchList.data.items, [{ id: batchIds.b1, number: 'PCA1-1', availableQty: '8' }]);
  const batchDetail = await call(writer, 'batches-detail', { ...base, id: batchIds.b1 });
  assert.deepEqual(batchDetail.data, { id: batchIds.b1, number: 'PCA1-1', availableQty: '8', remainingQty: '8' });

  // 未授权公司 / 他户：必须拒绝，不能退化成空列表或 NOT_FOUND 静默失败。
  assert.deepEqual(
    await call(writer, 'sales-list', { ...base, company: companyA2, limit: 10, requestId: req.a2 }),
    { ok: false, code: 'FORBIDDEN' },
  );
  // A1 选择不能跨户使用：请求 B 户 B1 必须拒绝，且审计要记下被请求的 B/B1。
  assert.deepEqual(
    await call(writer, 'sales-list', {
      tenant: tenantB,
      company: companyB1,
      selection,
      limit: 10,
      requestId: req.b1,
    }),
    { ok: false, code: 'FORBIDDEN' },
  );
  // 已选公司内但属于同户另一公司的单据：详情统一 NOT_FOUND（不越界）。
  assert.deepEqual(await call(writer, 'sales-detail', { ...base, id: orderIds.s3 }), {
    ok: false,
    code: 'NOT_FOUND',
  });
  assert.deepEqual(await call(writer, 'batches-detail', { ...base, id: batchIds.b2 }), {
    ok: false,
    code: 'NOT_FOUND',
  });

  // ---- 并发：writer 事务 #1 读成功后不提交；另一连接 DELETE 授权等待 ----------
  await writerTxn.query('BEGIN');
  const inTxn = await call(writerTxn, 'sales-list', { ...base, limit: 10, requestId: req.lock });
  assert.equal(inTxn.ok, true);
  assert.deepEqual(ids(inTxn.data.items), [orderIds.s1, orderIds.s2].sort());
  const readerPid = (await writerTxn.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;

  // 另一连接发起 DELETE（故意不 await）：它必须被事务 #1 的 grant 共享锁挡住。
  const revokePid = (await revoker.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
  const revokePending = revoker.query(
    'DELETE FROM developer_read_grant WHERE account_id=$1 AND tenant_id=$2 AND company_id=$3',
    [accountId, tenantA, companyA1],
  );

  // 不用 sleep 推断先后：轮询 pg_locks / pg_blocking_pids，直到观测到真实等待关系。
  let blockedLock = null;
  const deadline = Date.now() + 5000;
  while (!blockedLock) {
    const waiting = (
      await opsQ(
        `SELECT locktype, mode, granted, relation::regclass::text AS rel, pg_blocking_pids($1) AS blockers
           FROM pg_locks WHERE pid=$1 AND NOT granted`,
        [revokePid],
      )
    ).rows.find((row) => row.blockers.includes(readerPid));
    if (waiting) blockedLock = waiting;
    else if (Date.now() > deadline) assert.fail('DELETE 未在 5s 内进入 developer_read_grant 等待');
    else await new Promise((resolve) => setTimeout(resolve, 10)); // 仅作有界轮询间隔，不作时序证据
  }
  assert.equal(blockedLock.granted, false);
  assert.ok(
    blockedLock.blockers.includes(readerPid),
    'DELETE 必须被读取事务的 grant 共享锁阻塞（pg_blocking_pids）',
  );
  // 读事务确实持有 developer_read_grant 上的已授予锁。
  assert.ok(
    (
      await opsQ(
        'SELECT 1 FROM pg_locks WHERE pid=$1 AND relation=$2::regclass AND granted LIMIT 1',
        [readerPid, 'developer_read_grant'],
      )
    ).rowCount,
  );

  // 提交后撤权才成功；旧 selection 再读必须拒绝。
  await writerTxn.query('COMMIT');
  assert.equal((await revokePending).rowCount, 1);
  assert.deepEqual(await call(writer, 'sales-list', { ...base, limit: 10, requestId: req.afterRevoke }), {
    ok: false,
    code: 'FORBIDDEN',
  });

  // 重新授予同一公司：新 generation 不能让旧 selection 复活。
  await opsQ('INSERT INTO developer_read_grant(account_id,tenant_id,company_id) VALUES ($1,$2,$3)', [
    accountId,
    tenantA,
    companyA1,
  ]);
  assert.deepEqual(await call(writer, 'sales-list', { ...base, limit: 10, requestId: req.afterRegrant }), {
    ok: false,
    code: 'FORBIDDEN',
  });

  // 审计按真实开发者 / 目标可追溯：成功与拒绝各一行，不含搜索词与业务正文。
  // 目标户/公司取请求实际指向的 tenant/company：A1 成功、A2 拒绝、B1 拒绝都不能记成选择里的 A1。
  const auditRequests = [req.a2, req.b1, req.lock, req.afterRevoke, req.afterRegrant];
  const audits = (
    await opsQ(
      `SELECT request_id,result,error_code,action,actor_type,actor_id,credential_id,changes
         FROM audit_log WHERE request_id=ANY($1::text[])`,
      [auditRequests],
    )
  ).rows;
  assert.equal(audits.length, auditRequests.length, '每个请求恰好一条审计');
  const expectedAudits = new Map([
    [
      req.a2,
      {
        result: 'fail',
        error_code: 'FORBIDDEN',
        action: 'developer_business.sales.list',
        actor_type: 'platform',
        actor_id: `platform:${accountId}`,
        credential_id: sessionId,
        changes: { tenantId: tenantA, companyId: companyA2 },
      },
    ],
    [
      req.b1,
      {
        result: 'fail',
        error_code: 'FORBIDDEN',
        action: 'developer_business.sales.list',
        actor_type: 'platform',
        actor_id: `platform:${accountId}`,
        credential_id: sessionId,
        changes: { tenantId: tenantB, companyId: companyB1 },
      },
    ],
    [
      req.lock,
      {
        result: 'success',
        error_code: null,
        action: 'developer_business.sales.list',
        actor_type: 'platform',
        actor_id: `platform:${accountId}`,
        credential_id: sessionId,
        changes: { tenantId: tenantA, companyId: companyA1 },
      },
    ],
    [
      req.afterRevoke,
      {
        result: 'fail',
        error_code: 'FORBIDDEN',
        action: 'developer_business.sales.list',
        actor_type: 'platform',
        actor_id: `platform:${accountId}`,
        credential_id: sessionId,
        changes: { tenantId: tenantA, companyId: companyA1 },
      },
    ],
    [
      req.afterRegrant,
      {
        result: 'fail',
        error_code: 'FORBIDDEN',
        action: 'developer_business.sales.list',
        actor_type: 'platform',
        actor_id: `platform:${accountId}`,
        credential_id: sessionId,
        changes: { tenantId: tenantA, companyId: companyA1 },
      },
    ],
  ]);
  const auditByRequest = new Map();
  for (const row of audits) {
    assert.ok(!auditByRequest.has(row.request_id), `重复审计：${row.request_id}`);
    auditByRequest.set(row.request_id, row);
  }
  assert.deepEqual([...auditByRequest.keys()].sort(), [...auditRequests].sort());
  for (const [requestId, expected] of expectedAudits) {
    const { request_id, ...actual } = auditByRequest.get(requestId);
    assert.deepEqual(actual, expected, `审计不符：${requestId}`);
  }

  // ---- 审计失败：成功读取不得返回结果，且整个事务回滚 -------------------------
  // 重新选公司拿新 selection（旧 token 已按上一步被拒绝），再在写事务里制造审计故障。
  assert.deepEqual(await call(writer, 'company', { tenant: tenantA, company: companyA1, selection }),
    {ok:false,code:'FORBIDDEN'});
  const newTenantPick = await call(writer, 'tenant', {tenant:tenantA});
  const reselect = await call(writer, 'company', {
    tenant: tenantA,
    company: companyA1,
    selection: newTenantPick.data.selectionId,
  });
  assert.equal(reselect.ok, true);
  const freshSelection = reselect.data.selectionId;

  await opsQ(
    `CREATE OR REPLACE FUNCTION developer_read_ci_audit_fail() RETURNS trigger LANGUAGE plpgsql AS $$
     BEGIN
       IF NEW.request_id LIKE 'audit-fail-%' THEN
         RAISE EXCEPTION 'audit store unavailable' USING ERRCODE='XX000';
       END IF;
       RETURN NEW;
     END $$`,
  );
  await opsQ('DROP TRIGGER IF EXISTS developer_read_ci_audit_fail ON audit_log');
  await opsQ(
    'CREATE TRIGGER developer_read_ci_audit_fail BEFORE INSERT ON audit_log FOR EACH ROW EXECUTE FUNCTION developer_read_ci_audit_fail()',
  );
  auditTriggerInstalled = true;

  await writerTxn.query('BEGIN');
  await assert.rejects(
    call(writerTxn, 'sales-list', {
      tenant: tenantA,
      company: companyA1,
      selection: freshSelection,
      limit: 10,
      requestId: req.auditFail,
    }),
    (error) => error.code === 'XX000',
  );
  // 审计抛错后语句所在事务已中止：同连接后续查询 25P02，证明没有“吞掉审计继续返回”。
  await assert.rejects(writerTxn.query('SELECT 1'), (error) => error.code === '25P02');
  await writerTxn.query('ROLLBACK');

  assert.equal(
    (await opsQ('SELECT count(*)::int AS n FROM audit_log WHERE request_id=$1', [req.auditFail])).rows[0].n,
    0,
  );
  assert.equal(
    (await opsQ('SELECT selection_id FROM developer_read_selection WHERE session_id=$1', [sessionId])).rows[0]
      .selection_id,
    freshSelection,
  );

  // ---- 低权角色边界：writer 只能走 dispatch；app 连 dispatch 都不能执行 --------
  // 放在最后，避免入口授权缺口掩盖前面的并发 / 审计证据。
  const privileges = (
    await opsQ(
      `SELECT role,
              has_function_privilege(role,'developer_read_dispatch(uuid,uuid,text,uuid,uuid,uuid,uuid,uuid,int,text,text)','EXECUTE') AS dispatch,
              has_function_privilege(role,'developer_read_context(uuid,uuid,text,uuid,uuid,uuid)','EXECUTE') AS context_read,
              has_function_privilege(role,'developer_business_read(uuid,uuid,text,uuid,uuid,uuid,uuid,uuid,int)','EXECUTE') AS business,
              has_table_privilege(role,'developer_read_primary','SELECT,INSERT,UPDATE,DELETE') AS primary_tbl,
              has_table_privilege(role,'developer_read_grant','SELECT,INSERT,UPDATE,DELETE') AS grant_tbl,
              has_table_privilege(role,'developer_read_selection','SELECT,INSERT,UPDATE,DELETE') AS selection_tbl
         FROM (VALUES ('qingdan_app'::name),('qingdan_tenant_writer'::name)) AS roles(role)
        ORDER BY role`,
    )
  ).rows;
  assert.deepEqual(privileges, [
    {
      role: 'qingdan_app',
      dispatch: false,
      context_read: false,
      business: false,
      primary_tbl: false,
      grant_tbl: false,
      selection_tbl: false,
    },
    {
      role: 'qingdan_tenant_writer',
      dispatch: true,
      context_read: false,
      business: false,
      primary_tbl: false,
      grant_tbl: false,
      selection_tbl: false,
    },
  ]);

  await assert.rejects(app.query('SELECT * FROM developer_read_grant LIMIT 1'), (error) => error.code === '42501');
  await assert.rejects(
    app.query('SELECT developer_read_dispatch($1::uuid,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL)', [
      accountId,
    ]),
    (error) => error.code === '42501',
  );
  await assert.rejects(writer.query('SELECT * FROM developer_read_selection LIMIT 1'), (error) => error.code === '42501');
  // 绕开 dispatch 直调内部函数 = 绕过审计，必须没有执行权。
  await assert.rejects(
    writer.query(
      `SELECT developer_business_read($1::uuid,$2::uuid,'sales-list',$3::uuid,$4::uuid,$5::uuid,NULL,NULL,10)`,
      [accountId, sessionId, tenantA, companyA1, freshSelection],
    ),
    (error) => error.code === '42501',
  );

  console.log(
    'PG18 business read passed: dedicated qingdan_developer_read_ci, six whitelisted reads, cross-company rejection, pg_locks-proven revoke wait, FORBIDDEN after revoke/regrant, audit failure rolls back, app/writer boundary',
  );
} finally {
  await writerTxn.query('ROLLBACK').catch(() => undefined);
  // 两个账号都清：竞争插入在异常路径下可能落地，残留会让下次运行的单例前提失败。
  await opsQ('ROLLBACK').catch(() => undefined);
  await opsQ('DELETE FROM developer_read_primary WHERE account_id=ANY($1::uuid[])', [
    [accountId, secondAccountId],
  ]).catch(() => undefined);
  if (auditTriggerInstalled) {
    await opsQ('DROP TRIGGER IF EXISTS developer_read_ci_audit_fail ON audit_log').catch(() => undefined);
  }
  await opsQ('DROP FUNCTION IF EXISTS developer_read_ci_audit_fail()').catch(() => undefined);
  await Promise.allSettled(clients.map((client) => client.end()));
}
