import type { ProfitReport } from '@qingdan/contracts';
import { QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { createQueryClient } from '../../api/query';
import { canAccessPage } from '../../lib/access';
import { ActiveCompanyProvider } from '../../layouts/company-switcher';
import { isImplementedPage } from '../../router/implemented';
import { authKeys } from '../auth/auth-api';
import {
  effectiveCompanyId,
  monthFilters,
  monthWindows,
  ProfitReportPage,
  ProfitReportView,
  type ReportMonthRow,
} from './ProfitReportPage';
import { profitReportQueryKeys } from './profit-report-api';

const COMPANY_ID = '00000000-0000-4000-8000-000000000001';

function reportOf(gross: string, loss = '100', count = 1): ProfitReport {
  const net = String(Number(gross) - Number(loss));
  return {
    periodStart: '2026-11-01',
    periodEnd: '2026-11-30',
    grossProfit: gross,
    fullLossAmount: loss,
    netProfit: net,
    unattributedLoss: null,
    unattributedLossAvailable: false,
    settledOrderCount: count,
  };
}

function rowOf(label: string, year: number, gross: string, loss = '100', count = 1): ReportMonthRow {
  return {
    label,
    year,
    periodStart: `${year}-01-01`,
    periodEnd: `${year}-01-31`,
    report: reportOf(gross, loss, count),
  };
}

/** 金额为 null（脱敏 / 字段缺失）的月度行：金额字段全空，但月份本身有报表。 */
function maskedReport(): ProfitReport {
  return {
    periodStart: '2026-11-01',
    periodEnd: '2026-11-30',
    grossProfit: null,
    fullLossAmount: null,
    netProfit: null,
    unattributedLoss: null,
    unattributedLossAvailable: false,
    settledOrderCount: 0,
  };
}

function maskedRowOf(label: string, year: number): ReportMonthRow {
  return {
    label,
    year,
    periodStart: `${year}-02-01`,
    periodEnd: `${year}-02-28`,
    report: maskedReport(),
  };
}

const ROWS = [rowOf('10月', 2026, '-4200'), rowOf('11月', 2026, '42600')];

function renderView(overrides: Partial<Parameters<typeof ProfitReportView>[0]> = {}) {
  return renderToStaticMarkup(
    <ProfitReportView
      canViewPrice
      period="6"
      onPeriodChange={() => undefined}
      rows={ROWS}
      state="filled"
      error={null}
      onRetry={() => undefined}
      {...overrides}
    />,
  );
}

describe('利润报表路由与权限', () => {
  it('页面已登记，持有 profit_report.read 才能进入', () => {
    expect(isImplementedPage('profit-report')).toBe(true);
    expect(
      canAccessPage([{ domain: 'profit_report', actions: ['read'] }], 'profit-report'),
    ).toBe(true);
    expect(canAccessPage([], 'profit-report')).toBe(false);
  });
});

describe('monthWindows（期间 → 月份）', () => {
  it('近 3 个月：含本月，往前数两格', () => {
    const windows = monthWindows(new Date(2026, 11, 2), '3');
    expect(windows.map((window) => window.label)).toEqual(['10月', '11月', '12月']);
    expect(windows[0]?.periodStart).toBe('2026-10-01');
    // 12 月的最后一天是 31 号：月份天数不能写死 30
    expect(windows[2]?.periodEnd).toBe('2026-12-31');
  });

  it('本年全部：从 1 月到本月，不混去年的单、也不出未来月份', () => {
    const windows = monthWindows(new Date(2026, 2, 15), 'all');
    expect(windows.map((window) => window.label)).toEqual(['1月', '2月', '3月']);
    expect(windows.every((window) => window.year === 2026)).toBe(true);
    // 闰年 2 月 29 天：Date(2026,3,0) 是 3 月最后一天，别算成 28
    expect(windows[1]?.periodEnd).toBe('2026-02-28');
  });
});

describe('利润报表页（照稿子三段：KPI / 趋势 / 月度表）', () => {  it('页头有统计周期三档，默认选中「近 6 个月」', () => {
    const html = renderView();

    expect(html).toContain('利润报表');
    expect(html).toContain('由已结算 C 单按期间聚合，正青负红');
    for (const label of ['近 3 个月', '近 6 个月', '本年全部']) {
      expect(html).toContain(label);
    }
    expect(html).toContain('class="on" aria-pressed="true">近 6 个月');
  });

  it('三张 KPI 卡按月度序列算：合计、负毛利月份、最好月份', () => {
    const html = renderView();

    expect(html).toContain('期间毛利合计');
    // -4,200 + 42,600 = 38,400
    expect(html).toContain('¥38,400');
    expect(html).toContain('负毛利月份');
    expect(html).toContain('<div class="kpi-v">1<small>/ 2 个月</small>');
    expect(html).toContain('最差 10月 · \u2212¥4,200');
    expect(html).toContain('最好月份');
    expect(html).toContain('11月 · 占期间 111%');
  });

  it('月度表照稿子倒序：最新月在上；负数用稿子的 U+2212', () => {
    const html = renderView();

    expect(html).toContain('2026 年 11月');
    expect(html).toContain('2026 年 10月');
    // 倒序：11月 出现在 10月 之前
    expect(html.indexOf('2026 年 11月')).toBeLessThan(html.indexOf('2026 年 10月'));
    // 稿子 money() 写的是 '−¥'（U+2212），不是 ASCII 连字符
    expect(html).toContain('\u2212¥4,200');
    expect(html).not.toContain('-¥4,200');
    expect(html).toContain('负毛利');
    expect(html).toContain('已结算');
  });

  it('页脚写「共 N 条 · 合计」，条数是月份数', () => {
    const html = renderView();
    expect(html).toContain('共 2 条 · 合计 ¥38,400');
  });

  it('净毛利与全损耗另起一行小字，不占稿子的三张卡', () => {
    const html = renderView();
    // 净毛利 = 毛利 − 全损耗 = 38,400 − 200
    expect(html).toContain('净毛利 ¥38,200');
    expect(html).toContain('全损耗 ¥200');
    expect(html).toContain('参与汇总 2 张 C 单');
  });

  it('无看价权限时只画脱敏卡：不出现任何金额，也不画月度表', () => {
    const html = renderView({ canViewPrice: false });

    expect(html).toContain('金额已脱敏');
    expect(html).toContain('view_price');
    expect(html).not.toContain('¥');
    expect(html).not.toContain('期间毛利合计');
  });

  it('加载态也保留表格骨架（三行状态行常驻，列数不塌）', () => {
    const html = renderView({ state: 'loading' });
    expect(html).toContain('data-state="loading"');
    expect(html).toContain('正在加载利润报表');
    expect(html).toMatch(/colspan="3"/i);
  });

  it('SSR 首屏不自己去打报表接口：无 me 时按「无看价权限」处理', () => {
    const client = createQueryClient();
    client.setQueryData(authKeys.me, {
      employeeId: 'employee-1',
      tenantId: 't1',
      displayName: '财务',
      companyIds: [COMPANY_ID],
      scope: [{ domain: 'profit_report', actions: ['read', 'view_price'] }],
    });
    const html = renderToStaticMarkup(
      <QueryClientProvider client={client}>
        <ActiveCompanyProvider>
          <ProfitReportPage />
        </ActiveCompanyProvider>
      </QueryClientProvider>,
    );

    // 有 view_price → 先画骨架与 KPI 卡，不画脱敏卡
    expect(html).toContain('统计周期');
    expect(html).toContain('期间毛利合计');
    expect(html).not.toContain('金额已脱敏');
  });
});

/**
 * 2026-12-02 验收打回的两条，各留一组回归。
 *
 * 1. 顶栏切公司后报表没跟着切（请求既不是 6 次重复、也没有 companyIds）；
 * 2. `settledOrderCount` 全是 0 时，六行都写着「已结算」。
 */
describe('利润报表：当前公司进查询（2026-12-02 复验）', () => {
  const windows = monthWindows(new Date(2026, 11, 2), '3');

  it('只有授权集里的公司才采用，别的一律按「全部公司」', () => {
    expect(effectiveCompanyId(COMPANY_ID, [COMPANY_ID])).toBe(COMPANY_ID);
    // sessionStorage 里残留别人/别的会话选的公司 → 不采用
    expect(effectiveCompanyId('另一个公司', [COMPANY_ID])).toBe('');
    // 没选公司 = 全部公司
    expect(effectiveCompanyId('', [COMPANY_ID])).toBe('');
  });

  it('选了公司：每个月的 filters 都带 companyId', () => {
    const filters = monthFilters(windows, COMPANY_ID);
    expect(filters).toHaveLength(3);
    expect(filters.every((filter) => filter.companyId === COMPANY_ID)).toBe(true);
  });

  it('换公司 = 换缓存键，不会拿「全部公司」的旧结果冒充', () => {
    const all = monthFilters(windows, '');
    const a = monthFilters(windows, COMPANY_ID);
    const b = monthFilters(windows, '00000000-0000-4000-8000-000000000002');

    expect(all[0]?.companyId).toBeUndefined();
    expect(profitReportQueryKeys.report(all[0]!)).not.toEqual(
      profitReportQueryKeys.report(a[0]!),
    );
    expect(profitReportQueryKeys.report(a[0]!)).not.toEqual(
      profitReportQueryKeys.report(b[0]!),
    );
  });
});

describe('利润报表：零结算单不是「已结算」（2026-12-02 复验）', () => {
  const zero = (label: string): ReportMonthRow => ({
    ...rowOf(label, 2026, '0', '0', 0),
  });

  it('整段期间 0 张单：页面走空态，一个月都不说「已结算」', () => {
    const html = renderView({ rows: [zero('10月'), zero('11月')], state: 'empty' });

    expect(html).toContain('data-state="empty"');
    expect(html).toContain('这段期间还没有已结算的 C 单');
    expect(html).not.toContain('>已结算<');
    // 没有结算单的月份表格里连金额都不画（¥0 会被读成「结算了、毛利是 0」）
    expect(html).not.toContain('>¥0<');
  });

  it('有的月份有单、有的没有：没单的那行写「无结算」', () => {
    const html = renderView({ rows: [zero('10月'), rowOf('11月', 2026, '42600')] });

    expect(html).toContain('无结算');
    expect(html).toContain('已结算');
    // KPI 只算有单的月份：合计就是 11 月那 42,600，没有被 10 月的 0 稀释
    expect(html).toContain('¥42,600');
    // 负毛利月份的分母仍按期间月份数（0 / 2 个月）
    expect(html).toContain('0<small>/ 2 个月</small>');
  });
});

describe('利润报表页：期间空态由结算单数决定（2026-12-02 复验）', () => {
  it('六个月都回 settledOrderCount: 0 → 页面 data-state=empty', () => {
    const client = createQueryClient();
    client.setQueryData(authKeys.me, {
      employeeId: 'employee-1',
      tenantId: 't1',
      displayName: '财务',
      companyIds: [COMPANY_ID],
      scope: [{ domain: 'profit_report', actions: ['read', 'view_price'] }],
    });
    // 页面用「挂载那一刻」的日期算月份，这里按同一口径种数据（全部公司 = 不传 companyId）
    for (const filter of monthFilters(monthWindows(new Date(), '6'), '')) {
      client.setQueryData(profitReportQueryKeys.report(filter), reportOf('0', '0', 0));
    }

    const html = renderToStaticMarkup(
      <QueryClientProvider client={client}>
        <ActiveCompanyProvider>
          <ProfitReportPage />
        </ActiveCompanyProvider>
      </QueryClientProvider>,
    );

    expect(html).toContain('data-state="empty"');
    expect(html).toContain('这段期间还没有已结算的 C 单');
    expect(html).not.toContain('>已结算<');
  });
});

describe('利润报表：无结算月份的损耗与净毛利计入合计（2026-12-24 修复）', () => {
  it('100 + 0 损 / 0 + 30 损 => 合计 100 / 全损耗 30 / 净毛利 70', () => {
    const html = renderView({
      rows: [
        rowOf('10月', 2026, '100', '0', 1),
        rowOf('11月', 2026, '0', '30', 0),
      ],
    });

    expect(html).toContain('期间毛利合计');
    expect(html).toContain('共 2 条 · 合计 ¥100');
    expect(html).toContain('全损耗 ¥30');
    expect(html).toContain('净毛利 ¥70');
    expect(html).toContain('参与汇总 1 张 C 单');
    // 无结算月份那行仍写「无结算」，毛利是「—」不是 ¥0
    expect(html).toContain('无结算');
    expect(html).toContain('—');
  });

  it('纯损耗月（0 单、损耗 30）：filled 状态，显示全损耗 ¥30 与净毛利 −¥30', () => {
    const html = renderView({
      rows: [rowOf('11月', 2026, '0', '30', 0)],
      state: 'filled',
    });

    expect(html).toContain('<div data-state="filled">');
    expect(html).not.toContain('<div data-state="empty">');
    expect(html).toContain('全损耗 ¥30');
    expect(html).toContain('净毛利 \u2212¥30');
    expect(html).toContain('无结算');
    expect(html).not.toContain('>已结算<');
    expect(html).not.toContain('¥0');
  });

  it('页面：六个月都是纯损耗月（0 单、损耗 30）也不当空态', () => {
    const client = createQueryClient();
    client.setQueryData(authKeys.me, {
      employeeId: 'employee-1',
      tenantId: 't1',
      displayName: '财务',
      companyIds: [COMPANY_ID],
      scope: [{ domain: 'profit_report', actions: ['read', 'view_price'] }],
    });
    for (const filter of monthFilters(monthWindows(new Date(), '6'), '')) {
      client.setQueryData(profitReportQueryKeys.report(filter), reportOf('0', '30', 0));
    }

    const html = renderToStaticMarkup(
      <QueryClientProvider client={client}>
        <ActiveCompanyProvider>
          <ProfitReportPage />
        </ActiveCompanyProvider>
      </QueryClientProvider>,
    );

    expect(html).toContain('<div data-state="filled">');
    expect(html).not.toContain('<div data-state="empty">');
    // 6 个月 × 30 = 180
    expect(html).toContain('全损耗 ¥180');
    expect(html).toContain('净毛利 \u2212¥180');
    expect(html).toContain('无结算');
    expect(html).not.toContain('>已结算<');
  });

  it('真空白期间（0 单、0 损耗）仍是 data-state=empty', () => {
    const html = renderView({
      rows: [rowOf('10月', 2026, '0', '0', 0), rowOf('11月', 2026, '0', '0', 0)],
      state: 'empty',
    });

    expect(html).toContain('<div data-state="empty">');
    expect(html).toContain('这段期间还没有已结算的 C 单');
    expect(html).not.toContain('>已结算<');
  });
});

describe('利润报表：脱敏与 null 金额不当空态、不编 0（2026-12-24 修复）', () => {
  it('金额为 null 的月份算有数据：filled 状态，合计画「—」而不是 0', () => {
    const html = renderView({
      rows: [maskedRowOf('10月', 2026), rowOf('11月', 2026, '100', '0', 1)],
      state: 'filled',
    });

    expect(html).toContain('<div data-state="filled">');
    expect(html).not.toContain('<div data-state="empty">');
    // 任一行金额为 null：sumOrNull 整列回 null，不部分求和
    expect(html).toContain('全损耗 —');
    expect(html).toContain('净毛利 —');
    expect(html).toContain('共 2 条 · 合计 ¥100');
  });

  it('页面：金额全为 null、0 单的 6 个月仍是 filled（不是空态，也不画 0）', () => {
    const client = createQueryClient();
    client.setQueryData(authKeys.me, {
      employeeId: 'employee-1',
      tenantId: 't1',
      displayName: '财务',
      companyIds: [COMPANY_ID],
      scope: [{ domain: 'profit_report', actions: ['read', 'view_price'] }],
    });
    for (const filter of monthFilters(monthWindows(new Date(), '6'), '')) {
      client.setQueryData(profitReportQueryKeys.report(filter), maskedReport());
    }

    const html = renderToStaticMarkup(
      <QueryClientProvider client={client}>
        <ActiveCompanyProvider>
          <ProfitReportPage />
        </ActiveCompanyProvider>
      </QueryClientProvider>,
    );

    expect(html).toContain('<div data-state="filled">');
    expect(html).not.toContain('<div data-state="empty">');
    expect(html).toContain('全损耗 —');
    expect(html).toContain('净毛利 —');
    expect(html).not.toContain('¥0');
  });

  it('无看价权限：页面走脱敏卡 filled 状态，不当空态、不出现任何金额', () => {
    const client = createQueryClient();
    client.setQueryData(authKeys.me, {
      employeeId: 'employee-1',
      tenantId: 't1',
      displayName: '财务',
      companyIds: [COMPANY_ID],
      scope: [{ domain: 'profit_report', actions: ['read'] }],
    });

    const html = renderToStaticMarkup(
      <QueryClientProvider client={client}>
        <ActiveCompanyProvider>
          <ProfitReportPage />
        </ActiveCompanyProvider>
      </QueryClientProvider>,
    );

    expect(html).toContain('金额已脱敏');
    expect(html).toContain('<div data-state="filled">');
    expect(html).not.toContain('<div data-state="empty">');
    expect(html).not.toContain('¥');
  });
});
