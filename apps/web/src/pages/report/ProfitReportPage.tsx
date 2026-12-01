import type { ProfitReport } from '@qingdan/contracts';
import { useQueries, useQuery } from '@tanstack/react-query';
import { useMemo, useState } from 'react';
import { ListEmpty, ListError, ListLoading } from '../../components/ListStates';
import { PageHeader } from '../../components/PageHeader';
import {
  KpiCard,
  KpiRow,
  LockCard,
  PeriodSwitch,
  SignedAmount,
  TrendBars,
} from '../../components/ReportChrome';
import { TableFooter, TableRow, TableScroll } from '../../components/TableChrome';
import {
  compareDecimal,
  formatMoneySigned,
  isNegativeDecimal,
  sumDecimal,
} from '../../lib/decimal';
import { resolveListState, type ListState } from '../../lib/list-state';
import { authApi, authKeys } from '../auth/auth-api';
import { profitReportApi, profitReportQueryKeys, type ProfitReportFilters } from './profit-report-api';

/**
 * 利润报表（照搬 `design/v3.0/index.html` 的 `PG['profit-report']`，L1756–1775）。
 *
 * 稿子这页不是列表：页头右侧是「统计周期」分段（近 3 个月 / 近 6 个月 / 本年全部），
 * 正文是 3 张 KPI 卡 + 月度柱状图 + 月度明细表，全部由**按月**的毛利序列算出来。
 *
 * 后端的 `/reports/profit` 只接受任意区间、回的是**该区间的合计**（没有月度序列，
 * 也没有分组接口，`packages/contracts/src/profit-report.ts` 冻结中）。
 * 所以这里**一个月发一次**期间查询再拼序列：3 / 6 / 最多 12 个请求，每次都是一个
 * 轻量聚合；换期间就换 key，旧结果留在缓存里，来回切不重复打。
 */

const PERIODS = [
  { value: '3', label: '近 3 个月' },
  { value: '6', label: '近 6 个月' },
  { value: 'all', label: '本年全部' },
] as const;

type PeriodChoice = (typeof PERIODS)[number]['value'];

/** 一个月的时间窗：`periodStart` / `periodEnd` 都含当日（契约口径）。 */
export interface MonthWindow {
  readonly label: string;
  readonly year: number;
  readonly periodStart: string;
  readonly periodEnd: string;
}

