import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestDatabase, type TestDatabase } from '../../testing/pglite.js';
import { createAdminAccount } from './accounts.js';
import { grantDualIdentity, parseDualIdentityCommand } from './dual-identity-ops.js';

/**
 * 受控同号双身份（企业员工 + 平台开发者）数据库约束：
 *   - 默认仍双向互斥（未授权同号拒绝）；
 *   - 只有受控运维显式 grant 后才允许同号，且 grant 绑定到具体员工/管理员；
 *   - 换号、删除、号码复用不得继承授权；各域自身唯一性仍在；并发靠手机号 advisory lock。
 */

let test: TestDatabase;
let tenantId: string;
let phoneSeq = 0;
let employeeSeq = 0;

function nextPhone(): string {
  phoneSeq += 1;
  return '138' + String(10000000 + phoneSeq).padStart(8, '0');
}

async function insertEmployee(phone: string, id = randomUUID()): Promise<string> {
  employeeSeq += 1;
  await test.database.query(
    `INSERT INTO employee (id, tenant_id, employee_no, phone, name, status)
     VALUES ($1, $2, $3, $4, '合成员工', '在职')`,
    [id, tenantId, String(100000 + employeeSeq).padStart(6, '0'), phone],
  );
  return id;
}

async function insertAdmin(phone: string, id = randomUUID()): Promise<string> {
  await test.database.query(
    `INSERT INTO admin_account (id, name, phone, status) VALUES ($1, '合成管理员', $2, 'active')`,
    [id, phone],
  );
  return id;
}

beforeAll(async () => {
  test = await createTestDatabase();
  tenantId = randomUUID();
  await test.database.query(`INSERT INTO tenant (id, name, status) VALUES ($1, '合成企业', '启用')`, [
    tenantId,
  ]);
});

afterAll(async () => {
  await test?.database.close();
});

describe('受控双身份运维命令解析', () => {
  const employeeId = randomUUID();
  const adminAccountId = randomUUID();

  it('接受只给一侧或两侧账号 id 的固定命令，不接受其它字段', () => {
    expect(
      parseDualIdentityCommand(
        JSON.stringify({ op: 'grant-dual-identity', phone: '13800000001', employeeId }),
      ),
    ).toEqual({ op: 'grant-dual-identity', phone: '13800000001', employeeId });
    expect(
      parseDualIdentityCommand(
        JSON.stringify({ op: 'grant-dual-identity', phone: '13800000001', adminAccountId }),
      ),
    ).toEqual({ op: 'grant-dual-identity', phone: '13800000001', adminAccountId });
    expect(
      parseDualIdentityCommand(
        JSON.stringify({ op: 'grant-dual-identity', phone: '13800000001', employeeId, adminAccountId }),
      ),
    ).toMatchObject({ employeeId, adminAccountId });
  });

  it('拒绝两侧都为空、未知 op、非 11 位手机号、非 UUID、多余字段', () => {
    const base = { op: 'grant-dual-identity', phone: '13800000001', employeeId };
    for (const item of [
      { ...base, employeeId: undefined },
      { ...base, op: 'link' },
      { ...base, phone: '1380000000' },
      { ...base, employeeId: 'not-uuid' },
      { ...base, extra: 'x' },
    ]) {
      expect(() => parseDualIdentityCommand(JSON.stringify(item))).toThrow();
    }
  });
});

describe('未授权同号仍拒绝（保留原互斥保护）', () => {
  it('员工已有手机号时，同号管理员创建被拒绝，constraint 名仍可用于 409 映射', async () => {
    const phone = nextPhone();
    await insertEmployee(phone);
    await expect(
      test.database.query(`INSERT INTO admin_account (id, name, phone) VALUES ($1, '冲突', $2)`, [
        randomUUID(),
        phone,
      ]),
    ).rejects.toMatchObject({ code: '23505', constraint: 'developer_phone_claim_pkey' });
  });

  it('管理员已有手机号时，同号员工创建被拒绝', async () => {
    const phone = nextPhone();
    await insertAdmin(phone);
    await expect(
      insertEmployee(phone),
    ).rejects.toMatchObject({ code: '23505', constraint: 'developer_phone_claim_pkey' });
  });

  it('把已有员工手机号改成管理员手机号仍被拒绝', async () => {
    const adminPhone = nextPhone();
    const employeePhone = nextPhone();
    await insertAdmin(adminPhone);
    const employee = await insertEmployee(employeePhone);
    await expect(
      test.database.query('UPDATE employee SET phone = $1 WHERE id = $2', [adminPhone, employee]),
    ).rejects.toMatchObject({ code: '23505', constraint: 'developer_phone_claim_pkey' });
  });
});

