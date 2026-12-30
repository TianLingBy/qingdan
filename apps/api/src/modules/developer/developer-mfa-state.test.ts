import { randomBytes, randomUUID } from 'node:crypto';
import { copyFileSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MIGRATIONS_DIR, runMigrations } from '../../platform/db/migrate.js';
import { createTestDatabase, type TestDatabase } from '../../testing/pglite.js';
import { DeveloperMfaKeyRing, generateTotpSecret } from './mfa-factors.js';
import {
  ackEnrollment,
  advanceCredentialVersion,
  cancelChallenge,
  claimTotpStep,
  completeEnrollment,
  consumeRecoveryCode,
  controlledResetMfa,
  createChallenge,
  createChallengeToken,
  failChallenge,
  getMfaInitialization,
  getMfaState,
  getPendingEnrollment,
  hashMfaBrowserBinding,
  hashMfaDeviceMarker,
  issueInitialCredential,
  listSecurityEvents,
  logoutAllSessions,
  nextMfaBindingVersion,
  regenerateRecoveryCodes,
  setPendingEnrollment,
  touchSession,
  validateChallenge,
  verifySession,
} from './mfa-state.js';

const NEW_MIGRATION = '20261230000500_developer_mfa.sql';
const BROWSER_HASH = hashMfaBrowserBinding('synthetic-browser-binding');
const OTHER_BROWSER_HASH = hashMfaBrowserBinding('synthetic-other-browser');
const RING = new DeveloperMfaKeyRing({
  activeVersion: 1,
  keys: [{ version: 1, key: randomBytes(32) }],
});

let test: TestDatabase;
let phoneSeq = 0;

function nextPhone(): string {
  phoneSeq += 1;
  return '137' + String(71000000 + phoneSeq).padStart(8, '0');
}

async function asOwner<T>(fn: () => Promise<T>): Promise<T> {
  await test.database.exec('RESET ROLE');
  return fn();
}

async function asApp<T>(fn: () => Promise<T>): Promise<T> {
  await test.database.exec('SET ROLE qingdan_app');
  try {
    return await fn();
  } finally {
    await test.database.exec('RESET ROLE');
  }
}

async function insertAdmin(): Promise<string> {
  const id = randomUUID();
  await test.database.query(
    "INSERT INTO admin_account(id,name,phone,status) VALUES($1,'合成双重验证账号',$2,'active')",
    [id, nextPhone()],
  );
  return id;
}

async function insertAdminSession(accountId: string, hours = 8): Promise<string> {
  const id = randomUUID();
  await test.database.query(
    `INSERT INTO admin_session(id,account_id,token_hash,expires_at)
     VALUES($1,$2,$3,clock_timestamp()+($4 || ' hours')::interval)`,
    [id, accountId, randomBytes(32).toString('hex'), String(hours)],
  );
  return id;
}

async function seedInitializedAccount(): Promise<string> {
  const accountId = await insertAdmin();
  await asOwner(() =>
    test.database.transaction((tx) =>
      issueInitialCredential(tx, { accountId, ttlMinutes: 60 }),
    ),
  );
  return accountId;
}

async function createEnrollmentAndBind(
  accountId: string,
  version: number,
  options: { readonly consumeAck?: boolean } = {},
): Promise<{
  recoveryCodes: string[];
  ciphertext: string;
  secret: string;
  bindingVersion: number;
  ackChallenge: Awaited<ReturnType<typeof completeEnrollment>>['ackChallenge'];
}> {
  const challenge = await asApp(() =>
    test.database.transaction((tx) =>
      createChallenge(tx, {
        accountId,
        credentialVersion: version,
        purpose: 'enrollment',
        browserHash: BROWSER_HASH,
      }),
    ),
  );
  const secret = generateTotpSecret();
  const stateBefore = await asApp(() =>
    test.database.transaction((tx) => getMfaState(tx, accountId)),
  );
  const bindingVersion = nextMfaBindingVersion(stateBefore);
  const ciphertext = RING.encryptSecret(secret, { accountId, version: bindingVersion });
  await asApp(() =>
    test.database.transaction((tx) =>
      setPendingEnrollment(tx, {
        token: challenge.token,
        accountId,
        credentialVersion: version,
        browserHash: BROWSER_HASH,
        ciphertext,
        keyVersion: 1,
        bindingVersion,
      }),
    ),
  );
  const completed = await asApp(() =>
    test.database.transaction((tx) =>
      completeEnrollment(tx, {
        token: challenge.token,
        accountId,
        credentialVersion: version,
        browserHash: BROWSER_HASH,
        step: 100,
      }),
    ),
  );
  if (options.consumeAck !== false) {
    const acked = await asApp(() =>
      test.database.transaction((tx) =>
        ackEnrollment(tx, {
          token: completed.ackChallenge.token,
          accountId,
          credentialVersion: version,
          browserHash: BROWSER_HASH,
        }),
      ),
    );
    expect(acked !== null).toBe(true);
  }
  return {
    recoveryCodes: completed.recoveryCodes,
    ciphertext,
    secret,
    bindingVersion: completed.bindingVersion,
    ackChallenge: completed.ackChallenge,
  };
}

beforeAll(async () => {
  test = await createTestDatabase();
});

afterAll(async () => {
  await test.database.close();
});

