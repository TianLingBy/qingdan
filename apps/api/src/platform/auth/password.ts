import { randomBytes, scrypt as scryptCallback, timingSafeEqual } from 'node:crypto';

/**
 * 员工内测密码哈希（Node 标准库 scrypt，无新增依赖）。
 *
 * 存储格式：`scrypt$N$r$p$saltHex$hashHex`（参数随哈希保存，校验时按原参数重算）。
 * 参数固定 32768 / 8 / 1、16 字节随机盐、64 字节输出；校验只接受这个格式且参数在安全范围内，
 * 损坏或越界的哈希一律返回 false（不抛错，避免把库里的脏数据变成 500）。
 */
export const SCRYPT_N = 32768;
export const SCRYPT_R = 8;
export const SCRYPT_P = 1;
const SALT_BYTES = 16;
const KEY_BYTES = 64;
const STORED_PATTERN = /^scrypt\$(\d+)\$(\d+)\$(\d+)\$([0-9a-f]{32,128})\$([0-9a-f]{64,256})$/;
const MAX_N = 1 << 17;
const MAX_R = 32;
const MAX_P = 16;

function derive(
  password: string,
  salt: Buffer,
  keyBytes: number,
  params: { N: number; r: number; p: number },
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const maxmem = Math.max(64 * 1024 * 1024, 256 * params.N * params.r);
    scryptCallback(
      password,
      salt,
      keyBytes,
      { N: params.N, r: params.r, p: params.p, maxmem },
      (error, key) => (error ? reject(error) : resolve(key)),
    );
  });
}

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(SALT_BYTES);
  const key = await derive(password, salt, KEY_BYTES, {
    N: SCRYPT_N,
    r: SCRYPT_R,
    p: SCRYPT_P,
  });
  return `scrypt$${SCRYPT_N}$${SCRYPT_R}$${SCRYPT_P}$${salt.toString('hex')}$${key.toString('hex')}`;
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const match = STORED_PATTERN.exec(stored);
  if (!match) return false;

  const N = Number(match[1]);
  const r = Number(match[2]);
  const p = Number(match[3]);
  if (!Number.isInteger(N) || !Number.isInteger(r) || !Number.isInteger(p)) return false;
  if (N < 1024 || N > MAX_N || (N & (N - 1)) !== 0) return false;
  if (r < 1 || r > MAX_R || p < 1 || p > MAX_P) return false;

  const salt = Buffer.from(match[4]!, 'hex');
  const expected = Buffer.from(match[5]!, 'hex');
  if (salt.length < SALT_BYTES || expected.length < 32) return false;

  try {
    const actual = await derive(password, salt, expected.length, { N, r, p });
    return actual.length === expected.length && timingSafeEqual(actual, expected);
  } catch {
    return false;
  }
}

/**
 * 不存在的账号也做一次同成本校验，避免用响应耗时枚举手机号是否存在。
 * 该哈希只用于加时，不对应任何可用凭据。
 */
export const DUMMY_PASSWORD_HASH =
  'scrypt$32768$8$1$00000000000000000000000000000000$00000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000';