describe('受控运维显式开通双身份与绑定', () => {
  it('先有员工 → 受控 grant → 同号管理员创建成功，grant 绑定到具体管理员；各域唯一性仍在', async () => {
    const phone = nextPhone();
    const employeeId = await insertEmployee(phone);
    await grantDualIdentity(test.database, { phone, employeeId });

    const adminId = await insertAdmin(phone);
    const grant = await test.database.query<{
      phone: string;
      employee_id: string | null;
      admin_account_id: string | null;
    }>('SELECT phone, employee_id, admin_account_id FROM developer_dual_identity_grant WHERE phone=$1', [
      phone,
    ]);
    expect(grant.rows[0]).toEqual({ phone, employee_id: employeeId, admin_account_id: adminId });

    const claims = await test.database.query<{ domain: string }>(
      `SELECT domain FROM developer_phone_claim WHERE phone=$1 ORDER BY domain`,
      [phone],
    );
    expect(claims.rows.map((r) => r.domain)).toEqual(['developer', 'employee']);

    // 同域唯一性不受影响。
    await expect(insertAdmin(phone)).rejects.toMatchObject({ code: '23505', constraint: 'admin_account_phone_key' });
    await expect(insertEmployee(phone)).rejects.toMatchObject({ code: '23505', constraint: 'employee_phone_key' });
  });

  it('先有管理员 → 受控 grant → 同号员工创建成功，grant 绑定到具体员工', async () => {
    const phone = nextPhone();
    const adminId = await insertAdmin(phone);
    await grantDualIdentity(test.database, { phone, adminAccountId: adminId });

    const employeeId = await insertEmployee(phone);
    const grant = await test.database.query<{
      employee_id: string | null;
      admin_account_id: string | null;
    }>('SELECT employee_id, admin_account_id FROM developer_dual_identity_grant WHERE phone=$1', [
      phone,
    ]);
    expect(grant.rows[0]).toEqual({ employee_id: employeeId, admin_account_id: adminId });
  });

  it('受控 grant 后走正常名册建号路径也可创建同号管理员并绑定；未授权仍由名册 409 拒绝', async () => {
    const phone = nextPhone();
    const employeeId = await insertEmployee(phone);
    await grantDualIdentity(test.database, { phone, employeeId });

    const maintainerPhone = nextPhone();
    const maintainerId = randomUUID();
    const sessionId = randomUUID();
    await test.database.query(
      `INSERT INTO admin_account (id, name, phone, can_create) VALUES ($1, '合成维护者', $2, true)`,
      [maintainerId, maintainerPhone],
    );
    await test.database.query(
      `INSERT INTO admin_session (id, account_id, token_hash, expires_at)
       VALUES ($1, $2, 'dual-ops-session', now() + interval '1 day')`,
      [sessionId, maintainerId],
    );
    const actor = { accountId: maintainerId, sessionId, requestId: 'dual-create-test' };
    const created = await createAdminAccount(test.database, actor, { name: '同号管理员', phone });
    expect(created.phoneMasked).toBe(phone.slice(0, 3) + '****' + phone.slice(-4));
    const grant = await test.database.query<{ admin_account_id: string }>(
      'SELECT admin_account_id FROM developer_dual_identity_grant WHERE phone=$1',
      [phone],
    );
    expect(grant.rows[0]?.admin_account_id).toBe(created.id);

    // 另一未授权同号，名册建号仍按既有 STATE_CONFLICT 拒绝。
    const otherPhone = nextPhone();
    await insertEmployee(otherPhone);
    await expect(createAdminAccount(test.database, actor, { name: '未授权同号', phone: otherPhone })).rejects.toMatchObject({
      code: 'STATE_CONFLICT',
    });
  });

  it('只授权给指定账号：已有 grant 只对绑定的员工/管理员生效，另一同号记录仍拒绝', async () => {
    const phone = nextPhone();
    const employeeId = await insertEmployee(phone);
    await grantDualIdentity(test.database, { phone, employeeId });
    const firstAdmin = await insertAdmin(phone);
    expect(firstAdmin).toBeTruthy();

    // 另一个管理员账号的 id 无法与已有手机号重复创建；同域唯一性先挡住。
    await expect(insertAdmin(phone)).rejects.toMatchObject({ code: '23505' });

    // 删除管理员后，授权随之失效（外键级联/触发器），再次创建同号管理员需重新授权。
    await test.database.query('DELETE FROM admin_account WHERE id=$1', [firstAdmin]);
    const claimsAfterDelete = await test.database.query(
      `SELECT 1 FROM developer_dual_identity_grant WHERE phone=$1`,
      [phone],
    );
    expect(claimsAfterDelete.rows).toHaveLength(0);
    await expect(insertAdmin(phone)).rejects.toMatchObject({ code: '23505' });
  });

  it('运维 grant 校验：id 不存在、手机号不匹配、账号停用、重复授权都拒绝', async () => {
    const phone = nextPhone();
    const employeeId = await insertEmployee(phone);
    const otherPhone = nextPhone();
    const otherAdmin = await insertAdmin(otherPhone);

    await expect(
      grantDualIdentity(test.database, { phone, employeeId: randomUUID() }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(
      grantDualIdentity(test.database, { phone, adminAccountId: otherAdmin }),
    ).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });

    await test.database.query(`UPDATE admin_account SET status='disabled' WHERE id=$1`, [otherAdmin]);
    await expect(
      grantDualIdentity(test.database, { phone: otherPhone, adminAccountId: otherAdmin }),
    ).rejects.toMatchObject({ code: 'STATE_CONFLICT' });

    await test.database.query(`UPDATE admin_account SET status='active' WHERE id=$1`, [otherAdmin]);
    await grantDualIdentity(test.database, { phone, employeeId });
    await expect(grantDualIdentity(test.database, { phone, employeeId })).rejects.toMatchObject({
      code: 'STATE_CONFLICT',
    });
  });
});

