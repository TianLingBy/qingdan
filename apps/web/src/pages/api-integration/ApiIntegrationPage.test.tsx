import type { ApiToken } from '@qingdan/contracts';
import { QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { createQueryClient } from '../../api/query';
import { authKeys } from '../auth/auth-api';
import { createPlatformAdminApi } from '../../api/platform-admin';
import { ApiIntegrationPage, filterTokens } from './ApiIntegrationPage';

/**
 * API 与集成页（#396 首屏四态 / #431 按 v3.0 重做）。
 *
 * 这一页在 #431 里是**第一张用 `ui/ListPage` 骨架填的页**（见 `docs/ui/page-recipes.md`），
 * 所以断言分两类：
 * - 表头 / 状态片 / 空态文案是 `anchors.json` 的真源，改了 `ui:parity` 就会红，这里先守住；
 * - 行内动作按状态分叉（已吊销只能「新建」不能「吊销」），这是业务口径，不是排版。
 */

function token(overrides: Partial<ApiToken> = {}): ApiToken {
  return {
    id: 'tok1',
    tenantId: 't1',
    employeeId: 'e1',
    name: 'ERP 同步',
    scope: [{ domain: 'inventory_qty', actions: ['read'] }],
    expiresAt: '2027-03-31T00:00:00.000Z',
    ipAllowlist: [],
    lastUsedAt: '2026-11-22T00:14:00.000Z',
    status: 'active',
    version: 1,
    createdBy: 'e1',
    revokedAt: null,
    createdAt: '2026-11-09T00:00:00.000Z',
    ...overrides,
  } as ApiToken;
}

function renderPage(
  items: readonly ApiToken[],
  options: {
    readonly nextCursor?: string | null;
    readonly withMe?: boolean;
    /** 第 2 批及以后（游标分页）：`[ {items, nextCursor} ]`。省略则只有一批。 */
    readonly extraPages?: readonly { readonly items: readonly ApiToken[]; readonly nextCursor: string | null }[];
  } = {},
): string {
  const { nextCursor = null, withMe = true, extraPages = [] } = options;
  return renderToStaticMarkup(
    <QueryClientProvider
      client={(() => {
        const client = createQueryClient();
        // 列表已改成 `useInfiniteQuery`（游标分页），缓存形状是 `{pages, pageParams}`。
        client.setQueryData(['admin', 'api-tokens'], {
          pages: [{ items, nextCursor }, ...extraPages],
          pageParams: [null, ...extraPages.map(() => 'cursor-x')],
        });
        if (withMe) {
          client.setQueryData(authKeys.me, {
            employeeId: 'e1',
            tenantId: 't1',
            displayName: '测试',
            companyIds: [],
            scope: [{ domain: 'api_integration', actions: ['read', 'create', 'delete'] }],
          });
        }
        return client;
      })()}
    >
      <ApiIntegrationPage />
    </QueryClientProvider>,
  );
}

describe('API 与集成页（#396）', () => {
  it('首屏未取数：data-state=loading 且不含数据行', () => {
    const html = renderToStaticMarkup(
      <QueryClientProvider client={createQueryClient()}>
        <ApiIntegrationPage />
      </QueryClientProvider>,
    );

    expect(html).toContain('data-state="loading"');
    expect(html).not.toContain('r-row');
  });
});

describe('API 与集成页（#431 重做）', () => {
  it('六列表头与三档状态片逐字照稿子（anchors.json 真源）', () => {
    const html = renderPage([token()]);

    for (const head of ['名称', '授权范围', '状态', '过期时间', '最后使用', '操作']) {
      expect(html).toContain(head);
    }
    for (const chip of ['全部', '生效中', '已吊销']) {
      expect(html).toContain(chip);
    }
  });

  it('渲染一行：授权范围写成 域.动作、状态徽标、过期日、页脚条数', () => {
    const html = renderPage([token()]);

    expect(html).toContain('ERP 同步');
    expect(html).toContain('inventory_qty.read');
    expect(html).toContain('生效中');
    expect(html).toContain('2027-03-31');
    expect(html).toContain('共 1 条');
    // 三档统计片：一次装下全部（nextCursor=null）时条数才画
    expect(html).toContain('<b>1</b>');
  });

  it('已吊销的行只给「新建」，不再出「吊销」——secret 不可见，复用是不可能的', () => {
    const html = renderPage([token({ status: 'revoked', revokedAt: '2026-11-20T00:00:00.000Z' })]);

    expect(html).toContain('已吊销');
    expect(html).toContain('title="已吊销的密钥不能复用，只能新建一枚"');
    expect(html).toContain('新建');
    expect(html).not.toContain('吊销</button>');
  });

  it('游标还能翻时不给假条数，页脚说明「还有更早的未加载」并给加载入口', () => {
    const html = renderPage([token()], { nextCursor: 'cursor-2' });

    expect(html).not.toContain('<b>1</b>');
    expect(html).toContain('已加载 1 枚，还有更早的未加载');
    expect(html).toContain('加载下一批');
  });

  it('真没密钥：空态照稿子 EMPTY 文案，且不掺「没有符合条件的记录」', () => {
    const html = renderPage([]);

    expect(html).toContain('data-state="empty"');
    expect(html).toContain('还没有密钥');
    expect(html).toContain('新建一枚密钥用于外部系统对接；密钥只在创建时显示一次。');
    expect(html).not.toContain('没有符合条件的记录');
  });

  it('无 api_integration.create 时「新建密钥」置灰（权限由服务端最终判定）', () => {
    const html = renderPage([token()], { withMe: false });

    expect(html).toContain('新建密钥');
    expect(html).toContain('disabled');
  });
});

/**
 * 2026-12-02 验收打回的那条：密钥在第 2 批，页面上既搜不到、也没有继续加载的入口。
 * 下面三条把这个场景钉住：拼批 / 未加载时的提示与入口 / 请求真的带 cursor。
 */
describe('API 与集成页：游标分页（2026-12-02 复验）', () => {
  const PAGE_1: readonly ApiToken[] = [token({ id: 'p1', name: 'ERP 同步' })];
  const PAGE_2: readonly ApiToken[] = [token({ id: 'p2', name: '电商订单回传' })];

  it('第 2 批已加载：两批拼在一起，下一页的密钥照常出现（可以管理）', () => {
    const html = renderPage(PAGE_1, {
      nextCursor: 'cursor-2',
      extraPages: [{ items: PAGE_2, nextCursor: null }],
    });

    expect(html).toContain('ERP 同步');
    expect(html).toContain('电商订单回传');
    // 全部批都加载完 → 页脚不再写「还有更早的未加载」，可以给全量条数
    expect(html).toContain('共 2 条');
    expect(html).not.toContain('还有更早的未加载');
  });

  it('筛选结果跨已加载的所有批：目标在第 2 批时按关键词也能命中', () => {
    const all = [...PAGE_1, ...PAGE_2];
    expect(filterTokens(all, 'all', '电商').map((row) => row.name)).toEqual(['电商订单回传']);
    // 只搜到第 1 批时（目标还没加载）应为空 —— 这正是必须有「加载下一批」入口的原因
    expect(filterTokens(PAGE_1, 'all', '电商')).toEqual([]);
  });

  it('目标还没加载：空态不谎称「没有」，给出加载入口与搜索范围说明', () => {
    const html = renderPage(PAGE_1, { nextCursor: 'cursor-2' });

    // 页脚说清范围
    expect(html).toContain('已加载 1 枚，还有更早的未加载');
    // 工具栏与空态都要有继续加载的入口（Reviewer：没有继续加载入口）
    expect(html).toContain('加载下一批');
    // 不再用「没有符合条件的记录」这种一刀结论
    expect(html).not.toContain('没有符合条件的记录');
  });

  it('列表请求把 cursor 原样带给后端（续批不是重新拉第一页）', async () => {
    const calls: { path: string; cursor?: string }[] = [];
    const api = createPlatformAdminApi({
      get: async (path: string, init?: { query?: Record<string, unknown> }) => {
        calls.push({ path, cursor: init?.query?.cursor as string | undefined });
        return { items: [], nextCursor: null } as never;
      },
    } as never);

    await api.listApiTokens(null);
    await api.listApiTokens('cursor-2');

    expect(calls[0]).toEqual({ path: '/api-tokens', cursor: undefined });
    expect(calls[1]).toEqual({ path: '/api-tokens', cursor: 'cursor-2' });
  });

  it('F8：过期时间按 Asia/Shanghai 显示日期，不直接截取 UTC', () => {
    const html = renderPage([token({ expiresAt: '2027-03-31T18:00:00.000Z' })]);
    expect(html).toContain('2027-04-01');
  });
});
