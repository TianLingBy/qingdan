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
import { useActiveCompany } from '../../layouts/company-switcher';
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
 * 每个月要发的查询条件 —— **当前公司必须在这里落地**。
 *
 * 2026-12-02 验收打回的第一条：顶栏切到甲公司，报表仍按全部公司汇总，
 * 既没有新请求、查询里也没有 `companyIds`。原因就是这一页从来没读过顶栏的当前公司。
 * 现在公司进 `filters` → 既是请求参数（`profit-report-api` 把 `companyId` 翻成
 * `companyIds: [id]`），也是 react-query 的缓存键（`profitReportQueryKeys.report(filters)`），
 * 所以切公司必然换 key、必然重新取数，不会拿「全部公司」的旧结果冒充。
 *
 * `companyId` 传 `''` 表示「全部公司」：不传 `companyIds`，后端按调用者可见范围汇总。
 */
export function monthFilters(
  windows: readonly MonthWindow[],
  companyId: string,
): readonly ProfitReportFilters[] {
  return windows.map((window) => ({
    periodStart: window.periodStart,
    periodEnd: window.periodEnd,
    companyId: companyId === '' ? undefined : companyId,
  }));
}

/** 这一行到底有没有结算单：0 张的月份不是「已结算 ¥0」，是「这个月没单」。 */
function settledCountOf(row: ReportMonthRow): number {
  return row.report?.settledOrderCount ?? 0;
}

/**
 * 这一行有没有报表数据 —— 决定期间是不是空态。
 *
 * 不能只看 `settledOrderCount > 0`：没有结算单的月份仍可能有 B 单全损耗
 * （后端会回 gross `0` / loss `30` / net `-30` / count `0`），那是真实数据不是空期间。
 * 金额为 `null`（脱敏 / 字段缺失）时同样不能当空，也不能当 0。
 */
function rowHasReportData(row: ReportMonthRow): boolean {
  const report = row.report;
  if (report === null) return false;
  if (report.settledOrderCount > 0) return true;
  const amounts = [report.grossProfit, report.fullLossAmount, report.netProfit];
  if (amounts.some((value) => value === null)) return true;
  return amounts.some((value) => value !== null && compareDecimal(value, '0') !== 0);
}

/**
 * 顶栏选中的公司要不要采用：**只认授权集里有的**。
 *
 * sessionStorage 里可能留着上一会话 / 别人的公司 id（`qingdan.activeCompanyId`），
 * 直接发出去等于让前端把口径扩到没授权的公司。不在 `me.companyIds` 里就当「全部公司」。
 */
