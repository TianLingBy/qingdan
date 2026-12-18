import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import {
  ActiveCompanyProvider,
  CompanySwitchMenu,
  CompanySwitcher,
  useActiveCompany,
  type CompanyDirectoryView,
} from './company-switcher';

/**
 * 侧栏公司切换器（页面级筛选，#240；2026-12-15 改稿子 .co + .pop 一体盒子）。
 *
 * 关键口径：公司名与「（0001）」这类编号必须和盒子一体，不能散落到 .co 框外。
 */

function directoryOf(labels: Readonly<Record<string, string>>): CompanyDirectoryView {
  return { label: (id) => labels[id] ?? id, failed: false };
}

function renderSwitch(
  companyIds: readonly string[],
  directory: CompanyDirectoryView,
  allCompaniesLabel: string,
): string {
  return renderToStaticMarkup(
    <ActiveCompanyProvider>
      <CompanySwitcher
        companyIds={companyIds}
        directory={directory}
        allCompaniesLabel={allCompaniesLabel}
      />
    </ActiveCompanyProvider>,
  );
}

function selectedOptions(html: string): string[] {
  return html
    .split('<button')
    .filter((part) => part.includes('role="option"') && part.includes('aria-selected="true"'));
}

describe('公司切换器（页面级筛选）', () => {
  it('多公司：整块 .co 显示「全部公司（3 家）」，名称与编号都在框内', () => {
    const html = renderSwitch(
      ['c1', 'c2', 'c3'],
      directoryOf({ c1: '演示公司（0001）', c2: '二号公司（0002）', c3: '三号公司（0003）' }),
      '全部公司（3 家）',
    );

    expect(html).toContain('class="co"');
    expect(html).toContain('aria-haspopup="listbox"');
    expect(html).toContain('aria-expanded="false"');
    expect(html).toContain('全部公司（3 家）');
    // 不再有原生 select / 框外散落文本
    expect(html).not.toContain('<select');
    expect(html).not.toContain('sb-company');
  });

  it('单公司：盒子直接显示「公司名（公司码）」，编号不在框外', () => {
    const html = renderSwitch(
      ['c1'],
      directoryOf({ c1: '演示公司（0001）' }),
      '全部公司（1 家）',
    );

    expect(html).toContain('class="co"');
    expect(html).toContain('演示公司（0001）');
    expect(html).not.toContain('sb-company');
  });

  it('请求失败：盒子禁用并显示「公司列表读取失败」，不露其余选项', () => {
    const html = renderSwitch(
      ['c1', 'c2'],
      { label: (id) => id, failed: true },
      '全部公司（2 家）',
    );

    expect(html).toContain('公司列表读取失败');
    expect(html).toContain('disabled');
    expect(html).not.toContain('全部公司（2 家）');
  });

  it('无授权公司：盒子禁用，只显示「全部公司」', () => {
    const html = renderSwitch([], directoryOf({}), '全部公司');

    expect(html).toContain('全部公司');
    expect(html).toContain('disabled');
  });

  it('菜单列出「全部公司」+ 每个授权公司，只有当前项带选中态', () => {
    const html = renderToStaticMarkup(
      <CompanySwitchMenu
        companyIds={['c1', 'c2', 'c3']}
        directory={directoryOf({ c1: '演示公司（0001）', c2: '二号公司（0002）', c3: '三号公司（0003）' })}
        selectedId="c2"
        onSelect={() => {}}
      />,
    );

    expect(html).not.toContain('家可见公司');
    expect(html).toContain('演示公司（0001）');
    expect(html).toContain('二号公司（0002）');
    expect(html).toContain('三号公司（0003）');
    expect((html.match(/role="option"/g) ?? []).length).toBe(4);
    const selected = selectedOptions(html);
    expect(selected).toHaveLength(1);
    expect(selected[0]).toContain('二号公司（0002）');
  });

  it('单公司时选中态落在公司行，而不是「全部公司」', () => {
    const html = renderToStaticMarkup(
      <CompanySwitchMenu
        companyIds={['c1']}
        directory={directoryOf({ c1: '演示公司（0001）' })}
        selectedId=""
        onSelect={() => {}}
      />,
    );

    const selected = selectedOptions(html);
    expect(selected).toHaveLength(1);
    expect(selected[0]).toContain('演示公司（0001）');
  });

  it('useActiveCompany 在 Provider 外使用会报错，避免静默漏接', () => {
    function Probe() {
      useActiveCompany();
      return null;
    }

    expect(() => renderToStaticMarkup(<Probe />)).toThrow(
      'useActiveCompany 必须在 ActiveCompanyProvider 内使用',
    );
  });
});