function isoDate(date: Date): string {
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${date.getFullYear()}-${month}-${day}`;
}

/**
 * 按期间选项算出要查的月份。
 *
 * - `3` / `6`：从本月往回数 N 个月（含本月）；
 * - `all`：本年 1 月到本月 —— 「本年全部」不该把去年的单算进来，也不该出现未来月份。
 *
 * 不写死在「近 6 个月」这种默认值上：默认值只是初始选中项，用户点哪档就查哪档，
 * 期间永远显式可见（页头分段就是期间本身），不存在「悄悄按某个区间算」。
 */
export function monthWindows(now: Date, period: PeriodChoice): readonly MonthWindow[] {
  const count = period === 'all' ? now.getMonth() + 1 : Number(period);
  const windows: MonthWindow[] = [];
  for (let offset = count - 1; offset >= 0; offset -= 1) {
    const start = new Date(now.getFullYear(), now.getMonth() - offset, 1);
    const end = new Date(now.getFullYear(), now.getMonth() - offset + 1, 0);
    windows.push({
      label: `${start.getMonth() + 1}月`,
      year: start.getFullYear(),
      periodStart: isoDate(start),
      periodEnd: isoDate(end),
    });
  }
  return windows;
}

/** 一个月的报表行：窗口 + 该月聚合（金额 `null` = 无看价权限，D79）。 */
export interface ReportMonthRow extends MonthWindow {
  readonly report: ProfitReport | null;
}

/**
 * 金额统一走列表口径（D9-B：稿子 `money()` 不补尾零）+ 稿子的负号写法（U+2212）。
 * 报表页是全站第一处「负数金额」，符号不是 ASCII 连字符这件事在这里才第一次有影响。
 */
function money(value: string | null): string {
  return formatMoneySigned(value);
}

/** 把所有非空金额加起来；有一个是 `null`（脱敏）就整体不可算，回 `null`。 */
function sumOrNull(values: readonly (string | null)[]): string | null {
  if (values.length === 0 || values.some((value) => value === null)) return null;
  return sumDecimal(values.filter((value): value is string => value !== null));
}

export interface ProfitReportViewProps {
  readonly canViewPrice: boolean;
  readonly period: PeriodChoice;
  readonly onPeriodChange: (next: PeriodChoice) => void;
  readonly rows: readonly ReportMonthRow[];
  readonly state: ListState;
  readonly error: unknown;
  readonly onRetry: () => void;
}

/** 纯展示层：不取数，只按传入的月度行排版（SSR 测试直接断言）。 */
export function ProfitReportView({
  canViewPrice,
  period,
  onPeriodChange,
  rows,
  state,
  error,
  onRetry,
}: ProfitReportViewProps) {
  const periodLabel = PERIODS.find((item) => item.value === period)?.label ?? '近 6 个月';

  // 序列按月份升序传入（柱状图从左到右是时间），表格照稿子**倒序**（最新月在上）。
  const gross = rows.map((row) => row.report?.grossProfit ?? null);
  const totalGross = sumOrNull(gross);
  const totalNet = sumOrNull(rows.map((row) => row.report?.netProfit ?? null));
  const totalLoss = sumOrNull(rows.map((row) => row.report?.fullLossAmount ?? null));
  const settledCount = rows.reduce((sum, row) => sum + (row.report?.settledOrderCount ?? 0), 0);
  const negatives = gross.filter((value) => value !== null && isNegativeDecimal(value)).length;

  /** 最好 / 最差月份只比较非空金额；全脱敏时两者都是 `null`。 */
  const ranked = gross
    .map((value, index) => ({ value, row: rows[index]! }))
    .filter((item): item is { value: string; row: ReportMonthRow } => item.value !== null)
    .sort((left, right) => compareDecimal(left.value, right.value));
  const worst = ranked[0] ?? null;
  const best = ranked[ranked.length - 1] ?? null;

  const share =
    best !== null && totalGross !== null && Number(totalGross) !== 0
      ? Math.round((Number(best.value) / Number(totalGross)) * 100)
      : null;

  return (
    <>
      <PageHeader
        title="利润报表"
        subtitle="由已结算 C 单按期间聚合，正青负红。无看价权限时全部金额显示「—」。"
        actions={<PeriodSwitch value={period} options={PERIODS} onChange={onPeriodChange} label="统计周期" />}
      />

      {/*
        面板页的四态外套照稿子 `dynHTML()`（L1491）：`#dyn[data-state]` 里先放
        `.st-block.st-filled` 装正文，再并列三个 `.st-block.st-*` 状态块；
        CSS `[data-state] > .st-block{display:none}` 只让匹配的那个显形。
        列表页不用这层（它们的四态在 `tbody` 上），报表页没有表格四态可选，就走这层。
      */}
      <div data-state={state}>
        <div className="st-block st-filled">
          {!canViewPrice ? (
            <LockCard title="金额已脱敏" description="当前账号没有 view_price 权限（D79）。" />
          ) : (
            <>
              <KpiRow>
                <KpiCard
                  label="期间毛利合计"
                  badge={`${rows.length} 个月`}
                  value={money(totalGross)}
                  hint="按已结算 C 单聚合"
                />
                <KpiCard
                  label="负毛利月份"
                  badge="需复核"
                  value={String(negatives)}
                  unit={`/ ${rows.length} 个月`}
                  hint={
                    negatives > 0 && worst !== null
                      ? `最差 ${worst.row.label} · ${money(worst.value)}`
                      : '本期没有负毛利'
                  }
                />
                <KpiCard
                  label="最好月份"
                  badge="峰值"
                  value={money(best?.value ?? null)}
                  hint={
                    best !== null
                      ? `${best.row.label} · 占期间 ${share === null ? '—' : `${share}%`}`
                      : '暂无可比较的月份'
                  }
                />
              </KpiRow>

              {/*
                图表卡照稿子 `bars(1, data)`：`.card` + `.card-h`（标题 = 当前期间 + 毛利趋势，
                右侧小字「悬停柱体高亮」）。
              */}
              <div className="card">
                <div className="card-h">
                  <h3>{`${periodLabel}毛利趋势`}</h3>
                  <small>悬停柱体高亮</small>
                </div>
                <TrendBars
                  items={rows.map((row) => ({
                    label: row.label,
                    value: row.report?.grossProfit ?? null,
                  }))}
                />
              </div>

              {/*
                明细表照 `tableCard()`：`div.card.list-card[data-state]` → `div.tw` → `table`，
                三行状态行常驻在数据行**之后**（稿子是 `list.map(...) + stateRows(...)`），
                页脚 `.tf` 写「共 N 条 · 合计 ¥…」。
                `tbody` 的 data-state 只看「有没有行」，页面的加载 / 错误由上面那层 `.st-block` 管。
              */}
              <div className="card list-card" data-state={rows.length > 0 ? 'filled' : 'empty'}>
                <TableScroll>
                  <table>
                    <thead>
                      <tr>
                        <th>期间</th>
                        <th className="r">毛利</th>
                        <th>状态</th>
                      </tr>
                    </thead>
                    <tbody data-state={rows.length > 0 ? 'filled' : 'empty'}>
                      {[...rows].reverse().map((row, index) => {
                        const value = row.report?.grossProfit ?? null;
                        const negative = value !== null && isNegativeDecimal(value);
                        return (
                          <TableRow key={row.periodStart} index={index}>
                            <td>
                              <b>{`${row.year} 年 ${row.label}`}</b>
                            </td>
                            <td className="r num">
                              <SignedAmount value={value} />
                            </td>
                            <td>
                              <span className={negative ? 'st bad' : 'st ok'}>
                                {negative ? '负毛利' : '已结算'}
                              </span>
                            </td>
                          </TableRow>
                        );
                      })}
                      <tr className="st-tr st-loading">
                        <td colSpan={3}>
                          <ListLoading label="正在加载利润报表…" />
                        </td>
                      </tr>
                      <tr className="st-tr st-error">
                        <td colSpan={3}>
                          <ListError title="利润报表加载失败" error={error} onRetry={onRetry} />
                        </td>
                      </tr>
                      <tr className="st-tr st-empty">
                        <td colSpan={3}>
                          <ListEmpty
                            title="这段期间还没有已结算的 C 单"
                            hint="结算单由销售单 E / 内部交易单 N 完成后自动生成，结算确认后才会进这张报表。"
                            icon="calendar"
                          />
                        </td>
                      </tr>
                    </tbody>
                  </table>
                </TableScroll>
                <TableFooter>
                  <span>{`共 ${rows.length} 条 · 合计 ${money(totalGross)}`}</span>
                </TableFooter>
              </div>

              {/*
                净毛利 / 全损耗 / 已结算单数：稿子的演示数据没有损耗模型，这三项它没有；
                但本仓 D33 / D43 的口径里「净毛利 = 毛利 − 全损耗」是报表层的一等数字，
                删掉等于把财务最关心的那个数从页面上拿走。放在表下一行小字，登记为有意差异。
              */}
              <p className="note">{`净毛利 ${money(totalNet)} · 全损耗 ${money(totalLoss)} · 参与汇总 ${settledCount} 张 C 单（D43）`}</p>
            </>
          )}
        </div>

        <div className="st-block st-empty">
          <ListEmpty
            title="这段期间还没有已结算的 C 单"
            hint="换个统计周期，或等销售单 E / 内部交易单 N 结算确认后再回来看。"
            icon="calendar"
          />
        </div>
        <div className="st-block st-loading">
          <ListLoading label="正在加载利润报表…" />
        </div>
        <div className="st-block st-error">
          <ListError title="利润报表加载失败" error={error} onRetry={onRetry} />
        </div>
      </div>
    </>
  );
}

