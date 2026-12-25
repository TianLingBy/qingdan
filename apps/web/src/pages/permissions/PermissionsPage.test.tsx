import type { Position } from '@qingdan/contracts';
import { QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { ApiError } from '../../api/client';
import { createQueryClient } from '../../api/query';
import { authKeys } from '../auth/auth-api';
import { DOMAIN_WORDS, ACTION_WORDS } from '../employees/domain-words';
import * as permissionsPageModule from './PermissionsPage';
import { PermissionsPage, writableActionsFromSelection } from './PermissionsPage';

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
    expect(html).not.toMatch(/保存<\/button>/);
  });

  it('有 permission.update：非看价格子可点，仅看价列只读 disabled', () => {
    const html = render(['read', 'update'], [POSITION]);
    const disabled = html.match(/disabled=""/g) ?? [];
    expect(disabled).toHaveLength(DOMAIN_WORDS.length);
    expect(html).toContain('data-cell="inventory_qty|read"');
    expect(html).not.toMatch(/data-cell="inventory_qty\|read"[^>]*disabled/);
    expect(html).toContain('title="看价只读：不在岗位模板写入范围，请在员工个人覆盖设置中加减"');
    expect(html).toContain('看价（view_price）为只读：不进岗位模板写入，请在员工个人覆盖设置中加减');
  });

  it('含既有 view_price 的岗位只读显示 yes；空模板不凭空出现看价', () => {
    const viewPricePosition: Position = {
      ...POSITION,
      id: 'pos-view',
      name: '看价岗',
      actions: [{ domain: 'inventory_qty', actions: ['read', 'view_price'] }],
    };
    const html = render(['read', 'update'], [viewPricePosition]);
    expect(html).toMatch(/class="cell yes" data-cell="inventory_qty\|view_price"[^>]*disabled=""/);
    expect(html).not.toMatch(/data-cell="inventory_qty\|view_price"[^>]*title="[^"]*点一下切换/);

    const emptyPosition: Position = {
      ...POSITION,
      id: 'pos-empty',
      name: '开户空岗',
      actions: [],
    };
    const emptyHtml = render(['read', 'update'], [emptyPosition]);
    expect(emptyHtml).toContain('data-cell="inventory_qty|view_price"');
    expect(emptyHtml).not.toMatch(/class="cell yes" data-cell="[^"]*\|view_price"/);
    expect(emptyHtml.match(/class="cell yes"/g) ?? []).toHaveLength(0);
  });

  it('writableActionsFromSelection 过滤只读 view_price 与空域，保留其它合法动作', () => {
    const out = writableActionsFromSelection({
      inventory_qty: new Set(['read', 'view_price']),
      sales: new Set(['view_price']),
      customer: new Set(['update', 'read']),
    });
    expect(out).toEqual([
      { domain: 'inventory_qty', actions: ['read'] },
      { domain: 'customer', actions: ['read', 'update'] },
    ]);
  });

  it('勾选态用 yes，未勾选用 no', () => {
    const html = render(['read', 'update'], [POSITION]);
    expect(html).toContain('cell yes');
    expect(html).toContain('cell no');
  });
});

describe('岗位保存错误提示（区分来源校验、真实缺权限、未知拒绝，保留冲突）', () => {
  type ErrorDescriber = (error: unknown, fallback: string) => string;
  const describeError = (permissionsPageModule as unknown as { describeError?: ErrorDescriber })
    .describeError;

  const describeSaveError = (error: unknown, fallback = '岗位「岗位甲」保存失败'): string => {
    expect(typeof describeError).toBe('function');
    return describeError!(error, fallback);
  };
  const apiError = (status: number, code: string, message: string) =>
    new ApiError({ status, code, message });

  it.each([
    'Cookie 认证的非安全请求必须携带同源 Origin 或 Referer',
    'Cookie 认证的非安全请求来源与本站不同源',
  ])('两种来源拒绝（%s）给统一可操作提示，不误报缺权限也不回显原文', (message) => {
    const text = describeSaveError(apiError(403, 'FORBIDDEN', message));
    expect(text).toContain('岗位「岗位甲」保存失败');
    expect(text).toContain('请求来源未通过校验');
    expect(text).toContain('使用正式 HTTPS 入口');
    expect(text).toContain('联系维护人员');
    expect(text).not.toContain(message);
    expect(text).not.toContain('permission.update');
    expect(text).not.toContain('缺少权限设置权限');
    expect(text).not.toContain('老板');
    expect(text).not.toMatch(/https?:\/\//);
    expect(text).not.toMatch(/1[0-9]{10}/);
    expect(text).not.toMatch(/token|password|secret/i);
  });

  it('仅明确缺少 permission.update 才提示缺权限', () => {
    const text = describeSaveError(apiError(403, 'FORBIDDEN', '缺少 permission.update 权限'));
    expect(text).toContain('缺少权限设置权限（permission.update）');
    expect(text).toContain('老板');
    expect(text).not.toContain('请求来源未通过校验');
  });

  it('未知 403 给中性提示，不武断说缺权限或要求找老板', () => {
    const text = describeSaveError(apiError(403, 'FORBIDDEN', '未知的内部拒绝'));
    expect(text).toContain('403');
    expect(text).toContain('重试');
    expect(text).toContain('联系维护人员');
    expect(text).not.toContain('老板');
    expect(text).not.toContain('permission.update');
    expect(text).not.toContain('缺少权限');
    expect(text).not.toContain('请求来源未通过校验');
    expect(text).not.toContain('未知的内部拒绝');
  });

  it('保留版本冲突与既有错误口径', () => {
    expect(describeSaveError(apiError(409, 'VERSION_CONFLICT', '版本冲突'))).toContain(
      '版本冲突（别人已先改过）',
    );
    expect(describeSaveError(apiError(428, 'PRECONDITION_REQUIRED', '缺版本头'))).toContain(
      '缺少 If-Match 版本头',
    );
  });
});
