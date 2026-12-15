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
  /**
   * 副标题下面的一行小字说明（`.ph .note`）。
   *
   * 为什么需要：稿子的 `.ph` 只有「标题 + 副标题 + 右侧动作」，但有几页确实要在
   * 标题区挂一句口径说明（例：流程图页「本期只做业务全流程图 D7 / 对全员开放 D44」）。
   * 让它作为 `.ph` 内部的一行，间距才对；挂到页面流里会被 `.ph` 的 26px 下边距
   * 和栅格 gap 叠成 40px 以上的空洞。可选、不传就不渲染，不影响其它页。
   */
  readonly footnote?: string;
  readonly actions?: readonly ActionSpec[];
  /**
   * 右侧 `.acts` 里的非按钮内容（稿子里权限页的岗位 `.seg` 就长在这儿）。
   *
   * 为什么不能用 `actions` 硬凑：`actions` 每项都会渲染成 `Button`，而岗位切换是
   * 分段选择器、走 `Seg`；包一层 `Actions` 再塞进 `actions` 会多出一层 `.acts`。
   * 传进来直接落进 `.ph > .acts`，与稿子 `head()` + `acts()` 同构。
   */
  readonly aside?: ReactNode;
  /** 注入权限判定，避免组件层直接 import access（保持纯展示）。 */
  readonly allows?: (scope: string) => boolean;
}

export function PageHeader({ title, subtitle, footnote, actions = [], aside, allows }: PageHeaderProps) {
  return (
    <div className="ph">
      <div>
        <h1>{title}</h1>
        {subtitle && <p>{subtitle}</p>}
        {footnote && <p className="note">{footnote}</p>}
      </div>
      <div className="acts">
        {aside}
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

export interface ToolbarProps {
  readonly children: ReactNode;
}

/**
 * 列表筛选条：稿子的 `.tools`（搜索 / 筛选 / 分段 / 右侧动作排成一行）。
 *
 * 为什么单独开一个组件：`.tools` 属于设计稿零件，页面不许直接写类名；
 * `ListPage` 内部用的是同一条规则，页面自建筛选条时也应该走这里。
 */
export function Toolbar({ children }: ToolbarProps) {
  return <div className="tools">{children}</div>;
}

export interface ActionsProps {
  readonly children: ReactNode;
}

/** 一组操作按钮：稿子的 `.acts`（`.ph` 右侧按钮行与表格下方的保存 / 撤销同源）。 */
export function Actions({ children }: ActionsProps) {
  return <div className="acts">{children}</div>;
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
  /**
   * 次要信息（时间 / 外键这类）。稿子 `tableCard()` 的列定义直接写 `c: 'mono muted'`，
   * 让 `muted` 落在 `<td>` 上；包一层 `<span class="muted">` 会多一个文本宿主节点。
   */
  readonly muted?: boolean;
  readonly render: (row: T) => ReactNode;
}

export interface TableProps<T> {
  readonly columns: readonly Column<T>[];
  readonly rows: readonly T[];
  readonly rowKey: (row: T) => string;
  readonly onRowClick?: (row: T) => void;
  readonly state?: 'filled' | 'empty' | 'loading' | 'error';
  /**
   * 逐行附加类名。用于「这一行是历史/已失效」的压暗（如已吊销的登录会话）。
   * 只允许返回全局已定义的语义类（`muted` 等），不要在页面里写死颜色。
   */
  readonly rowClassName?: (row: T) => string | undefined;
  /**
   * 四态里的空 / 加载 / 错误三行（`<tr class="st-tr st-*">`），由调用方拼好塞进 tbody。
   *
   * 稿子 `tableCard()` 的三行状态和真实数据行**在同一个 tbody 里常驻**，靠
   * `tbody[data-state]` 显隐（`design/v3.0/index.html:1208`、`app-v30.css:554`），
   * 所以 `data-state` 必须挂在 tbody 上，而不是 table 上。
   */
  readonly stateRows?: ReactNode;
}

export function Table<T>({ columns, rows, rowKey, onRowClick, state = 'filled', rowClassName, stateRows }: TableProps<T>) {
  return (
    <div className="tw">
      <table>
        <thead>
          <tr>
            {columns.map((column) => (
              <th key={column.key} className={column.align === 'right' ? 'r' : undefined}>
                {column.title}
              </th>
            ))}
          </tr>
        </thead>
        <tbody data-state={state}>
          {rows.map((row) => (
            <tr
              key={rowKey(row)}
              className={[onRowClick ? 'r-row click' : 'r-row', rowClassName?.(row) ?? ''].filter(Boolean).join(' ')}
              onClick={onRowClick ? () => onRowClick(row) : undefined}
            >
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
                      column.muted ? 'muted' : '',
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
          {stateRows}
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
