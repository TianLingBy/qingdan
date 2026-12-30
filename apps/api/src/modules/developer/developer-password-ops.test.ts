import { randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestDatabase, type TestDatabase } from '../../testing/pglite.js';
import { DeveloperMfaKeyRing, generateTotpSecret } from './mfa-factors.js';
import { parseDeveloperPasswordCommand, resetDeveloperPassword } from './developer-password-ops.js';

let test: TestDatabase;

beforeAll(async () => {
  test = await createTestDatabase();
});

afterAll(async () => {
  await test?.database.close();
});

describe('开发者临时密码运维命令解析', () => {
  const id = randomUUID();
  const secret = '合成临时密码-正确9';

  it('接受固定 schema，ttl 默认 60 分钟', () => {
    const parsed = parseDeveloperPasswordCommand(
      JSON.stringify({ op: 'reset-temporary-password', adminAccountId: id, password: secret }),
    );
    expect(parsed).toEqual({
      op: 'reset-temporary-password',
      adminAccountId: id,
      password: secret,
      ttlMinutes: 60,
    });
    expect(
      parseDeveloperPasswordCommand(
        JSON.stringify({ op: 'reset-temporary-password', adminAccountId: id, password: secret, ttlMinutes: 30 }),
      ).ttlMinutes,
    ).toBe(30);
  });

  it('拒绝短密码、长密码、越界 TTL、非法 UUID、多余字段，且错误不回显密码', () => {
    const cases = [
      { op: 'reset-temporary-password', adminAccountId: id, password: 'short' },
      { op: 'reset-temporary-password', adminAccountId: id, password: 'x'.repeat(129) },
      { op: 'reset-temporary-password', adminAccountId: id, password: secret, ttlMinutes: 0 },
      { op: 'reset-temporary-password', adminAccountId: id, password: secret, ttlMinutes: 1441 },
      { op: 'reset-temporary-password', adminAccountId: 'not-uuid', password: secret },
      { op: 'reset-temporary-password', adminAccountId: id, password: secret, extra: 'x' },
      { op: 'bootstrap', adminAccountId: id, password: secret },
    ];
    for (const payload of cases) {
      let message = '';
      try {
        parseDeveloperPasswordCommand(JSON.stringify(payload));
      } catch (error) {
        message = error instanceof Error ? error.message : String(error);
      }
      expect(message).toContain('运维命令');
      expect(message).not.toContain(secret);
    }
  });
});