export function effectiveCompanyId(
  stored: string,
  authorizedCompanies: readonly string[],
): string {
  return stored !== '' && authorizedCompanies.includes(stored) ? stored : '';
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

  /*
  2026-12-02 验收打回的第二条：`settledOrderCount` 全是 0 时，页面照样给每个月画一行
  「已结算」—— 那是把「这个月一张结算单都没有」说成了「这个月已结算、毛利 ¥0」。
  现在只认**该月实际结算单数**：0 张的月份进「无结算」、金额画「—」；
  但 0 张单的月份仍可能带全损耗（纯损耗月），空态判定在页面层按「有没有报表数据」算，
  只有整段期间 0 单且全损耗为 0 时才走空态（不是六行假数据）。
  */
  const settledRows = rows.filter((row) => settledCountOf(row) > 0);
  const settledCount = settledRows.reduce((sum, row) => sum + settledCountOf(row), 0);

  // 序列按月份升序传入（柱状图从左到右是时间），表格照稿子**倒序**（最新月在上）。
  // 毛利合计 / 负毛利月份 / 最好月份仍只看**有结算单**的月份（排名口径不变）。
  // 全损耗与净毛利必须把无结算单的纯损耗月也算进来：只看 settledRows 会把
  // 「0 张 C 单 + 全损耗 30」这个月的 −30 丢掉。任一行 report/金额为 null 时
  // sumOrNull 整列回 null，不做部分求和、不编 0。
  const gross = settledRows.map((row) => row.report?.grossProfit ?? null);
  const totalGross = sumOrNull(gross);
  const totalNet = sumOrNull(rows.map((row) => row.report?.netProfit ?? null));
  const totalLoss = sumOrNull(rows.map((row) => row.report?.fullLossAmount ?? null));
  const negatives = gross.filter((value) => value !== null && isNegativeDecimal(value)).length;

  /** 最好 / 最差月份只比较非空金额；全脱敏时两者都是 `null`。 */
  const ranked = gross
    .map((value, index) => ({ value, row: settledRows[index]! }))
    .filter((item): item is { value: string; row: ReportMonthRow } => item.value !== null)
    .sort((left, right) => compareDecimal(left.value, right.value));
  const worst = ranked[0] ?? null;
  const best = ranked[ranked.length - 1] ?? null;

  const share =
    best !== null && totalGross !== null && Number(totalGross) !== 0
      ? Math.round((Number(best.value) / Number(totalGross)) * 100)
      : null;

  return (
    <section className="page-body">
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
                    // 无结算的月份不落柱子：0 高的柱子看着像「毛利为 0」。
                    value: settledCountOf(row) > 0 ? (row.report?.grossProfit ?? null) : null,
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
                        const settled = settledCountOf(row);
                        // 没有结算单的月份不画金额：`¥0` 会被读成「这个月结算了、毛利是 0」。
                        const value = settled > 0 ? (row.report?.grossProfit ?? null) : null;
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
                              {settled === 0 ? (
                                <span className="st idle">无结算</span>
                              ) : (
                                <span className={negative ? 'st bad' : 'st ok'}>
                                  {negative ? '负毛利' : '已结算'}
                                </span>
                              )}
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
    </section>
  );
}

export function ProfitReportPage() {
  const [period, setPeriod] = useState<PeriodChoice>('6');
  const me = useQuery({ queryKey: authKeys.me, queryFn: authApi.me });
  const canViewPrice =
    me.data?.scope.some(
      (entry) => entry.domain === 'profit_report' && entry.actions.includes('view_price'),
    ) ?? false;

  /**
   * 顶栏「当前公司」必须进报表查询（2026-12-02 验收打回的第一条）。
   *
   * 两道校验，缺一不可：
   * - `companyId` 只在 `me.companyIds`（授权集）里才采用 —— sessionStorage 里可能留着
   *   上一会话/别人选过的公司 id，直接发出去等于让前端扩大口径；
   * - `''` 表示「全部公司」，不传 `companyIds`（后端按调用者可见范围汇总）。
   */
  const activeCompany = useActiveCompany();
  const companyIds = me.data?.companyIds ?? [];
  const companyId = effectiveCompanyId(activeCompany.companyId, companyIds);

  // `new Date()` 只在挂载时取一次：翻页/刷新不该让「近 6 个月」在月边界上抖。
  const windows = useMemo(() => monthWindows(new Date(), period), [period]);
  const filters = useMemo(() => monthFilters(windows, companyId), [windows, companyId]);
  const reports = useQueries({
    queries: filters.map((filter) => ({
      queryKey: profitReportQueryKeys.report(filter),
      queryFn: () => profitReportApi.get(filter),
      // 没有看价权限时后端一律回 null，请求纯属浪费；脱敏卡片不需要任何数据。
      enabled: canViewPrice,
    })),
  });

  const rows: readonly ReportMonthRow[] = windows.map((window, index) => ({
    ...window,
    report: reports[index]?.data ?? null,
  }));

  // 空态不能只看结算单数：0 张 C 单的月份仍可能有全损耗（纯损耗月），那也是数据；
  // 金额为 null（脱敏/缺字段）同样不算空。
  const hasData = rows.some(rowHasReportData);

  const state = resolveListState({
    isPending: canViewPrice && reports.some((query) => query.isPending),
    hasError: reports.some((query) => query.isError),
    // 无看价权限时不取数，hasData 恒为 false —— 那时该显示脱敏卡，不能当空态。
    isEmpty: canViewPrice && !hasData,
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