describe('换号与号码复用不得继承授权', () => {
  it('员工换号后旧 grant 删除；旧号仍被管理员占用，不能被新员工继承授权；管理员也换走后旧号可正常新建且无 grant', async () => {
    const oldPhone = nextPhone();
    const employee = await insertEmployee(oldPhone);
    await grantDualIdentity(test.database, { phone: oldPhone, employeeId: employee });
    const admin = await insertAdmin(oldPhone);

    const newEmployeePhone = nextPhone();
    await test.database.query('UPDATE employee SET phone=$1 WHERE id=$2', [newEmployeePhone, employee]);
    const grantAfter = await test.database.query(
      'SELECT 1 FROM developer_dual_identity_grant WHERE phone=$1',
      [oldPhone],
    );
    expect(grantAfter.rows).toHaveLength(0);
    const oldClaim = await test.database.query(
      `SELECT domain FROM developer_phone_claim WHERE phone=$1 ORDER BY domain`,
      [oldPhone],
    );
    expect(oldClaim.rows.map((r) => r.domain)).toEqual(['developer']);

    // 旧号还在管理员名下：新员工不能借旧 grant（已删）占用同号。
    await expect(insertEmployee(oldPhone)).rejects.toMatchObject({
      code: '23505',
      constraint: 'developer_phone_claim_pkey',
    });

    // 管理员也换号后，旧号空出；新员工可以正常创建，但不会自动继承任何双身份授权。
    const newAdminPhone = nextPhone();
    await test.database.query('UPDATE admin_account SET phone=$1 WHERE id=$2', [newAdminPhone, admin]);
    const reusedEmployee = await insertEmployee(oldPhone);
    expect(reusedEmployee).toBeTruthy();
    const inherited = await test.database.query(
      'SELECT 1 FROM developer_dual_identity_grant WHERE phone=$1 OR employee_id=$2',
      [oldPhone, reusedEmployee],
    );
    expect(inherited.rows).toHaveLength(0);
    const reusedClaims = await test.database.query(
      `SELECT domain FROM developer_phone_claim WHERE phone=$1 ORDER BY domain`,
      [oldPhone],
    );
    expect(reusedClaims.rows.map((r) => r.domain)).toEqual(['employee']);
  });

  it('管理员换号后旧 grant 删除；同号员工仍在时不能无授权把新员工/管理员改成该号', async () => {
    const phone = nextPhone();
    const admin = await insertAdmin(phone);
    await grantDualIdentity(test.database, { phone, adminAccountId: admin });
    const employee = await insertEmployee(phone);

    const newAdminPhone = nextPhone();
    await test.database.query('UPDATE admin_account SET phone=$1 WHERE id=$2', [newAdminPhone, admin]);
    expect(
      (await test.database.query('SELECT 1 FROM developer_dual_identity_grant WHERE phone=$1', [phone])).rows,
    ).toHaveLength(0);

    const anotherAdmin = await insertAdmin(nextPhone());
    await expect(
      test.database.query('UPDATE admin_account SET phone=$1 WHERE id=$2', [phone, anotherAdmin]),
    ).rejects.toMatchObject({ code: '23505', constraint: 'developer_phone_claim_pkey' });
    expect(employee).toBeTruthy();
  });
});

describe('数据库权限隔离', () => {
  it('应用角色不能读取双身份授权表或号码占位表', async () => {
    await test.database.exec('SET ROLE qingdan_app');
    try {
      await expect(test.database.query('SELECT * FROM developer_dual_identity_grant')).rejects.toMatchObject({
        code: '42501',
      });
      await expect(test.database.query('SELECT * FROM developer_phone_claim')).rejects.toMatchObject({
        code: '42501',
      });
    } finally {
      await test.database.exec('RESET ROLE');
    }
  });
});
