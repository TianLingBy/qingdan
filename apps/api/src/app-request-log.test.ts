import type { FastifyInstance } from 'fastify';
import { Writable } from 'node:stream';
import { afterEach, describe, expect, it } from 'vitest';
import { buildApp } from './app.js';
import { testConfig } from './platform/config.js';

const SENTINELS = [
  'SENTINEL_SELECTION',
  'SENTINEL_KEYWORD',
  'SENTINEL_PATH',
  'SENTINEL_ID',
  'SENTINEL_QUERY',
  'SENTINEL_COOKIE',
  'SENTINEL_REFERER',
];

/** 用本地 stream 实际接住 pino 输出；不依赖 stdout，也不解析文件。 */
function startApp(): { app: FastifyInstance; logs: () => string } {
  const chunks: string[] = [];
  const stream = new Writable({
    write(chunk, _encoding, done) {
      chunks.push(String(chunk));
      done();
    },
  });
  const app = buildApp({ config: testConfig(), logger: { level: 'info', stream } });
  return { app, logs: () => chunks.join('') };
}

function expectNoSentinels(logs: string): void {
  for (const sentinel of SENTINELS) expect(logs).not.toContain(sentinel);
  expect(logs.toLowerCase()).not.toContain('cookie');
  expect(logs.toLowerCase()).not.toContain('referer');
}

describe('开发者业务入站日志脱敏（buildApp + 本地 stream）', () => {
  let app: FastifyInstance | undefined;

  afterEach(async () => {
    await app?.close();
    app = undefined;
  });

  it('选择标识、敏感搜索词、cookie、referer 都不进日志，请求本身仍被记录', async () => {
    const started = startApp();
    app = started.app;

    const response = await app.inject({
      method: 'GET',
      url: '/api/v1/developer/business/sales?selectionId=SENTINEL_SELECTION&keyword=SENTINEL_KEYWORD',
      headers: {
        cookie: 'developer_session=SENTINEL_COOKIE',
        referer: 'https://example.test/?q=SENTINEL_REFERER',
      },
    });

    expect(response.statusCode).toBeGreaterThanOrEqual(400);
    const logs = started.logs();
    expect(logs).toContain('"msg":"incoming request"');
    expect(logs).toContain('"url":"/api/v1/developer/business/sales"');
    expectNoSentinels(logs);
  });

  it('详情 id、未匹配子路径、错误方法都折叠成固定形状，不回填用户输入', async () => {
    const started = startApp();
    app = started.app;

    await app.inject({
      method: 'GET',
      url: '/api/v1/developer/business/batches/SENTINEL_ID?selectionId=SENTINEL_SELECTION',
    });
    await app.inject({
      method: 'GET',
      url: '/api/v1/developer/business/nope/SENTINEL_PATH?x=SENTINEL_QUERY',
    });
    await app.inject({ method: 'DELETE', url: '/api/v1/developer/business/sales?keyword=SENTINEL_KEYWORD' });
    await app.inject({ method: 'GET', url: '/api/v1/developer/business/sales/?keyword=SENTINEL_KEYWORD' });

    const logs = started.logs();
    expect(logs).toContain('"url":"/api/v1/developer/business/batches/:id"');
    expect(logs.match(/"url":"\/api\/v1\/developer\/business\/:unmatched"/g)).toHaveLength(3);
    expectNoSentinels(logs);
  });

  it('其它模块的日志口径不变（查询串照旧保留）', async () => {
    const started = startApp();
    app = started.app;

    await app.inject({ method: 'GET', url: '/api/v1/health?probe=kept-in-log' });
    await app.inject({ method: 'GET', url: '/api/v1/does-not-exist?probe=kept-in-log' });

    const logs = started.logs();
    expect(logs).toContain('"url":"/api/v1/health?probe=kept-in-log"');
    expect(logs).toContain('"url":"/api/v1/does-not-exist?probe=kept-in-log"');
    expect(logs.match(/"msg":"incoming request"/g)).toHaveLength(2);
  });
});

describe('logger=false 照常可用', () => {
  it('关闭日志时服务与请求不受影响', async () => {
    const app = buildApp({ config: testConfig(), logger: false });
    try {
      const response = await app.inject({ method: 'GET', url: '/api/v1/health' });
      expect(response.statusCode).toBe(200);
    } finally {
      await app.close();
    }
  });
});
