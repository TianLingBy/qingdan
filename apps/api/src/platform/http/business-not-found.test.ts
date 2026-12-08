import type { FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import { buildApp } from '../../app.js';
import { testConfig } from '../config.js';

/**
 * #605 错误体边界：开发者业务前缀下的未知路径 / 错误方法 / 越界子路径，
 * 404 错误体不得回显 selectionId、联系方式、筛选词或原始路径。
 */
const SENTINELS = [
  'SENTINEL_SELECTION',
  'SENTINEL_PHONE',
  'SENTINEL_KEYWORD',
  'SENTINEL_PATH',
  'SENTINEL_ID',
] as const;

const UNMATCHED_MESSAGE = '路由不存在：';

describe('开发者业务前缀的默认 404 不回显请求路径与查询', () => {
  let app: FastifyInstance | undefined;

  afterEach(async () => {
    await app?.close();
    app = undefined;
  });

  it('未知子路径、错误方法、越界子路径都折叠成固定形状，错误体不含用户输入', async () => {
    app = buildApp({ config: testConfig(), logger: false });
    const cases = [
      {
        method: 'GET' as const,
        url: '/api/v1/developer/business/nope/SENTINEL_PATH?selectionId=SENTINEL_SELECTION&phone=SENTINEL_PHONE&keyword=SENTINEL_KEYWORD',
      },
      {
        method: 'DELETE' as const,
        url: '/api/v1/developer/business/sales?selectionId=SENTINEL_SELECTION',
      },
      {
        method: 'GET' as const,
        url: '/api/v1/developer/business/batches/SENTINEL_ID/extra?keyword=SENTINEL_KEYWORD',
      },
    ];

    for (const request of cases) {
      const response = await app.inject(request);
      expect(response.statusCode).toBe(404);
      const body = response.json() as Record<string, unknown>;

      expect(body.code).toBe('NOT_FOUND');
      expect(body.message).toBe(`${UNMATCHED_MESSAGE}${request.method} /api/v1/developer/business/:unmatched`);
      // 统一错误体只有 code / message / requestId，不夹带详情或业务数据。
      expect(Object.keys(body).sort()).toEqual(['code', 'message', 'requestId']);
      for (const sentinel of SENTINELS) expect(JSON.stringify(body)).not.toContain(sentinel);
      expect(body.message).not.toContain('selectionId');
      expect(body.message).not.toContain('keyword');
    }
  });

  it('其它模块的 404 口径保持不变（原样保留 URL 与查询串）', async () => {
    app = buildApp({ config: testConfig(), logger: false });
    const response = await app.inject({
      method: 'GET',
      url: '/api/v1/does-not-exist?probe=SENTINEL_OTHER',
    });

    expect(response.statusCode).toBe(404);
    const body = response.json() as { code: string; message: string };
    expect(body.code).toBe('NOT_FOUND');
    expect(body.message).toBe(`${UNMATCHED_MESSAGE}GET /api/v1/does-not-exist?probe=SENTINEL_OTHER`);
  });
});
