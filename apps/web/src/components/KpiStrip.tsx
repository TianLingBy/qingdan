/**
 * 方案 C · 薄型 KPI 摘要条（核心单据 / 库存页）。
 *
 * - 只展示页面已拿到的真实聚合数字，绝不估算或造数据；
 * - 所有配色走 app-v30-ext.css 的 var(--*) 令牌，不写死色值；
 * - 传了 onClick 时整格变成可点击筛选按钮，与状态筛选联动。
 */

export type KpiTone = 'default' | 'ok' | 'now' | 'transit' | 'warn' | 'bad';

export interface KpiItem {
  readonly key: string;
  readonly label: string;
  readonly value: string | number;
  readonly sub?: string;
  readonly tone?: KpiTone;
  /** 0–100 进度条百分比；省略则不画进度条。 */
  readonly percent?: number;
  readonly active?: boolean;
  readonly title?: string;
  readonly onClick?: () => void;
}

export interface KpiStripProps {
  readonly items: readonly KpiItem[];
  readonly label?: string;
}

export function KpiStrip({ items, label }: KpiStripProps) {
  const colsClass = items.length === 3 ? 'sc-kpi-strip cols-3' : 'sc-kpi-strip';
  return (
    <div className={colsClass} role="region" aria-label={label ?? '数据摘要'}>
      {items.map((item) => {
        const tone = item.tone ?? 'default';
        const toneClass = tone === 'default' ? '' : ` ${tone}`;
        const className = item.active ? 'sc-kpi-cell is-active' : 'sc-kpi-cell';
        const body = (
          <>
            <div className="sc-kpi-top">
              <span>{item.label}</span>
              {tone !== 'default' ? <i className={`sc-kpi-dot${toneClass}`} aria-hidden /> : null}
            </div>
            <div className={`sc-kpi-val${toneClass}`}>
              <span>{item.value}</span>
              {item.sub ? <span className="sc-kpi-sub">{item.sub}</span> : null}
            </div>
            {item.percent !== undefined ? (
              <div className="sc-kpi-bar" aria-hidden>
                <span
                  className={tone === 'default' ? undefined : tone}
                  style={{ width: `${Math.max(0, Math.min(100, item.percent))}%` }}
                />
              </div>
            ) : null}
          </>
        );

        if (item.onClick) {
          return (
            <button
              key={item.key}
              type="button"
              className={className}
              aria-pressed={item.active}
              title={item.title}
              onClick={item.onClick}
            >
              {body}
            </button>
          );
        }

        return (
          <div key={item.key} className={className} title={item.title}>
            {body}
          </div>
        );
      })}
    </div>
  );
}
