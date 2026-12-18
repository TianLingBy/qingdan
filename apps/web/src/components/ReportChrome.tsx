import type { CSSProperties, ReactNode } from 'react';
import { formatMoneySigned } from '../lib/decimal';
import { Icon } from './icons/Icon';

/**
 * 报表页的展示原语（稿子 `.kpis` / `.card.kpi` / `.bars` / `.card.state`）。
 *
 * 为什么收成组件：`kpis` / `kpi` / `kpi-l` / `kpi-v` / `kpi-m` / `card` / `bars` / `bar`
 * 全在第 3 道机器关的「零件类名」清单里，页面直接写会被判「自己拼零件」。
 * 报表页此前没有任何 KPI / 图表，这套原语此前只有工作台手拼过一份；
 * 这里收一处，利润报表（和以后任何报表）只传数据。
 */

/** 一行 KPI 卡（稿子 `.kpis`）。 */
export function KpiRow({ children }: { readonly children: ReactNode }) {
  return <div className="kpis">{children}</div>;
}

export interface KpiCardProps {
  readonly label: string;
  /** 右上角小字（稿子 `.kpi-l` 的第二个 `span`：「6 个月」「需复核」「峰值」）。 */
  readonly badge: string;
  readonly value: string;
  /** 数值后缀，渲染成 `<small>`（稿子「/ 6 个月」）。 */
  readonly unit?: string;
  /** 底部口径说明（稿子 `.kpi-m`）。 */
  readonly hint?: string;
}

/** 一张 KPI 卡（稿子 `.card.kpi`）。 */
export function KpiCard({ label, badge, value, unit, hint }: KpiCardProps) {
  return (
    <div className="card kpi">
      <div className="kpi-l">
        <span>{label}</span>
        <span>{badge}</span>
      </div>
      <div className="kpi-v">
        {value}
        {unit ? <small>{unit}</small> : null}
      </div>
      {hint ? <div className="kpi-m">{hint}</div> : null}
    </div>
  );
}

export interface TrendBarItem {
  /** 横轴标签（稿子 `6月`）。 */
  readonly label: string;
  /** 柱高代表的金额，`null` = 脱敏，画成最短柱（不谎报 0）。 */
  readonly value: string | null;
}

/**
 * 柱高：以最大绝对值为满格，最高 72%（稿子 `bars()` 的 `--h`）。
 * 0 与 `null` 给 4%，否则柱子消失，看着像「这个月没有数据」和「坏了」没差别。
 */
function heightsOf(items: readonly TrendBarItem[]): readonly number[] {
  const peak =
    items
      .map((item) => (item.value === null ? 0 : Math.abs(Number(item.value))))
      .filter((value) => Number.isFinite(value))
      .reduce((max, value) => Math.max(max, value), 0) || 1;
  return items.map((item) => {
    if (item.value === null) return 4;
    const value = Math.abs(Number(item.value));
    if (!Number.isFinite(value) || value === 0) return 4;
    return Math.max(4, Math.round((value / peak) * 72));
  });
}

/**
 * 月度柱状图（稿子 `.bars.tall`，`design/v3.0/index.html:1560` 的 `bars(true)`）。
 *
 * 负值柱子走 `.neg`（红），最后一根加 `.last`（实心墨色）——与稿子一致。
 * `<em>` 是悬停才浮出来的数值，`<i>` 是柱子本体，`<span>` 是月份标签。
 */
export function TrendBars({ items }: { readonly items: readonly TrendBarItem[] }) {
  const heights = heightsOf(items);
  return (
    <div className="bars tall">
      {items.map((item, index) => {
        const negative = item.value !== null && item.value.trim().startsWith('-');
        const className = ['bar', negative ? 'neg' : '', index === items.length - 1 ? 'last' : '']
          .filter(Boolean)
          .join(' ');
        return (
          <div
            key={item.label}
            className={className}
            style={{ '--i': index, '--h': `${heights[index] ?? 4}%` } as CSSProperties}
          >
            <em>{formatMoneySigned(item.value)}</em>
            <i />
            <span>{item.label}</span>
          </div>
        );
      })}
    </div>
  );
}

/**
 * 期间切换（稿子 `PG['profit-report'].head()` 第三段）：
 * `<div class="periods"><span class="note">📅 统计周期</span><div class="seg">…</div></div>`。
 *
 * 它挂在页头 `.acts` 里（稿子 `head(h, p, acts)` 的第三个参数就是这一坨），
 * 所以不要塞进工具栏 —— 第 7 关按块序列比，位置错了整段错位。
 */
export function PeriodSwitch<T extends string>({
  value,
  options,
  onChange,
  label,
}: {
  readonly value: T;
  readonly options: readonly { readonly value: T; readonly label: string }[];
  readonly onChange: (next: T) => void;
  /** 左侧小字，稿子写「统计周期」。 */
  readonly label: string;
}) {
  return (
    <div className="periods">
      <span className="note">
        <Icon name="calendar" />
        {label}
      </span>
      <div className="seg">
        {options.map((option) => (
          <button
            key={option.value}
            type="button"
            className={option.value === value ? 'on' : undefined}
            aria-pressed={option.value === value}
            onClick={() => onChange(option.value)}
          >
            {option.label}
          </button>
        ))}
      </div>
    </div>
  );
}

/**
 * 脱敏态卡片（稿子 `PG['profit-report'].dyn()` 里无 `viewPrice` 那一支）：
 * `<div class="card state"><div><div class="ico">…</div><h4>…</h4><p>…</p></div></div>`。
 */
export function LockCard({
  title,
  description,
}: {
  readonly title: string;
  readonly description: string;
}) {
  return (
    <div className="card state">
      <div>
        <div className="ico">
          <Icon name="lock" />
        </div>
        <h4>{title}</h4>
        <p>{description}</p>
      </div>
    </div>
  );
}

/**
 * 带符号金额（稿子 `style="color:var(--${d[1] < 0 ? 'bad' : 'ok'})"` 那一格）。
 *
 * 颜色写在组件里而不是页面上：第 3 道机器关的 R2 不许页面写颜色属性，
 * 「正青负红」是设计稿的口径（`--ok` / `--bad`），收在这里一处改。
 */
export function SignedAmount({ value }: { readonly value: string | null }) {
  const negative = value !== null && value.trim().startsWith('-');
  return <span style={{ color: `var(--${negative ? 'bad' : 'ok'})` }}>{formatMoneySigned(value)}</span>;
}
