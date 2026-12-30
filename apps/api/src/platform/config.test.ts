import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inspect } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';

import { ConfigError, loadConfig, testConfig } from './config.js';

/**
 * `PUBLIC_BASE_URL` 启动校验（2026-11-10 负责人拍板）。
 *
 * 背景：Cookie 写操作的同源校验只认这个基址（D59⑧），本地 dev:web 必须填
 * `http://localhost:5173`，生产必须填真实域名/IP。写错的两种后果——
 * 填成本机地址上线 → 所有写操作 403；填成非法 URL → 同源判断不可靠。
 * 所以这里把它做成启动即失败，而不是等运维在浏览器里排查。
 */
describe('PUBLIC_BASE_URL 校验', () => {
  it('未配置 → 空串（按请求 Host 推断同源）', () => {
    const config = loadConfig({});
    expect(config.publicBaseUrl).toBe('');
  });

  it('开发环境允许 localhost:5173（Vite 代理端口）', () => {
    const config = loadConfig({
      NODE_ENV: 'development',
      PUBLIC_BASE_URL: 'http://localhost:5173',
    });
    expect(config.publicBaseUrl).toBe('http://localhost:5173');
  });

  it('去掉结尾斜杠，避免与浏览器 Origin 拼出双斜杠', () => {
    const config = loadConfig({
      NODE_ENV: 'development',
      PUBLIC_BASE_URL: 'http://localhost:5173/',
    });
    expect(config.publicBaseUrl).toBe('http://localhost:5173');
  });

  it('生产环境填真实域名 → 通过', () => {
    const config = loadConfig({
      NODE_ENV: 'production',
      PUBLIC_BASE_URL: 'https://qingdan.example.com',
    });
    expect(config.publicBaseUrl).toBe('https://qingdan.example.com');
  });

  it('生产环境填 IP + 端口 → 通过（备案未下来时先走 IP）', () => {
    const config = loadConfig({
      NODE_ENV: 'production',
      PUBLIC_BASE_URL: 'http://203.0.113.10',
    });
    expect(config.publicBaseUrl).toBe('http://203.0.113.10');
  });

  it.each(['http://localhost:3000', 'http://127.0.0.1:3000', 'http://0.0.0.0:3000'])(
    '生产环境填本机地址 %s → 拒绝启动',
    (value) => {
      expect(() => loadConfig({ NODE_ENV: 'production', PUBLIC_BASE_URL: value })).toThrow(
        ConfigError,
      );
      expect(() => loadConfig({ NODE_ENV: 'production', PUBLIC_BASE_URL: value })).toThrow(
        /不能指向本机地址/,
      );
    },
  );

  it('非法 URL → 拒绝', () => {
    expect(() =>
      loadConfig({ NODE_ENV: 'development', PUBLIC_BASE_URL: 'not-a-url' }),
    ).toThrow(ConfigError);
  });

  it('非 http(s) 协议 → 拒绝', () => {
    expect(() =>
      loadConfig({ NODE_ENV: 'development', PUBLIC_BASE_URL: 'ftp://qingdan.example.com' }),
    ).toThrow(/只支持 http \/ https/);
  });
});

describe('DEVELOPER_BASE_URL 私有 Origin 校验（#659 第二阶段）', () => {
  it('未配置时为空串，保持原行为', () => {
    expect(loadConfig({}).developerBaseUrl).toBe('');
    expect(loadConfig({ DEVELOPER_BASE_URL: '   ' }).developerBaseUrl).toBe('');
  });

  it('开发/测试允许 http/https 纯 origin，并归一化结尾斜杠', () => {
    expect(
      loadConfig({ NODE_ENV: 'development', DEVELOPER_BASE_URL: 'http://localhost:5174' })
        .developerBaseUrl,
    ).toBe('http://localhost:5174');
    expect(
      loadConfig({ NODE_ENV: 'test', DEVELOPER_BASE_URL: 'https://admin.example.com/' })
        .developerBaseUrl,
    ).toBe('https://admin.example.com');
  });

  it('生产环境只接受 HTTPS 纯 origin', () => {
    expect(
      loadConfig({ NODE_ENV: 'production', DEVELOPER_BASE_URL: 'https://admin.example.com' })
        .developerBaseUrl,
    ).toBe('https://admin.example.com');
    expect(() =>
      loadConfig({ NODE_ENV: 'production', DEVELOPER_BASE_URL: 'http://admin.example.com' }),
    ).toThrow(ConfigError);
    expect(() =>
      loadConfig({ NODE_ENV: 'production', DEVELOPER_BASE_URL: 'http://admin.example.com' }),
    ).toThrow(/DEVELOPER_BASE_URL/);
  });

  it('原始字符串先校验：URL 归一化不得放过非空 authority 之外的伪装路径', () => {
    // 合法单个末尾斜杠保留（归一化为 origin）。
    expect(
      loadConfig({ NODE_ENV: 'production', DEVELOPER_BASE_URL: 'https://admin.example/' })
        .developerBaseUrl,
    ).toBe('https://admin.example');
    expect(
      loadConfig({ NODE_ENV: 'production', DEVELOPER_BASE_URL: 'https://admin.example' })
        .developerBaseUrl,
    ).toBe('https://admin.example');
  });

  it.each([
    'https://admin.example/work/..',
    'https://admin.example///',
    'https://admin.example//',
    'https://admin.example/./',
    'https://admin.example/admin/..',
    'https:///admin.example',
    'https://',
    'https://admin.example/path',
  ])('URL 归一化不能掩盖非法路径或空 authority：%s 拒绝启动', (value) => {
    expect(() =>
      loadConfig({ NODE_ENV: 'production', DEVELOPER_BASE_URL: value }),
    ).toThrow(ConfigError);
    expect(() =>
      loadConfig({ NODE_ENV: 'production', DEVELOPER_BASE_URL: value }),
    ).toThrow(/DEVELOPER_BASE_URL/);
  });

  it.each([
    'not-a-url',
    'ftp://admin.example.com',
    'https://user:pass@admin.example.com',
    'https://admin.example.com/admin',
    'https://admin.example.com?x=1',
    'https://admin.example.com#frag',
    'https://*.example.com',
    'https://admin.example.com/path?x=1#frag',
  ])('非法配置 %s → 启动失败', (value) => {
    expect(() =>
      loadConfig({ NODE_ENV: 'development', DEVELOPER_BASE_URL: value }),
    ).toThrow(ConfigError);
    expect(() =>
      loadConfig({ NODE_ENV: 'development', DEVELOPER_BASE_URL: value }),
    ).toThrow(/DEVELOPER_BASE_URL/);
  });
});