describe('#659 公网运维 MFA 持久化与状态事务', () => {
  it('qingdan_app 最小授权：仅 SELECT 新表/执行必要事务函数，不能直接改表和受保护列', async () => {
    const checks = await asApp(async () => {
      const functions = await test.database.query<{ proname: string; can_exec: boolean }>(
        `SELECT p.proname, has_function_privilege(current_user, p.oid, 'EXECUTE') AS can_exec
           FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
          WHERE n.nspname='public' AND p.proname = ANY($1::text[]) ORDER BY p.proname`,
        [
          [
            'developer_mfa_advance_credential_version',
            'developer_mfa_create_challenge',
            'developer_mfa_validate_challenge',
            'developer_mfa_fail_challenge',
            'developer_mfa_cancel_challenge',
            'developer_mfa_set_pending_enrollment',
            'developer_mfa_complete_enrollment',
            'developer_mfa_consume_enrollment_ack',
            'developer_mfa_claim_totp_step',
            'developer_mfa_consume_recovery_code',
            'developer_mfa_replace_recovery_codes',
            'developer_mfa_verify_session',
            'developer_mfa_touch_session',
            'developer_mfa_logout_all',
            'developer_mfa_issue_initial_credential',
            'developer_mfa_controlled_reset',
            'developer_auth_source_gate',
            'developer_auth_source_fail',
            'developer_mfa_record_password_failure',
          ],
        ],
      );
      const tablePrivileges = await test.database.query<{
        table_name: string;
        can_select: boolean;
        can_insert: boolean;
        can_update: boolean;
        can_delete: boolean;
      }>(
        `SELECT t, has_table_privilege(current_user, t, 'SELECT') AS can_select,
                has_table_privilege(current_user, t, 'INSERT') AS can_insert,
                has_table_privilege(current_user, t, 'UPDATE') AS can_update,
                has_table_privilege(current_user, t, 'DELETE') AS can_delete
           FROM unnest($1::text[]) AS x(t) ORDER BY t`,
        [[
          'admin_mfa_state',
          'admin_mfa_initialization',
          'admin_mfa_enrollment',
          'admin_mfa_challenge',
          'admin_mfa_recovery_code',
          'admin_mfa_security_event',
          'admin_mfa_device',
          'admin_mfa_source_throttle',
        ]],
      );
      const columns = await test.database.query<{
        verified_update: boolean;
        activity_update: boolean;
        revoked_update: boolean;
        account_auth_update: boolean;
      }>(
        `SELECT has_column_privilege(current_user,'admin_session','mfa_verified_at','UPDATE') AS verified_update,
                has_column_privilege(current_user,'admin_session','last_activity_at','UPDATE') AS activity_update,
                has_column_privilege(current_user,'admin_session','revoked_at','UPDATE') AS revoked_update,
                has_column_privilege(current_user,'admin_account','can_update','UPDATE') AS account_auth_update`,
      );
      return { functions: functions.rows, tablePrivileges: tablePrivileges.rows, columns: columns.rows[0] };
    });
    const execMap = Object.fromEntries(checks.functions.map((row) => [row.proname, row.can_exec]));
    const appAllowed = [
      'developer_mfa_advance_credential_version',
      'developer_mfa_create_challenge',
      'developer_mfa_validate_challenge',
      'developer_mfa_fail_challenge',
      'developer_mfa_cancel_challenge',
      'developer_mfa_set_pending_enrollment',
      'developer_mfa_complete_enrollment',
      'developer_mfa_consume_enrollment_ack',
      'developer_mfa_claim_totp_step',
      'developer_mfa_consume_recovery_code',
      'developer_mfa_replace_recovery_codes',
      'developer_mfa_verify_session',
      'developer_mfa_touch_session',
      'developer_mfa_logout_all',
      'developer_auth_source_gate',
      'developer_auth_source_fail',
      'developer_mfa_record_password_failure',
    ];
    for (const name of appAllowed) expect(execMap[name], name).toBe(true);
    expect(execMap.developer_mfa_issue_initial_credential).toBe(false);
    expect(execMap.developer_mfa_controlled_reset).toBe(false);
    for (const row of checks.tablePrivileges) {
      expect(row.can_select, row.table_name).toBe(true);
      expect(row.can_insert, row.table_name).toBe(false);
      expect(row.can_update, row.table_name).toBe(false);
      expect(row.can_delete, row.table_name).toBe(false);
    }
    expect(checks.columns).toEqual({
      verified_update: false,
      activity_update: false,
      revoked_update: true,
      account_auth_update: false,
    });

    await asApp(async () => {
      await expect(test.database.exec("UPDATE admin_mfa_state SET failed_attempts=1 WHERE false")).rejects.toThrow(
        /permission denied/i,
      );
      await expect(
        test.database.exec("INSERT INTO admin_mfa_recovery_code(id,admin_account_id,batch_id,code_hash) VALUES(gen_random_uuid(),gen_random_uuid(),gen_random_uuid(),'x')"),
      ).rejects.toThrow(/permission denied/i);
      await expect(
        test.database.exec(
          "INSERT INTO admin_mfa_source_throttle(source_hash,window_started_at,expires_at,failure_count,last_failed_at) VALUES(repeat('0',64),now(),now()+interval '10 minutes',1,now())",
        ),
      ).rejects.toThrow(/permission denied/i);
      await expect(
        test.database.exec('UPDATE admin_mfa_source_throttle SET failure_count=1 WHERE false'),
      ).rejects.toThrow(/permission denied/i);
      await expect(
        test.database.exec('UPDATE admin_session SET mfa_verified_at=now() WHERE false'),
      ).rejects.toThrow(/permission denied/i);
      await expect(
        test.database.exec('UPDATE admin_account SET can_update=true WHERE false'),
      ).rejects.toThrow(/permission denied/i);
      await test.database.exec('UPDATE admin_session SET revoked_at=revoked_at WHERE false');
      await test.database.query('SELECT developer_auth_source_gate($1::text,30,600)', [
        '0'.repeat(64),
      ]);
      await test.database.query('SELECT developer_auth_source_fail($1::text,600)', [
        '0'.repeat(64),
      ]);
      await test.database.query('SELECT developer_mfa_record_password_failure($1::uuid)', [
        randomUUID(),
      ]);
    });
  });

  it('真实迁移撤销旧运维会话且不触碰员工会话；旧会话无验证标记不可用', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'qingdan-mfa-migrations-'));
    const pre = await createTestDatabase({ migrate: false });
    try {
      for (const file of readdirSync(MIGRATIONS_DIR)) {
        if (file.endsWith('.sql') && file !== NEW_MIGRATION) {
          copyFileSync(join(MIGRATIONS_DIR, file), join(dir, file));
        }
      }
      await runMigrations(pre.database, { dir });
      const tenantId = randomUUID();
      const employeeId = randomUUID();
      const adminId = randomUUID();
      const adminSessionId = randomUUID();
      const employeeSessionId = randomUUID();
      await pre.database.query("INSERT INTO tenant(id,name,status) VALUES($1,'合成迁移租户','启用')", [tenantId]);
      await pre.database.query(
        "INSERT INTO employee(id,tenant_id,employee_no,name,phone,status,is_owner,version) VALUES($1,$2,'000001','合成员工',$3,'在职',false,1)",
        [employeeId, tenantId, '137' + String(79000000 + phoneSeq).padStart(8, '0')],
      );
      await pre.database.query(
        "INSERT INTO admin_account(id,name,phone,status) VALUES($1,'迁移前运维','13779000001','active')",
        [adminId],
      );
      await pre.database.query(
        "INSERT INTO admin_session(id,account_id,token_hash,expires_at) VALUES($1,$2,$3,now()+interval '1 day')",
        [adminSessionId, adminId, randomBytes(32).toString('hex')],
      );
      await pre.database.query(
        `INSERT INTO session(id,tenant_id,employee_id,token_hash,issued_at,expires_at,last_seen_at,ip,user_agent)
         VALUES($1,$2,$3,$4,now(),now()+interval '1 day',now(),'198.51.100.1','SyntheticEmployeeUA')`,
        [employeeSessionId, tenantId, employeeId, randomBytes(32).toString('hex')],
      );
      const sql = readFileSync(join(MIGRATIONS_DIR, NEW_MIGRATION), 'utf8');
      await pre.database.transaction(async (tx) => {
        await tx.exec(sql);
      });
      const sessionRows = await pre.database.query<{
        id: string;
        revoked_at: Date | string | null;
        mfa_verified_at: Date | string | null;
      }>(
        'SELECT id, revoked_at, mfa_verified_at FROM admin_session WHERE id=$1',
        [adminSessionId],
      );
      expect(sessionRows.rows[0]?.revoked_at !== null).toBe(true);
      expect(sessionRows.rows[0]?.mfa_verified_at).toBeNull();
      const employeeSession = await pre.database.query<{ revoked_at: Date | string | null }>(
        'SELECT revoked_at FROM session WHERE id=$1',
        [employeeSessionId],
      );
      expect(employeeSession.rows[0]?.revoked_at).toBeNull();
    } finally {
      await pre.database.close();
      rmSync(dir, { recursive: true, force: true });
    }

    // 迁移后新建的未验证会话同样不被验证会话接口接受。
    const accountId = await insertAdmin();
    const unverified = await insertAdminSession(accountId, 8);
    const touched = await asApp(() =>
      test.database.transaction((tx) =>
        touchSession(tx, { sessionId: unverified, accountId, touch: true }),
      ),
    );
    expect(touched.valid).toBe(false);
  });

  it('受控初始化含截止/凭据版本；挑战只存摘要并轮换；改密推进版本不延长截止', async () => {
    const accountId = await insertAdmin();
    const oldSession = await insertAdminSession(accountId, 8);
    const tenantId = randomUUID();
    const employeeId = randomUUID();
    const employeeSessionId = randomUUID();
    await test.database.query("INSERT INTO tenant(id,name,status) VALUES($1,'合成员工租户','启用')", [tenantId]);
    await test.database.query(
      "INSERT INTO employee(id,tenant_id,employee_no,name,phone,status,is_owner,version) VALUES($1,$2,'000002','合成员工',$3,'在职',false,1)",
      [employeeId, tenantId, '137' + String(79500000 + phoneSeq).padStart(8, '0')],
    );
    await test.database.query(
      `INSERT INTO session(id,tenant_id,employee_id,token_hash,issued_at,expires_at,last_seen_at,ip,user_agent)
       VALUES($1,$2,$3,$4,now(),now()+interval '1 day',now(),'198.51.100.2','SyntheticEmployeeUA')`,
      [employeeSessionId, tenantId, employeeId, randomBytes(32).toString('hex')],
    );

    const issued = await asOwner(() =>
      test.database.transaction((tx) =>
        issueInitialCredential(tx, { accountId, ttlMinutes: 60 }),
      ),
    );
    expect(issued.credentialVersion).toBe(1);
    expect(Date.parse(issued.expiresAt)).toBeGreaterThan(Date.now() + 50 * 60_000);
    const oldSessionRow = await test.database.query<{ revoked_at: Date | string | null }>(
      'SELECT revoked_at FROM admin_session WHERE id=$1',
      [oldSession],
    );
    expect(oldSessionRow.rows[0]?.revoked_at !== null).toBe(true);
    const employeeSessionRow = await test.database.query<{ revoked_at: Date | string | null }>(
      'SELECT revoked_at FROM session WHERE id=$1',
      [employeeSessionId],
    );
    expect(employeeSessionRow.rows[0]?.revoked_at).toBeNull();
    const init = await asApp(() =>
      test.database.transaction((tx) => getMfaInitialization(tx, accountId)),
    );
    expect(init?.credentialVersion).toBe(1);
    expect(init?.expiresAt).toBe(issued.expiresAt);

    const challenge = await asApp(() =>
      test.database.transaction((tx) =>
        createChallenge(tx, {
          accountId,
          credentialVersion: 1,
          purpose: 'enrollment',
          browserHash: BROWSER_HASH,
        }),
      ),
    );
    expect(challenge.token).not.toBe(challenge.tokenHash);
    expect(Date.parse(challenge.expiresAt)).toBeGreaterThan(Date.now() + 4 * 60_000);
    expect(Date.parse(challenge.expiresAt)).toBeLessThan(Date.now() + 6 * 60_000);
    const storedChallenge = await test.database.query<{
      token_hash: string;
      browser_hash: string;
      revoked_at: Date | string | null;
    }>(
      'SELECT token_hash, browser_hash, revoked_at FROM admin_mfa_challenge WHERE admin_account_id=$1',
      [accountId],
    );
    expect(storedChallenge.rows).toHaveLength(1);
    expect(storedChallenge.rows[0]?.token_hash).toBe(challenge.tokenHash);
    expect(storedChallenge.rows[0]?.token_hash).not.toBe(challenge.token);
    const challengePlaintextFound = await test.database.query(
      'SELECT 1 FROM admin_mfa_challenge WHERE token_hash=$1',
      [challenge.token],
    );
    expect(challengePlaintextFound.rows).toHaveLength(0);
    expect(storedChallenge.rows[0]?.browser_hash).toBe(BROWSER_HASH);

    const newSession = await insertAdminSession(accountId, 8);
    const advanced = await asApp(() =>
      test.database.transaction((tx) =>
        advanceCredentialVersion(tx, { accountId, expectedVersion: 1 }),
      ),
    );
    expect(advanced.credentialVersion).toBe(2);
    expect(advanced.initializationExpiresAt).toBe(issued.expiresAt);
    expect(advanced.initializationConsumedAt).toBeNull();
    const rotated = await test.database.query<{
      credential_version: number;
      expires_at: Date | string;
      consumed_at: Date | string | null;
    }>('SELECT credential_version, expires_at, consumed_at FROM admin_mfa_initialization WHERE admin_account_id=$1', [accountId]);
    expect(rotated.rows[0]?.credential_version).toBe(2);
    const rotatedExpires = rotated.rows[0]?.expires_at instanceof Date
      ? rotated.rows[0]!.expires_at.toISOString()
      : String(rotated.rows[0]?.expires_at);
    expect(rotatedExpires).toBe(issued.expiresAt);
    const revokedChallenge = await test.database.query<{ revoked_at: Date | string | null }>(
      'SELECT revoked_at FROM admin_mfa_challenge WHERE token_hash=$1',
      [challenge.tokenHash],
    );
    expect(revokedChallenge.rows[0]?.revoked_at !== null).toBe(true);
    const revokedSession = await test.database.query<{ revoked_at: Date | string | null }>(
      'SELECT revoked_at FROM admin_session WHERE id=$1',
      [newSession],
    );
    expect(revokedSession.rows[0]?.revoked_at !== null).toBe(true);

    // 取消当前挑战后不可再验证；未受控初始化记录的账号不得自行绑定。
    const second = await asApp(() =>
      test.database.transaction((tx) =>
        createChallenge(tx, {
          accountId,
          credentialVersion: 2,
          purpose: 'enrollment',
          browserHash: BROWSER_HASH,
        }),
      ),
    );
    const cancelled = await asApp(() =>
      test.database.transaction((tx) =>
        cancelChallenge(tx, {
          token: second.token,
          accountId,
          browserHash: BROWSER_HASH,
        }),
      ),
    );
    expect(cancelled).toBe(true);
    const validatedCancelled = await asApp(() =>
      test.database.transaction((tx) =>
        validateChallenge(tx, {
          token: second.token,
          accountId,
          credentialVersion: 2,
          purpose: 'enrollment',
          browserHash: BROWSER_HASH,
        }),
      ),
    );
    expect(validatedCancelled).toBeNull();
    const wrongBrowser = await asApp(() =>
      test.database.transaction((tx) =>
        createChallenge(tx, {
          accountId,
          credentialVersion: 2,
          purpose: 'enrollment',
          browserHash: OTHER_BROWSER_HASH,
        }),
      ),
    );
    const wrongValidation = await asApp(() =>
      test.database.transaction((tx) =>
        validateChallenge(tx, {
          token: wrongBrowser.token,
          accountId,
          credentialVersion: 2,
          purpose: 'enrollment',
          browserHash: BROWSER_HASH,
        }),
      ),
    );
    expect(wrongValidation).toBeNull();
  });

  it('绑定与待绑定密文分离、恢复码仅存摘要且 10 条、同一时间步仅一次成功、恢复消费后暂停旧绑定并批换', async () => {
    const accountId = await seedInitializedAccount();
    await asApp(() =>
      test.database.transaction((tx) =>
        advanceCredentialVersion(tx, { accountId, expectedVersion: 1 }),
      ),
    );
    const challenge = await asApp(() =>
      test.database.transaction((tx) =>
        createChallenge(tx, {
          accountId,
          credentialVersion: 2,
          purpose: 'enrollment',
          browserHash: BROWSER_HASH,
        }),
      ),
    );
    const secret = generateTotpSecret();
    // 加密 AAD 使用独立绑定版本（1），不把可推进的密码凭据版本（2）当解密版本。
    const ciphertext = RING.encryptSecret(secret, { accountId, version: 1 });
    await asApp(() =>
      test.database.transaction((tx) =>
        setPendingEnrollment(tx, {
          token: challenge.token,
          accountId,
          credentialVersion: 2,
          browserHash: BROWSER_HASH,
          ciphertext,
          keyVersion: 1,
          bindingVersion: 1,
        }),
      ),
    );
    const stateBefore = await asApp(() =>
      test.database.transaction((tx) => getMfaState(tx, accountId)),
    );
    expect(stateBefore?.totpSecretCiphertext).toBeNull();
    expect(stateBefore?.totpEnabledAt).toBeNull();
    expect(stateBefore?.totpBindingVersion).toBeNull();
    const pending = await asApp(() =>
      test.database.transaction((tx) => getPendingEnrollment(tx, accountId)),
    );
    expect(pending?.ciphertext === ciphertext).toBe(true);
    expect(pending?.keyVersion).toBe(1);
    expect(pending?.bindingVersion).toBe(1);
    expect(pending?.challengeTokenHash).toBe(challenge.tokenHash);

    const completed = await asApp(() =>
      test.database.transaction((tx) =>
        completeEnrollment(tx, {
          token: challenge.token,
          accountId,
          credentialVersion: 2,
          browserHash: BROWSER_HASH,
          step: 100,
        }),
      ),
    );
    expect(completed.recoveryCodes).toHaveLength(10);
    expect(new Set(completed.recoveryCodes).size).toBe(10);
    expect(completed.rebound).toBe(false);
    expect(completed.bindingVersion).toBe(1);
    expect(completed.ackChallenge.purpose).toBe('enrollment_ack');
    expect(completed.ackChallenge.token).not.toBe(completed.ackChallenge.tokenHash);
    expect(Date.parse(completed.ackChallenge.expiresAt)).toBeGreaterThan(Date.now() + 4 * 60_000);
    expect(Date.parse(completed.ackChallenge.expiresAt)).toBeLessThan(Date.now() + 6 * 60_000);
    const oldEnrollmentChallenge = await test.database.query<{
      revoked_at: Date | string | null;
      consumed_at: Date | string | null;
    }>(
      'SELECT revoked_at, consumed_at FROM admin_mfa_challenge WHERE token_hash=$1',
      [challenge.tokenHash],
    );
    expect(
      oldEnrollmentChallenge.rows[0]?.revoked_at !== null ||
        oldEnrollmentChallenge.rows[0]?.consumed_at !== null,
    ).toBe(true);
    const liveChallengesAfterComplete = await test.database.query<{ token_hash: string }>(
      'SELECT token_hash FROM admin_mfa_challenge WHERE admin_account_id=$1 AND revoked_at IS NULL AND consumed_at IS NULL',
      [accountId],
    );
    expect(liveChallengesAfterComplete.rows.map((row) => row.token_hash)).toEqual([
      completed.ackChallenge.tokenHash,
    ]);
    const ackAttempts = await asApp(async () => {
      const first = await test.database.transaction((tx) =>
        ackEnrollment(tx, {
          token: completed.ackChallenge.token,
          accountId,
          credentialVersion: 2,
          browserHash: BROWSER_HASH,
        }),
      );
      const second = await test.database.transaction((tx) =>
        ackEnrollment(tx, {
          token: completed.ackChallenge.token,
          accountId,
          credentialVersion: 2,
          browserHash: BROWSER_HASH,
        }),
      );
      return [first, second].filter(Boolean);
    });
    expect(ackAttempts).toHaveLength(1);
    const stateAfter = await asApp(() =>
      test.database.transaction((tx) => getMfaState(tx, accountId)),
    );
    expect(stateAfter?.totpSecretCiphertext === ciphertext).toBe(true);
    expect(stateAfter?.totpBindingVersion).toBe(1);
    expect(stateAfter?.totpEnabledAt !== null).toBe(true);
    expect(stateAfter?.lastUsedStep).toBe(100);
    const pendingAfter = await asApp(() =>
      test.database.transaction((tx) => getPendingEnrollment(tx, accountId)),
    );
    expect(pendingAfter).toBeNull();
    const recoveryRows = await test.database.query<{
      id: string;
      code_hash: string;
      consumed_at: Date | string | null;
      revoked_at: Date | string | null;
    }>(
      'SELECT id, code_hash, consumed_at, revoked_at FROM admin_mfa_recovery_code WHERE admin_account_id=$1',
      [accountId],
    );
    expect(recoveryRows.rows).toHaveLength(10);
    const storedSerialized = JSON.stringify(recoveryRows.rows);
    let storedPlaintext = false;
    for (const code of completed.recoveryCodes) {
      if (storedSerialized.includes(code) || storedSerialized.includes(code.replace(/-/g, ''))) {
        storedPlaintext = true;
      }
    }
    expect(storedPlaintext).toBe(false);
    for (const row of recoveryRows.rows) {
      expect(row.code_hash.startsWith('scrypt$')).toBe(true);
      expect(row.consumed_at).toBeNull();
      expect(row.revoked_at).toBeNull();
    }

    const accepted = await asApp(async () => {
      const first = await test.database.transaction((tx) =>
        claimTotpStep(tx, { accountId, expectedCredentialVersion: 2, step: 100 }),
      );
      const next = await test.database.transaction((tx) =>
        claimTotpStep(tx, { accountId, expectedCredentialVersion: 2, step: 101 }),
      );
      const duplicate = await test.database.transaction((tx) =>
        claimTotpStep(tx, { accountId, expectedCredentialVersion: 2, step: 101 }),
      );
      return [first, next, duplicate].filter(Boolean);
    });
    expect(accepted).toHaveLength(1);

    // 已绑定后普通改密只推进凭据版本，不改变独立 AAD 版本；原密文与恢复码保持可解/可用。
    const advancedAfterBind = await asApp(() =>
      test.database.transaction((tx) =>
        advanceCredentialVersion(tx, { accountId, expectedVersion: 2 }),
      ),
    );
    expect(advancedAfterBind.credentialVersion).toBe(3);
    const stateAfterPasswordChange = await asApp(() =>
      test.database.transaction((tx) => getMfaState(tx, accountId)),
    );
    expect(stateAfterPasswordChange?.credentialVersion).toBe(3);
    expect(stateAfterPasswordChange?.totpBindingVersion).toBe(1);
    expect(stateAfterPasswordChange?.totpSecretCiphertext === ciphertext).toBe(true);
    expect(
      RING.decryptSecret(stateAfterPasswordChange!.totpSecretCiphertext!, {
        accountId,
        version: stateAfterPasswordChange!.totpBindingVersion!,
      }) === secret,
    ).toBe(true);
    const liveRecoveryAfterPasswordChange = await test.database.query<{ n: number }>(
      'SELECT count(*)::int AS n FROM admin_mfa_recovery_code WHERE admin_account_id=$1 AND consumed_at IS NULL AND revoked_at IS NULL',
      [accountId],
    );
    expect(liveRecoveryAfterPasswordChange.rows[0]?.n).toBe(10);
    const factorStillUsable = await asApp(() =>
      test.database.transaction((tx) =>
        claimTotpStep(tx, { accountId, expectedCredentialVersion: 3, step: 102 }),
      ),
    );
    expect(factorStillUsable).toBe(true);

    const liveSession = await insertAdminSession(accountId, 8);
    const liveChallenge = await asApp(() =>
      test.database.transaction((tx) =>
        createChallenge(tx, {
          accountId,
          credentialVersion: 3,
          purpose: 'totp_verify',
          browserHash: BROWSER_HASH,
        }),
      ),
    );
    const recoveryChallenge = await asApp(() =>
      test.database.transaction((tx) =>
        createChallenge(tx, {
          accountId,
          credentialVersion: 3,
          purpose: 'recovery',
          browserHash: BROWSER_HASH,
        }),
      ),
    );
    const consumed = await asApp(() =>
      test.database.transaction((tx) =>
        consumeRecoveryCode(tx, {
          accountId,
          expectedCredentialVersion: 3,
          recoveryCode: completed.recoveryCodes[0]!,
          token: recoveryChallenge.token,
          browserHash: BROWSER_HASH,
        }),
      ),
    );
    expect(consumed?.remainingCodes).toBe(9);
    expect(consumed?.enrollmentChallenge.purpose).toBe('enrollment');
    expect(consumed?.enrollmentChallenge.browserHash).toBe(BROWSER_HASH);
    expect(consumed?.enrollmentChallenge.token).not.toBe(consumed?.enrollmentChallenge.tokenHash);
    const recoveryEnrollmentRow = await test.database.query<{
      purpose: string;
      origin: string;
      browser_hash: string;
    }>(
      'SELECT purpose, origin, browser_hash FROM admin_mfa_challenge WHERE token_hash=$1',
      [consumed!.enrollmentChallenge.tokenHash],
    );
    expect(recoveryEnrollmentRow.rows[0]).toEqual({
      purpose: 'enrollment',
      origin: 'recovery',
      browser_hash: BROWSER_HASH,
    });
    const consumedAgain = await asApp(() =>
      test.database.transaction((tx) =>
        consumeRecoveryCode(tx, {
          accountId,
          expectedCredentialVersion: 3,
          recoveryCode: completed.recoveryCodes[0]!,
          token: recoveryChallenge.token,
          browserHash: BROWSER_HASH,
        }),
      ),
    );
    expect(consumedAgain).toBeNull();
    // 暂停旧绑定后不可仅凭暂停标记重新发普通绑定挑战；通用入口不可伪造恢复绑定。
    await expect(
      asApp(() =>
        test.database.transaction((tx) =>
          createChallenge(tx, {
            accountId,
            credentialVersion: 3,
            purpose: 'enrollment',
            browserHash: BROWSER_HASH,
          }),
        ),
      ),
    ).rejects.toThrow(/STATE_CONFLICT/);
    const suspendedState = await asApp(() =>
      test.database.transaction((tx) => getMfaState(tx, accountId)),
    );
    expect(suspendedState?.totpSuspendedAt !== null).toBe(true);
    expect(suspendedState?.totpBindingVersion).toBe(1);
    const oldFactorClaim = await asApp(() =>
      test.database.transaction((tx) =>
        claimTotpStep(tx, { accountId, expectedCredentialVersion: 3, step: 103 }),
      ),
    );
    expect(oldFactorClaim).toBe(false);
    const liveSessionRow = await test.database.query<{ revoked_at: Date | string | null }>(
      'SELECT revoked_at FROM admin_session WHERE id=$1',
      [liveSession],
    );
    expect(liveSessionRow.rows[0]?.revoked_at !== null).toBe(true);
    const liveChallengeRow = await test.database.query<{ revoked_at: Date | string | null }>(
      'SELECT revoked_at FROM admin_mfa_challenge WHERE token_hash=$1',
      [liveChallenge.tokenHash],
    );
    expect(liveChallengeRow.rows[0]?.revoked_at !== null).toBe(true);
    const eventsAfterRecovery = await asApp(() =>
      test.database.transaction((tx) => listSecurityEvents(tx, accountId)),
    );
    expect(eventsAfterRecovery.some((event) => event.category === 'recovery_code_used')).toBe(true);

    // 用本次恢复事务生成的同浏览器绑定挑战重绑：新密文使用新的独立 AAD 版本 2。
    const nextVersion = nextMfaBindingVersion(suspendedState);
    expect(nextVersion).toBe(2);
    const newSecret = generateTotpSecret();
    const newCiphertext = RING.encryptSecret(newSecret, { accountId, version: nextVersion });
    await expect(
      asApp(() =>
        test.database.transaction((tx) =>
          setPendingEnrollment(tx, {
            token: consumed!.enrollmentChallenge.token,
            accountId,
            credentialVersion: 3,
            browserHash: OTHER_BROWSER_HASH,
            ciphertext: newCiphertext,
            keyVersion: 1,
            bindingVersion: nextVersion,
          }),
        ),
      ),
    ).rejects.toThrow(/STATE_CONFLICT/);
    await asApp(() =>
      test.database.transaction((tx) =>
        setPendingEnrollment(tx, {
          token: consumed!.enrollmentChallenge.token,
          accountId,
          credentialVersion: 3,
          browserHash: BROWSER_HASH,
          ciphertext: newCiphertext,
          keyVersion: 1,
          bindingVersion: nextVersion,
        }),
      ),
    );
    const rebound = await asApp(() =>
      test.database.transaction((tx) =>
        completeEnrollment(tx, {
          token: consumed!.enrollmentChallenge.token,
          accountId,
          credentialVersion: 3,
          browserHash: BROWSER_HASH,
          step: 200,
        }),
      ),
    );
    expect(rebound.rebound).toBe(true);
    expect(rebound.recoveryCodes).toHaveLength(10);
    expect(rebound.bindingVersion).toBe(2);
    expect(rebound.ackChallenge.purpose).toBe('enrollment_ack');
    const reboundAck = await asApp(() =>
      test.database.transaction((tx) =>
        ackEnrollment(tx, {
          token: rebound.ackChallenge.token,
          accountId,
          credentialVersion: 3,
          browserHash: BROWSER_HASH,
        }),
      ),
    );
    expect(reboundAck).not.toBeNull();
    const reboundState = await asApp(() =>
      test.database.transaction((tx) => getMfaState(tx, accountId)),
    );
    expect(reboundState?.totpSuspendedAt).toBeNull();
    expect(reboundState?.credentialVersion).toBe(3);
    expect(reboundState?.totpBindingVersion).toBe(2);
    expect(reboundState?.totpSecretCiphertext === newCiphertext).toBe(true);
    expect(
      RING.decryptSecret(reboundState!.totpSecretCiphertext!, {
        accountId,
        version: reboundState!.totpBindingVersion!,
      }) === newSecret,
    ).toBe(true);
    expect(
      RING.decryptSecret(stateAfterPasswordChange!.totpSecretCiphertext!, {
        accountId,
        version: stateAfterPasswordChange!.totpBindingVersion!,
      }) === secret,
    ).toBe(true);
    const liveRowsAfterRebind = await test.database.query<{ n: number }>(
      'SELECT count(*)::int AS n FROM admin_mfa_recovery_code WHERE admin_account_id=$1 AND consumed_at IS NULL AND revoked_at IS NULL',
      [accountId],
    );
    expect(liveRowsAfterRebind.rows[0]?.n).toBe(10);
    const oldRecoveryRevoked = await test.database.query<{ revoked_at: Date | string | null }>(
      'SELECT revoked_at FROM admin_mfa_recovery_code WHERE id=$1',
      [consumed!.codeId],
    );
    expect(oldRecoveryRevoked.rows[0]?.revoked_at !== null).toBe(true);
    const eventsAfterRebind = await asApp(() =>
      test.database.transaction((tx) => listSecurityEvents(tx, accountId)),
    );
    expect(eventsAfterRebind.some((event) => event.category === 'factor_rebound')).toBe(true);
  });

  it('enrollment_ack 仅绑定成功签发、5 分钟并发只消费一次、过期仍可重新登录；恢复中断仅剩余恢复码重新获绑定挑战', async () => {
    // A：ack 并发一次、不可通用创建；恢复中断后仅剩余恢复码可再次获得同浏览器绑定挑战。
    const accountA = await seedInitializedAccount();
    const boundA = await createEnrollmentAndBind(accountA, 1, { consumeAck: false });
    expect(boundA.ackChallenge.purpose).toBe('enrollment_ack');
    await expect(
      asApp(() =>
        test.database.transaction((tx) =>
          createChallenge(tx, {
            accountId: accountA,
            credentialVersion: 1,
            purpose: 'enrollment_ack',
            browserHash: BROWSER_HASH,
          }),
        ),
      ),
    ).rejects.toThrow(/STATE_CONFLICT/);
    const ackAccepted = await asApp(async () => {
      const wrongBrowser = await test.database.transaction((tx) =>
        ackEnrollment(tx, {
          token: boundA.ackChallenge.token,
          accountId: accountA,
          credentialVersion: 1,
          browserHash: OTHER_BROWSER_HASH,
        }),
      );
      expect(wrongBrowser).toBeNull();
      const first = await test.database.transaction((tx) =>
        ackEnrollment(tx, {
          token: boundA.ackChallenge.token,
          accountId: accountA,
          credentialVersion: 1,
          browserHash: BROWSER_HASH,
        }),
      );
      const second = await test.database.transaction((tx) =>
        ackEnrollment(tx, {
          token: boundA.ackChallenge.token,
          accountId: accountA,
          credentialVersion: 1,
          browserHash: BROWSER_HASH,
        }),
      );
      return [first, second].filter(Boolean);
    });
    expect(ackAccepted).toHaveLength(1);

    const recovery1 = await asApp(() =>
      test.database.transaction((tx) =>
        createChallenge(tx, {
          accountId: accountA,
          credentialVersion: 1,
          purpose: 'recovery',
          browserHash: BROWSER_HASH,
        }),
      ),
    );
    const consumed1 = await asApp(() =>
      test.database.transaction((tx) =>
        consumeRecoveryCode(tx, {
          accountId: accountA,
          expectedCredentialVersion: 1,
          recoveryCode: boundA.recoveryCodes[0]!,
          token: recovery1.token,
          browserHash: BROWSER_HASH,
        }),
      ),
    );
    expect(consumed1?.enrollmentChallenge.browserHash).toBe(BROWSER_HASH);
    // 中断（取消/遗失本次绑定挑战）后，普通入口仍不可仅为暂停标记发绑定挑战。
    const cancelledEnrollment = await asApp(() =>
      test.database.transaction((tx) =>
        cancelChallenge(tx, {
          token: consumed1!.enrollmentChallenge.token,
          accountId: accountA,
          browserHash: BROWSER_HASH,
        }),
      ),
    );
    expect(cancelledEnrollment).toBe(true);
    await expect(
      asApp(() =>
        test.database.transaction((tx) =>
          createChallenge(tx, {
            accountId: accountA,
            credentialVersion: 1,
            purpose: 'enrollment',
            browserHash: BROWSER_HASH,
          }),
        ),
      ),
    ).rejects.toThrow(/STATE_CONFLICT/);
    const recovery2 = await asApp(() =>
      test.database.transaction((tx) =>
        createChallenge(tx, {
          accountId: accountA,
          credentialVersion: 1,
          purpose: 'recovery',
          browserHash: BROWSER_HASH,
        }),
      ),
    );
    const consumed2 = await asApp(() =>
      test.database.transaction((tx) =>
        consumeRecoveryCode(tx, {
          accountId: accountA,
          expectedCredentialVersion: 1,
          recoveryCode: boundA.recoveryCodes[1]!,
          token: recovery2.token,
          browserHash: BROWSER_HASH,
        }),
      ),
    );
    expect(consumed2?.remainingCodes).toBe(8);
    expect(consumed2?.enrollmentChallenge.purpose).toBe('enrollment');

    // B：ack 过期不撤销已绑定因子；已绑设备仍可创建动态码登录挑战，恢复码不重发。
    const accountB = await seedInitializedAccount();
    const boundB = await createEnrollmentAndBind(accountB, 1, { consumeAck: false });
    await asOwner(() =>
      test.database.query(
        `UPDATE admin_mfa_challenge
            SET issued_at = clock_timestamp() - interval '6 minutes',
                expires_at = clock_timestamp() - interval '1 minute'
          WHERE token_hash = $1`,
        [boundB.ackChallenge.tokenHash],
      ),
    );
    const expiredAck = await asApp(() =>
      test.database.transaction((tx) =>
        ackEnrollment(tx, {
          token: boundB.ackChallenge.token,
          accountId: accountB,
          credentialVersion: 1,
          browserHash: BROWSER_HASH,
        }),
      ),
    );
    expect(expiredAck).toBeNull();
    const stateAfterExpiredAck = await asApp(() =>
      test.database.transaction((tx) => getMfaState(tx, accountB)),
    );
    expect(stateAfterExpiredAck?.totpEnabledAt !== null).toBe(true);
    expect(stateAfterExpiredAck?.totpSuspendedAt).toBeNull();
    const liveRecoveryB = await test.database.query<{ n: number }>(
      'SELECT count(*)::int AS n FROM admin_mfa_recovery_code WHERE admin_account_id=$1 AND consumed_at IS NULL AND revoked_at IS NULL',
      [accountB],
    );
    expect(liveRecoveryB.rows[0]?.n).toBe(10);
    const loginChallenge = await asApp(() =>
      test.database.transaction((tx) =>
        createChallenge(tx, {
          accountId: accountB,
          credentialVersion: 1,
          purpose: 'totp_verify',
          browserHash: BROWSER_HASH,
        }),
      ),
    );
    const validLoginChallenge = await asApp(() =>
      test.database.transaction((tx) =>
        validateChallenge(tx, {
          token: loginChallenge.token,
          accountId: accountB,
          credentialVersion: 1,
          purpose: 'totp_verify',
          browserHash: BROWSER_HASH,
        }),
      ),
    );
    expect(validLoginChallenge?.purpose).toBe('totp_verify');
    const claimedAfterExpiredAck = await asApp(() =>
      test.database.transaction((tx) =>
        claimTotpStep(tx, { accountId: accountB, expectedCredentialVersion: 1, step: 101 }),
      ),
    );
    expect(claimedAfterExpiredAck).toBe(true);
    const liveRecoveryBAfterLogin = await test.database.query<{ n: number }>(
      'SELECT count(*)::int AS n FROM admin_mfa_recovery_code WHERE admin_account_id=$1 AND consumed_at IS NULL AND revoked_at IS NULL',
      [accountB],
    );
    expect(liveRecoveryBAfterLogin.rows[0]?.n).toBe(10);
  });

  it('挑战超时失效并清除待绑定；连续 5 次失败失效且重开挑战不清账号限流；停用/权限变化撤销挑战', async () => {
    const accountId = await seedInitializedAccount();
    const challenge = await asApp(() =>
      test.database.transaction((tx) =>
        createChallenge(tx, {
          accountId,
          credentialVersion: 1,
          purpose: 'enrollment',
          browserHash: BROWSER_HASH,
        }),
      ),
    );
    const secret = generateTotpSecret();
    const pendingCipher = RING.encryptSecret(secret, { accountId, version: 1 });
    // 先写入 pending 再让挑战超时，确认超时清理待绑定。
    await asApp(() =>
      test.database.transaction((tx) =>
        setPendingEnrollment(tx, {
          token: challenge.token,
          accountId,
          credentialVersion: 1,
          browserHash: BROWSER_HASH,
          ciphertext: pendingCipher,
          keyVersion: 1,
          bindingVersion: 1,
        }),
      ),
    );
    await asOwner(() =>
      test.database.query(
        `UPDATE admin_mfa_challenge
            SET issued_at = clock_timestamp() - interval '6 minutes',
                expires_at = clock_timestamp() - interval '1 minute'
          WHERE token_hash = $1`,
        [challenge.tokenHash],
      ),
    );
    const expired = await asApp(() =>
      test.database.transaction((tx) =>
        validateChallenge(tx, {
          token: challenge.token,
          accountId,
          credentialVersion: 1,
          purpose: 'enrollment',
          browserHash: BROWSER_HASH,
        }),
      ),
    );
    expect(expired).toBeNull();
    const pendingExpired = await asApp(() =>
      test.database.transaction((tx) => getPendingEnrollment(tx, accountId)),
    );
    expect(pendingExpired).toBeNull();
    const expiredRow = await test.database.query<{ revoked_at: Date | string | null }>(
      'SELECT revoked_at FROM admin_mfa_challenge WHERE token_hash=$1',
      [challenge.tokenHash],
    );
    expect(expiredRow.rows[0]?.revoked_at !== null).toBe(true);
    const expiredFailure = await asApp(() =>
      test.database.transaction((tx) =>
        failChallenge(tx, {
          token: challenge.token,
          accountId,
          browserHash: BROWSER_HASH,
          purpose: 'enrollment',
        }),
      ),
    );
    expect(expiredFailure?.challengeInvalid).toBe(true);
    expect(expiredFailure?.accountFailures).toBe(0);

    const failureChallenge = await asApp(() =>
      test.database.transaction((tx) =>
        createChallenge(tx, {
          accountId,
          credentialVersion: 1,
          purpose: 'password_change',
          browserHash: BROWSER_HASH,
        }),
      ),
    );
    const wrongTypeFailure = await asApp(() =>
      test.database.transaction((tx) =>
        failChallenge(tx, {
          token: failureChallenge.token,
          accountId,
          browserHash: BROWSER_HASH,
          purpose: 'enrollment',
        }),
      ),
    );
    expect(wrongTypeFailure?.challengeInvalid).toBe(true);
    expect(wrongTypeFailure?.accountFailures).toBe(0);
    let failureResult: Awaited<ReturnType<typeof failChallenge>> = null;
    for (let index = 0; index < 5; index += 1) {
      failureResult = await asApp(() =>
        test.database.transaction((tx) =>
          failChallenge(tx, {
            token: failureChallenge.token,
            accountId,
            browserHash: BROWSER_HASH,
            purpose: 'password_change',
          }),
        ),
      );
    }
    expect(failureResult?.challengeInvalid).toBe(true);
    expect(failureResult?.accountFailures).toBe(5);
    const stateAfterFailures = await asApp(() =>
      test.database.transaction((tx) => getMfaState(tx, accountId)),
    );
    expect(stateAfterFailures?.failedAttempts).toBe(5);
    expect(stateAfterFailures?.lockedUntil !== null).toBe(true);
    const failuresAfterReopen = await asApp(() =>
      test.database.transaction(async (tx) => {
        const reopened = await createChallenge(tx, {
          accountId,
          credentialVersion: 1,
          purpose: 'password_change',
          browserHash: BROWSER_HASH,
        });
        const state = await getMfaState(tx, accountId);
        return { state };
      }),
    );
    expect(failuresAfterReopen.state?.failedAttempts).toBe(5);
    const eventRows = await asApp(() =>
      test.database.transaction((tx) => listSecurityEvents(tx, accountId)),
    );
    expect(eventRows.filter((event) => event.category === 'login_failure_burst').length).toBe(1);

    // 停用与权限变化触发撤销挑战、会话与待绑定；员工会话不受影响。
    await asApp(() =>
      test.database.transaction((tx) =>
        advanceCredentialVersion(tx, { accountId, expectedVersion: 1 }),
      ),
    );
    const liveSession = await insertAdminSession(accountId, 8);
    const liveChallenge = await asApp(() =>
      test.database.transaction((tx) =>
        createChallenge(tx, {
          accountId,
          credentialVersion: 2,
          purpose: 'enrollment',
          browserHash: BROWSER_HASH,
        }),
      ),
    );
    const liveCipher = RING.encryptSecret(secret, { accountId, version: 1 });
    await asApp(() =>
      test.database.transaction((tx) =>
        setPendingEnrollment(tx, {
          token: liveChallenge.token,
          accountId,
          credentialVersion: 2,
          browserHash: BROWSER_HASH,
          ciphertext: liveCipher,
          keyVersion: 1,
          bindingVersion: 1,
        }),
      ),
    );
    await asApp(() =>
      test.database.query("UPDATE admin_account SET status='disabled' WHERE id=$1", [accountId]),
    );
    const challengeAfterDisable = await test.database.query<{ revoked_at: Date | string | null }>(
      'SELECT revoked_at FROM admin_mfa_challenge WHERE token_hash=$1',
      [liveChallenge.tokenHash],
    );
    expect(challengeAfterDisable.rows[0]?.revoked_at !== null).toBe(true);
    const pendingAfterDisable = await asApp(() =>
      test.database.transaction((tx) => getPendingEnrollment(tx, accountId)),
    );
    expect(pendingAfterDisable).toBeNull();
    const sessionAfterDisable = await test.database.query<{ revoked_at: Date | string | null }>(
      'SELECT revoked_at FROM admin_session WHERE id=$1',
      [liveSession],
    );
    expect(sessionAfterDisable.rows[0]?.revoked_at !== null).toBe(true);
    await asApp(() =>
      test.database.query("UPDATE admin_account SET status='active' WHERE id=$1", [accountId]),
    );
    const permSession = await insertAdminSession(accountId, 8);
    const permChallenge = await asApp(() =>
      test.database.transaction((tx) =>
        createChallenge(tx, {
          accountId,
          credentialVersion: 2,
          purpose: 'enrollment',
          browserHash: BROWSER_HASH,
        }),
      ),
    );
    await asOwner(() =>
      test.database.query('UPDATE admin_account SET can_update=true WHERE id=$1', [accountId]),
    );
    const challengeAfterPerm = await test.database.query<{ revoked_at: Date | string | null }>(
      'SELECT revoked_at FROM admin_mfa_challenge WHERE token_hash=$1',
      [permChallenge.tokenHash],
    );
    expect(challengeAfterPerm.rows[0]?.revoked_at !== null).toBe(true);
    const sessionAfterPerm = await test.database.query<{ revoked_at: Date | string | null }>(
      'SELECT revoked_at FROM admin_session WHERE id=$1',
      [permSession],
    );
    expect(sessionAfterPerm.rows[0]?.revoked_at !== null).toBe(true);
  });

  it('审计写入失败时同一事务回滚，不留挑战或状态副作用', async () => {
    const accountId = await seedInitializedAccount();
    await asApp(async () => {
      await expect(
        test.database.transaction(async (tx) => {
          const challenge = await createChallenge(tx, {
            accountId,
            credentialVersion: 1,
            purpose: 'password_change',
            browserHash: BROWSER_HASH,
          });
          expect(challenge.tokenHash).toHaveLength(64);
          await tx.query(
            `SELECT public.audit_append_unscoped(
               gen_random_uuid(), clock_timestamp(), $1::uuid, NULL, 'platform',
               'platform:test', NULL, 'api', 'synthetic.audit_failure', 'admin_account', NULL,
               NULL, 'success', NULL, 'request-audit-failure', NULL, NULL, NULL, NULL, false
             )`,
            [randomUUID()],
          );
        }),
      ).rejects.toThrow(/tenant_id IS NULL/);
    });
    const challenges = await test.database.query<{ n: number }>(
      'SELECT count(*)::int AS n FROM admin_mfa_challenge WHERE admin_account_id=$1',
      [accountId],
    );
    expect(challenges.rows[0]?.n).toBe(0);
  });

  it('已验证会话与活动时点、新设备标记摘要、空闲/绝对期限、本人全部退出与恢复码重新生成', async () => {
    const accountId = await seedInitializedAccount();
    await asApp(() =>
      test.database.transaction((tx) =>
        advanceCredentialVersion(tx, { accountId, expectedVersion: 1 }),
      ),
    );
    const bound = await createEnrollmentAndBind(accountId, 2);
    const sessionId = await insertAdminSession(accountId, 8);
    const unverified = await asApp(() =>
      test.database.transaction((tx) => touchSession(tx, { sessionId, accountId, touch: true })),
    );
    expect(unverified.valid).toBe(false);

    const marker = 'synthetic-device-marker-alpha';
    const verified = await asApp(() =>
      test.database.transaction((tx) =>
        verifySession(tx, {
          sessionId,
          accountId,
          credentialVersion: 2,
          deviceMarker: marker,
        }),
      ),
    );
    expect(verified.isNewDevice).toBe(true);
    const sessionAfterVerify = await test.database.query<{
      mfa_verified_at: Date | string | null;
      mfa_credential_version: number | null;
      last_activity_at: Date | string | null;
    }>(
      'SELECT mfa_verified_at, mfa_credential_version, last_activity_at FROM admin_session WHERE id=$1',
      [sessionId],
    );
    expect(sessionAfterVerify.rows[0]?.mfa_verified_at !== null).toBe(true);
    expect(sessionAfterVerify.rows[0]?.mfa_credential_version).toBe(2);
    const deviceRows = await test.database.query<{ device_hash: string }>(
      'SELECT device_hash FROM admin_mfa_device WHERE admin_account_id=$1',
      [accountId],
    );
    expect(deviceRows.rows).toHaveLength(1);
    expect(deviceRows.rows[0]?.device_hash).toBe(hashMfaDeviceMarker(marker));
    const markerPlaintextFound = await test.database.query(
      'SELECT 1 FROM admin_mfa_device WHERE device_hash=$1',
      [marker],
    );
    expect(markerPlaintextFound.rows).toHaveLength(0);

    const activityBeforeNoTouch = await asOwner(() =>
      test.database.query<{ last_activity_at: Date | string }>(
        'SELECT last_activity_at FROM admin_session WHERE id=$1',
        [sessionId],
      ),
    );
    const beforeTouch = await asApp(() =>
      test.database.transaction((tx) => touchSession(tx, { sessionId, accountId, touch: false })),
    );
    expect(beforeTouch.valid).toBe(true);
    const activityAfterNoTouch = await asOwner(() =>
      test.database.query<{ last_activity_at: Date | string }>(
        'SELECT last_activity_at FROM admin_session WHERE id=$1',
        [sessionId],
      ),
    );
    expect(String(activityAfterNoTouch.rows[0]?.last_activity_at)).toBe(
      String(activityBeforeNoTouch.rows[0]?.last_activity_at),
    );
    const touched = await asApp(() =>
      test.database.transaction((tx) => touchSession(tx, { sessionId, accountId, touch: true })),
    );
    expect(touched.valid).toBe(true);
    expect(Date.parse(touched.lastActivityAt ?? '')).toBeGreaterThanOrEqual(
      Date.parse(beforeTouch.lastActivityAt ?? ''),
    );

    const secondSession = await insertAdminSession(accountId, 8);
    const sameDevice = await asApp(() =>
      test.database.transaction((tx) =>
        verifySession(tx, {
          sessionId: secondSession,
          accountId,
          credentialVersion: 2,
          deviceMarker: marker,
        }),
      ),
    );
    expect(sameDevice.isNewDevice).toBe(false);
    const thirdSession = await insertAdminSession(accountId, 8);
    const newDevice = await asApp(() =>
      test.database.transaction((tx) =>
        verifySession(tx, {
          sessionId: thirdSession,
          accountId,
          credentialVersion: 2,
          deviceMarker: 'synthetic-device-marker-beta',
        }),
      ),
    );
    expect(newDevice.isNewDevice).toBe(true);

    // 空闲 30 分钟与累计绝对期限由服务器时间判定。
    await asOwner(() =>
      test.database.query(
        "UPDATE admin_session SET last_activity_at=clock_timestamp()-interval '31 minutes' WHERE id=$1",
        [sessionId],
      ),
    );
    const idleExpired = await asApp(() =>
      test.database.transaction((tx) => touchSession(tx, { sessionId, accountId, touch: true })),
    );
    expect(idleExpired.valid).toBe(false);
    await asOwner(() =>
      test.database.query(
        "UPDATE admin_session SET last_activity_at=clock_timestamp(), expires_at=clock_timestamp()-interval '1 second' WHERE id=$1",
        [secondSession],
      ),
    );
    const absoluteExpired = await asApp(() =>
      test.database.transaction((tx) => touchSession(tx, { sessionId: secondSession, accountId, touch: true })),
    );
    expect(absoluteExpired.valid).toBe(false);

    // 重新生成恢复码要求已验证会话，旧码整批失效。
    const regenerated = await asApp(() =>
      test.database.transaction((tx) =>
        regenerateRecoveryCodes(tx, { accountId, sessionId: thirdSession }),
      ),
    );
    expect(regenerated.recoveryCodes).toHaveLength(10);
    const oldCodeChallenge = await asApp(() =>
      test.database.transaction((tx) =>
        createChallenge(tx, {
          accountId,
          credentialVersion: 2,
          purpose: 'recovery',
          browserHash: BROWSER_HASH,
        }),
      ),
    );
    const oldCodeStillWorks = await asApp(() =>
      test.database.transaction((tx) =>
        consumeRecoveryCode(tx, {
          accountId,
          expectedCredentialVersion: 2,
          recoveryCode: bound.recoveryCodes[0]!,
          token: oldCodeChallenge.token,
          browserHash: BROWSER_HASH,
        }),
      ),
    );
    expect(oldCodeStillWorks).toBeNull();

    const logout = await asApp(() =>
      test.database.transaction((tx) =>
        logoutAllSessions(tx, { sessionId: thirdSession, accountId }),
      ),
    );
    expect(logout.revokedSessions >= 1).toBe(true);
    const activeSessions = await test.database.query<{ n: number }>(
      'SELECT count(*)::int AS n FROM admin_session WHERE account_id=$1 AND revoked_at IS NULL',
      [accountId],
    );
    expect(activeSessions.rows[0]?.n).toBe(0);
    const events = await asApp(() =>
      test.database.transaction((tx) => listSecurityEvents(tx, accountId)),
    );
    expect(events.filter((event) => event.category === 'new_device_login').length).toBe(2);
    expect(events.filter((event) => event.category === 'recovery_codes_regenerated').length).toBe(1);
    expect(events.filter((event) => event.category === 'all_sessions_revoked').length).toBe(1);
    expect(events.length <= 20).toBe(true);
  });

  it('受控重置清理旧绑定/恢复码/挑战/会话并重新发放受控初始化', async () => {
    const accountId = await seedInitializedAccount();
    await asApp(() =>
      test.database.transaction((tx) =>
        advanceCredentialVersion(tx, { accountId, expectedVersion: 1 }),
      ),
    );
    await createEnrollmentAndBind(accountId, 2);
    const sessionId = await insertAdminSession(accountId, 8);
    const reset = await asOwner(() =>
      test.database.transaction((tx) => controlledResetMfa(tx, { accountId, ttlMinutes: 30 })),
    );
    expect(reset.credentialVersion).toBe(3);
    const state = await asApp(() =>
      test.database.transaction((tx) => getMfaState(tx, accountId)),
    );
    expect(state?.totpSecretCiphertext).toBeNull();
    expect(state?.totpEnabledAt).toBeNull();
    const liveCodes = await test.database.query<{ n: number }>(
      'SELECT count(*)::int AS n FROM admin_mfa_recovery_code WHERE admin_account_id=$1 AND revoked_at IS NULL',
      [accountId],
    );
    expect(liveCodes.rows[0]?.n).toBe(0);
    const sessionRow = await test.database.query<{ revoked_at: Date | string | null }>(
      'SELECT revoked_at FROM admin_session WHERE id=$1',
      [sessionId],
    );
    expect(sessionRow.rows[0]?.revoked_at !== null).toBe(true);
    const init = await asApp(() =>
      test.database.transaction((tx) => getMfaInitialization(tx, accountId)),
    );
    expect(init?.credentialVersion).toBe(3);
    expect(init?.consumedAt).toBeNull();
  });
});
