import type { ReactNode } from 'react';
import { Icon, type IconName } from '../../components/icons/Icon';

/**
 * ui/chart（#510 PR-3）：稿子的图表与列表零件（kpi 系列 / bars / bar / chain / track / feed / todo）。
 * 只吃语义 props 与数据，自己不做四则运算（金额格式化由调用方传入字符串）。
 */

export interface KpiCardProps {
  readonly label: string;
  /** 右上角角标（稿子「C 单 / D94 / D38」）。 */
  readonly tag?: string;
  readonly value: string;
  readonly unit?: string;
  readonly hint?: string;
  readonly onClick?: () => void;
}

export function KpiCard({ label, tag, value, unit, hint, onClick }: KpiCardProps) {
  return (
    <button type="button" className="card kpi" onClick={onClick}>
      <div className="kpi-l">
        <span>{label}</span>
        {tag && <span>{tag}</span>}
      </div>
      <div className="kpi-v num">
        {value}
        {unit && <small>{unit}</small>}
      </div>
      {hint && <div className="kpi-m">{hint}</div>}
    </button>
  );
}

export function KpiRow({ children }: { readonly children: ReactNode }) {
  return <div className="kpis">{children}</div>;
}

export interface BarDatum {
  readonly label: string;
  readonly value: string;
}

/**
 * 柱状图（稿子 .bars）。高度用 --h 百分比、序号用 --i；
 * 负值加 .neg，最后一根加 .last。数值只做展示，不在组件里算。
 */
export function Bars({ data, maxAbs }: { readonly data: readonly BarDatum[]; readonly maxAbs: number }) {
  return (
    <div className="bars">
      {data.map((item, index) => {
        const numeric = Number(item.value);
        const negative = numeric < 0;
        const height = maxAbs > 0 ? Math.round((Math.abs(numeric) / maxAbs) * 72) : 0;
        return (
          <div
            key={item.label}
            className={`bar${negative ? ' neg' : ''}${index === data.length - 1 ? ' last' : ''}`}
            style={{ ['--i' as string]: String(index), ['--h' as string]: `${height}%` }}
          >
            <em>{item.value}</em>
            <i />
            <span>{item.label}</span>
          </div>
        );
      })}
    </div>
  );
}

export interface ChainNode {
  readonly letter: string;
  readonly label: string;
  readonly note: string;
  readonly count?: number | null;
  readonly onClick?: () => void;
}

export function Chain({ nodes }: { readonly nodes: readonly ChainNode[] }) {
  return (
    <div className="chain">
      {nodes.map((node) => (
        <button key={node.letter} type="button" onClick={node.onClick}>
          <span className="lt">{node.letter}</span>
          <div>
            <b>{node.label}</b>
            <small>{node.note}</small>
          </div>
          {node.count !== null && node.count !== undefined && <span className="cnt">{node.count} 笔</span>}
        </button>
      ))}
    </div>
  );
}

export interface TodoRowProps {
  readonly title: string;
  readonly hint?: string;
  readonly action: string;
  /** 右侧笔数（类别级行用；单据级行不传）。 */
  readonly count?: number;
  /** 左侧圆点色变量名，如 `accent` / `warn`（稿子 `--c`）。 */
  readonly color?: string;
  readonly onClick?: () => void;
}

export function TodoRow({ title, hint, action, count, color, onClick }: TodoRowProps) {
  return (
    <button
      type="button"
      className="todo"
      style={color ? { ['--c' as string]: `var(--${color})` } : undefined}
      onClick={onClick}
    >
      <i />
      <div>
        <b>{title}</b>
        {hint && <small>{hint}</small>}
      </div>
      <span>
        {action}
        {count !== undefined ? ` · ${count} 笔` : ''} →
      </span>
    </button>
  );
}

export interface FeedItem {
  readonly time: string;
  readonly title: string;
  readonly detail?: string;
}

export function Feed({ items }: { readonly items: readonly FeedItem[] }) {
  return (
    <ul className="feed">
      {items.map((item, index) => (
        <li key={`${item.time}-${index}`}>
          <time className="num">{item.time}</time>
          <p>
            {item.title}
            {item.detail && <small>{item.detail}</small>}
          </p>
        </li>
      ))}
    </ul>
  );
}

export interface TrackSegment {
  readonly label: string;
  readonly value: string;
  readonly colorVar: string;
}

/** 构成条（库存页「构成」列）：四段按百分比铺开。 */
export function Track({ segments }: { readonly segments: readonly TrackSegment[] }) {
  return (
    <div className="track">
      {segments.map((segment) => (
        <span key={segment.label} style={{ ['--c' as string]: segment.colorVar }} title={`${segment.label} ${segment.value}`} />
      ))}
    </div>
  );
}

export interface LegendItem {
  readonly label: string;
  readonly colorVar: string;
}

export function ChartLegend({ items }: { readonly items: readonly LegendItem[] }) {
  return (
    <div className="legend">
      {items.map((item) => (
        <span key={item.label}>
          <i style={{ ['--c' as string]: item.colorVar }} />
          {item.label}
        </span>
      ))}
    </div>
  );
}

export function IconLabel({ name, children }: { readonly name: IconName; readonly children: ReactNode }) {
  return (
    <span className="icon-label">
      <Icon name={name} size={14} />
      {children}
    </span>
  );
}
