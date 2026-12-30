import { randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestDatabase, type TestDatabase } from '../../testing/pglite.js';
import { DeveloperMfaKeyRing, generateTotpSecret } from './mfa-factors.js';
import {
  parseDeveloperMfaResetCommand,
  resetDeveloperMfaAndPassword,
} from './developer-mfa-reset-ops.js';
import { parseDeveloperPasswordCommand } from './developer-password-ops.js';

let test: TestDatabase;

beforeAll(async () => {
  test = await createTestDatabase();
});

afterAll(async () => {
  await test?.database.close();
});

describe('开发者人工核验重置 MFA 运维命令解析', () => {
  const id = randomUUID();
  const secret = '合成人工重置密码-正确9';

  it('必须有独立 op 与显式确认短语，ttl 默认 60 分钟', () => {
    const parsed = parseDeveloperMfaResetCommand(
      JSON.stringify({
        op: 'reset-mfa',
        adminAccountId: id,
        password: secret,
        confirm: 'RESET-MFA',
      }),
    );
    expect(parsed).toEqual({
      op: 'reset-mfa',
      adminAccountId: id,
      password: secret,
      ttlMinutes: 60,
      confirm: 'RESET-MFA',
    });
    expect(
      parseDeveloperMfaResetCommand(
        JSON.stringify({
          op: 'reset-mfa',
          adminAccountId: id,
          password: secret,
          ttlMinutes: 15,
          confirm: 'RESET-MFA',
        }),
      ).ttlMinutes,
    ).toBe(15);
    expect(() =>
      parseDeveloperPasswordCommand(
        JSON.stringify({
          op: 'reset-mfa',
          adminAccountId: id,
          password: secret,
          confirm: 'RESET-MFA',
        }),
      ),
    ).toThrow(/运维命令/);
  });

  it('拒绝缺少/错误确认、短长密码、越界 TTL、非法 UUID、多余字段与普通重置 op，且不回显密码', () => {
    const cases = [
      { op: 'reset-mfa', adminAccountId: id, password: secret },
      { op: 'reset-mfa', adminAccountId: id, password: secret, confirm: true },
      { op: 'reset-mfa', adminAccountId: id, password: secret, confirm: 'reset-mfa' },
      { op: 'reset-mfa', adminAccountId: id, password: 'short', confirm: 'RESET-MFA' },
      { op: 'reset-mfa', adminAccountId: id, password: 'x'.repeat(129), confirm: 'RESET-MFA' },
      { op: 'reset-mfa', adminAccountId: id, password: secret, confirm: 'RESET-MFA', ttlMinutes: 0 },
      { op: 'reset-mfa', adminAccountId: id, password: secret, confirm: 'RESET-MFA', ttlMinutes: 1441 },
      { op: 'reset-mfa', adminAccountId: 'not-uuid', password: secret, confirm: 'RESET-MFA' },
      { op: 'reset-mfa', adminAccountId: id, password: secret, confirm: 'RESET-MFA', extra: 'x' },
      {
        op: 'reset-temporary-password',
        adminAccountId: id,
        password: secret,
        confirm: 'RESET-MFA',
      },
    ];
    for (const payload of cases) {
      let message = '';
      try {
        parseDeveloperMfaResetCommand(JSON.stringify(payload));
      } catch (error) {
        message = error instanceof Error ? error.message : String(error);
      }
      expect(message).toContain('运维命令');
      expect(message).not.toContain(secret);
    }
  });
});