describe('开发者临时密码重置', () => {
  async function insertAdmin(phone: string, status: 'active' | 'disabled' = 'active'): Promise<string> {
    const id = randomUUID();
    await test.database.query(
      `INSERT INTO admin_account (id, name, phone, status) VALUES ($1, '合成管理员', $2, $3)`,
      [id, phone, status],
    );
    return id;
  }

  it('为已有启用开发者账号写入 scrypt 临时密码、置强制改密、撤销旧会话并脱敏审计', async () => {
    const adminId = await insertAdmin('13700000001');
    const sessionId = randomUUID();
    await test.database.query(
      `INSERT INTO admin_session (id, account_id, token_hash, expires_at)
       VALUES ($1, $2, 'hash-1', now() + interval '1 day')`,
      [sessionId, adminId],
    );
    const secret = '合成临时密码-正确9';
    const result = await resetDeveloperPassword(test.database, {
      adminAccountId: adminId,
      password: secret,
      ttlMinutes: 30,
    });
    expect(result.adminAccountId).toBe(adminId);
    expect(result.revokedSessions).toBe(1);
    expect(result.expiresAt.getTime()).toBeGreaterThan(Date.now());
    expect(result.credentialVersion).toBe(1);
    expect(result.mfaBindingPreserved).toBe(false);
    const { rows } = await test.database.query<{
      password_hash: string;
      must_change_password: boolean;
      password_expires_at: string;
    }>(
      `SELECT password_hash, must_change_password, password_expires_at
       FROM admin_password WHERE admin_account_id=$1`,
      [adminId],
    );
    expect(rows[0]?.password_hash).toMatch(/^scrypt\$/);
    expect(rows[0]?.password_hash).not.toContain(secret);
    expect(rows[0]?.must_change_password).toBe(true);
    expect(
      (
        await test.database.query(
          'SELECT 1 FROM admin_session WHERE id=$1 AND revoked_at IS NOT NULL',
          [sessionId],
        )
      ).rows,
    ).toHaveLength(1);
    const audit = await test.database.query<{ actor_id: string; changes: unknown }>(
      `SELECT actor_id, changes FROM audit_log WHERE action='api_integration.admin_account.password_reset'`,
    );
    expect(audit.rows).toHaveLength(1);
    expect(JSON.stringify(audit.rows)).not.toContain(secret);
    expect(JSON.stringify(audit.rows)).not.toContain(rows[0]!.password_hash);
    const mfaInit = await test.database.query<{
      credential_version: number;
      expires_at: Date | string;
      consumed_at: Date | string | null;
      password_expires_at: Date | string;
    }>(
      `SELECT i.credential_version, i.expires_at, i.consumed_at, p.password_expires_at
         FROM admin_mfa_initialization i
         JOIN admin_password p ON p.admin_account_id = i.admin_account_id
        WHERE i.admin_account_id=$1`,
      [adminId],
    );
    expect(mfaInit.rows[0]?.credential_version).toBe(1);
    expect(mfaInit.rows[0]?.consumed_at).toBeNull();
    const toMillis = (value: Date | string): number =>
      value instanceof Date ? value.getTime() : new Date(String(value)).getTime();
    expect(toMillis(mfaInit.rows[0]!.password_expires_at)).toBe(
      toMillis(mfaInit.rows[0]!.expires_at),
    );
    const exactSameExpiry = await test.database.query<{ equal: boolean }>(
      `SELECT p.password_expires_at = i.expires_at AS equal
         FROM admin_mfa_initialization i
         JOIN admin_password p ON p.admin_account_id = i.admin_account_id
        WHERE i.admin_account_id=$1`,
      [adminId],
    );
    expect(exactSameExpiry.rows[0]?.equal).toBe(true);
  });

  it('只允许启用中的已有开发者账号；停用/不存在拒绝', async () => {
    const disabled = await insertAdmin('13700000002', 'disabled');
    await expect(
      resetDeveloperPassword(test.database, { adminAccountId: disabled, password: '合成临时密码-正确9' }),
    ).rejects.toMatchObject({ code: 'STATE_CONFLICT' });
    await expect(
      resetDeveloperPassword(test.database, { adminAccountId: randomUUID(), password: '合成临时密码-正确9' }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  const RING = new DeveloperMfaKeyRing({
    activeVersion: 1,
    keys: [{ version: 1, key: randomBytes(32) }],
  });

  async function seedBoundState(
    adminId: string,
    options: { suspended?: boolean; pending?: boolean } = {},
  ): Promise<{ ciphertext: string; batchId: string; recoveryIds: string[]; challengeId: string }> {
    const secret = generateTotpSecret();
    const ciphertext = RING.encryptSecret(secret, { accountId: adminId, version: 1 });
    await test.database.query(
      `INSERT INTO admin_mfa_state
         (admin_account_id, credential_version, totp_secret_ciphertext, totp_key_version,
          totp_binding_version, totp_enabled_at, totp_suspended_at)
       VALUES ($1, 1, $2, 1, 1, now(), CASE WHEN $3 THEN now() ELSE NULL END)`,
      [adminId, ciphertext, options.suspended === true],
    );
    const batchId = randomUUID();
    const recoveryIds = [randomUUID(), randomUUID()];
    for (const [index, id] of recoveryIds.entries()) {
      await test.database.query(
        `INSERT INTO admin_mfa_recovery_code (id, admin_account_id, batch_id, code_hash)
         VALUES ($1, $2, $3, $4)`,
        [id, adminId, batchId, `scrypt$synthetic-bound-hash-${index}`],
      );
    }
    const challengeHash = randomBytes(32).toString('hex');
    const browserHash = randomBytes(32).toString('hex');
    await test.database.query(
      `INSERT INTO admin_mfa_challenge
         (token_hash, admin_account_id, credential_version, purpose, origin, browser_hash, expires_at)
       VALUES ($1, $2, 1, 'enrollment', $3, $4, now() + interval '5 minutes')`,
      [challengeHash, adminId, options.suspended === true ? 'recovery' : 'standard', browserHash],
    );
    if (options.pending === true) {
      const pendingCipher = RING.encryptSecret(secret, { accountId: adminId, version: 2 });
      await test.database.query(
        `INSERT INTO admin_mfa_enrollment
           (admin_account_id, pending_secret_ciphertext, pending_key_version, pending_binding_version,
            credential_version, challenge_token_hash)
         VALUES ($1, $2, 1, 2, 1, $3)`,
        [adminId, pendingCipher, challengeHash],
      );
    }
    return { ciphertext, batchId, recoveryIds, challengeId: challengeHash };
  }

  it('绑定后普通密码重置保留验证器密文/绑定版本与恢复码，推进凭据版本并撤销会话/挑战/待绑定', async () => {
    const adminId = await insertAdmin('13700000101');
    const seeded = await seedBoundState(adminId, { pending: true });
    const sessionId = randomUUID();
    await test.database.query(
      `INSERT INTO admin_session (id, account_id, token_hash, expires_at)
       VALUES ($1, $2, 'hash-bound-1', now() + interval '1 day')`,
      [sessionId, adminId],
    );
    const beforeRecovery = await test.database.query<{
      id: string;
      code_hash: string;
      consumed_at: Date | string | null;
      revoked_at: Date | string | null;
      batch_id: string;
    }>(
      'SELECT id, code_hash, consumed_at, revoked_at, batch_id FROM admin_mfa_recovery_code WHERE admin_account_id=$1 ORDER BY id',
      [adminId],
    );
    const result = await resetDeveloperPassword(test.database, {
      adminAccountId: adminId,
      password: '合成绑定后临时密码-9',
      ttlMinutes: 30,
    });
    expect(result.credentialVersion).toBe(2);
    expect(result.mfaBindingPreserved).toBe(true);
    expect(result.revokedSessions).toBe(1);
    const state = await test.database.query<{
      credential_version: number;
      totp_secret_ciphertext: string;
      totp_key_version: number;
      totp_binding_version: number;
      totp_enabled_at: Date | string | null;
      totp_suspended_at: Date | string | null;
    }>(
      `SELECT credential_version, totp_secret_ciphertext, totp_key_version, totp_binding_version,
              totp_enabled_at, totp_suspended_at
         FROM admin_mfa_state WHERE admin_account_id=$1`,
      [adminId],
    );
    expect(state.rows[0]?.credential_version).toBe(2);
    expect(state.rows[0]?.totp_secret_ciphertext === seeded.ciphertext).toBe(true);
    expect(state.rows[0]?.totp_key_version).toBe(1);
    expect(state.rows[0]?.totp_binding_version).toBe(1);
    expect(state.rows[0]?.totp_enabled_at !== null).toBe(true);
    expect(state.rows[0]?.totp_suspended_at).toBeNull();
    const afterRecovery = await test.database.query(
      'SELECT id, code_hash, consumed_at, revoked_at, batch_id FROM admin_mfa_recovery_code WHERE admin_account_id=$1 ORDER BY id',
      [adminId],
    );
    expect(afterRecovery.rows).toEqual(beforeRecovery.rows);
    expect(
      (await test.database.query('SELECT 1 FROM admin_mfa_initialization WHERE admin_account_id=$1', [adminId])).rows,
    ).toHaveLength(0);
    expect(
      (
        await test.database.query(
          'SELECT 1 FROM admin_mfa_challenge WHERE admin_account_id=$1 AND revoked_at IS NOT NULL',
          [adminId],
        )
      ).rows,
    ).toHaveLength(1);
    expect(
      (await test.database.query('SELECT 1 FROM admin_mfa_enrollment WHERE admin_account_id=$1', [adminId])).rows,
    ).toHaveLength(0);
    expect(
      (await test.database.query('SELECT 1 FROM admin_session WHERE id=$1 AND revoked_at IS NOT NULL', [sessionId])).rows,
    ).toHaveLength(1);
    const password = await test.database.query<{ password_hash: string; must_change_password: boolean }>(
      'SELECT password_hash, must_change_password FROM admin_password WHERE admin_account_id=$1',
      [adminId],
    );
    expect(password.rows[0]?.password_hash.startsWith('scrypt$')).toBe(true);
    expect(password.rows[0]?.must_change_password).toBe(true);
    const audit = await test.database.query<{ changes: unknown }>(
      `SELECT changes FROM audit_log WHERE action='api_integration.admin_account.password_reset' AND object_id=$1`,
      [adminId],
    );
    expect(audit.rows).toHaveLength(1);
    expect(JSON.stringify(audit.rows)).not.toContain('合成绑定后临时密码-9');
    expect(JSON.stringify(audit.rows)).not.toContain(password.rows[0]!.password_hash);
    expect(audit.rows[0]?.changes).toMatchObject({ mfaBindingPreserved: true, credentialVersion: 2 });
  });

  it('暂停恢复状态普通密码重置不得自动改回未绑定，保留旧绑定/暂停标记/恢复码', async () => {
    const adminId = await insertAdmin('13700000102');
    const seeded = await seedBoundState(adminId, { suspended: true, pending: true });
    const snapshotRecovery = await test.database.query(
      'SELECT id, code_hash, consumed_at, revoked_at FROM admin_mfa_recovery_code WHERE admin_account_id=$1 ORDER BY id',
      [adminId],
    );
    const result = await resetDeveloperPassword(test.database, {
      adminAccountId: adminId,
      password: '合成暂停重置密码-9',
      ttlMinutes: 30,
    });
    expect(result.mfaBindingPreserved).toBe(true);
    expect(result.credentialVersion).toBe(2);
    const state = await test.database.query<{
      credential_version: number;
      totp_secret_ciphertext: string;
      totp_binding_version: number;
      totp_enabled_at: Date | string | null;
      totp_suspended_at: Date | string | null;
    }>(
      `SELECT credential_version, totp_secret_ciphertext, totp_binding_version,
              totp_enabled_at, totp_suspended_at
         FROM admin_mfa_state WHERE admin_account_id=$1`,
      [adminId],
    );
    expect(state.rows[0]?.credential_version).toBe(2);
    expect(state.rows[0]?.totp_secret_ciphertext === seeded.ciphertext).toBe(true);
    expect(state.rows[0]?.totp_binding_version).toBe(1);
    expect(state.rows[0]?.totp_enabled_at !== null).toBe(true);
    expect(state.rows[0]?.totp_suspended_at !== null).toBe(true);
    expect(
      (await test.database.query('SELECT 1 FROM admin_mfa_initialization WHERE admin_account_id=$1', [adminId])).rows,
    ).toHaveLength(0);
    const recoveryAfter = await test.database.query(
      'SELECT id, code_hash, consumed_at, revoked_at FROM admin_mfa_recovery_code WHERE admin_account_id=$1 ORDER BY id',
      [adminId],
    );
    expect(recoveryAfter.rows).toEqual(snapshotRecovery.rows);
    expect(
      (await test.database.query('SELECT 1 FROM admin_mfa_enrollment WHERE admin_account_id=$1', [adminId])).rows,
    ).toHaveLength(0);
  });

  it('审计失败时普通重置全回滚：密码、受控初始化、状态与旧会话均不改变', async () => {
    const adminId = await insertAdmin('13700000103');
    const sessionId = randomUUID();
    await test.database.query(
      `INSERT INTO admin_session (id, account_id, token_hash, expires_at)
       VALUES ($1, $2, 'hash-audit-rollback', now() + interval '1 day')`,
      [sessionId, adminId],
    );
    const action = 'api_integration.admin_account.password_reset';
    await test.database.exec(`
      CREATE OR REPLACE FUNCTION public._test_fail_mfa_audit() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.action = '${action}' THEN RAISE EXCEPTION 'AUDIT_FAIL'; END IF;
        RETURN NEW;
      END;
      $$;
      CREATE TRIGGER _test_fail_mfa_audit_trg BEFORE INSERT ON public.audit_log
        FOR EACH ROW EXECUTE FUNCTION public._test_fail_mfa_audit();
    `);
    try {
      await expect(
        resetDeveloperPassword(test.database, {
          adminAccountId: adminId,
          password: '合成审计回滚密码-9',
          ttlMinutes: 30,
        }),
      ).rejects.toThrow(/AUDIT_FAIL/);
    } finally {
      await test.database.exec(`
        DROP TRIGGER IF EXISTS _test_fail_mfa_audit_trg ON public.audit_log;
        DROP FUNCTION IF EXISTS public._test_fail_mfa_audit();
      `);
    }
    expect(
      (await test.database.query('SELECT 1 FROM admin_password WHERE admin_account_id=$1', [adminId])).rows,
    ).toHaveLength(0);
    expect(
      (await test.database.query('SELECT 1 FROM admin_mfa_state WHERE admin_account_id=$1', [adminId])).rows,
    ).toHaveLength(0);
    expect(
      (await test.database.query('SELECT 1 FROM admin_mfa_initialization WHERE admin_account_id=$1', [adminId])).rows,
    ).toHaveLength(0);
    expect(
      (await test.database.query('SELECT 1 FROM admin_session WHERE id=$1 AND revoked_at IS NULL', [sessionId])).rows,
    ).toHaveLength(1);
  });
});
