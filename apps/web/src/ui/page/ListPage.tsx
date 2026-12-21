import type { ReactNode } from 'react';
import type { IconName } from '../../components/icons/Icon';
import { ListEmpty, ListError, ListLoading } from '../../components/ListStates';
import { Card, CardHeader, PageHeader, Pager, Table, TableFooter, type ActionSpec, type Column } from '../layout';
import { Chip, ChipGroup, Search, Seg } from '../primitive';

/**
 * ui/page/ListPage（#511）：列表页骨架。
 *
 * 一个列表页 = 这张单填三块：
 *   1. 页头（title / subtitle / actions）
 *   2. 工具栏（search / chips / seg / extra）
 *   3. 表格（columns / rows） + 页脚（统计 / 分页）
 * 四态由 state 驱动，四分支常驻 DOM。
 *
 * 硬规矩（#511 不许做的事）：
 * - 骨架里不写业务字段（出现「采购单」三字即违规）；
 * - 不写死列宽与文案（全部由 props 传）；
 * - 权限由 ActionSpec.need 传进来，骨架调 allows() 判显隐/置灰。
 */

export interface ListChipSpec {
  readonly key: string;
  readonly label: string;
  readonly count?: number | string;
  /** 状态片图标：稿子 `PG['audit-logs'].tools` 的 `成功` / `被拒绝` 带对勾与叉。 */
  readonly icon?: IconName;
  /** 悬停说明。计数只覆盖「当前这一批」时，用它把范围写清楚。 */
  readonly title?: string;
}

export interface ListPageProps<T> {
  readonly title: string;
  readonly subtitle?: string;
  readonly actions?: readonly ActionSpec[];
  /** 权限判定注入（页面向骨架提供，骨架不 import access）。 */
  readonly allows?: (scope: string) => boolean;

  readonly search?: {
    readonly placeholder: string;
    readonly value: string;
    readonly onChange: (value: string) => void;
    readonly kbd?: string;
  };
  readonly chips?: readonly ListChipSpec[];
  readonly chipValue?: string;
  readonly onChipChange?: (key: string) => void;
  readonly seg?: {
    readonly options: readonly { readonly value: string; readonly label: string }[];
    readonly value: string;
    readonly onChange: (value: string) => void;
    /** 悬停说明：稿子 `div.seg title="来源"`。 */
    readonly title?: string;
  };
  /** 工具栏右侧附加筛选（下拉/图例），按页面传入。 */
  readonly extra?: ReactNode;

  readonly columns: readonly Column<T>[];
  readonly rows: readonly T[];
  readonly rowKey: (row: T) => string;
  readonly onRowClick?: (row: T) => void;

  readonly state?: 'filled' | 'empty' | 'loading' | 'error';
  readonly empty?: ReactNode;
  readonly onRetry?: () => void;

  readonly footerLeft?: ReactNode;
  readonly pager?: {
    readonly page: number;
    readonly pageCount: number;
    readonly onChange: (page: number) => void;
  };
  /**
   * 页脚右侧的翻页器（与 `pager` 二选一，`pager` 优先）。
   *
   * 为什么要开这个口子：`pager` 是页码模式（`page / pageCount`），而 `PageQuerySchema`
   * 那批游标分页的列表（操作日志 / API 令牌 / 加工 B …）拿不到 `total`，只能画
   * 「上一批 / 下一批」（`components/ListPager.tsx` 的 `BatchPager`）。骨架若只认页码，
   * 这些页要么画假页码，要么把翻页器塞进左侧那个 `<span>` 里破坏 `.tf` 的两端对齐。
   */
  readonly footerRight?: ReactNode;
  /** 表格卡片标题（稿子 card-h h3）；省略则不画 card-h。 */
  readonly cardTitle?: ReactNode;
  readonly cardHint?: ReactNode;
  /**
   * 错误块。省略 = 骨架默认的 `ErrorState`（固定文案 + 重试）。
   *
   * 为什么要开这个口子：403（敏感读缺权限）和网络故障的下一步完全不同，
   * 页面得能说「**缺哪个权限点、找谁开**」。`StateBlock` 本来就收 `error`，
   * 骨架只是没把它透出来。
   */
  readonly error?: ReactNode;
  /**
   * 表格卡片之后的附加块（内联详情卡 / 说明段）。
   *
   * 为什么要开这个口子：稿子有一类页（主数据四页）是「点行在下方展开详情面板」，
   * 详情是**内联卡片**而不是弹窗，且必须落在 `.wrap` 的内边距里。
   * 骨架如果把内容挡在外面，页面就只能再包一层 `.wrap`，那就是第二份页头容器。
   */
  readonly children?: ReactNode;
  /** 表格卡片**之前**的附加块（内联新建 / 编辑表单）。
   *
   * 为什么位置不能将就：主数据四页的新建表单是内联卡片（不是弹窗），且必须在列表**上方** ——
   * 点了「新建」表单却出现在列表下面，等于让人往下翻着找。放在 `children` 里做不到。
   */
  readonly beforeCard?: ReactNode;
  /** 可选附加根容器类名（如主数据页 `md-page` / `has-detail`）。 */
  readonly className?: string;
  /** 为 true 时将表格与 `children`（详情面板）并排排成主从分栏（`.md-split`）。 */
  readonly splitDetail?: boolean;
}

