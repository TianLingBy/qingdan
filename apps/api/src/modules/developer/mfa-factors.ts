import {
  DEVELOPER_MFA_RECOVERY_CODE_COUNT,
  DEVELOPER_MFA_TOTP_DIGITS,
  DEVELOPER_MFA_TOTP_PERIOD_SECONDS,
  DEVELOPER_MFA_TOTP_WINDOW_STEPS,
} from '@qingdan/contracts';
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import { Secret, TOTP } from 'otpauth';
import { z } from 'zod';
import { hashPassword, verifyPassword } from '../../platform/auth/password.js';

/**
 * #659 运维双重验证因子库（阶段 2）：
 *
 * - TOTP 使用维护中的标准 `otpauth` 库（SHA1 / 6 位 / 30 秒 / 相邻一步，保留前导零）；
 * - 恢复码 10 条独立高熵随机值，只存不可逆校验值（复用标准库 scrypt 哈希）；
 * - 版本化主密钥文件仅在服务端加载；TOTP 密钥用标准 AES-256-GCM 认证加密，
 *   AAD 绑定账号与版本，密文自带密钥版本；错误密钥/缺失版本一律失败，绝不回退明文或其它密钥；
 * - 密钥文件受限读取（普通文件、大小上限、POSIX 权限检查、严格 schema、32 字节密钥）；
 * - 所有错误只暴露固定错误码，不包含密钥、密文、明文或恢复码。
 */

const TOTP_ALGORITHM = 'SHA1';
const DEFAULT_TOTP_ISSUER = '轻单运维';
const TOTP_SECRET_PATTERN = /^[A-Z2-7]+=*$/;
const TOTP_CODE_PATTERN = /^\d{6}$/;
const MAX_SAFE_TIME_MS = 8_640_000_000_000_000;

const RECOVERY_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const RECOVERY_GROUPS = 4;
const RECOVERY_GROUP_LENGTH = 4;
const RECOVERY_ENCODED_LENGTH = RECOVERY_GROUPS * RECOVERY_GROUP_LENGTH;
const RECOVERY_NORMALIZED_PATTERN = /^[A-Z0-9]{8,64}$/;

const KEY_BYTES = 32;
const KEY_FILE_MAX_BYTES = 16 * 1024;
const KEY_FILE_MAX_VERSIONS = 16;
const KEY_FILE_SCHEMA_VERSION = 1;
const KEY_BASE64_PATTERN = /^[A-Za-z0-9+/]+={0,2}$/;
const ENVELOPE_PREFIX = 'qdmfa1';
const ENVELOPE_MAX_LENGTH = 8 * 1024;
const IV_BYTES = 12;
const AUTH_TAG_BYTES = 16;
const BASE64URL_PATTERN = /^[A-Za-z0-9_-]+$/;
const MAX_SECRET_CHARS = 512;
const MAX_BINDING_ACCOUNT_CHARS = 128;

export type DeveloperMfaFactorErrorCode =
  | 'MFA_KEY_FILE_UNAVAILABLE'
  | 'MFA_KEY_FILE_INVALID'
  | 'MFA_KEY_UNAVAILABLE'
  | 'MFA_INVALID_SECRET'
  | 'MFA_INVALID_BINDING'
  | 'MFA_DECRYPT_FAILED'
  | 'MFA_INVALID_RECOVERY_CODE';

export class DeveloperMfaFactorError extends Error {
  readonly code: DeveloperMfaFactorErrorCode;

  constructor(code: DeveloperMfaFactorErrorCode, message: string) {
    super(message);
    this.name = 'DeveloperMfaFactorError';
    this.code = code;
  }
}

export interface TotpEnrollment {
  readonly secret: string;
  readonly otpauthUri: string;
}

function validateTotpSecret(secret: unknown): string {
  if (
    typeof secret !== 'string' ||
    secret.length < 16 ||
    secret.length > 128 ||
    !TOTP_SECRET_PATTERN.test(secret)
  ) {
    throw new DeveloperMfaFactorError('MFA_INVALID_SECRET', 'TOTP 密钥不合法');
  }
  try {
    Secret.fromBase32(secret);
  } catch {
    throw new DeveloperMfaFactorError('MFA_INVALID_SECRET', 'TOTP 密钥不合法');
  }
  return secret;
}