describe('#659 运维双重验证密钥文件配置（密钥不进序列化，异常不影响员工）', () => {
  const tempDirs: string[] = [];

  function writeKeyFile(content: unknown): string {
    const dir = mkdtempSync(join(tmpdir(), 'qingdan-mfa-config-'));
    tempDirs.push(dir);
    const file = join(dir, 'keys.json');
    writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(content), {
      encoding: 'utf8',
      mode: 0o600,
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

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it('未配置为空值/not_configured/null，不改变原有配置默认行为', () => {
    for (const env of [{}, { DEVELOPER_MFA_KEY_FILE: '' }, { DEVELOPER_MFA_KEY_FILE: '   ' }]) {
      const config = loadConfig(env);
      expect(config.developerMfaKeyFile).toBe('');
      expect(config.developerMfaKeyStatus).toBe('not_configured');
      expect(config.developerMfaKeyRing).toBeNull();
      expect(config.employeePasswordLoginEnabled).toBe(false);
      expect(config.publicBaseUrl).toBe('');
    }
    const defaults = testConfig();
    expect(defaults.developerMfaKeyFile).toBe('');
    expect(defaults.developerMfaKeyStatus).toBe('not_configured');
    expect(defaults.developerMfaKeyRing).toBeNull();
  });

  it('有效版本化密钥文件在启动时加载，配置对象与密钥对象均不可序列化出密钥材料', () => {
    const keyA = randomBytes(32);
    const keyB = randomBytes(32);
    const file = writeKeyFile(keyFile([{ version: 1, key: keyA }, { version: 2, key: keyB }], 2));
    const config = loadConfig({ DEVELOPER_MFA_KEY_FILE: file });
    expect(config.developerMfaKeyFile).toBe(file);
    expect(config.developerMfaKeyStatus).toBe('ready');
    expect(config.developerMfaKeyRing).not.toBeNull();
    expect(config.developerMfaKeyRing?.activeVersion).toBe(2);
    expect(config.developerMfaKeyRing?.keyVersions).toEqual([1, 2]);

    const serialized = JSON.stringify(config);
    expect(serialized.includes(keyA.toString('base64'))).toBe(false);
    expect(serialized.includes(keyB.toString('base64'))).toBe(false);
    expect(serialized.includes(keyA.toString('hex'))).toBe(false);
    expect(serialized.includes(keyB.toString('hex'))).toBe(false);
    expect(Object.keys(config).includes('developerMfaKeyRing')).toBe(false);
    const ringJson = JSON.stringify(config.developerMfaKeyRing);
    expect(ringJson.includes(keyA.toString('base64'))).toBe(false);
    expect(ringJson.includes(keyB.toString('base64'))).toBe(false);
    expect(ringJson).toBe(JSON.stringify({ activeVersion: 2 }));
    const inspected = inspect(config, { depth: 4 });
    expect(inspected.includes(keyA.toString('base64'))).toBe(false);
    expect(inspected.includes(keyB.toString('base64'))).toBe(false);
  });

  it('密钥文件缺失/无效/超限时运维不可用但配置加载不抛错，员工相关配置仍可用', () => {
    const dir = mkdtempSync(join(tmpdir(), 'qingdan-mfa-config-'));
    tempDirs.push(dir);
    const missing = join(dir, 'missing.json');
    const invalid = writeKeyFile('{not-json');
    const oversized = writeKeyFile('x'.repeat(20 * 1024));
    for (const [label, path] of [
      ['missing', missing],
      ['invalid', invalid],
      ['oversized', oversized],
    ] as const) {
      let config: ReturnType<typeof loadConfig> | null = null;
      expect(() => {
        config = loadConfig({
          NODE_ENV: 'production',
          PUBLIC_BASE_URL: 'https://qingdan.example.com',
          EMPLOYEE_PASSWORD_LOGIN_ENABLED: 'true',
          DEVELOPER_MFA_KEY_FILE: path,
        });
      }, label).not.toThrow();
      expect(config?.developerMfaKeyRing).toBeNull();
      expect(config?.developerMfaKeyStatus).toBe(label === 'missing' ? 'missing' : 'invalid');
      expect(config?.employeePasswordLoginEnabled).toBe(true);
      expect(config?.publicBaseUrl).toBe('https://qingdan.example.com');
      expect(JSON.stringify(config)).toBeTypeOf('string');
    }
  });
});
