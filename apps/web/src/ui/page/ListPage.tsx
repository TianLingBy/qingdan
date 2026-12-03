import type { ReactNode } from 'react';
import { Card, CardHeader, PageHeader, Pager, Table, TableFooter, type ActionSpec, type Column } from '../layout';
import { Chip, ChipGroup, Search, Seg } from '../primitive';
import { StateBlock, EmptyState, ErrorState } from '../state';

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
  /**
   * 表格卡片**之前**的附加块（内联新建 / 编辑表单）。
   *
   * 为什么位置不能将就：主数据四页的新建表单是内联卡片（不是弹窗），且必须在列表**上方** ——
   * 点了「新建」表单却出现在列表下面，等于让人往下翻着找。放在 `children` 里做不到。
   */
  readonly beforeCard?: ReactNode;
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
}: ListPageProps<T>) {
  return (
    <div className="wrap">
      <PageHeader title={title} subtitle={subtitle} actions={actions} allows={allows} />

      {/*
        注意：稿子的这一层是 `div[data-state]`（工具条 + `#tbl` 的父节点），
        本骨架没有复刻这两层匿名 div —— 见 docs/ui/v3.0-redo/decisions.md D12：
        2026-12-03 在联调环境跑第 7 关，缺这两层会让整棵子树错位（8 处差异，内容一条没错）。
        这是**已登记的口径差异**，不在页面里各自补 wrapper 去骗它。
      */}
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
                  onClick={onChipChange ? () => onChipChange(chip.key) : undefined}
                >
                  {chip.label}
                </Chip>
              ))}
            </ChipGroup>
          )}
          <div className="grow" />
          {seg && <Seg options={seg.options} value={seg.value} onChange={seg.onChange} />}
          {extra}
        </div>
      )}

      {beforeCard}

      <Card className="list-card" dataState={state}>
        {(cardTitle || cardHint) && <CardHeader title={cardTitle} hint={cardHint} />}
        <StateBlock
          state={state}
          filled={
            <>
              <Table columns={columns} rows={rows} rowKey={rowKey} onRowClick={onRowClick} />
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
            </>
          }
          empty={empty ?? <EmptyState />}
          error={error ?? <ErrorState onRetry={onRetry} />}
        />
      </Card>

      {children}
    </div>
  );
}
