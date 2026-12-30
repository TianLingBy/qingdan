import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { createTestDatabase, type TestDatabase } from '../../testing/pglite.js';
import { createAdminAccount, listAdminAccounts, setAdminAccountStatus } from './accounts.js';
import { bootstrapAdmin, changeAdminGrant } from './accounts-ops.js';

let test: TestDatabase;
const phone = '13900000401';
const actor = { accountId: '', sessionId: randomUUID(), requestId: 'admin-test' };
async function accountSession(accountId: string) {
  const sessionId = randomUUID();
  await test.database.query(
    "INSERT INTO admin_session(id,account_id,token_hash,expires_at) VALUES ($1,$2,$3,now()+interval '1 day')",
    [sessionId, accountId, sessionId],
  );
  return { sessionId, accountId, requestId: 'user-test' };
}
beforeAll(async () => {
  test = await createTestDatabase();
  actor.accountId = await bootstrapAdmin(test.database, '维护者', phone);
  await test.database.query(
    "INSERT INTO admin_session(id,account_id,token_hash,expires_at) VALUES ($1,$2,'root',now()+interval '1 day')",
    [actor.sessionId, actor.accountId],
  );
});
afterAll(async () => {
  await test?.database.close();
});

it('首次开通不能重复；成功名册写原子记录平台审计；只读不能建号或启停', async () => {
  const db = test.database;
  await expect(bootstrapAdmin(db, '第二次', '13900000403')).rejects.toMatchObject({ code: 'STATE_CONFLICT' });
  const row = await createAdminAccount(db, actor, { name: '只读', phone: '13900000402' });
  expect(row.phoneMasked).toBe('139****0402');
  expect(row).not.toHaveProperty('phone');
  const reader = await accountSession(row.id);
  const page = await listAdminAccounts(db, reader, { limit: 1 });
  expect(page.nextCursor).toBeTruthy();
  const second = await listAdminAccounts(db, reader, { limit: 1, cursor: page.nextCursor! });
  expect(second.items).toHaveLength(1);
  expect(second.items[0]!.id).not.toBe(page.items[0]!.id);
  await expect(createAdminAccount(db, reader, { name: '越权', phone: '13900000404' })).rejects.toMatchObject({
    code: 'FORBIDDEN',
  });
  await expect(setAdminAccountStatus(db, reader, actor.accountId, 'disabled', 1)).rejects.toMatchObject({
    code: 'FORBIDDEN',
  });
  await expect(setAdminAccountStatus(db, actor, actor.accountId, 'disabled', 1)).rejects.toMatchObject({
    code: 'STATE_CONFLICT',
  });
  expect(
    (
      await db.query(
        "SELECT 1 FROM audit_log WHERE actor_type='platform' AND tenant_id IS NULL AND object_id=$1 AND result='success'",
        [row.id],
      )
    ).rows.length,
  ).toBeGreaterThan(0);
});

it('独立授予；强版本检查；停用及再启用均不能复活旧会话', async () => {
  const db = test.database;
  const readerAccount = await createAdminAccount(db, actor, { name: '待授权', phone: '13900000409' });
  const preGrantReader = await accountSession(readerAccount.id);
  await changeAdminGrant(db, readerAccount.id, 'create', true);
  // 权限变化撤销旧会话且不可复活；最终授权配置后再建立新会话。
  await expect(listAdminAccounts(db, preGrantReader, {})).rejects.toMatchObject({
    code: 'UNAUTHENTICATED',
  });
  const reader = await accountSession(readerAccount.id);
  const created = await createAdminAccount(db, reader, { name: '新人', phone: '13900000405' });
  await expect(setAdminAccountStatus(db, reader, created.id, 'disabled', 1)).rejects.toMatchObject({
    code: 'FORBIDDEN',
  });
  const current = (await listAdminAccounts(db, actor, {})).items.find((i) => i.id === reader.accountId)!;
  await db.query(
    "INSERT INTO admin_login_code (id,phone,code_hash,expires_at) VALUES ($1,'13900000409','test',now()+interval '5 minutes')",
    [randomUUID()],
  );
  const disabled = await setAdminAccountStatus(db, actor, reader.accountId, 'disabled', current.version);
  expect(
    (await db.query("SELECT 1 FROM admin_login_code WHERE phone='13900000409' AND consumed_at IS NULL")).rows,
  ).toHaveLength(0);
  await expect(
    setAdminAccountStatus(db, actor, reader.accountId, 'disabled', current.version),
  ).rejects.toMatchObject({ code: 'VERSION_CONFLICT' });
  await setAdminAccountStatus(db, actor, reader.accountId, 'active', disabled.version);
  await expect(listAdminAccounts(db, reader, {})).rejects.toMatchObject({ code: 'UNAUTHENTICATED' });
  await expect(listAdminAccounts(db, preGrantReader, {})).rejects.toMatchObject({
    code: 'UNAUTHENTICATED',
  });
  // 重新启用后旧会话仍不复活；新会话可获得当前实际权限。
  const freshReader = await accountSession(reader.accountId);
  await expect(listAdminAccounts(db, freshReader, { limit: 10 })).resolves.toMatchObject({
    items: expect.any(Array),
  });
  await expect(changeAdminGrant(db, actor.accountId, 'update', false)).rejects.toMatchObject({
    code: 'STATE_CONFLICT',
  });
});

it('应用 DB 角色不能访问号码占位表或授予自己维护权限，但可按默认权限建号', async () => {
  const db = test.database;
  await db.exec('SET ROLE qingdan_app');
  try {
    await expect(
      createAdminAccount(db, actor, { name: '应用创建', phone: '13900000408' }),
    ).resolves.toMatchObject({ status: 'active' });
    await expect(changeAdminGrant(db, actor.accountId, 'create', true)).rejects.toMatchObject({
      code: '42501',
    });
    await expect(db.query('SELECT * FROM developer_phone_claim')).rejects.toMatchObject({ code: '42501' });
    await expect(
      db.query("INSERT INTO admin_account(id,name,phone,can_update) VALUES ($1,'提权','13900000411',true)", [
        randomUUID(),
      ]),
    ).rejects.toMatchObject({ code: '42501' });
  } finally {
    await db.exec('RESET ROLE');
  }
});

// 原 #600 互斥断言保留：未授权同号仍双向拒绝；受控运维显式开通双身份后的放行/换号失效
// 见 dual-identity.test.ts，这里只改测试名避免误解为“任何情况下都永远互斥”。
it('未授权员工与管理员仍双向互斥，覆盖绑定手机号修改', async () => {
  const db = test.database,
    tenant = randomUUID(),
    employee = randomUUID();
  await db.query("INSERT INTO tenant(id,name) VALUES ($1,'示例')", [tenant]);
  const sql = "INSERT INTO employee(id,tenant_id,name,employee_no,phone) VALUES ($1,$2,'员工','000001',$3)";
  await expect(db.query(sql, [employee, tenant, phone])).rejects.toMatchObject({ code: '23505' });
  await db.query(sql, [employee, tenant, '13900000406']);
  await expect(createAdminAccount(db, actor, { name: '重号', phone: '13900000406' })).rejects.toMatchObject({
    code: 'STATE_CONFLICT',
  });
  await expect(db.query('UPDATE employee SET phone=$1 WHERE id=$2', [phone, employee])).rejects.toMatchObject(
    { code: '23505' },
  );
  await db.query("UPDATE employee SET phone='13900000407' WHERE id=$1", [employee]);
  await expect(
    createAdminAccount(db, actor, { name: '可再用', phone: '13900000406' }),
  ).resolves.toMatchObject({ status: 'active' });
});
