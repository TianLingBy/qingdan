import { describe, expect, it } from 'vitest';
import { hashPassword, verifyPassword } from './password.js';

/**
 * 员工内测密码哈希（scrypt）：
 *   - 不存明文、每次随机盐；
 *   - 仅接受本模块产出的参数格式，损坏/越界的哈希一律返回 false，不抛错。
 */
describe('员工内测密码哈希', () => {
  it('scrypt 哈希不含明文、每次盐不同、可校验', async () => {
    const first = await hashPassword('Temp-Pass-1234');
    const second = await hashPassword('Temp-Pass-1234');

    expect(first).toMatch(/^scrypt\$32768\$8\$1\$[0-9a-f]{32}\$[0-9a-f]{128}$/);
    expect(first).not.toContain('Temp-Pass-1234');
    expect(second).not.toBe(first);

    await expect(verifyPassword('Temp-Pass-1234', first)).resolves.toBe(true);
    await expect(verifyPassword('Temp-Pass-1235', first)).resolves.toBe(false);
  });

  it('损坏或参数越界的哈希一律返回 false，不抛错', async () => {
    const bad = [
      '',
      'plain-text',
      'scrypt$32768$8$1$abcd$abcd',
      'scrypt$999999999$8$1$00000000000000000000000000000000$' + '0'.repeat(128),
      'scrypt$32768$8$1$zzzz$' + '0'.repeat(128),
    ];
    for (const stored of bad) {
      await expect(verifyPassword('anything', stored)).resolves.toBe(false);
    }
  });
});
