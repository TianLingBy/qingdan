import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, it } from 'vitest';
import type { FastifyRequest } from 'fastify';
import { testConfig } from '../../platform/config.js';
import type { SendLoginCodeInput, SmsSender } from '../../platform/sms/tencent.js';
import { createTestDatabase, type TestDatabase } from '../../testing/pglite.js';
import { hashSessionToken, createSession, resolveSession } from './session-store.js';
import {
  CUSTOMER_ACCOUNT_LOCK_SQL,
  isIssuableAccount,
  loadIssuableAccount,
} from './issuance-guard.js';
import { hashLoginCode, sendLoginCode } from '../../modules/platform/usecases/send-code.js';
import { issueLoginSession } from '../../modules/platform/usecases/login.js';

/**
 * #600 B1：签发入口（员工会话 / 登录码）与停用共用同一把租户级锁，
 * 并在同一事务、正确 RLS 上下文内复检「员工在职 + 租户启用」。
 *
 * 并发本身由 tests/developer-tenant-issuance-race-pg.mjs 用两个真实 PG 连接证明；
 * 本文件用单连接固定语义：停用后签发必须失败、恢复后旧凭证不复活。
 */

let test: TestDatabase;
const TA = randomUUID();
const TB = randomUUID();
const OWNER = randomUUID();
const MEMBER = randomUUID();
const DISABLED_MEMBER = randomUUID();
const PHONE_ACTIVE = '18900009001';
const PHONE_DISABLED = '18900009002';
const sms: SendLoginCodeInput[] = [];
const fakeSms: SmsSender = {
  async sendLoginCode(input) {
    sms.push(input);
  },
};

const requestOf = (phone: string) =>
  ({
    headers: {},
    ip: '127.0.0.1',
    body: { phone },
    log: { info() {} },
    auditSource: 'api',
  }) as unknown as FastifyRequest;

beforeAll(async () => {
  test = await createTestDatabase();
  const db = test.database;
  await db.query(`INSERT INTO tenant(id,name,status) VALUES ($1,'签发甲','启用'),($2,'签发乙','启用')`, [TA, TB]);
  await db.query(
    `INSERT INTO employee(id,tenant_id,employee_no,name,phone,status,is_owner)
     VALUES ($1,$2,'900001','甲老板',$3,'在职',true),
            ($4,$2,'900002','甲员工',$5,'在职',false),
            ($6,$2,'900003','甲停用',$7,'停用',false)`,
    [OWNER, TA, PHONE_ACTIVE, MEMBER, '18900009003', DISABLED_MEMBER, PHONE_DISABLED],
  );
});

afterAll(async () => {
  await test?.database.close();
});

it('锁键与整户停用路径一致，持锁后可读到员工/租户状态', async () => {
  expect(CUSTOMER_ACCOUNT_LOCK_SQL).toContain("'developer.customer:'");
  expect(CUSTOMER_ACCOUNT_LOCK_SQL).toContain('pg_advisory_xact_lock');
  const db = test.database;
  await db.transaction(async (tx) => {
    await tx.query(`SELECT set_config('app.tenant_id', $1, true)`, [TA]);
    await tx.query(CUSTOMER_ACCOUNT_LOCK_SQL, [TA]);
    expect(await loadIssuableAccount(tx, TA, MEMBER)).toEqual({
      employeeStatus: '在职',
      tenantStatus: '启用',
    });
    expect(isIssuableAccount(await loadIssuableAccount(tx, TA, DISABLED_MEMBER))).toBe(false);
  });
});

it('在职员工可签会话；停用员工/停用租户一律 UNAUTHENTICATED 且不落 session', async () => {
  const db = test.database;
  const before = (await db.query<{ n: number }>('SELECT count(*)::int AS n FROM session')).rows[0]!.n;
  const created = await createSession(db, { tenantId: TA, employeeId: MEMBER, ttlDays: 1 });
  expect(created.token).toHaveLength(64);
  expect((await resolveSession(db, created.token))?.employeeId).toBe(MEMBER);

  await expect(createSession(db, { tenantId: TA, employeeId: DISABLED_MEMBER, ttlDays: 1 })).rejects.toMatchObject({
    code: 'UNAUTHENTICATED',
  });

  await db.query(`UPDATE tenant SET status='停用' WHERE id=$1`, [TA]);
  try {
    await expect(createSession(db, { tenantId: TA, employeeId: MEMBER, ttlDays: 1 })).rejects.toMatchObject({
      code: 'UNAUTHENTICATED',
    });
  } finally {
    await db.query(`UPDATE tenant SET status='启用' WHERE id=$1`, [TA]);
  }

  expect((await db.query<{ n: number }>('SELECT count(*)::int AS n FROM session')).rows[0]!.n).toBe(before + 1);
});

