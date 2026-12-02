import type { ApiToken } from '@qingdan/contracts';
import { QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { createQueryClient } from '../../api/query';
import { ApiIntegrationPage } from './ApiIntegrationPage';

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
  options: { readonly nextCursor?: string | null; readonly withMe?: boolean } = {},
): string {
  const { nextCursor = null, withMe = true } = options;
  return renderToStaticMarkup(
    <QueryClientProvider
      client={(() => {
        const client = createQueryClient();
        client.setQueryData(['admin', 'api-tokens'], { items, nextCursor });
        if (withMe) {
          client.setQueryData(['me'], {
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
    expect(html).toContain('新建');
    expect(html).not.toContain('吊销</button>');
  });

  it('游标还能翻时不给假条数，页脚标明只显示最近 100 枚', () => {
    const html = renderPage([token()], { nextCursor: 'cursor-2' });

    expect(html).not.toContain('<b>1</b>');
    expect(html).toContain('仅显示最近 100 枚');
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
