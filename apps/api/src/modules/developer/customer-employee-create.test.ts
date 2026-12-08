import type { FastifyRequest } from 'fastify';
import { randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { createSession, hashSessionToken } from '../../platform/auth/session-store.js';
import { takeEmployeeNo } from '../../platform/numbering/service.js';
import { createTestDatabase, type TestDatabase } from '../../testing/pglite.js';
import { createCustomerEmployee } from './customer-employee-create.js';

/**
 * #600 B3b：开发者后台在指定轻单客户（tenant）下新建普通员工。
 *
 * 全部使用隔离合成数据（PGlite 内存库）：
 * - 普通用例走默认连接，验证用例语义（授权、D48 工号、绑定、审计、回滚）；
 * - 最后一段 `SET ROLE qingdan_app` 验证真实应用角色的表权限与 `app.tenant_id` RLS。
 */

const TENANT_A = randomUUID();
const TENANT_B = randomUUID();
const COMPANY_A1 = randomUUID();
const COMPANY_A2 = randomUUID();
const COMPANY_B = randomUUID();
const POSITION_A1 = randomUUID();
const POSITION_A2 = randomUUID();
const POSITION_B = randomUUID();
const EMPLOYEE_B = randomUUID();
const TENANT_A_NAME = '合成客户甲';
const EXISTING_PHONE = '18900003001';

let test: TestDatabase;
let creatorId: string;
let creatorCookie: string;
let readerCookie: string;
let rosterCookie: string;
let employeeCookie: string;

const request = (cookie: string) => ({ headers: { cookie } }) as unknown as FastifyRequest;

async function adminCookie(id: string): Promise<string> {
  const token = randomBytes(32).toString('hex');
  await test.database.query(
    `INSERT INTO admin_session(id,account_id,token_hash,expires_at)
     VALUES ($1,$2,$3,now()+interval '1 day')`,
    [randomUUID(), id, hashSessionToken(token)],
  );
  return 'qingdan_admin_session=' + token;
}

async function employeeCountInA(): Promise<number> {
  return (
    await test.database.query<{ n: number }>('SELECT count(*)::int AS n FROM employee WHERE tenant_id=$1', [
      TENANT_A,
    ])
  ).rows[0]!.n;
}

async function employeeSequenceInA(): Promise<number | null> {
  const { rows } = await test.database.query<{ last_value: number }>(
    "SELECT last_value FROM number_sequence WHERE tenant_id=$1 AND scope_key='employee'",
    [TENANT_A],
  );
  return rows[0]?.last_value ?? null;
}

beforeAll(async () => {
  test = await createTestDatabase();
  const db = test.database;
  creatorId = randomUUID();
  const readerId = randomUUID();
  const rosterId = randomUUID();
  await db.query(
    `INSERT INTO admin_account(id,name,phone,can_create,can_update,can_read_customer_accounts,can_create_customer_accounts)
     VALUES ($1,'可建员工','18900003101',false,false,false,true),
            ($2,'只读客户','18900003102',false,false,true,false),
            ($3,'旧名册维护','18900003103',true,true,false,false)`,
    [creatorId, readerId, rosterId],
  );
  creatorCookie = await adminCookie(creatorId);
  readerCookie = await adminCookie(readerId);
  rosterCookie = await adminCookie(rosterId);

  await db.query(`INSERT INTO tenant(id,name,status,version) VALUES ($1,$2,'启用',1)`, [TENANT_A, TENANT_A_NAME]);
  await db.query(`INSERT INTO tenant(id,name,status,version) VALUES ($1,'合成客户乙','启用',1)`, [TENANT_B]);

  await db.query(`INSERT INTO company(id,tenant_id,name,code) VALUES ($1,$2,'甲公司一','0001')`, [COMPANY_A1, TENANT_A]);
  await db.query(`INSERT INTO company(id,tenant_id,name,code) VALUES ($1,$2,'甲公司二','0002')`, [COMPANY_A2, TENANT_A]);
  await db.query(`INSERT INTO company(id,tenant_id,name,code) VALUES ($1,$2,'乙公司','0001')`, [COMPANY_B, TENANT_B]);

  await db.query(`INSERT INTO position(id,tenant_id,name) VALUES ($1,$2,'甲岗位一')`, [POSITION_A1, TENANT_A]);
  await db.query(`INSERT INTO position(id,tenant_id,name) VALUES ($1,$2,'甲岗位二')`, [POSITION_A2, TENANT_A]);
  await db.query(`INSERT INTO position(id,tenant_id,name) VALUES ($1,$2,'乙岗位')`, [POSITION_B, TENANT_B]);

  // 已有员工只在乙户：用来证明手机号是全平台唯一，而不是同户唯一。
  await db.query(
    `INSERT INTO employee(id,tenant_id,employee_no,name,phone,status,is_owner,version)
     VALUES ($1,$2,'000001','乙户已有员工',$3,'在职',false,1)`,
    [EMPLOYEE_B, TENANT_B, EXISTING_PHONE],
  );
  const employeeSession = await createSession(db, {
    tenantId: TENANT_B,
    employeeId: EMPLOYEE_B,
    ttlDays: 1,
  });
  employeeCookie = 'qingdan_session=' + employeeSession.token;
});

afterAll(async () => {
  await test?.database.close();
});

it('持独立 create 授予：新建成普通员工，D48 工号、全组合绑定、掩码响应、开发者审计同事务', async () => {
  const db = test.database;
  const created = await createCustomerEmployee(db, request(creatorCookie), TENANT_A, {
    name: '新员工',
    phone: '18900003011',
    companyIds: [COMPANY_A1, COMPANY_A2],
    positionIds: [POSITION_A1, POSITION_A2],
  });

  expect(created).toMatchObject({
    tenantId: TENANT_A,
    name: '新员工',
    phoneMasked: '189****3011',
    status: '在职',
    isOwner: false,
    version: 1,
  });
  expect(JSON.stringify(created)).not.toContain('18900003011');

  const row = (
    await db.query<{ tenant_id: string | null; employee_no: string; status: string; is_owner: boolean }>(
      'SELECT tenant_id,employee_no,status,is_owner FROM employee WHERE id=$1',
      [created.id],
    )
  ).rows[0];
  expect(row).toEqual({
    tenant_id: TENANT_A,
    employee_no: '000001',
    status: '在职',
    is_owner: false,
  });

  // D48：工号以 number_sequence 为真源，事务内占号；下一个必须是 000002。
  expect(await employeeSequenceInA()).toBe(1);
  expect(await db.transaction((tx) => takeEmployeeNo(tx, TENANT_A))).toBe('000002');

  // 公司 × 岗位全组合。
  const bindings = (
    await db.query<{ n: number }>(
      'SELECT count(*)::int AS n FROM employee_company_position WHERE tenant_id=$1 AND employee_id=$2',
      [TENANT_A, created.id],
    )
  ).rows[0]!.n;
  expect(bindings).toBe(4);

  // 审计记录真实开发者（platform:账号）、目标租户与对象，不写明文手机号。
  const audit = (
    await db.query<{
      actor_type: string;
      actor_id: string;
      object_type: string;
      object_id: string;
      tenant_id: string | null;
      changes: string;
    }>(
      `SELECT actor_type,actor_id,object_type,object_id,tenant_id,changes::text AS changes
         FROM audit_log WHERE action=$1 AND object_id=$2`,
      ['developer_customer_accounts.employee.create', created.id],
    )
  ).rows[0];
  expect(audit).toMatchObject({
    actor_type: 'platform',
    actor_id: 'platform:' + creatorId,
    object_type: 'employee',
    object_id: created.id,
    // 开发者操作沿用 #597 的平台级审计：不写员工租户日志，tenant_id 为 NULL。
    tenant_id: null,
  });
  expect(audit!.changes).not.toContain('18900003011');
});

it('只读授予、旧名册 create 授予、员工会话都不能建员工，且不落地任何行', async () => {
  const db = test.database;
  const before = await employeeCountInA();
  const sequenceBefore = await employeeSequenceInA();
  for (const cookie of [readerCookie, rosterCookie]) {
    await expect(
      createCustomerEmployee(db, request(cookie), TENANT_A, {
        name: '越权员工',
        phone: '18900003012',
        companyIds: [COMPANY_A1],
        positionIds: [POSITION_A1],
      }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
  }
  await expect(
    createCustomerEmployee(db, request(employeeCookie), TENANT_A, {
      name: '员工自己建',
      phone: '18900003013',
      companyIds: [COMPANY_A1],
      positionIds: [POSITION_A1],
    }),
  ).rejects.toMatchObject({ code: 'UNAUTHENTICATED' });
  expect(await employeeCountInA()).toBe(before);
  expect(await employeeSequenceInA()).toBe(sequenceBefore);
});

it('手机号全平台重号：409 且整笔回滚，不留下员工、绑定或工号序列', async () => {
  const db = test.database;
  const before = await employeeCountInA();
  const sequenceBefore = await employeeSequenceInA();
  const bindingsBefore = (
    await db.query<{ n: number }>('SELECT count(*)::int AS n FROM employee_company_position WHERE tenant_id=$1', [
      TENANT_A,
    ])
  ).rows[0]!.n;
  await expect(
    createCustomerEmployee(db, request(creatorCookie), TENANT_A, {
      name: '重号员工',
      phone: EXISTING_PHONE,
      companyIds: [COMPANY_A1],
      positionIds: [POSITION_A1],
    }),
  ).rejects.toMatchObject({ code: 'STATE_CONFLICT', message: '手机号已被占用' });
  expect(await employeeCountInA()).toBe(before);
  expect(await employeeSequenceInA()).toBe(sequenceBefore);
  expect(
    (
      await db.query<{ n: number }>(
        'SELECT count(*)::int AS n FROM employee_company_position WHERE tenant_id=$1',
        [TENANT_A],
      )
    ).rows[0]!.n,
  ).toBe(bindingsBefore);
});

it('跨户关联：引用乙户公司/岗位按 404 拒绝，不留残余', async () => {
  const db = test.database;
  const before = await employeeCountInA();
  const sequenceBefore = await employeeSequenceInA();
  await expect(
    createCustomerEmployee(db, request(creatorCookie), TENANT_A, {
      name: '跨户公司',
      phone: '18900003014',
      companyIds: [COMPANY_B],
      positionIds: [POSITION_A1],
    }),
  ).rejects.toMatchObject({ code: 'NOT_FOUND' });
  await expect(
    createCustomerEmployee(db, request(creatorCookie), TENANT_A, {
      name: '跨户岗位',
      phone: '18900003015',
      companyIds: [COMPANY_A1],
      positionIds: [POSITION_B],
    }),
  ).rejects.toMatchObject({ code: 'NOT_FOUND' });
  expect(await employeeCountInA()).toBe(before);
  expect(await employeeSequenceInA()).toBe(sequenceBefore);
});

it('入参越权字段（isOwner / employeeNo / tenantId）被 .strict() 拒绝，不写任何行', async () => {
  const db = test.database;
  const before = await employeeCountInA();
  const base = {
    name: '越权字段',
    phone: '18900003016',
    companyIds: [COMPANY_A1],
    positionIds: [POSITION_A1],
  };
  for (const extra of [{ isOwner: true }, { employeeNo: '000099' }, { tenantId: TENANT_B }]) {
    await expect(
      createCustomerEmployee(db, request(creatorCookie), TENANT_A, { ...base, ...extra } as never),
    ).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
  }
  await expect(
    createCustomerEmployee(db, request(creatorCookie), randomUUID(), base),
  ).rejects.toMatchObject({ code: 'NOT_FOUND' });
  expect(await employeeCountInA()).toBe(before);
});

it('真实 qingdan_app 角色：员工表可写、授权列不可自提，显式 app.tenant_id 外 fail-closed', async () => {
  const db = test.database;
  await db.query('SET ROLE qingdan_app');
  try {
    const privileges = (
      await db.query<{ employee_insert: boolean; customer_create_grant: boolean }>(
        `SELECT has_table_privilege(current_user,'employee','INSERT') AS employee_insert,
                has_column_privilege(current_user,'admin_account','can_create_customer_accounts','UPDATE') AS customer_create_grant`,
      )
    ).rows[0]!;
    expect(privileges.employee_insert).toBe(true);
    // 授权列不在应用角色的 UPDATE 清单里：普通后台/进程不能给自己发 create。
    expect(privileges.customer_create_grant).toBe(false);

    // 未设置 app.tenant_id：RLS fail-closed，写被拒。
    await expect(
      db.query(
        `INSERT INTO employee(id,tenant_id,employee_no,name,phone) VALUES ($1,$2,'000009','无上下文',$3)`,
        [randomUUID(), TENANT_A, '18900003901'],
      ),
    ).rejects.toMatchObject({ code: '42501' });

    // 上下文设为甲户时写乙户：RLS WITH CHECK 拒绝，显式 tenant_id 之外还有库级兜底。
    await db.query(`SELECT set_config('app.tenant_id', $1, false)`, [TENANT_A]);
    await expect(
      db.query(
        `INSERT INTO employee(id,tenant_id,employee_no,name,phone) VALUES ($1,$2,'000010','跨户写',$3)`,
        [randomUUID(), TENANT_B, '18900003902'],
      ),
    ).rejects.toMatchObject({ code: '42501' });

    // 读也隔离：甲户上下文看不到乙户员工。
    expect(
      (
        await db.query<{ n: number }>('SELECT count(*)::int AS n FROM employee WHERE tenant_id=$1', [TENANT_B])
      ).rows[0]!.n,
    ).toBe(0);
  } finally {
    await db.query(`SELECT set_config('app.tenant_id', '', false)`);
    await db.query('RESET ROLE');
  }
  // 失败写入没有落地。
  expect(await employeeCountInA()).toBe(1);
});

it('真实 qingdan_app 角色下完整调用用例：新建成功且审计落库', async () => {
  const db = test.database;
  await db.query('SET ROLE qingdan_app');
  try {
    const created = await createCustomerEmployee(db, request(creatorCookie), TENANT_A, {
      name: '应用角色新员工',
      phone: '18900003911',
      companyIds: [COMPANY_A1],
      positionIds: [POSITION_A1],
    });
    expect(created).toMatchObject({ tenantId: TENANT_A, isOwner: false, status: '在职' });
  } finally {
    await db.query('RESET ROLE');
  }
  const latest = await db.query<{ action: string }>(
    "SELECT action FROM audit_log WHERE action='developer_customer_accounts.employee.create' ORDER BY occurred_at DESC LIMIT 1",
  );
  expect(latest.rows[0]?.action).toBe('developer_customer_accounts.employee.create');
});
