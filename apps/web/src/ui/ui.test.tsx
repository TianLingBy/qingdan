import { describe, expect, it, vi } from 'vitest';
import { Button, Chip, Seg, Status, Search } from './primitive';
import { Pager, Table, PageHeader, type TableProps } from './layout';
import { renderToStaticMarkup } from 'react-dom/server';
import { createElement } from 'react';

const html = (node: React.ReactElement) => renderToStaticMarkup(node);
/** createElement 对「props 无 children、child 单独传」的重载在严格模式下会挑错，用批处理参数绕开。 */
const el = (Comp: React.ComponentType<any>, props: Record<string, unknown> | null, child?: string) =>
  createElement(Comp, { ...(props ?? {}), children: child } as never);

describe('ui/primitive（#510 PR-1）', () => {
  it('Button 按变体出稿子类名，不写 Tailwind', () => {
    expect(html(createElement(Button, null, '导出 CSV'))).toContain('class="btn"');
    expect(html(el(Button, { variant: 'pri' }, '新建'))).toContain('class="btn pri"');
    expect(html(el(Button, { variant: 'sm' }, '报表'))).toContain('class="btn sm"');
  });

  it('无权限按钮 disabled + title，不隐藏', () => {
    const out = html(el(Button, { disabled: true, title: '需要 purchase.export 权限' }, '导出 CSV'));
    expect(out).toContain('disabled');
    expect(out).toContain('需要 purchase.export 权限');
  });

  it('Chip 选中态用 chip on，计数用 b', () => {
    const out = html(el(Chip, { on: true, count: 10 }, '全部'));
    expect(out).toContain('chip on');
    expect(out).toContain('<b>10</b>');
  });

  it('Status 六种稿子态各自的类名', () => {
    for (const kind of ['now', 'transit', 'ok', 'warn', 'bad'] as const) {
      expect(html(el(Status, { kind }, 'x'))).toContain(`st ${kind}`);
    }
    expect(html(createElement(Status, null, 'x'))).toContain('class="st"');
  });

  it('Seg 输出稿子 .seg 结构，当前项 on', () => {
    const out = html(createElement(Seg, { options: [{ value: 'all', label: '全部单据' }, { value: 'mine', label: '只看我的' }], value: 'mine', onChange: () => {} }));
    expect(out).toContain('class="seg"');
    expect(out).toContain('class="on"');
    expect(out).toContain('aria-pressed="true"');
  });

  it('Search 带 kbd 角标', () => {
    const out = html(createElement(Search, { placeholder: '搜索单号…', value: '', onChange: () => {}, kbd: 'Ctrl K' }));
    expect(out).toContain('class="search"');
    expect(out).toContain('Ctrl K');
  });
});

describe('ui/layout（#510 PR-1）', () => {
  it('PageHeader 标题+副说明+右上按钮组', () => {
    const out = html(createElement(PageHeader, { title: '采购单 A', subtitle: '向供应商采购…', actions: [{ label: '导出 CSV' }, { label: '新建采购单', variant: 'pri' }] }));
    expect(out).toContain('<h1>采购单 A</h1>');
    expect(out).toContain('<p>向供应商采购…</p>');
    expect(out).toContain('class="acts"');
    expect(out).toContain('btn pri');
  });

  it('无 need 权限的按钮 disabled + 提示', () => {
    const out = html(createElement(PageHeader, { title: 'X', actions: [{ label: '导出 CSV', need: 'purchase.export' }], allows: () => false }));
    expect(out).toContain('disabled');
    expect(out).toContain('需要 purchase.export 权限');
  });

  it('Table 输出 thead + r-row，无 Tailwind', () => {
    const out = html(Table({
      columns: [{ key: 'no', title: '单号', mono: true, render: () => 'A-001' }],
      rows: [{ no: 'A-001' }],
      rowKey: (r: { no: string }) => r.no,
      onRowClick: () => {},
    }));
    expect(out).toContain('<thead>');
    expect(out).toContain('r-row');
    expect(out).toContain('mono');
  });

  it('Pager 输出稿子分页器结构', () => {
    const out = html(createElement(Pager, { page: 1, pageCount: 3, onChange: () => {} }));
    expect(out).toContain('class="pager"');
    expect(out).toContain('class="on"');
    expect(out).toContain('aria-current="page"');
  });
});