export function ListPage<T>({
  title,
  subtitle,
  actions,
  allows,
  search,
  chips,
  chipValue,
  onChipChange,
  seg,
  extra,
  columns,
  rows,
  rowKey,
  onRowClick,
  state = 'filled',
  empty,
  error,
  onRetry,
  footerLeft,
  pager,
  footerRight,
  cardTitle,
  cardHint,
  children,
  beforeCard,
  className,
  splitDetail = false,
}: ListPageProps<T>) {
  const tableAndDetail = (
    <>
      <div id="tbl">
      <Card className="list-card" dataState={state}>
        {(cardTitle || cardHint) && <CardHeader title={cardTitle} hint={cardHint} />}
        {/*
          稿子 `tableCard()`（`design/v3.0/index.html:1541`）的层级是
          `div.card.list-card > div.tw > table > thead + tbody(状态行)`，`.tf` 是卡片里 `.tw` 的兄弟。
          四态不是四块 `.st-block`，而是 **tbody 里常驻的三行 `tr.st-tr.st-*`** ——
          换成 `.st-block` 会多一层宿主，卡片层级整棵错位（第 7 关 `/1/1/0` 起全对不上）。
        */}
        <Table
          columns={columns}
          rows={rows}
          rowKey={rowKey}
          onRowClick={onRowClick}
          state={state}
          stateRows={
            <>
              <tr className="st-tr st-empty">
                <td colSpan={columns.length}>
                  {empty ?? <ListEmpty title="这里还没有数据" />}
                </td>
              </tr>
              <tr className="st-tr st-loading">
                <td colSpan={columns.length}>
                  <ListLoading />
                </td>
              </tr>
              <tr className="st-tr st-error">
                <td colSpan={columns.length}>
                  {error ?? <ListError title="列表加载失败" onRetry={onRetry} />}
                </td>
              </tr>
            </>
          }
        />
        {(footerLeft || pager || footerRight) && (
          <TableFooter
            left={footerLeft}
            right={
              pager ? (
                <Pager page={pager.page} pageCount={pager.pageCount} onChange={pager.onChange} />
              ) : (
                footerRight
              )
            }
          />
        )}
      </Card>
      </div>{/* div#tbl */}

      {children}
    </>
  );

  return (
    <section className={className ? `page-body ${className}` : 'page-body'}>
      <PageHeader title={title} subtitle={subtitle} actions={actions} allows={allows} />

      {/*
        稿子的页面容器只有两个孩子：`.ph` 和 `div#dyn[data-state]`（`design/v3.0/index.html:1501`）。
        `#dyn` 是四态的宿主，本身没有任何布局样式，但少这一层会让第 7 关（`ui:dom`）
        从 `/1` 起整棵子树错位 —— 单采购/加工/销售/结算几页早就照稿子留了这层
        （见 `PurchaseOrdersPage` 的 `div#dyn[data-state]`），列表页骨架也必须一样。
      */}
      <div id="dyn" data-state={state}>
      {(search || (chips && chips.length > 0) || seg || extra) && (
        <div className="tools">
          {search && (
            <Search placeholder={search.placeholder} value={search.value} onChange={search.onChange} kbd={search.kbd} />
          )}
          {chips && chips.length > 0 && (
            <ChipGroup>
              {chips.map((chip) => (
                <Chip
                  key={chip.key}
                  on={chip.key === chipValue}
                  count={chip.count}
                  icon={chip.icon}
                  title={chip.title}
                  onClick={onChipChange ? () => onChipChange(chip.key) : undefined}
                >
                  {chip.label}
                </Chip>
              ))}
            </ChipGroup>
          )}
          {/*
            稿子列表页工具栏的顺序是 search → chips → **seg → grow → 尾注**
            （`PG['audit-logs'].tools`，`design/v3.0/index.html:1803-1810`）；
            `.grow` 只负责把尾注顶到右边，所以它必须排在 seg 之后。
          */}
          {seg && (
            <Seg
              options={seg.options}
              value={seg.value}
              onChange={seg.onChange}
              {...(seg.title !== undefined ? { title: seg.title } : {})}
            />
          )}
          {(seg || extra) && <div className="grow" />}
          {extra}
        </div>
      )}

      {beforeCard}

      {splitDetail ? <div className="md-split">{tableAndDetail}</div> : tableAndDetail}
      </div>{/* div[data-state]（#dyn） */}
    </section>
  );
}