it('停用先提交：之后签发被拒；恢复后旧会话仍是已撤销，签发新会话才可用', async () => {
  const db = test.database;
  const created = await createSession(db, { tenantId: TA, employeeId: MEMBER, ttlDays: 1 });

  // 模拟整户/个人停用事务：同锁 + 状态变更 + 撤销现有会话（专用函数未交付，按同锁事务模拟）。
  await db.transaction(async (tx) => {
    await tx.query(`SELECT set_config('app.tenant_id', $1, true)`, [TA]);
    await tx.query(CUSTOMER_ACCOUNT_LOCK_SQL, [TA]);
    await tx.query(`UPDATE employee SET status='停用', disabled_at=now() WHERE tenant_id=$1 AND id=$2`, [TA, MEMBER]);
    await tx.query(`UPDATE session SET revoked_at=now() WHERE tenant_id=$1 AND employee_id=$2 AND revoked_at IS NULL`, [
      TA,
      MEMBER,
    ]);
  });
  expect(await resolveSession(db, created.token)).toBeNull();
  await expect(createSession(db, { tenantId: TA, employeeId: MEMBER, ttlDays: 1 })).rejects.toMatchObject({
    code: 'UNAUTHENTICATED',
  });

  // 恢复个人状态（租户仍启用）：旧会话不能复活。
  await db.query(`UPDATE employee SET status='在职', disabled_at=NULL WHERE tenant_id=$1 AND id=$2`, [TA, MEMBER]);
  expect(await resolveSession(db, created.token)).toBeNull();
  const fresh = await createSession(db, { tenantId: TA, employeeId: MEMBER, ttlDays: 1 });
  expect((await resolveSession(db, fresh.token))?.id).toBe(fresh.sessionId);
});

it('登录码签发：停用员工不落码但仍回 sent；在职员工正常落码', async () => {
  const db = test.database;
  const before = (await db.query<{ n: number }>('SELECT count(*)::int AS n FROM login_code')).rows[0]!.n;
  const config = testConfig();
  // 在职员工
  const okResult = await sendLoginCode({
    database: db,
    config,
    smsSender: fakeSms,
    request: requestOf(PHONE_ACTIVE),
  });
  expect(okResult).toEqual({ sent: true });
  expect((await db.query<{ n: number }>('SELECT count(*)::int AS n FROM login_code')).rows[0]!.n).toBe(before + 1);

  // 已停用员工：仍按防枚举回 sent，但不落可用码。
  const denied = await sendLoginCode({
    database: db,
    config,
    smsSender: fakeSms,
    request: requestOf(PHONE_DISABLED),
  });
  expect(denied).toEqual({ sent: true });
  expect((await db.query<{ n: number }>('SELECT count(*)::int AS n FROM login_code')).rows[0]!.n).toBe(before + 1);
});


it('登录签发核心：消费码、复检状态、插 session 在同一事务；停用账号消费但不签发', async () => {
  const db = test.database;
  const config = testConfig({ nodeEnv: 'production' });
  const pepper = config.loginCodePepper;

  async function insertCode(phone: string, code: string, purpose = 'login') {
    await db.query(
      `INSERT INTO login_code(id, phone, purpose, code_hash, expires_at)
       VALUES ($1,$2,$3,$4,now()+interval '5 minutes')`,
      [randomUUID(), phone, purpose, hashLoginCode(phone, code, pepper)],
    );
  }

  // 在职：一次成功，码被消费。
  await insertCode(PHONE_ACTIVE, '123456');
  const issued = await issueLoginSession(db, config, {
    tenantId: TA,
    employeeId: MEMBER,
    phone: PHONE_ACTIVE,
    code: '123456',
  });
  expect(issued.session).not.toBeNull();
  expect((await resolveSession(db, issued.session!.token))?.id).toBe(issued.session!.sessionId);
  const consumed = (
    await db.query<{ consumed_at: Date | null }>(
      "SELECT consumed_at FROM login_code WHERE phone=$1 AND purpose='login' ORDER BY created_at DESC LIMIT 1",
      [PHONE_ACTIVE],
    )
  ).rows[0];
  expect(consumed!.consumed_at).not.toBeNull();

  // 同一码不能再用。
  expect(
    await issueLoginSession(db, config, { tenantId: TA, employeeId: MEMBER, phone: PHONE_ACTIVE, code: '123456' }),
  ).toMatchObject({ session: null, reason: 'invalid_code' });

  // 停用账号：码被消费，但绝不签发 session。
  await insertCode(PHONE_DISABLED, '654321');
  const before = (await db.query<{ n: number }>('SELECT count(*)::int AS n FROM session WHERE employee_id=$1', [DISABLED_MEMBER])).rows[0]!.n;
  expect(
    await issueLoginSession(db, config, {
      tenantId: TA,
      employeeId: DISABLED_MEMBER,
      phone: PHONE_DISABLED,
      code: '654321',
    }),
  ).toMatchObject({ session: null, reason: 'not_issuable' });
  expect((await db.query<{ n: number }>('SELECT count(*)::int AS n FROM session WHERE employee_id=$1', [DISABLED_MEMBER])).rows[0]!.n).toBe(before);

  // 换绑手机号用途的码不会被登录消费。
  await insertCode('18900009009', '111111', 'phone_change');
  expect(
    await issueLoginSession(db, config, {
      tenantId: TA,
      employeeId: MEMBER,
      phone: '18900009009',
      code: '111111',
    }),
  ).toMatchObject({ session: null, reason: 'invalid_code' });
  const stillValid = (
    await db.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM login_code WHERE phone=$1 AND purpose='phone_change' AND consumed_at IS NULL",
      ['18900009009'],
    )
  ).rows[0]!.n;
  expect(stillValid).toBe(1);
});