function requireLabel(value: unknown, field: string): string {
  if (typeof value !== 'string') {
    throw new DeveloperMfaFactorError('MFA_INVALID_BINDING', `${field} 不合法`);
  }
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_BINDING_ACCOUNT_CHARS) {
    throw new DeveloperMfaFactorError('MFA_INVALID_BINDING', `${field} 不合法`);
  }
  return trimmed;
}

export function generateTotpSecret(): string {
  return Secret.fromHex(randomBytes(20).toString('hex')).base32;
}

export function buildTotpUri(input: {
  readonly secret: string;
  readonly issuer?: string;
  readonly accountLabel: string;
}): string {
  const secret = validateTotpSecret(input.secret);
  const issuer = requireLabel(input.issuer ?? DEFAULT_TOTP_ISSUER, 'issuer');
  const label = requireLabel(input.accountLabel, 'accountLabel');
  return new TOTP({
    issuer,
    label,
    issuerInLabel: true,
    secret: Secret.fromBase32(secret),
    algorithm: TOTP_ALGORITHM,
    digits: DEVELOPER_MFA_TOTP_DIGITS,
    period: DEVELOPER_MFA_TOTP_PERIOD_SECONDS,
  }).toString();
}

export function createTotpEnrollment(input: {
  readonly issuer?: string;
  readonly accountLabel: string;
  readonly secret?: string;
}): TotpEnrollment {
  const secret = input.secret === undefined ? generateTotpSecret() : validateTotpSecret(input.secret);
  return {
    secret,
    otpauthUri: buildTotpUri({
      secret,
      issuer: input.issuer,
      accountLabel: input.accountLabel,
    }),
  };
}

/**
 * 验证 6 位动态码并返回匹配的绝对时间步；只接受当前时间步及相邻一步。
 * 时间非法、密钥/动态码格式异常或库异常一律返回 null，不抛错、不降低要求。
 */
export function verifyStep(secret: string, code: string, nowMs: number): number | null {
  if (
    typeof secret !== 'string' ||
    secret.length < 16 ||
    secret.length > 128 ||
    !TOTP_SECRET_PATTERN.test(secret) ||
    typeof code !== 'string' ||
    !TOTP_CODE_PATTERN.test(code) ||
    typeof nowMs !== 'number' ||
    !Number.isFinite(nowMs) ||
    nowMs < 0 ||
    nowMs > MAX_SAFE_TIME_MS
  ) {
    return null;
  }
  try {
    const parsedSecret = Secret.fromBase32(secret);
    const counter = TOTP.counter({
      period: DEVELOPER_MFA_TOTP_PERIOD_SECONDS,
      timestamp: nowMs,
    });
    if (!Number.isSafeInteger(counter) || counter < 0) return null;
    const delta = TOTP.validate({
      token: code,
      secret: parsedSecret,
      algorithm: TOTP_ALGORITHM,
      digits: DEVELOPER_MFA_TOTP_DIGITS,
      period: DEVELOPER_MFA_TOTP_PERIOD_SECONDS,
      timestamp: nowMs,
      window: DEVELOPER_MFA_TOTP_WINDOW_STEPS,
    });
    if (delta === null) return null;
    const matched = counter + delta;
    return Number.isSafeInteger(matched) && matched >= 0 ? matched : null;
  } catch {
    return null;
  }
}

export function normalizeRecoveryCode(code: string): string {
  return typeof code === 'string' ? code.trim().toUpperCase().replace(/-/g, '') : '';
}

export function isValidRecoveryCode(code: string): boolean {
  return RECOVERY_NORMALIZED_PATTERN.test(normalizeRecoveryCode(code));
}

function generateOneRecoveryCode(): string {
  // 16 字符 base32 字母表 = 80 bit 随机熵；每条独立随机，批次内保证互不重复。
  const bytes = randomBytes(RECOVERY_ENCODED_LENGTH);
  let raw = '';
  for (let index = 0; index < RECOVERY_ENCODED_LENGTH; index += 1) {
    raw += RECOVERY_ALPHABET[bytes[index]! & 31];
  }
  const groups: string[] = [];
  for (let offset = 0; offset < RECOVERY_ENCODED_LENGTH; offset += RECOVERY_GROUP_LENGTH) {
    groups.push(raw.slice(offset, offset + RECOVERY_GROUP_LENGTH));
  }
  return groups.join('-');
}

