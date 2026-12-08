import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { hashSessionToken } from '../../platform/auth/session-store.js';
import { createTestDatabase, type TestDatabase } from '../../testing/pglite.js';

/**
 * #600 C1/C2：首位 owner 归属与历史解析。
 *
 * 口径：有可信审计且对应本户、仍是 owner 即可确认（存在其他 owner 不等于不明确）；
 * 禁止按名字/排序选人；首位不再是 owner、跨户、无证据都拒绝；持久化列分支同样复核身份。
 */

let test: TestDatabase;
const accountId = randomUUID();
const sessionId = randomUUID();
let phoneSeq = 0;
function nextPhone() {
  phoneSeq += 1;
  return '139' + String(80000000 + phoneSeq).padStart(8, '0');
}

async function insertAdmin() {
  await test.database.query(
    `INSERT INTO admin_account(id,name,phone,can_create_tenants) VALUES ($1,'开户运维',$2,true)`,
    [accountId, nextPhone()],
  );
  await test.database.query(
    "INSERT INTO admin_session(id,account_id,token_hash,expires_at) VALUES ($1,$2,$3,now()+interval '1 hour')",
    [sessionId, accountId, hashSessionToken('x'.repeat(64))],
  );
}

async function openCustomer(name: string) {
  await test.database.query('SET ROLE qingdan_tenant_writer');
  try {
    return (
      await test.database.query<{ result: { tenantId: string; owner: { id: string } } }>(
        `SELECT developer_create_customer_full($1::uuid,$2::uuid,$3,$4,$5,$6,$7,'api') AS result`,
        [accountId, sessionId, name, name + '老板', nextPhone(), name + '公司', 'req-' + randomUUID()],
      )
    ).rows[0]!.result;
  } finally {
    await test.database.query('RESET ROLE');
  }
}

async function makeTenant(ownerIds: string[], name = '历史客户') {
  const tenantId = randomUUID();
  await test.database.query(`INSERT INTO tenant(id,name,status) VALUES ($1,$2,'启用')`, [tenantId, name]);
  for (const [index, owner] of ownerIds.entries()) {
    await test.database.query(
      `INSERT INTO employee(id,tenant_id,employee_no,name,phone,status,is_owner)
       VALUES ($1,$2,$3,$4,$5,'在职',true)`,
      [owner, tenantId, String(900000 + index).padStart(6, '0'), '历史员工' + index, nextPhone()],
    );
  }
  return tenantId;
}

async function insertOpeningAudit(
  tenantId: string,
  ownerEmployeeId: string,
  options: { action?: string; tenantScoped?: boolean; actorType?: string; actorId?: string } = {},
) {
  const action = options.action ?? 'developer_tenants.customer.create';
  await test.database.query(
    `INSERT INTO audit_log(id,occurred_at,tenant_id,actor_type,actor_id,source,action,object_type,object_id,changes,result,request_id)
     VALUES (gen_random_uuid(),now(),$5,$6,$7,'cli',$1,'tenant',$2,$3::jsonb,'success','req-' || $4)`,
    [
      action,
      tenantId,
      JSON.stringify({ ownerEmployeeId }),
      randomUUID(),
      options.tenantScoped ? tenantId : null,
      options.actorType ?? 'platform',
      options.actorId ?? 'platform:test',
    ],
  );
}

async function resolveOwner(tenantId: string): Promise<string> {
  return (
    await test.database.query<{ id: string }>('SELECT developer_resolve_primary_owner($1::uuid) AS id', [tenantId])
  ).rows[0]!.id;
}

beforeAll(async () => {
  test = await createTestDatabase();
  await insertAdmin();
});

afterAll(async () => {
  await test?.database.close();
});

it('新开户：首位 owner 与开户同事务落库，且绑定的是新建员工而不是运维账号', async () => {
  const created = await openCustomer('新客户甲');
  const row = (
    await test.database.query<{ primary_owner_employee_id: string | null; name: string }>(
      'SELECT primary_owner_employee_id,name FROM tenant WHERE id=$1',
      [created.tenantId],
    )
  ).rows[0];
  expect(row!.primary_owner_employee_id).toBe(created.owner.id);
  expect(created.owner.id).not.toBe(accountId);
  const owner = (
    await test.database.query<{ tenant_id: string; is_owner: boolean }>(
      'SELECT tenant_id,is_owner FROM employee WHERE id=$1',
      [created.owner.id],
    )
  ).rows[0];
  expect(owner).toEqual({ tenant_id: created.tenantId, is_owner: true });
  expect(await resolveOwner(created.tenantId)).toBe(created.owner.id);

  const audit = (
    await test.database.query<{ owner: string }>(
      "SELECT changes->>'ownerEmployeeId' AS owner FROM audit_log WHERE action='developer_tenants.customer.create' AND object_id=$1",
      [created.tenantId],
    )
  ).rows[0];
  expect(audit).toEqual({ owner: created.owner.id });
});

it('历史多 owner：审计唯一且仍为本户 owner → 确认，不因存在其他 owner 判“不明确”', async () => {
  const firstOwner = randomUUID();
  const tenantId = await makeTenant([firstOwner, randomUUID()]);
  await insertOpeningAudit(tenantId, firstOwner);
  expect(await resolveOwner(tenantId)).toBe(firstOwner);
});

