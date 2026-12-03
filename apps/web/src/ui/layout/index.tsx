import type { ReactNode } from 'react';
import { Icon, type IconName } from '../../components/icons/Icon';
import { Button, type ButtonProps } from '../primitive';

/**
 * ui/layout（#510 PR-1）：稿子的页面骨架零件（.ph/.card/.card-h/table/.tf/.pager）。
 * 只负责摆位与语义，不内置业务字段、不写死颜色尺寸。
 */

export interface ActionSpec extends Omit<ButtonProps, 'children'> {
  readonly label: string;
  /** 权限点，如 purchase.export；由组件内部 allows() 判显隐/置灰（#511 规则）。 */
  readonly need?: string;
}

export interface PageHeaderProps {
  readonly title: string;
  readonly subtitle?: string;
  readonly actions?: readonly ActionSpec[];
  /** 注入权限判定，避免组件层直接 import access（保持纯展示）。 */
  readonly allows?: (scope: string) => boolean;
}

export function PageHeader({ title, subtitle, actions = [], allows }: PageHeaderProps) {
  return (
    <div className="ph">
      <div>
        <h1>{title}</h1>
        {subtitle && <p>{subtitle}</p>}
      </div>
      <div className="acts">
        {actions.map((action) => {
          const { label, need, ...rest } = action;
          const permitted = need ? (allows ? allows(need) : true) : true;
          return (
            <Button key={label} {...rest} disabled={!permitted || rest.disabled} title={rest.title ?? (permitted ? undefined : `需要 ${need} 权限`)}>
              {label}
            </Button>
          );
        })}
      </div>
    </div>
  );
}

export interface CardProps {
  readonly children: ReactNode;
  /**
   * 追加类名（如列表卡片要的 `list-card`）。
   *
   * 为什么必须有这个口子：`.list-card` 不是装饰，它带着表头粘性、首末列内边距、
   * `.list-card:not([data-state="filled"]) .tf .pager{display:none}` 等一整组规则；
   * 骨架只画 `div.card` 的话，列表页拿不到这些，第 7 关（ui:dom）也会因为没有
   * `div.card.list-card` 这个节点直接对不上。
   */
  readonly className?: string;
  /** 稿子把 `data-state` 同时挂在卡片上（另一种是挂 tbody），列表卡片两处都挂。 */
  readonly dataState?: 'filled' | 'empty' | 'loading' | 'error';
}

export function Card({ children, className, dataState }: CardProps) {
  return (
    // 注意属性名必须写成 `'data-state'`：写成 `dataState={...}` 时 React 会把驼峰名
    // 原样输出成 `dataState="filled"`，CSS 的 `[data-state]` 一条也匹配不上。
    <div className={['card', className].filter(Boolean).join(' ')} {...(dataState ? { 'data-state': dataState } : {})}>
      {children}
    </div>
  );
}

export interface CardHeaderProps {
  readonly title: ReactNode;
  readonly hint?: ReactNode;
}

export function CardHeader({ title, hint }: CardHeaderProps) {
  return (
    <div className="card-h">
      <h3>{title}</h3>
      {hint !== undefined && <small>{hint}</small>}
    </div>
  );
}

export interface Column<T> {
  readonly key: string;
  readonly title: string;
  readonly align?: 'left' | 'right';
  readonly mono?: boolean;
  readonly render: (row: T) => ReactNode;
}

export interface TableProps<T> {
  readonly columns: readonly Column<T>[];
  readonly rows: readonly T[];
  readonly rowKey: (row: T) => string;
  readonly onRowClick?: (row: T) => void;
  readonly state?: 'filled' | 'empty' | 'loading' | 'error';
}

export function Table<T>({ columns, rows, rowKey, onRowClick, state = 'filled' }: TableProps<T>) {
  return (
    <div className="tw">
      <table data-state={state}>
        <thead>
          <tr>
            {columns.map((column) => (
              <th key={column.key} className={column.align === 'right' ? 'r' : undefined}>
                {column.title}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {state === 'filled' &&
            rows.map((row) => (
              <tr key={rowKey(row)} className={onRowClick ? 'r-row click' : undefined} onClick={onRowClick ? () => onRowClick(row) : undefined}>
                {columns.map((column) => (
                  <td
                    key={column.key}
                    className={
                      [
                        // 稿子 `tableCard()` 的右对齐单元格是 `class="r num "`：
                        // `r` 右对齐，`num` 是 tabular-nums（数字等宽，列不跳）。
                        // 少了 `num`，金额/数量列每行宽度不一，看着像没对齐。
                        column.align === 'right' ? 'r num' : '',
                        column.mono ? 'mono' : '',
                      ]
                        .filter(Boolean)
                        .join(' ') || undefined
                    }
                  >
                    {column.render(row)}
                  </td>
                ))}
              </tr>
            ))}
        </tbody>
      </table>
    </div>
  );
}

export interface TableFooterProps {
  readonly left: ReactNode;
  readonly right?: ReactNode;
}

export function TableFooter({ left, right }: TableFooterProps) {
  return (
    <div className="tf">
      <span>{left}</span>
      {right !== undefined && <span>{right}</span>}
    </div>
  );
}

export interface PagerProps {
  readonly page: number;
  readonly pageCount: number;
  readonly onChange: (page: number) => void;
}

export function Pager({ page, pageCount, onChange }: PagerProps) {
  const go = (target: number) => onChange(Math.min(Math.max(1, target), Math.max(1, pageCount)));
  return (
    <div className="pager">
      <button type="button" title="首页" onClick={() => go(1)}>«</button>
      <button type="button" title="上一页" onClick={() => go(page - 1)}>‹</button>
      <button type="button" className="on" aria-current="page">{page}</button>
      <button type="button" title="下一页" onClick={() => go(page + 1)}>›</button>
      <button type="button" title="末页" onClick={() => go(pageCount)}>»</button>
    </div>
  );
}

export function Grid({ children, cols = 'g2' }: { readonly children: ReactNode; readonly cols?: 'g2' | 'bars' | 'cols3' }) {
  return <div className={cols}>{children}</div>;
}

export function Legend({ items }: { readonly items: readonly { readonly label: string; readonly colorVar: string }[] }) {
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

export function SubActions({ children }: { readonly children: ReactNode }) {
  return <div className="rowacts">{children}</div>;
}

export function Section({ title, children }: { readonly title: string; readonly children: ReactNode }) {
  return (
    <div className="sec">
      <h4>{title}</h4>
      {children}
    </div>
  );
}