export function generateRecoveryCodes(): string[] {
  const codes: string[] = [];
  const seen = new Set<string>();
  while (codes.length < DEVELOPER_MFA_RECOVERY_CODE_COUNT) {
    const code = generateOneRecoveryCode();
    if (seen.has(code)) continue;
    seen.add(code);
    codes.push(code);
  }
  return codes;
}

export async function hashRecoveryCode(code: string): Promise<string> {
  const normalized = normalizeRecoveryCode(code);
  if (!RECOVERY_NORMALIZED_PATTERN.test(normalized)) {
    throw new DeveloperMfaFactorError('MFA_INVALID_RECOVERY_CODE', '恢复码格式不合法');
  }
  return hashPassword(normalized);
}

export async function verifyRecoveryCode(code: string, storedHash: string): Promise<boolean> {
  const normalized = normalizeRecoveryCode(code);
  if (
    !RECOVERY_NORMALIZED_PATTERN.test(normalized) ||
    typeof storedHash !== 'string' ||
    !storedHash.startsWith('scrypt$')
  ) {
    return false;
  }
  return verifyPassword(normalized, storedHash);
}

export interface MfaSecretBinding {
  readonly accountId: string;
  readonly version: number;
}

interface KeyRingState {
  readonly activeVersion: number;
  readonly keys: ReadonlyMap<number, Buffer>;
}

// 密钥材料只存在模块私有 WeakMap 中：实例无可枚举字段，JSON/对象展开/日志均拿不到密钥。
const KEY_RING_STATE = new WeakMap<DeveloperMfaKeyRing, KeyRingState>();

function assertBinding(binding: MfaSecretBinding): void {
  if (
    !binding ||
    typeof binding !== 'object' ||
    typeof binding.accountId !== 'string' ||
    binding.accountId.trim().length === 0 ||
    binding.accountId.length > MAX_BINDING_ACCOUNT_CHARS ||
    typeof binding.version !== 'number' ||
    !Number.isSafeInteger(binding.version) ||
    binding.version < 1
  ) {
    throw new DeveloperMfaFactorError('MFA_INVALID_BINDING', 'MFA 绑定信息不合法');
  }
}

function assertSecretPlaintext(secret: unknown): string {
  if (
    typeof secret !== 'string' ||
    secret.length === 0 ||
    secret.length > MAX_SECRET_CHARS
  ) {
    throw new DeveloperMfaFactorError('MFA_INVALID_SECRET', 'MFA 密钥明文不合法');
  }
  return secret;
}

function associatedData(binding: MfaSecretBinding, keyVersion: number): Buffer {
  return Buffer.from(
    JSON.stringify([
      'qingdan-developer-mfa-secret',
      1,
      binding.accountId,
      binding.version,
      keyVersion,
    ]),
    'utf8',
  );
}

interface ParsedEnvelope {
  readonly keyVersion: number;
  readonly iv: Buffer;
  readonly tag: Buffer;
  readonly ciphertext: Buffer;
}

function parseEnvelope(envelope: unknown): ParsedEnvelope | null {
  if (
    typeof envelope !== 'string' ||
    envelope.length === 0 ||
    envelope.length > ENVELOPE_MAX_LENGTH
  ) {
    return null;
  }
  const parts = envelope.split('.');
  if (parts.length !== 5 || parts[0] !== ENVELOPE_PREFIX) return null;
  const [, versionText, ivText, tagText, ciphertextText] = parts;
  if (
    !versionText ||
    !/^[1-9]\d{0,9}$/.test(versionText) ||
    !ivText ||
    !BASE64URL_PATTERN.test(ivText) ||
    !tagText ||
    !BASE64URL_PATTERN.test(tagText) ||
    !ciphertextText ||
    !BASE64URL_PATTERN.test(ciphertextText)
  ) {
    return null;
  }
  const keyVersion = Number(versionText);
  if (!Number.isSafeInteger(keyVersion) || keyVersion < 1) return null;
  const iv = Buffer.from(ivText, 'base64url');
  const tag = Buffer.from(tagText, 'base64url');
  const ciphertext = Buffer.from(ciphertextText, 'base64url');
  if (
    iv.length !== IV_BYTES ||
    tag.length !== AUTH_TAG_BYTES ||
    ciphertext.length === 0
  ) {
    return null;
  }
  return { keyVersion, iv, tag, ciphertext };
}