it('历史零 owner / 无可信证据 / 已换主：分别拒绝，不按名字或行序猜', async () => {
  const empty = await makeTenant([]);
  await expect(resolveOwner(empty)).rejects.toMatchObject({ code: 'P6002' });

  const staleOwner = randomUUID();
  const currentOwner = randomUUID();
  const changed = await makeTenant([staleOwner, currentOwner]);
  await test.database.query('UPDATE employee SET is_owner=(id=$1) WHERE tenant_id=$2', [currentOwner, changed]);
  await insertOpeningAudit(changed, staleOwner);
  await expect(resolveOwner(changed)).rejects.toMatchObject({ code: 'P6001' });

  // 多条审计指向不同人 → 不明确。
  const ambiguous = await makeTenant([randomUUID()]);
  const other = randomUUID();
  const ambiguousOwner = (
    await test.database.query<{ id: string }>('SELECT id FROM employee WHERE tenant_id=$1', [ambiguous])
  ).rows[0]!.id;
  await insertOpeningAudit(ambiguous, ambiguousOwner);
  await insertOpeningAudit(ambiguous, other);
  await expect(resolveOwner(ambiguous)).rejects.toMatchObject({ code: 'P6003' });
});

it('跨户审计证据拒绝；别户自身证据有效', async () => {
  const otherOwner = randomUUID();
  const tenantB = await makeTenant([otherOwner], '乙户');
  const tenantA = await makeTenant([]);
  await insertOpeningAudit(tenantA, otherOwner);
  await expect(resolveOwner(tenantA)).rejects.toMatchObject({ code: 'P6001' });
  await insertOpeningAudit(tenantB, otherOwner);
  expect(await resolveOwner(tenantB)).toBe(otherOwner);
});

it('审计证据必须是平台开户行：租户域/非 platform actor/错 action 都不算证据', async () => {
  const owner = randomUUID();
  const tenantId = await makeTenant([owner]);
  // 伪装成同 action 的普通租户审计、员工 actor、或别的 action，都不许当开户证据。
  await insertOpeningAudit(tenantId, owner, { tenantScoped: true });
  await expect(resolveOwner(tenantId)).rejects.toMatchObject({ code: 'P6002' });
  await insertOpeningAudit(tenantId, owner, { actorType: 'employee', actorId: owner });
  await expect(resolveOwner(tenantId)).rejects.toMatchObject({ code: 'P6002' });
  await insertOpeningAudit(tenantId, owner, { action: 'developer_tenants.customer.rename' });
  await expect(resolveOwner(tenantId)).rejects.toMatchObject({ code: 'P6002' });
  // 真正的平台开户行才有效。
  await insertOpeningAudit(tenantId, owner);
  expect(await resolveOwner(tenantId)).toBe(owner);
});

it('持久化列分支复核身份：首位不再是 owner 时拒绝，而不是盲信列值', async () => {
  const created = await openCustomer('绑定复核客户');
  await test.database.query('UPDATE employee SET is_owner=false WHERE id=$1', [created.owner.id]);
  await expect(resolveOwner(created.tenantId)).rejects.toMatchObject({ code: 'P6001' });
  await test.database.query('UPDATE employee SET is_owner=true WHERE id=$1', [created.owner.id]);
  expect(await resolveOwner(created.tenantId)).toBe(created.owner.id);
});

it('共享应用角色不能改归属/执行解析；跨户或非 owner 写入被触发器拒绝', async () => {
  const created = await openCustomer('保护客户');
  const other = randomUUID();
  await makeTenant([other]);

  await test.database.query('SET ROLE qingdan_app');
  try {
    await expect(
      test.database.query('UPDATE tenant SET primary_owner_employee_id=$1 WHERE id=$2', [other, created.tenantId]),
    ).rejects.toMatchObject({ code: '42501' });
    await expect(
      test.database.query('SELECT developer_resolve_primary_owner($1::uuid)', [created.tenantId]),
    ).rejects.toMatchObject({ code: '42501' });
  } finally {
    await test.database.query('RESET ROLE');
  }

  // 解析函数只供固定写函数内部使用，writer 角色也不应能独立调用。
  await test.database.query('SET ROLE qingdan_tenant_writer');
  try {
    await expect(
      test.database.query('SELECT developer_resolve_primary_owner($1::uuid)', [created.tenantId]),
    ).rejects.toMatchObject({ code: '42501' });
  } finally {
    await test.database.query('RESET ROLE');
  }

  await expect(
    test.database.query('UPDATE tenant SET primary_owner_employee_id=$1 WHERE id=$2', [other, created.tenantId]),
  ).rejects.toMatchObject({ code: '23514' });
  await test.database.query('UPDATE employee SET is_owner=false WHERE tenant_id=$1', [created.tenantId]);
  await expect(
    test.database.query('UPDATE tenant SET primary_owner_employee_id=$1 WHERE id=$2', [created.owner.id, created.tenantId]),
  ).rejects.toMatchObject({ code: '23514' });
});