export function ProfitReportPage() {
  const [period, setPeriod] = useState<PeriodChoice>('6');
  const me = useQuery({ queryKey: authKeys.me, queryFn: authApi.me });
  const canViewPrice =
    me.data?.scope.some(
      (entry) => entry.domain === 'profit_report' && entry.actions.includes('view_price'),
    ) ?? false;

  // `new Date()` 只在挂载时取一次：翻页/刷新不该让「近 6 个月」在月边界上抖。
  const windows = useMemo(() => monthWindows(new Date(), period), [period]);
  const reports = useQueries({
    queries: windows.map((window) => {
      const filters: ProfitReportFilters = {
        periodStart: window.periodStart,
        periodEnd: window.periodEnd,
      };
      return {
        queryKey: profitReportQueryKeys.report(filters),
        queryFn: () => profitReportApi.get(filters),
        // 没有看价权限时后端一律回 null，请求纯属浪费；脱敏卡片不需要任何数据。
        enabled: canViewPrice,
      };
    }),
  });

  const rows: readonly ReportMonthRow[] = windows.map((window, index) => ({
    ...window,
    report: reports[index]?.data ?? null,
  }));

  const state = resolveListState({
    isPending: canViewPrice && reports.some((query) => query.isPending),
    hasError: reports.some((query) => query.isError),
    isEmpty: rows.length === 0,
  });

  const firstError = reports.find((query) => query.isError)?.error ?? null;

  return (
    <ProfitReportView
      canViewPrice={canViewPrice}
      period={period}
      onPeriodChange={setPeriod}
      rows={rows}
      state={state}
      error={firstError}
      onRetry={() => {
        for (const query of reports) void query.refetch();
      }}
    />
  );
}