export function getMfaSecretEnvelopeKeyVersion(envelope: string): number | null {
  return parseEnvelope(envelope)?.keyVersion ?? null;
}

export class DeveloperMfaKeyRing {
  constructor(input: {
    readonly activeVersion: number;
    readonly keys: readonly { readonly version: number; readonly key: Buffer }[];
  }) {
    if (
      !Number.isSafeInteger(input.activeVersion) ||
      input.activeVersion < 1 ||
      !Array.isArray(input.keys) ||
      input.keys.length === 0 ||
      input.keys.length > KEY_FILE_MAX_VERSIONS
    ) {
      throw new DeveloperMfaFactorError('MFA_KEY_FILE_INVALID', 'MFA 密钥环不合法');
    }
    const keys = new Map<number, Buffer>();
    for (const entry of input.keys) {
      if (
        !entry ||
        !Number.isSafeInteger(entry.version) ||
        entry.version < 1 ||
        keys.has(entry.version) ||
        !Buffer.isBuffer(entry.key) ||
        entry.key.length !== KEY_BYTES
      ) {
        throw new DeveloperMfaFactorError('MFA_KEY_FILE_INVALID', 'MFA 密钥环不合法');
      }
      keys.set(entry.version, Buffer.from(entry.key));
    }
    if (!keys.has(input.activeVersion)) {
      throw new DeveloperMfaFactorError('MFA_KEY_FILE_INVALID', 'MFA 密钥环不合法');
    }
    KEY_RING_STATE.set(this, { activeVersion: input.activeVersion, keys });
    Object.freeze(this);
  }

  get activeVersion(): number {
    const state = KEY_RING_STATE.get(this);
    if (!state) throw new DeveloperMfaFactorError('MFA_KEY_UNAVAILABLE', 'MFA 密钥不可用');
    return state.activeVersion;
  }

  get keyVersions(): number[] {
    const state = KEY_RING_STATE.get(this);
    if (!state) throw new DeveloperMfaFactorError('MFA_KEY_UNAVAILABLE', 'MFA 密钥不可用');
    return [...state.keys.keys()].sort((left, right) => left - right);
  }

  encryptSecret(secret: string, binding: MfaSecretBinding): string {
    const state = KEY_RING_STATE.get(this);
    if (!state) throw new DeveloperMfaFactorError('MFA_KEY_UNAVAILABLE', 'MFA 密钥不可用');
    const plaintext = assertSecretPlaintext(secret);
    assertBinding(binding);
    const key = state.keys.get(state.activeVersion);
    if (!key) throw new DeveloperMfaFactorError('MFA_KEY_UNAVAILABLE', 'MFA 密钥不可用');
    const iv = randomBytes(IV_BYTES);
    try {
      const cipher = createCipheriv('aes-256-gcm', key, iv);
      cipher.setAAD(associatedData(binding, state.activeVersion));
      const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
      const tag = cipher.getAuthTag();
      return [
        ENVELOPE_PREFIX,
        String(state.activeVersion),
        iv.toString('base64url'),
        tag.toString('base64url'),
        ciphertext.toString('base64url'),
      ].join('.');
    } catch {
      throw new DeveloperMfaFactorError('MFA_KEY_UNAVAILABLE', 'MFA 密钥加密不可用');
    }
  }

