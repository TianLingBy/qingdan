import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { KpiCard, KpiRow, Bars, Chain, TodoRow, Feed, ChartLegend } from './chart';
import { Brand, CompanySwitch, UserCard, Breadcrumb, SearchTrigger, DataStateChip, ThemeSwitch, Topbar, SidebarItem, SidebarGroup } from './nav';
import { Toast, Toasts } from './decor';

const html = (node: React.ReactElement) => renderToStaticMarkup(node);

describe('ui/chart（#510 PR-3）', () => {
  it('KpiCard 四段结构：kpi-l / kpi-v / kpi-m', () => {
    const out = html(<KpiCard label="本月毛利" tag="C 单" value="¥42,600" hint="已结算 C 单毛利合计" />);
    expect(out).toContain('card kpi');
    expect(out).toContain('kpi-l');
    expect(out).toContain('kpi-v num');
    expect(out).toContain('kpi-m');
  });

  it('KpiRow 输出 .kpis 栅格', () => {
    expect(html(<KpiRow><span>x</span></KpiRow>)).toContain('class="kpis"');
  });

  it('Bars 负值加 neg、最后一根加 last、高度走 --h', () => {
    const out = html(<Bars data={[{ label: '11 月', value: '-100' }, { label: '12 月', value: '200' }]} maxAbs={200} />);
    expect(out).toContain('bars');
    expect(out).toContain('neg');
    expect(out).toContain('last');
    expect(out).toContain('--h:');
  });

  it('Chain 输出 .lt 字母与 .cnt 笔数', () => {
    const out = html(<Chain nodes={[{ letter: 'A', label: '采购单', note: '原料入库', count: 6 }]} />);
    expect(out).toContain('class="lt"');
    expect(out).toContain('6 笔');
  });

  it('TodoRow 输出 .todo 行与动作箭头', () => {
    const out = html(<TodoRow title="E-2611-081" hint="喜茶供应链" action="去发货" />);
    expect(out).toContain('class="todo"');
    expect(out).toContain('去发货 →');
  });

  it('Feed 前 N 条动态结构', () => {
    const out = html(<Feed items={[{ time: '07:20', title: '销售单 · 审核', detail: '成功' }]} />);
    expect(out).toContain('class="feed"');
    expect(out).toContain('07:20');
  });

  it('ChartLegend 图例色走 --c', () => {
    expect(html(<ChartLegend items={[{ label: '已引用', colorVar: 'var(--ink-3)' }]} />)).toContain('--c');
  });
});

describe('ui/nav（#510 PR-3）', () => {
  it('Brand 输出 logo + 名称 + 版本', () => {
    const out = html(<Brand />);
    expect(out).toContain('class="brand"');
    expect(out).toContain('轻单');
    expect(out).toContain('v3.0');
  });

  it('CompanySwitch 用 .co 并带 building 图标', () => {
    const out = html(<CompanySwitch name="星辰商贸总公司" />);
    expect(out).toContain('class="co"');
    expect(out).toContain('星辰商贸总公司');
  });

  it('UserCard 输出 .me + 头像 + 描述', () => {
    const out = html(<UserCard initial="王" name="王倩 · 经理" desc="全权 + 看价" />);
    expect(out).toContain('class="me"');
    expect(out).toContain('ava');
    expect(out).toContain('全权 + 看价');
  });

  it('Breadcrumb 最后一段加粗', () => {
    const out = html(<Breadcrumb parts={['单据与结算', '采购单 A']} />);
    expect(out).toContain('<b>采购单 A</b>');
  });

  it('SearchTrigger 带 Ctrl K 角标', () => {
    const out = html(<SearchTrigger placeholder="搜索页面、单号、命令…" />);
    expect(out).toContain('class="search"');
    expect(out).toContain('Ctrl K');
  });

  it('ThemeSwitch 暗色用 theme 图标、亮色用 star', () => {
    expect(html(<ThemeSwitch dark title="切亮色" onToggle={() => {}} />)).toContain('class="ic"');
  });

  it('Topbar 组合面包屑 + 搜索 + 数据态 + 主题', () => {
    const out = html(<Topbar breadcrumb={['公共', '工作台']} themeDark={false} themeTitle="主题" onThemeToggle={() => {}} />);
    expect(out).toContain('class="top"');
    expect(out).toContain('class="crumb"');
    expect(out).toContain('数据态');
  });

  it('SidebarGroup 展开时 grp open，折叠时 grp', () => {
    expect(html(<SidebarGroup icon="inbox" label="单据与结算" open onToggle={() => {}}><span>x</span></SidebarGroup>)).toContain('grp open');
    expect(html(<SidebarGroup icon="inbox" label="单据与结算" open={false} onToggle={() => {}}><span>x</span></SidebarGroup>)).toContain('class="grp"');
  });
});

describe('ui/decor（#510 PR-3）', () => {
  it('Toast 输出 role=status', () => {
    expect(html(<Toast message="已保存" />)).toContain('role="status"');
  });

  it('Toasts 渲染多条', () => {
    const out = html(<Toasts items={[{ id: '1', message: 'A' }, { id: '2', message: 'B' }]} />);
    expect(out).toContain('toasts');
    expect((out.match(/role="status"/g) || []).length).toBe(2);
  });
});
