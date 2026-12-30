import { randomBytes, randomUUID } from 'node:crypto';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { TOTP, URI } from 'otpauth';
import {
  DeveloperMfaFactorError,
  buildTotpUri,
  createTotpEnrollment,
  generateRecoveryCodes,
  generateTotpSecret,
  getMfaSecretEnvelopeKeyVersion,
  hashRecoveryCode,
  isValidRecoveryCode,
  loadDeveloperMfaKeyRing,
  normalizeRecoveryCode,
  verifyRecoveryCode,
  verifyStep,
} from './mfa-factors.js';

const RFC_SECRET = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';
const tempDirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'qingdan-mfa-factors-'));
  tempDirs.push(dir);
  return dir;
}

function writeKeyFile(content: unknown, options: { raw?: string; mode?: number } = {}): string {
  const dir = tempDir();
  const file = join(dir, 'keys.json');
  writeFileSync(file, options.raw ?? JSON.stringify(content), {
    encoding: 'utf8',
    mode: options.mode ?? 0o600,
  });
  return file;
}

function keyFile(keys: readonly { version: number; key: Buffer }[], activeVersion: number) {
  return {
    schemaVersion: 1,
    activeVersion,
    keys: keys.map(({ version, key }) => ({ version, key: key.toString('base64') })),
  };
}

