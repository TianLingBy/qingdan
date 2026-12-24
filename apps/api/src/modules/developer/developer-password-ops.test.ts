import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestDatabase, type TestDatabase } from '../../testing/pglite.js';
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
});
