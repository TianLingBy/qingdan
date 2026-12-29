import { describe, expect, it } from 'vitest';

import { ConfigError, loadConfig } from './config.js';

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