  decryptSecret(envelope: string, binding: MfaSecretBinding): string {
    assertBinding(binding);
    const state = KEY_RING_STATE.get(this);
    if (!state) throw new DeveloperMfaFactorError('MFA_KEY_UNAVAILABLE', 'MFA 密钥不可用');
    const parsed = parseEnvelope(envelope);
    if (!parsed) {
      throw new DeveloperMfaFactorError('MFA_DECRYPT_FAILED', 'MFA 密文不可解密');
    }
    const key = state.keys.get(parsed.keyVersion);
    if (!key) {
      throw new DeveloperMfaFactorError('MFA_KEY_UNAVAILABLE', 'MFA 密钥版本不可用');
    }
    try {
      const decipher = createDecipheriv('aes-256-gcm', key, parsed.iv);
      decipher.setAAD(associatedData(binding, parsed.keyVersion));
      decipher.setAuthTag(parsed.tag);
      const plaintext = Buffer.concat([
        decipher.update(parsed.ciphertext),
        decipher.final(),
      ]).toString('utf8');
      if (plaintext.length === 0 || plaintext.length > MAX_SECRET_CHARS) {
        throw new DeveloperMfaFactorError('MFA_DECRYPT_FAILED', 'MFA 密文不可解密');
      }
      return plaintext;
    } catch (error) {
      if (error instanceof DeveloperMfaFactorError) throw error;
      throw new DeveloperMfaFactorError('MFA_DECRYPT_FAILED', 'MFA 密文不可解密');
    }
  }

  toJSON(): { activeVersion: number } {
    return { activeVersion: this.activeVersion };
  }
}

const KeyFileSchema = z
  .object({
    schemaVersion: z.literal(KEY_FILE_SCHEMA_VERSION),
    activeVersion: z.number().int().positive(),
    keys: z
      .array(
        z
          .object({
            version: z.number().int().positive(),
            key: z.string().min(1).max(256),
          })
          .strict(),
      )
      .min(1)
      .max(KEY_FILE_MAX_VERSIONS),
  })
  .strict();

export function loadDeveloperMfaKeyRing(filePath: string): DeveloperMfaKeyRing {
  if (typeof filePath !== 'string' || filePath.trim().length === 0) {
    throw new DeveloperMfaFactorError('MFA_KEY_FILE_UNAVAILABLE', 'MFA 密钥文件不可用');
  }
  let stat;
  try {
    stat = lstatSync(filePath);
  } catch {
    throw new DeveloperMfaFactorError('MFA_KEY_FILE_UNAVAILABLE', 'MFA 密钥文件不可用');
  }
  if (!stat.isFile() || stat.size <= 0 || stat.size > KEY_FILE_MAX_BYTES) {
    throw new DeveloperMfaFactorError('MFA_KEY_FILE_INVALID', 'MFA 密钥文件不合法');
  }
  if (process.platform !== 'win32' && (stat.mode & 0o077) !== 0) {
    throw new DeveloperMfaFactorError('MFA_KEY_FILE_INVALID', 'MFA 密钥文件权限过宽');
  }
  let text: string;
  try {
    text = readFileSync(filePath, 'utf8');
  } catch {
    throw new DeveloperMfaFactorError('MFA_KEY_FILE_UNAVAILABLE', 'MFA 密钥文件不可用');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new DeveloperMfaFactorError('MFA_KEY_FILE_INVALID', 'MFA 密钥文件不合法');
  }
  const validated = KeyFileSchema.safeParse(parsed);
  if (!validated.success) {
    throw new DeveloperMfaFactorError('MFA_KEY_FILE_INVALID', 'MFA 密钥文件不合法');
  }
  const keys: { version: number; key: Buffer }[] = [];
  const seen = new Set<number>();
  for (const entry of validated.data.keys) {
    if (seen.has(entry.version) || !KEY_BASE64_PATTERN.test(entry.key)) {
      throw new DeveloperMfaFactorError('MFA_KEY_FILE_INVALID', 'MFA 密钥文件不合法');
    }
    seen.add(entry.version);
    const key = Buffer.from(entry.key, 'base64');
    if (
      key.length !== KEY_BYTES ||
      key.toString('base64').replace(/=+$/, '') !== entry.key.replace(/=+$/, '')
    ) {
      throw new DeveloperMfaFactorError('MFA_KEY_FILE_INVALID', 'MFA 密钥文件不合法');
    }
    keys.push({ version: entry.version, key });
  }
  if (!seen.has(validated.data.activeVersion)) {
    throw new DeveloperMfaFactorError('MFA_KEY_FILE_INVALID', 'MFA 密钥文件不合法');
  }
  return new DeveloperMfaKeyRing({
    activeVersion: validated.data.activeVersion,
    keys,
  });
}