function errorCodeOf(fn: () => unknown): string | null {
  try {
    fn();
    return null;
  } catch (error) {
    return error instanceof DeveloperMfaFactorError ? error.code : 'OTHER_ERROR';
  }
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('#659 运维双重验证因子库', () => {
  it('RFC 6238 标准向量兼容：6 位、30 秒、SHA1，前导零保留并返回匹配时间步', () => {
    const vectors = [
      [59, '287082', 1],
      [1111111109, '081804', 37037036],
      [1111111111, '050471', 37037037],
      [1234567890, '005924', 41152263],
      [2000000000, '279037', 66666666],
      [20000000000, '353130', 666666666],
    ] as const;
    for (const [seconds, code, step] of vectors) {
      expect(verifyStep(RFC_SECRET, code, seconds * 1000), String(seconds)).toBe(step);
    }
    expect(verifyStep(RFC_SECRET, '287083', 59 * 1000)).toBeNull();
  });

  it('时间窗只接受当前与相邻一步，边界精确；异常时间/动态码/密钥安全拒绝', () => {
    // 287082 是 RFC 密钥在时间步 1（30s–59s）的有效码。
    expect(verifyStep(RFC_SECRET, '287082', 0)).toBe(1);
    expect(verifyStep(RFC_SECRET, '287082', 29_999)).toBe(1);
    expect(verifyStep(RFC_SECRET, '287082', 30_000)).toBe(1);
    expect(verifyStep(RFC_SECRET, '287082', 59_999)).toBe(1);
    expect(verifyStep(RFC_SECRET, '287082', 60_000)).toBe(1);
    expect(verifyStep(RFC_SECRET, '287082', 89_999)).toBe(1);
    expect(verifyStep(RFC_SECRET, '287082', 90_000)).toBeNull();
    for (const nowMs of [NaN, Infinity, -Infinity, -1, Number.MAX_SAFE_INTEGER, 9e15]) {
      expect(verifyStep(RFC_SECRET, '287082', nowMs)).toBeNull();
    }
    expect(verifyStep(RFC_SECRET, '287082', 59 * 1000)).toBe(1);
    for (const code of ['28708', '2870820', 'abcdef', ' 287082', '２８７０８２']) {
      expect(verifyStep(RFC_SECRET, code, 59 * 1000), code).toBeNull();
    }
    for (const secret of ['', 'not-base32!', 'A', 'GEZDGNBVGY3TQOJQ1']) {
      expect(verifyStep(secret, '287082', 59 * 1000), secret).toBeNull();
    }
  });

  it('绑定信息兼容标准认证器：otpauth URI 可解析、参数固定、不同账号隔离', () => {
    const enrollment = createTotpEnrollment({
      issuer: '轻单运维',
      accountLabel: 'ops@example.test',
    });
    expect(enrollment.secret).toMatch(/^[A-Z2-7]+=*$/);
    expect(enrollment.otpauthUri.startsWith('otpauth://totp/')).toBe(true);
    const parsed = URI.parse(enrollment.otpauthUri);
    expect(parsed instanceof TOTP).toBe(true);
    const totp = parsed as TOTP;
    expect(totp.issuer).toBe('轻单运维');
    expect(totp.label).toBe('ops@example.test');
    expect(totp.algorithm).toBe('SHA1');
    expect(totp.digits).toBe(6);
    expect(totp.period).toBe(30);
    expect(totp.secret.base32 === enrollment.secret).toBe(true);

    const other = createTotpEnrollment({
      issuer: '轻单运维',
      accountLabel: 'other@example.test',
    });
    expect(other.secret !== enrollment.secret).toBe(true);
    expect(other.otpauthUri !== enrollment.otpauthUri).toBe(true);

    const customUri = buildTotpUri({
      secret: RFC_SECRET,
      issuer: '轻单运维',
      accountLabel: 'ops@example.test',
    });
    expect(customUri.startsWith('otpauth://totp/')).toBe(true);
    expect(URI.parse(customUri).secret.base32 === RFC_SECRET).toBe(true);

    expect(verifyStep(enrollment.secret, '287082', 59 * 1000)).toBeNull();
    expect(verifyStep(RFC_SECRET, '287082', 59 * 1000)).toBe(1);
    expect(errorCodeOf(() => buildTotpUri({ secret: 'bad!', issuer: 'x', accountLabel: 'y' }))).toBe(
      'MFA_INVALID_SECRET',
    );
    expect(errorCodeOf(() => buildTotpUri({ secret: RFC_SECRET, issuer: ' ', accountLabel: 'y' }))).toBe(
      'MFA_INVALID_BINDING',
    );
  });

  it('生成高熵 160 位 TOTP 密钥与 10 个独立恢复码；哈希不可逆且校验大小写/连字符归一', async () => {
    const first = generateTotpSecret();
    const second = generateTotpSecret();
    expect(first).toMatch(/^[A-Z2-7]+=*$/);
    expect(first.length >= 32).toBe(true);
    expect(second !== first).toBe(true);

    const codes = generateRecoveryCodes();
    expect(codes).toHaveLength(10);
    expect(new Set(codes).size).toBe(10);
    for (const code of codes) {
      expect(code).toMatch(/^[A-HJ-NP-Z2-9]{4}(?:-[A-HJ-NP-Z2-9]{4}){3}$/);
      expect(isValidRecoveryCode(code)).toBe(true);
      expect(normalizeRecoveryCode(code)).toHaveLength(16);
    }
    const codesAgain = generateRecoveryCodes();
    expect(codesAgain.some((code) => codes.includes(code))).toBe(false);
    expect(isValidRecoveryCode('short')).toBe(false);
    expect(isValidRecoveryCode('bad_code!')).toBe(false);
    expect(normalizeRecoveryCode(` ${codes[0]!.toLowerCase()} `)).toBe(
      codes[0]!.replace(/-/g, ''),
    );

    const hash = await hashRecoveryCode(codes[0]!);
    expect(hash.startsWith('scrypt$')).toBe(true);
    expect(hash.includes(codes[0]!.replace(/-/g, ''))).toBe(false);
    expect(await verifyRecoveryCode(codes[0]!, hash)).toBe(true);
    expect(await verifyRecoveryCode(codes[0]!.toLowerCase(), hash)).toBe(true);
    expect(await verifyRecoveryCode(codes[1]!, hash)).toBe(false);
    expect(await verifyRecoveryCode(codes[0]!, 'scrypt$broken')).toBe(false);
    await expect(hashRecoveryCode('short')).rejects.toMatchObject({ code: 'MFA_INVALID_RECOVERY_CODE' });
  });

  it('版本化受限密钥文件加载：AEAD 绑定账号与版本，密文可识别密钥版本，错误密钥无回退', () => {
    const keyV1 = randomBytes(32);
    const keyV2 = randomBytes(32);
    const fileV12 = writeKeyFile(keyFile([{ version: 1, key: keyV1 }, { version: 2, key: keyV2 }], 2));
    const ring = loadDeveloperMfaKeyRing(fileV12);
    expect(ring.activeVersion).toBe(2);
    expect(ring.keyVersions).toEqual([1, 2]);
    expect(JSON.stringify(ring)).toBe(JSON.stringify({ activeVersion: 2 }));
    expect(Object.keys(ring)).toEqual([]);

    const binding = { accountId: randomUUID(), version: 7 };
    const secret = generateTotpSecret();
    const envelope = ring.encryptSecret(secret, binding);
    expect(getMfaSecretEnvelopeKeyVersion(envelope)).toBe(2);
    expect(envelope.includes(secret)).toBe(false);
    expect(ring.decryptSecret(envelope, binding) === secret).toBe(true);
    expect(
      errorCodeOf(() => ring.decryptSecret(envelope, { ...binding, accountId: randomUUID() })),
    ).toBe('MFA_DECRYPT_FAILED');
    expect(errorCodeOf(() => ring.decryptSecret(envelope, { ...binding, version: 8 }))).toBe(
      'MFA_DECRYPT_FAILED',
    );
    const envelopeParts = envelope.split('.');
    expect(envelopeParts.length).toBe(5);
    const ciphertextText = envelopeParts[4]!;
    const ciphertextBytes = Buffer.from(ciphertextText, 'base64url');
    expect(ciphertextBytes.length).toBeGreaterThan(0);
    const tamperedBytes = Buffer.from(ciphertextBytes);
    tamperedBytes[0] = tamperedBytes[0]! ^ 0x01;
    expect(tamperedBytes.equals(ciphertextBytes)).toBe(false);
    const tamperedCiphertext = tamperedBytes.toString('base64url');
    expect(tamperedCiphertext === ciphertextText).toBe(false);
    expect(Buffer.from(tamperedCiphertext, 'base64url').equals(tamperedBytes)).toBe(true);
    expect(Buffer.from(tamperedCiphertext, 'base64url').equals(ciphertextBytes)).toBe(false);
    const tampered = [
      envelopeParts[0],
      envelopeParts[1],
      envelopeParts[2],
      envelopeParts[3],
      tamperedCiphertext,
    ].join('.');
    expect(errorCodeOf(() => ring.decryptSecret(tampered, binding))).toBe('MFA_DECRYPT_FAILED');
    expect(errorCodeOf(() => ring.encryptSecret(secret, { ...binding, accountId: '' }))).toBe(
      'MFA_INVALID_BINDING',
    );
    expect(errorCodeOf(() => ring.encryptSecret(secret, { ...binding, version: 0 }))).toBe(
      'MFA_INVALID_BINDING',
    );

    // 版本轮换：保留旧密钥时旧密文可解，新加密使用新版本；移除旧密钥后拒绝且不回退到新密钥。
    const oldRing = loadDeveloperMfaKeyRing(
      writeKeyFile(keyFile([{ version: 1, key: keyV1 }], 1)),
    );
    const oldEnvelope = oldRing.encryptSecret(secret, binding);
    expect(getMfaSecretEnvelopeKeyVersion(oldEnvelope)).toBe(1);
    expect(ring.decryptSecret(oldEnvelope, binding) === secret).toBe(true);
    const onlyV2 = loadDeveloperMfaKeyRing(
      writeKeyFile(keyFile([{ version: 2, key: keyV2 }], 2)),
    );
    expect(errorCodeOf(() => onlyV2.decryptSecret(oldEnvelope, binding))).toBe('MFA_KEY_UNAVAILABLE');

    // 同一版本号但错误密钥：必须解密失败，不能把明文或其它版本当回退。
    const wrongV1 = loadDeveloperMfaKeyRing(
      writeKeyFile(keyFile([{ version: 1, key: randomBytes(32) }, { version: 2, key: keyV2 }], 2)),
    );
    expect(errorCodeOf(() => wrongV1.decryptSecret(oldEnvelope, binding))).toBe('MFA_DECRYPT_FAILED');
    expect(errorCodeOf(() => ring.decryptSecret('not-an-envelope', binding))).toBe('MFA_DECRYPT_FAILED');
  });

  it('受限密钥文件异常安全拒绝：缺失/非法 JSON/schema/密钥长度/重复版本/非普通文件', () => {
    const key = randomBytes(32);
    const dir = tempDir();
    expect(errorCodeOf(() => loadDeveloperMfaKeyRing(join(dir, 'missing.json')))).toBe(
      'MFA_KEY_FILE_UNAVAILABLE',
    );
    expect(errorCodeOf(() => loadDeveloperMfaKeyRing(dir))).toBe('MFA_KEY_FILE_INVALID');
    const invalidCases = [
      '{not-json',
      JSON.stringify({ schemaVersion: 2, activeVersion: 1, keys: [{ version: 1, key: key.toString('base64') }] }),
      JSON.stringify({ schemaVersion: 1, activeVersion: 2, keys: [{ version: 1, key: key.toString('base64') }] }),
      keyFile([{ version: 1, key: key.subarray(0, 31) }], 1),
      {
        schemaVersion: 1,
        activeVersion: 1,
        keys: [{ version: 1, key: 'not-base64!' }],
      },
      {
        schemaVersion: 1,
        activeVersion: 1,
        keys: [
          { version: 1, key: key.toString('base64') },
          { version: 1, key: randomBytes(32).toString('base64') },
        ],
      },
      { schemaVersion: 1, activeVersion: 1, keys: [{ version: 1, key: key.toString('base64') }], extra: true },
      'x'.repeat(20 * 1024),
    ];
    for (const [index, content] of invalidCases.entries()) {
      const file =
        typeof content === 'string'
          ? writeKeyFile(undefined, { raw: content })
          : writeKeyFile(content);
      expect(errorCodeOf(() => loadDeveloperMfaKeyRing(file)), String(index)).toBe('MFA_KEY_FILE_INVALID');
    }
    if (process.platform !== 'win32') {
      const loose = writeKeyFile(keyFile([{ version: 1, key }], 1));
      chmodSync(loose, 0o644);
      expect(errorCodeOf(() => loadDeveloperMfaKeyRing(loose))).toBe('MFA_KEY_FILE_INVALID');
    }
  });
});