describe('开发者人工核验重置 MFA 与密码', () => {
  const RING = new DeveloperMfaKeyRing({
    activeVersion: 1,
    keys: [{ version: 1, key: randomBytes(32) }],
  });

  async function insertAdmin(phone: string, status: 'active' | 'disabled' = 'active'): Promise<string> {
    const id = randomUUID();
    await test.database.query(
      `INSERT INTO admin_account (id, name, phone, status) VALUES ($1, '合成管理员', $2, $3)`,
      [id, phone, status],
    );
    return id;
  }

  async function seedBoundAccount(adminId: string): Promise<{
    ciphertext: string;
    challengeHash: string;
    sessionId: string;
  }> {
    const secret = generateTotpSecret();
    const ciphertext = RING.encryptSecret(secret, { accountId: adminId, version: 1 });
    await test.database.query(
      `INSERT INTO admin_mfa_state
         (admin_account_id, credential_version, totp_secret_ciphertext, totp_key_version,
          totp_binding_version, totp_enabled_at, last_used_step)
       VALUES ($1, 1, $2, 1, 1, now(), 42)`,
      [adminId, ciphertext],
    );
    await test.database.query(
      `INSERT INTO admin_mfa_initialization
         (admin_account_id, credential_version, expires_at, consumed_at)
       VALUES ($1, 1, now() + interval '1 hour', now())`,
      [adminId],
    );
    const batchId = randomUUID();
    for (const index of [0, 1]) {
      await test.database.query(
        `INSERT INTO admin_mfa_recovery_code (id, admin_account_id, batch_id, code_hash)
         VALUES ($1, $2, $3, $4)`,
        [randomUUID(), adminId, batchId, `scrypt$synthetic-mfa-reset-hash-${index}`],
      );
    }
    const challengeHash = randomBytes(32).toString('hex');
    const browserHash = randomBytes(32).toString('hex');
    await test.database.query(
      `INSERT INTO admin_mfa_challenge
         (token_hash, admin_account_id, credential_version, purpose, origin, browser_hash, expires_at)
       VALUES ($1, $2, 1, 'totp_verify', 'standard', $3, now() + interval '5 minutes')`,
      [challengeHash, adminId, browserHash],
    );
    const pendingCipher = RING.encryptSecret(secret, { accountId: adminId, version: 2 });
    await test.database.query(
      `INSERT INTO admin_mfa_enrollment
         (admin_account_id, pending_secret_ciphertext, pending_key_version, pending_binding_version,
          credential_version, challenge_token_hash)
       VALUES ($1, $2, 1, 2, 1, $3)`,
      [adminId, pendingCipher, challengeHash],
    );
    const sessionId = randomUUID();
    await test.database.query(
      `INSERT INTO admin_session (id, account_id, token_hash, expires_at)
       VALUES ($1, $2, $3, now() + interval '1 day')`,
      [sessionId, adminId, randomBytes(32).toString('hex')],
    );
    return { ciphertext, challengeHash, sessionId };
  }

  it('仅经显式确认的独立命令同事务重置密码、清旧绑定/恢复码/会话/挑战并重新初始化首登授权', async () => {
    const adminId = await insertAdmin('13700000201');
    const seeded = await seedBoundAccount(adminId);
    const secret = '合成人工重置密码-正确9';
    const result = await resetDeveloperMfaAndPassword(test.database, {
      adminAccountId: adminId,
      password: secret,
      ttlMinutes: 30,
      confirm: 'RESET-MFA',
    });
    expect(result.adminAccountId).toBe(adminId);
    expect(result.mfaReset).toBe(true);
    expect(result.credentialVersion).toBe(2);
    expect(result.revokedSessions).toBe(1);
    expect(result.expiresAt.getTime()).toBeGreaterThan(Date.now());

    const password = await test.database.query<{
      password_hash: string;
      must_change_password: boolean;
      password_expires_at: Date | string;
    }>(
      'SELECT password_hash, must_change_password, password_expires_at FROM admin_password WHERE admin_account_id=$1',
      [adminId],
    );
    expect(password.rows[0]?.password_hash).toMatch(/^scrypt\$/);
    expect(password.rows[0]?.password_hash).not.toContain(secret);
    expect(password.rows[0]?.must_change_password).toBe(true);

    const state = await test.database.query<{
      credential_version: number;
      totp_secret_ciphertext: string | null;
      totp_key_version: number | null;
      totp_binding_version: number | null;
      totp_enabled_at: Date | string | null;
      totp_suspended_at: Date | string | null;
      last_used_step: string | number | null;
    }>(
      `SELECT credential_version, totp_secret_ciphertext, totp_key_version, totp_binding_version,
              totp_enabled_at, totp_suspended_at, last_used_step
         FROM admin_mfa_state WHERE admin_account_id=$1`,
      [adminId],
    );
    expect(state.rows[0]?.credential_version).toBe(2);
    expect(state.rows[0]?.totp_secret_ciphertext).toBeNull();
    expect(state.rows[0]?.totp_key_version).toBeNull();
    expect(state.rows[0]?.totp_binding_version).toBeNull();
    expect(state.rows[0]?.totp_enabled_at).toBeNull();
    expect(state.rows[0]?.totp_suspended_at).toBeNull();
    expect(state.rows[0]?.last_used_step).toBeNull();

    const init = await test.database.query<{
      credential_version: number;
      expires_at: Date | string;
      consumed_at: Date | string | null;
    }>(
      'SELECT credential_version, expires_at, consumed_at FROM admin_mfa_initialization WHERE admin_account_id=$1',
      [adminId],
    );
    expect(init.rows[0]?.credential_version).toBe(2);
    expect(init.rows[0]?.consumed_at).toBeNull();
    const toMillis = (value: Date | string): number =>
      value instanceof Date ? value.getTime() : new Date(String(value)).getTime();
    expect(toMillis(password.rows[0]!.password_expires_at)).toBe(
      toMillis(init.rows[0]!.expires_at),
    );
    expect(toMillis(init.rows[0]!.expires_at)).toBe(result.expiresAt.getTime());
    const exactSameExpiry = await test.database.query<{ equal: boolean }>(
      `SELECT p.password_expires_at = i.expires_at AS equal
         FROM admin_mfa_initialization i
         JOIN admin_password p ON p.admin_account_id = i.admin_account_id
        WHERE i.admin_account_id=$1`,
      [adminId],
    );
    expect(exactSameExpiry.rows[0]?.equal).toBe(true);

    const liveRecovery = await test.database.query<{ n: number }>(
      'SELECT count(*)::int AS n FROM admin_mfa_recovery_code WHERE admin_account_id=$1 AND consumed_at IS NULL AND revoked_at IS NULL',
      [adminId],
    );
    expect(liveRecovery.rows[0]?.n).toBe(0);
    const revokedRecovery = await test.database.query<{ n: number }>(
      'SELECT count(*)::int AS n FROM admin_mfa_recovery_code WHERE admin_account_id=$1 AND revoked_at IS NOT NULL',
      [adminId],
    );
    expect(revokedRecovery.rows[0]?.n).toBe(2);
    expect(
      (
        await test.database.query(
          'SELECT 1 FROM admin_mfa_challenge WHERE token_hash=$1 AND revoked_at IS NOT NULL',
          [seeded.challengeHash],
        )
      ).rows,
    ).toHaveLength(1);
    expect(
      (await test.database.query('SELECT 1 FROM admin_mfa_enrollment WHERE admin_account_id=$1', [adminId])).rows,
    ).toHaveLength(0);
    expect(
      (
        await test.database.query(
          'SELECT 1 FROM admin_session WHERE id=$1 AND revoked_at IS NOT NULL',
          [seeded.sessionId],
        )
      ).rows,
    ).toHaveLength(1);
    const audit = await test.database.query<{ changes: unknown; action: string }>(
      `SELECT action, changes FROM audit_log WHERE action='api_integration.admin_account.mfa_reset' AND object_id=$1`,
      [adminId],
    );
    expect(audit.rows).toHaveLength(1);
    expect(JSON.stringify(audit.rows)).not.toContain(secret);
    expect(JSON.stringify(audit.rows)).not.toContain(password.rows[0]!.password_hash);
    expect(audit.rows[0]?.changes).toMatchObject({
      mfaReset: true,
      mustChange: true,
      credentialVersion: 2,
      revokedSessions: 1,
    });
    expect(JSON.stringify(audit.rows)).not.toContain(seeded.ciphertext);
  });

  it('只允许启用中的明确账号，且显式确认在函数入口拒绝；失败不产生任何变更', async () => {
    const disabled = await insertAdmin('13700000202', 'disabled');
    await expect(
      resetDeveloperMfaAndPassword(test.database, {
        adminAccountId: disabled,
        password: '合成人工重置密码-正确9',
        confirm: 'RESET-MFA',
      }),
    ).rejects.toMatchObject({ code: 'STATE_CONFLICT' });
    await expect(
      resetDeveloperMfaAndPassword(test.database, {
        adminAccountId: randomUUID(),
        password: '合成人工重置密码-正确9',
        confirm: 'RESET-MFA',
      }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    const active = await insertAdmin('13700000203');
    await expect(
      resetDeveloperMfaAndPassword(test.database, {
        adminAccountId: active,
        password: '合成人工重置密码-正确9',
        confirm: 'WRONG' as 'RESET-MFA',
      }),
    ).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
    expect(
      (await test.database.query('SELECT 1 FROM admin_password WHERE admin_account_id=$1', [active])).rows,
    ).toHaveLength(0);
    expect(
      (await test.database.query('SELECT 1 FROM admin_mfa_state WHERE admin_account_id=$1', [active])).rows,
    ).toHaveLength(0);
    const audit = await test.database.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM audit_log
        WHERE action='api_integration.admin_account.mfa_reset' AND object_id=$1`,
      [active],
    );
    expect(audit.rows[0]?.n).toBe(0);
  });

  it('审计失败时人工重置整笔回滚：密码、绑定、恢复码、会话、挑战与初始化均不变', async () => {
    const adminId = await insertAdmin('13700000204');
    const seeded = await seedBoundAccount(adminId);
    const beforeRecovery = await test.database.query(
      'SELECT id, code_hash, consumed_at, revoked_at FROM admin_mfa_recovery_code WHERE admin_account_id=$1 ORDER BY id',
      [adminId],
    );
    const beforeInit = await test.database.query(
      'SELECT credential_version, expires_at, consumed_at FROM admin_mfa_initialization WHERE admin_account_id=$1',
      [adminId],
    );
    const action = 'api_integration.admin_account.mfa_reset';
    await test.database.exec(`
      CREATE OR REPLACE FUNCTION public._test_fail_mfa_reset_audit() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.action = '${action}' THEN RAISE EXCEPTION 'AUDIT_FAIL'; END IF;
        RETURN NEW;
      END;
      $$;
      CREATE TRIGGER _test_fail_mfa_reset_audit_trg BEFORE INSERT ON public.audit_log
        FOR EACH ROW EXECUTE FUNCTION public._test_fail_mfa_reset_audit();
    `);
    try {
      await expect(
        resetDeveloperMfaAndPassword(test.database, {
          adminAccountId: adminId,
          password: '合成回滚人工重置密码-9',
          confirm: 'RESET-MFA',
        }),
      ).rejects.toThrow(/AUDIT_FAIL/);
    } finally {
      await test.database.exec(`
        DROP TRIGGER IF EXISTS _test_fail_mfa_reset_audit_trg ON public.audit_log;
        DROP FUNCTION IF EXISTS public._test_fail_mfa_reset_audit();
      `);
    }
    expect(
      (await test.database.query('SELECT 1 FROM admin_password WHERE admin_account_id=$1', [adminId])).rows,
    ).toHaveLength(0);
    const state = await test.database.query<{
      credential_version: number;
      totp_secret_ciphertext: string;
      totp_binding_version: number;
      totp_enabled_at: Date | string | null;
    }>(
      `SELECT credential_version, totp_secret_ciphertext, totp_binding_version, totp_enabled_at
         FROM admin_mfa_state WHERE admin_account_id=$1`,
      [adminId],
    );
    expect(state.rows[0]?.credential_version).toBe(1);
    expect(state.rows[0]?.totp_secret_ciphertext === seeded.ciphertext).toBe(true);
    expect(state.rows[0]?.totp_binding_version).toBe(1);
    expect(state.rows[0]?.totp_enabled_at !== null).toBe(true);
    expect(
      (
        await test.database.query(
          'SELECT id, code_hash, consumed_at, revoked_at FROM admin_mfa_recovery_code WHERE admin_account_id=$1 ORDER BY id',
          [adminId],
        )
      ).rows,
    ).toEqual(beforeRecovery.rows);
    expect(
      (
        await test.database.query(
          'SELECT credential_version, expires_at, consumed_at FROM admin_mfa_initialization WHERE admin_account_id=$1',
          [adminId],
        )
      ).rows,
    ).toEqual(beforeInit.rows);
    expect(
      (
        await test.database.query(
          'SELECT 1 FROM admin_mfa_challenge WHERE token_hash=$1 AND revoked_at IS NULL',
          [seeded.challengeHash],
        )
      ).rows,
    ).toHaveLength(1);
    expect(
      (await test.database.query('SELECT 1 FROM admin_mfa_enrollment WHERE admin_account_id=$1', [adminId])).rows,
    ).toHaveLength(1);
    expect(
      (
        await test.database.query(
          'SELECT 1 FROM admin_session WHERE id=$1 AND revoked_at IS NULL',
          [seeded.sessionId],
        )
      ).rows,
    ).toHaveLength(1);
    expect(
      (
        await test.database.query(
          `SELECT 1 FROM audit_log WHERE action='api_integration.admin_account.mfa_reset' AND object_id=$1`,
          [adminId],
        )
      ).rows,
    ).toHaveLength(0);
  });
});
