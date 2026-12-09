import type { FastifyRequest } from 'fastify';
import { Writable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { loggableRequestUrl, safeRequestLogger } from './request-log.js';

const PREFIX = '/api/v1/developer/business';

describe('loggableRequestUrl：开发者业务前缀只留方法与端点形状', () => {
  it('列表端点去掉查询串（selectionId / keyword 不落盘）', () => {
    expect(
      loggableRequestUrl(
        'GET',
        `${PREFIX}/sales?selectionId=SENTINEL_SELECTION&keyword=SENTINEL_KEYWORD`,
      ),
    ).toBe(`${PREFIX}/sales`);
    expect(loggableRequestUrl('GET', `${PREFIX}/tenants?x=1`)).toBe(`${PREFIX}/tenants`);
    expect(loggableRequestUrl('POST', `${PREFIX}/tenant`)).toBe(`${PREFIX}/tenant`);
  });

  it('详情端点把 id 折叠成 :id，用户输入的 id 不进结果', () => {
    const shaped = loggableRequestUrl('GET', `${PREFIX}/sales/SENTINEL_RAW_ID?selectionId=x`);
    expect(shaped).toBe(`${PREFIX}/sales/:id`);
    expect(shaped).not.toContain('SENTINEL');
    expect(loggableRequestUrl('GET', `${PREFIX}/purchase/abc`)).toBe(`${PREFIX}/purchase/:id`);
    expect(loggableRequestUrl('GET', `${PREFIX}/batches/abc`)).toBe(`${PREFIX}/batches/:id`);
  });

  it('未匹配子路径、错误方法、尾斜杠、前缀本身都折叠成 :unmatched', () => {
    for (const url of [
      `${PREFIX}/nope/SENTINEL_PATH?x=SENTINEL_QUERY`,
      `${PREFIX}/sales/SENTINEL_ID/extra`,
      `${PREFIX}/sales/`,
      `${PREFIX}/`,
      PREFIX,
    ]) {
      const shaped = loggableRequestUrl('GET', url);
      expect(shaped).toBe(`${PREFIX}/:unmatched`);
      expect(shaped).not.toContain('SENTINEL');
    }
    // 方法不属于该端点形状（POST /sales 不存在）也不回填路径
    expect(loggableRequestUrl('POST', `${PREFIX}/sales?x=1`)).toBe(`${PREFIX}/:unmatched`);
    // 方法大小写不敏感
    expect(loggableRequestUrl('post', `${PREFIX}/company`)).toBe(`${PREFIX}/company`);
  });

  it('其它模块的 URL 原样保留（含查询串）', () => {
    expect(loggableRequestUrl('GET', '/api/v1/health?probe=kept')).toBe('/api/v1/health?probe=kept');
    expect(loggableRequestUrl('GET', '/api/v1/does-not-exist?x=kept')).toBe(
      '/api/v1/does-not-exist?x=kept',
    );
    // 只是前缀字符串相似的模块不能被误伤
    expect(loggableRequestUrl('GET', `${PREFIX}ness?a=1`)).toBe(`${PREFIX}ness?a=1`);
  });
});

describe('safeRequestLogger：注入脱敏 serializer，不破坏调用方选项', () => {
  it('false 保持关闭', () => {
    expect(safeRequestLogger(false)).toBe(false);
  });

  it('保留调用方的 level / stream，只合并 req serializer', () => {
    const stream = new Writable({
      write(_chunk, _encoding, done) {
        done();
      },
    });
    const options = safeRequestLogger({ level: 'debug', stream });
    expect(typeof options).toBe('object');
    if (typeof options !== 'object') return;
    expect(options.level).toBe('debug');
    expect(options.stream).toBe(stream);
    expect(options.serializers?.req).toBeTypeOf('function');
  });

  it('生产默认分支（只传 level）与 logger=true 都会脱敏', () => {
    for (const logger of [{ level: 'info' as const }, true]) {
      const options = safeRequestLogger(logger);
      expect(typeof options).toBe('object');
      if (typeof options !== 'object') continue;
      const serialize = options.serializers?.req;
      expect(serialize).toBeTypeOf('function');
      if (!serialize) continue;
      const fields = serialize({
        method: 'GET',
        url: `${PREFIX}/sales?selectionId=SENTINEL_SELECTION&keyword=SENTINEL_KEYWORD`,
        headers: {},
        host: 'localhost',
        ip: '127.0.0.1',
        socket: { remotePort: 1234 },
      } as unknown as FastifyRequest);
      expect(fields).toMatchObject({ method: 'GET', url: `${PREFIX}/sales` });
      expect(JSON.stringify(fields)).not.toContain('SENTINEL');
    }
  });

  it('调用方自带的 req serializer 会被替换（脱敏不能由调用方关掉）', () => {
    const custom = () => ({ url: 'custom' });
    const options = safeRequestLogger({ level: 'info', serializers: { req: custom } });
    expect(typeof options).toBe('object');
    if (typeof options !== 'object') return;
    expect(options.serializers?.req).not.toBe(custom);
  });
});
