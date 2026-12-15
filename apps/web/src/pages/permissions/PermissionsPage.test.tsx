import type { Position } from '@qingdan/contracts';
import { QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { createQueryClient } from '../../api/query';
import { authKeys } from '../auth/auth-api';
import { DOMAIN_WORDS, ACTION_WORDS } from '../employees/domain-words';
import { PermissionsPage } from './PermissionsPage';

/**
 * #434 权限设置页 v3.0：25 域 × 11 动作矩阵（照 design/v3.0 PG.permissions）。
 * 断言：表头 11 动作、25 域行、每格三态（yes/no）、岗位 seg、permission.update 只读。
 */

const POSITION: Position = {
  id: 'pos1',
  tenantId: 't1',
  name: '仓库岗',
  presetKey: 'warehouse',
  actions: [{ domain: 'inventory_qty', actions: ['read', 'create'] }],
  status: '启用',
  version: 2,
  createdAt: '2026-11-09T00:00:00.000Z',
  updatedAt: '2026-11-09T00:00:00.000Z',
};

function render(permissionActions: readonly string[], positions: Position[] | null): string {
  const client = createQueryClient();
  client.setQueryData(authKeys.me, {
    employeeId: 'e1',
    tenantId: 't1',
    displayName: '张明',
    companyIds: ['c1'],
    scope: [{ domain: 'permission', actions: permissionActions }],
  });
  if (positions !== null) {
    client.setQueryData(['admin', 'positions'], { items: positions, nextCursor: null });
  }
  return renderToStaticMarkup(
    <QueryClientProvider client={client}>
      <PermissionsPage />
    </QueryClientProvider>,
  );
}

describe('权限设置页 v3.0 矩阵（#434）', () => {
  it('首屏未取数：data-state=loading', () => {
    const html = render(['read'], null);
    expect(html).toContain('data-state="loading"');
  });

  it('表头是「域 / 动作」+ 11 动作（查 read … 导 export）', () => {
    const html = render(['read'], [POSITION]);
    expect(html).toContain('域 / 动作');
    // 稿子矩阵表头是两行：动作词 + `<br>` + `span.mono` 的 key（`design/v3.0/index.html:1789`）。
    expect(html).toContain('查<br/><span class="mono">read</span>');
    expect(html).toContain('看全部<br/><span class="mono">read_all</span>');
    expect(html).toContain('合并主数据<br/><span class="mono">merge</span>');
    expect(html).toContain('看价<br/><span class="mono">view_price</span>');
    expect(html).toContain('看经手人<br/><span class="mono">view_handler</span>');
    expect(html).toContain('导<br/><span class="mono">export</span>');
  });

  it('矩阵是 25 域 × 11 动作 = 275 个格子，岗位 seg 渲染岗位名', () => {
    const html = render(['read', 'update'], [POSITION]);
    expect(html).toContain('仓库岗');
    const cells = html.match(/class="cellp"/g) ?? [];
    expect(cells).toHaveLength(DOMAIN_WORDS.length * ACTION_WORDS.length);
  });

  it('无 permission.update：格子 disabled，不出保存按钮', () => {
    const html = render(['read'], [POSITION]);
    expect(html).toContain('disabled');
    expect(html).not.toContain('保存');
  });

  it('有 permission.update：格子可点', () => {
    const html = render(['read', 'update'], [POSITION]);
    expect(html).not.toContain('disabled');
  });

  it('勾选态用 yes，未勾选用 no', () => {
    const html = render(['read', 'update'], [POSITION]);
    expect(html).toContain('cell yes');
    expect(html).toContain('cell no');
  });
});
