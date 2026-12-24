import type { InventoryFlow } from '@qingdan/contracts';
import { useQuery } from '@tanstack/react-query';
import {
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from 'react';
import {
  TableFooter,
  TableRow,
  TableScroll,
} from '../../components/TableChrome';
import { ExportButton } from '../../components/ExportButton';
import { DetailMetaDot } from '../../components/OrderDetailUI';
import { Icon, type IconName } from '../../components/icons/Icon';
import { useActiveCompany } from '../../layouts/company-switcher';
import { allows } from '../../lib/access';
import { formatShanghaiDateTime, formatShanghaiMonthDayTime } from '../../lib/date';
import { compareDecimal, formatQty } from '../../lib/decimal';
import { useEmployeeLabel } from '../../lib/employee-directory';
import { resolveListState } from '../../lib/list-state';
import { Chip, FlowType, PageHeader, Toolbar } from '../../ui';
import { authApi, authKeys } from '../auth/auth-api';
import { masterdataApi } from '../masterdata/masterdata-api';
import {
  internalTradeQueryKeys,
  internalTradesApi,
} from '../internal-trades/internal-trades-api';
import {
  processingApi,
  processingQueryKeys,
} from '../processing/processing-api';
import { purchaseApi, purchaseQueryKeys } from '../purchase/purchase-api';
import { salesApi, salesQueryKeys } from '../sales/sales-api';
import { inventoryApi, inventoryQueryKeys } from './inventory-api';
import { displayBatchNo, shortId } from './inventory-ui';

export type FlowDirectionFilter = 'all' | 'in' | 'out';
export type FlowDirection = 'in' | 'out' | 'zero';

const PRODUCT_DIRECTORY_KEY = [
  'masterdata',
  'products',
  { limit: 200 },
] as const;

const FLOW_EXPORT_COLUMNS = [
  '发生时间',
  '批次',
  '类型',
  '变动量',
  '来源单据',
  '经手人',
] as const;

const DIRECTION_FILTERS: readonly {
  readonly key: FlowDirectionFilter;
  readonly label: string;
  readonly icon: IconName | null;
}[] = [
  { key: 'all', label: '全部', icon: null },
  { key: 'in', label: '入库', icon: 'arrow-in' },
  { key: 'out', label: '出库', icon: 'arrow-out' },
];

const SOURCE_DOC_ROUTES: Readonly<Record<string, string>> = {
  A: '/purchase-orders',
  B: '/processing-orders',
  E: '/sales-orders',
  N: '/internal-trades',
  I: '/stocktakes',
  stocktake: '/stocktakes',
  R: '/reversals',
  S: '/reversals',
};

const SOURCE_DOC_QUERY_KEYS = {
  A: purchaseQueryKeys.list({ cursor: null, limit: 200 }),
  B: processingQueryKeys.list({ cursor: null }),
  E: salesQueryKeys.list({ cursor: null, limit: 200 }),
  N: internalTradeQueryKeys.list({ cursor: null, limit: 200 }),
} as const;

/**
 * 冻结契约没有 type 字段；入库 / 出库只按 delta 正负如实派生。
 * 零变动不伪造「锁定 / 调整」分类，表格显示为不可筛选的「变动」。
 */
export function flowDirection(delta: string): FlowDirection {
  const compared = compareDecimal(delta, '0');
  if (compared < 0) return 'out';
  if (compared > 0) return 'in';
  return 'zero';
}

function directionOf(delta: string): {
  readonly key: FlowDirection;
  readonly text: string;
  readonly icon: IconName | null;
  readonly value: string;
} {
  const key = flowDirection(delta);
  if (key === 'out') {
    return {
      key,
      text: '出库',
      icon: 'arrow-out',
      value: formatQty(delta).replace(/^-/, '−'),
    };
  }
  if (key === 'in') {
    return {
      key,
      text: '入库',
      icon: 'arrow-in',
      value: delta.startsWith('+') ? formatQty(delta) : `+${formatQty(delta)}`,
    };
  }
  return { key, text: '变动', icon: null, value: formatQty(delta) };
}

export function flowDeltaText(delta: string, unit: string): string {
  const value = directionOf(delta).value;
  return `${value}${unit.trim() ? ` ${unit.trim()}` : ''}`;
}

export function flowMatchesKeyword(
  flow: InventoryFlow,
  keyword: string,
  resolvedBatchNo: string | null,
  handledByLabel: string,
  resolvedSourceDocNo?: string | null,
  resolvedFullBatchNo?: string | null,
): boolean {
  const needle = keyword.trim().toLocaleLowerCase();
  if (!needle) return true;
  return [
    flow.batchId,
    resolvedBatchNo ?? '',
    resolvedFullBatchNo ?? '',
    flow.sourceDocType,
    flow.sourceDocId,
    resolvedSourceDocNo ?? '',
    sourceDocLabel(
      flow.sourceDocType,
      flow.sourceDocId,
      resolvedSourceDocNo ?? undefined,
      flow.occurredAt,
    ),
    flow.handledBy,
    handledByLabel,
  ]
    .join(' ')
    .toLocaleLowerCase()
    .includes(needle);
}

function batchFilterFromLocation(): {
  readonly batchId?: string;
  readonly batchNo?: string;
} {
  if (typeof window === 'undefined') return {};
  const search = new URLSearchParams(window.location.search);
  return {
    batchId: search.get('batchId') || undefined,
    batchNo: search.get('batchNo') || undefined,
  };
}

export function sourceDocHref(
  sourceDocType: string,
  sourceDocId: string,
): string | null {
  const route =
    SOURCE_DOC_ROUTES[sourceDocType] ??
    SOURCE_DOC_ROUTES[sourceDocType.toLocaleUpperCase()];
  if (!route) return null;
  return `${route}?id=${encodeURIComponent(sourceDocId)}`;
}

function sourceDocTypeKey(sourceDocType: string): string {
  return sourceDocType === 'stocktake'
    ? 'I'
    : sourceDocType.toLocaleUpperCase();
}

/**
 * 契约只回 sourceDocId，没有业务单号。优先使用各单据列表解析出的真实单号；
 * 演示库或权限受限时退回设计稿同形的短码，完整 ID 仍保留在链接 title 中。
 */
export function sourceDocLabel(
  sourceDocType: string,
  sourceDocId: string,
  resolvedOrderNo?: string,
  occurredAt?: string,
): string {
  const type = sourceDocTypeKey(sourceDocType);
  const compact = (value: string): string | null => {
    const matched = /^([ABENI])-(?:[^-]+-)?(\d{8})-(\d{4})$/i.exec(
      value.trim(),
    );
    if (!matched) return null;
    return `${matched[1]!.toUpperCase()}-${matched[2]!.slice(2, 6)}-${matched[3]}`;
  };
  const resolvedCompact = compact(resolvedOrderNo ?? '');
  if (resolvedCompact) return resolvedCompact;
  if (/^[ABENI]-\d{4}-\d{3,4}$/i.test(resolvedOrderNo?.trim() ?? '')) {
    return resolvedOrderNo!.trim().toUpperCase();
  }
  const idCompact = compact(sourceDocId);
  if (idCompact) return idCompact;
  const tail = /([0-9a-f]{4})$/i.exec(sourceDocId.trim())?.[1];
  const occurredMonth = /^\d{4}-(\d{2})-\d{2}/.exec(occurredAt ?? '')?.[1];
  const year = /^(\d{2})/.exec(occurredAt?.slice(2) ?? '')?.[1];
  if (tail && occurredMonth && year) {
    return `${type}-${year}${occurredMonth}-${tail.toUpperCase()}`;
  }
  return tail
    ? `${type}-${tail.toUpperCase()}`
    : `${type}-${shortId(sourceDocId)}`;
}

/**
 * 与服务端 `csv.ts` 同规则的公式注入防护：
 * Excel / WPS 会把以 `= + - @` 或制表 / 回车开头的单元格当公式执行，
 * 经手人姓名、商品单位等都是用户可控文本，导出前必须先加单引号再做引号转义。
 */
const CSV_FORMULA_PREFIX = /^[=+\-@\t\r]/;

function csvCell(value: string): string {
  const safe = CSV_FORMULA_PREFIX.test(value) ? `'${value}` : value;
  return `"${safe.replaceAll('"', '""')}"`;
}

export function inventoryFlowsCsv(
  rows: readonly InventoryFlow[],
  batchNoById: ReadonlyMap<string, string>,
  unitByBatchId: ReadonlyMap<string, string>,
  sourceDocNoById: ReadonlyMap<string, string>,
  employeeLabel: (id: string) => string,
): string {
  const lines = rows.map((flow) => {
    const kind = directionOf(flow.delta);
    const batchNo = batchNoById.get(flow.batchId) ?? shortId(flow.batchId);
    const sourceNo = sourceDocNoById.get(
      `${flow.sourceDocType}:${flow.sourceDocId}`,
    );
    return [
      formatShanghaiDateTime(flow.occurredAt),
      batchNo,
      kind.text,
      flowDeltaText(flow.delta, unitByBatchId.get(flow.batchId) ?? ''),
      sourceDocLabel(
        flow.sourceDocType,
        flow.sourceDocId,
        sourceNo,
        flow.occurredAt,
      ),
      employeeLabel(flow.handledBy),
    ].map(csvCell);
  });
  return [FLOW_EXPORT_COLUMNS.map(csvCell), ...lines]
    .map((line) => line.join(','))
    .join('\r\n');
}

/**
 * 游标分页接口没有「导出全量」参数；导出时逐页取完再在本地应用当前关键字与类型。
 * 重复游标直接报错，避免服务端异常时无限翻页。
 */
export async function collectCursorPages<T>(
  loadPage: (cursor: string | null) => Promise<{
    readonly items: readonly T[];
    readonly nextCursor: string | null;
  }>,
  initialCursor: string | null = null,
): Promise<T[]> {
  const rows: T[] = [];
  const seenCursors = new Set<string>();
  let cursor = initialCursor;

  while (true) {
    if (cursor !== null) {
      if (seenCursors.has(cursor)) {
        throw new Error('分页游标重复，已停止导出以避免死循环。');
      }
      seenCursors.add(cursor);
    }
    const page = await loadPage(cursor);
    rows.push(...page.items);
    if (page.nextCursor === null) return rows;
    cursor = page.nextCursor;
  }
}

function downloadCsv(csv: string): void {
  const url = URL.createObjectURL(
    new Blob(['\uFEFF', csv], {
      type: 'text/csv;charset=utf-8',
    }),
  );
  const link = document.createElement('a');
  link.href = url;
  link.download = '库存流水.csv';
  link.click();
  URL.revokeObjectURL(url);
}

function FlowPager({
  pageIndex,
  hasPrevious,
  hasNext,
  onPrevious,
  onNext,
}: {
  readonly pageIndex: number;
  readonly hasPrevious: boolean;
  readonly hasNext: boolean;
  readonly onPrevious: () => void;
  readonly onNext: () => void;
}) {
  return (
    <div className="pager" aria-label="库存流水分批">
      <button
        type="button"
        aria-label="上一批"
        disabled={!hasPrevious}
        onClick={onPrevious}
      >
        <Icon name="pg-prev" className="ic" />
      </button>
      <button
        type="button"
        className="on"
        aria-current="page"
        aria-label={`第 ${pageIndex + 1} 批`}
      >
        {pageIndex + 1}
      </button>
      <button
        type="button"
        aria-label="下一批"
        disabled={!hasNext}
        onClick={onNext}
      >
        <Icon name="pg-next" className="ic" />
      </button>
    </div>
  );
}

function RightHead({ children }: { readonly children: string }) {
  return <th className="r">{children}</th>;
}

function NumericCell({
  tone,
  children,
}: {
  readonly tone?: 'pos' | 'neg';
  readonly children: ReactNode;
}) {
  return <td className={`r num${tone ? ` ${tone}` : ''}`}>{children}</td>;
}

function StateRows({
  onClearFilters,
  onRetry,
}: {
  readonly onClearFilters: () => void;
  readonly onRetry: () => void;
}) {
  return (
    <>
      <tr className="st-tr st-empty">
        <td colSpan={6}>
          <div className="st-center st-wrap">
            <div className="st-ico">
              <Icon name="inbox" className="ic" />
            </div>
            <div className="st-title">还没有库存流水</div>
            <p className="st-desc">
              入库、出库、锁定与调整都会在这里留一条不可修改的记录（D2）。
            </p>
            <div className="st-actions">
              <button type="button" className="btn" onClick={onClearFilters}>
                清除筛选
              </button>
            </div>
          </div>
        </td>
      </tr>
      <tr className="st-tr st-loading">
        <td colSpan={6}>
          <div className="st-wrap st-skel">
            {[92, 78, 86, 64, 80].map((width) => (
              <div
                key={width}
                className="sk"
                style={{
                  height: '12px',
                  margin: '11px 0',
                  width: `${width}%`,
                }}
              />
            ))}
          </div>
        </td>
      </tr>
      <tr className="st-tr st-error">
        <td colSpan={6}>
          <div className="st-center st-wrap st-error">
            <div className="st-ico">
              <Icon name="warn" className="ic" />
            </div>
            <div className="st-title">数据加载失败</div>
            <p className="st-desc">
              网络波动或服务暂不可用，已保留你的筛选条件。
            </p>
            <div className="st-actions">
              <button type="button" className="btn pri btn-p" onClick={onRetry}>
                <Icon name="refresh" className="ic" />
                重试
              </button>
            </div>
          </div>
        </td>
      </tr>
    </>
  );
}

export interface SplitTraceView {
  readonly orderId: string | null;
  readonly orderNo: string | null;
  readonly fromBatchNo: string | null;
}

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function splitOrderLabel(value: string | null): string | null {
  const trimmed = value?.trim() ?? '';
  if (!trimmed || UUID_RE.test(trimmed)) return null;
  if (
    /^N-(?:[^-]+-)?\d{8}-\d{4}$/i.test(trimmed) ||
    /^N-\d{4}-\d{3,4}$/i.test(trimmed)
  ) {
    return sourceDocLabel('N', '', trimmed);
  }
  return trimmed;
}

/**
 * 拆批来源（#619）：只画后端真实可读的 N 单号与原批批次号。
 * 双 null（存量批次）或两项都不可读时整行不渲染；不用 UUID / 前 200 条列表兜底。
 */
export function SplitTraceMeta({
  splitTrace,
}: {
  readonly splitTrace: SplitTraceView;
}) {
  const orderLabel = splitOrderLabel(splitTrace.orderNo);
  const batchNo = splitTrace.fromBatchNo?.trim() ?? '';
  const batchLabel =
    batchNo && !UUID_RE.test(batchNo) ? displayBatchNo(batchNo) : null;
  if (!orderLabel && !batchLabel) return null;
  const orderHref =
    orderLabel && splitTrace.orderId
      ? sourceDocHref('N', splitTrace.orderId)
      : null;
  return (
    <p className="detail-meta">
      <span>拆批来源：</span>
      {orderLabel ? (
        orderHref ? (
          <a
            className="link"
            href={orderHref}
            title={`打开拆批来源 N 单 ${splitTrace.orderNo?.trim() ?? ''}`}
          >
            {orderLabel}
          </a>
        ) : (
          <span>{orderLabel}</span>
        )
      ) : null}
      {orderLabel && batchLabel ? <DetailMetaDot /> : null}
      {batchLabel ? <span title={batchNo}>{batchLabel}</span> : null}
    </p>
  );
}

export interface InventoryFlowsPageViewProps {
  readonly state: ReturnType<typeof resolveListState>;
  readonly rows: readonly InventoryFlow[];
  readonly batchNoById: ReadonlyMap<string, string>;
  readonly unitByBatchId: ReadonlyMap<string, string>;
  readonly sourceDocNoById: ReadonlyMap<string, string>;
  readonly employeeLabel: (id: string) => string;
  readonly keyword: string;
  readonly direction: FlowDirectionFilter;
  /**
   * 状态片计数（稿子 `PG['inventory-flows'].tools` 的 `标签<b>计数</b>`）。
   *
   * 契约是游标分页、没有 `total`，所以这里数的是**当前这一批**——
   * 和「类型筛选只筛当前批」同一口径，chip 的 `title` 里也写明了范围。
   */
  readonly filterCounts: Readonly<Record<FlowDirectionFilter, number>>;
  readonly batchLabel?: string;
  readonly splitTrace?: SplitTraceView | null;
  readonly canExport: boolean;
  readonly pageIndex: number;
  readonly hasNext: boolean;
  readonly onKeywordChange: (value: string) => void;
  readonly onDirectionChange: (value: FlowDirectionFilter) => void;
  readonly onClearBatchFilter: () => void;
  readonly onExport: () => void;
  readonly onPrevious: () => void;
  readonly onNext: () => void;
  readonly onClearFilters: () => void;
  readonly onRetry: () => void;
}

export function InventoryFlowsPageView({
  state,
  rows,
  batchNoById,
  unitByBatchId,
  sourceDocNoById,
  employeeLabel,
  keyword,
  direction,
  filterCounts,
  batchLabel,
  splitTrace,
  canExport,
  pageIndex,
  hasNext,
  onKeywordChange,
  onDirectionChange,
  onClearBatchFilter,
  onExport,
  onPrevious,
  onNext,
  onClearFilters,
  onRetry,
}: InventoryFlowsPageViewProps) {
  return (
    <section className="page-body">
      <PageHeader
        title="库存流水"
        subtitle="解释「可用量为什么变」。只追加、不修改（D2）：类型 / 变动量 / 来源单据 / 经手人（流水本身不带金额）。"
        aside={
          <ExportButton
            disabled={!canExport}
            title={
              canExport
                ? '导出当前筛选的库存流水 · 需要 inventory_flow.export 权限'
                : '需要 inventory_flow.export 权限'
            }
            onClick={onExport}
          />
        }
      />

      <div id="dyn" data-state={state}>
        <Toolbar>
          <label className="field">
            <Icon name="search" className="ic" />
            <input
              value={keyword}
              onChange={(event) => onKeywordChange(event.target.value)}
              placeholder="搜索批次、来源单据、经手人…"
              aria-label="搜索批次、来源单据、经手人"
              autoComplete="off"
            />
          </label>
          <div className="chips" aria-label="库存流水类型筛选">
            {DIRECTION_FILTERS.map((item) => (
              <button
                key={item.key}
                type="button"
                className={`chip${direction === item.key ? ' on' : ''}`}
                aria-pressed={direction === item.key}
                data-fkey={`flw|${item.key}`}
                title={
                  item.key === 'all'
                    ? `显示当前批全部库存流水（本批 ${filterCounts.all} 条）`
                    : `后端没有类型筛选参数，这里筛选当前批返回结果（本批 ${filterCounts[item.key]} 条）`
                }
                onClick={() => onDirectionChange(item.key)}
              >
                {item.icon ? <Icon name={item.icon} className="ic" /> : null}
                {item.label}
                <b>{filterCounts[item.key]}</b>
              </button>
            ))}
            {batchLabel ? (
              <Chip on onClick={onClearBatchFilter}>
                批次 {batchLabel}
                <Icon name="x" className="ic" />
              </Chip>
            ) : null}
          </div>
          <div className="grow" />
          <span className="note">
            <Icon name="shield" className="ic" />
            只追加，不允许改历史流水
          </span>
        </Toolbar>

        {splitTrace ? <SplitTraceMeta splitTrace={splitTrace} /> : null}

        <div id="tbl">
          <div
            className="card list-card"
            data-state={state}
            data-rows={rows.length}
            aria-busy={state === 'loading'}
          >
            <TableScroll>
              <table>
                <thead>
                  <tr>
                    <th>发生时间</th>
                    <th>批次</th>
                    <th>类型</th>
                    <RightHead>变动量</RightHead>
                    <th>来源单据</th>
                    <th>经手人</th>
                  </tr>
                </thead>
                <tbody data-state={state} data-rows={rows.length}>
                  {rows.map((flow, index) => {
                    const kind = directionOf(flow.delta);
                    const resolvedBatchNo =
                      batchNoById.get(flow.batchId) ?? shortId(flow.batchId);
                    const deltaText = flowDeltaText(
                      flow.delta,
                      unitByBatchId.get(flow.batchId) ?? '',
                    );
                    const sourceNo = sourceDocNoById.get(
                      `${flow.sourceDocType}:${flow.sourceDocId}`,
                    );
                    const sourceLabel = sourceDocLabel(
                      flow.sourceDocType,
                      flow.sourceDocId,
                      sourceNo,
                      flow.occurredAt,
                    );
                    const sourceHref = sourceDocHref(
                      flow.sourceDocType,
                      flow.sourceDocId,
                    );
                    return (
                      <TableRow key={flow.id} index={index}>
                        <td className="mono muted">
                          {formatShanghaiMonthDayTime(flow.occurredAt)}
                        </td>
                        <td className="mono" title={flow.batchId}>
                          <b>{resolvedBatchNo}</b>
                        </td>
                        <td>
                          {kind.icon ? (
                            <FlowType kind={kind.key === 'out' ? 'out' : 'in'}>
                              <Icon name={kind.icon} className="ic" />
                              {kind.text}
                            </FlowType>
                          ) : (
                            <span className="muted">{kind.text}</span>
                          )}
                        </td>
                        <NumericCell
                          tone={
                            kind.key === 'out'
                              ? 'neg'
                              : kind.key === 'in'
                                ? 'pos'
                                : undefined
                          }
                        >
                          <b>{deltaText}</b>
                        </NumericCell>
                        <td className="mono">
                          {sourceHref ? (
                            <a
                              className="link"
                              href={sourceHref}
                              title={`打开来源单据 · ${flow.sourceDocType} · ${flow.sourceDocId}`}
                            >
                              {sourceLabel}
                            </a>
                          ) : (
                            <span className="muted">{sourceLabel}</span>
                          )}
                        </td>
                        <td title={flow.handledBy}>
                          {employeeLabel(flow.handledBy)}
                        </td>
                      </TableRow>
                    );
                  })}
                  <StateRows
                    onClearFilters={onClearFilters}
                    onRetry={onRetry}
                  />
                </tbody>
              </table>
            </TableScroll>
            <TableFooter>
              <span>
                本批 {rows.length} 条 ·
                批次由服务端筛选；关键字与类型在当前批内筛选 ·
                只追加、不允许改历史流水
              </span>
              <FlowPager
                pageIndex={pageIndex}
                hasPrevious={pageIndex > 0}
                hasNext={hasNext}
                onPrevious={onPrevious}
                onNext={onNext}
              />
            </TableFooter>
          </div>
        </div>
      </div>
    </section>
  );
}

export function InventoryFlowsPage() {
  const initialBatch = useMemo(() => batchFilterFromLocation(), []);
  const [keyword, setKeyword] = useState('');
  const [direction, setDirection] = useState<FlowDirectionFilter>('all');
  const [batchId, setBatchId] = useState<string | undefined>(
    initialBatch.batchId,
  );
  const [cursors, setCursors] = useState<(string | null)[]>([null]);
  const [pageIndex, setPageIndex] = useState(0);
  const employeeLabel = useEmployeeLabel();

  const activeCompany = useActiveCompany();
  const me = useQuery({
    queryKey: authKeys.me,
    queryFn: authApi.me,
  });
  const companyIds = me.data?.companyIds ?? [];
  const companyId = companyIds.includes(activeCompany.companyId)
    ? activeCompany.companyId
    : '';
  useEffect(() => {
    setCursors([null]);
    setPageIndex(0);
  }, [companyId]);
  const filters = useMemo(
    () => ({
      companyId: companyId || undefined,
      batchId,
      cursor: cursors[pageIndex] ?? null,
    }),
    [companyId, batchId, cursors, pageIndex],
  );
  const flows = useQuery({
    queryKey: inventoryQueryKeys.flows(filters),
    queryFn: () => inventoryApi.listFlows(filters),
  });
  const batchDirectory = useQuery({
    queryKey: inventoryQueryKeys.batches({
      companyId: companyId || undefined,
      cursor: null,
      limit: 200,
    }),
    queryFn: () =>
      inventoryApi.listBatches({
        companyId: companyId || undefined,
        cursor: null,
        limit: 200,
      }),
    enabled: me.isSuccess,
  });

  const returnedRows = flows.data?.items ?? [];
  const filterCounts = useMemo(
    () => ({
      all: returnedRows.length,
      in: returnedRows.filter((flow) => flowDirection(flow.delta) === 'in')
        .length,
      out: returnedRows.filter((flow) => flowDirection(flow.delta) === 'out')
        .length,
    }),
    [returnedRows],
  );
  const sourceDocTypes = new Set(
    returnedRows.map((flow) => sourceDocTypeKey(flow.sourceDocType)),
  );
  const canReadPurchase = allows(me.data?.scope, 'purchase', 'read');
  const canReadProcessing = allows(me.data?.scope, 'processing', 'read');
  const canReadSales = allows(me.data?.scope, 'sales', 'read');
  const canReadInternalTrade = allows(me.data?.scope, 'internal_trade', 'read');
  const canReadStocktake = allows(me.data?.scope, 'stocktake', 'read');
  const canReadInventoryQty = allows(me.data?.scope, 'inventory_qty', 'read');
  const canReadAllInternalTrades = allows(
    me.data?.scope,
    'internal_trade',
    'read_all',
  );
  const myCompanyIds = me.data?.companyIds ?? [];

  // #619：批次详情带拆批回溯字段。只认后端详情接口，权限 / 公司 / 批次 / 身份校验
  // 全部在展示前做；任何一步失败都静默隐藏，不影响主流水。
  const splitBatchDetail = useQuery({
    queryKey: inventoryQueryKeys.batch(batchId ?? null),
    queryFn: () => inventoryApi.getBatch(batchId!),
    enabled: Boolean(batchId) && me.isSuccess && canReadInventoryQty,
    retry: false,
  });
  const currentSplitBatch =
    me.isSuccess &&
    canReadInventoryQty &&
    batchId &&
    splitBatchDetail.isSuccess &&
    splitBatchDetail.data &&
    splitBatchDetail.data.id === batchId &&
    myCompanyIds.includes(splitBatchDetail.data.companyId) &&
    (!companyId || splitBatchDetail.data.companyId === companyId)
      ? splitBatchDetail.data
      : null;
  const splitOrderId = currentSplitBatch?.splitOrderId ?? null;
  const splitFromBatchId = currentSplitBatch?.splitFromBatchId ?? null;
  const splitOrder = useQuery({
    queryKey: internalTradeQueryKeys.detail(splitOrderId),
    queryFn: () => internalTradesApi.detail(splitOrderId!),
    enabled:
      splitOrderId !== null &&
      currentSplitBatch !== null &&
      me.isSuccess &&
      canReadInternalTrade,
    retry: false,
  });
  const readableSplitOrder = (() => {
    const data = splitOrder.data;
    if (
      !data ||
      !splitOrder.isSuccess ||
      !splitOrderId ||
      !currentSplitBatch ||
      !me.isSuccess ||
      !canReadInternalTrade ||
      data.id !== splitOrderId
    ) {
      return null;
    }
    if (
      !myCompanyIds.includes(data.fromCompanyId) &&
      !myCompanyIds.includes(data.toCompanyId)
    ) {
      return null;
    }
    if (
      data.fromCompanyId !== currentSplitBatch.companyId &&
      data.toCompanyId !== currentSplitBatch.companyId
    ) {
      return null;
    }
    if (!canReadAllInternalTrades && data.handlerId !== me.data?.employeeId) {
      return null;
    }
    return data;
  })();
  const orderSettled =
    splitOrderId === null ||
    !canReadInternalTrade ||
    !me.isSuccess ||
    splitOrder.isError ||
    splitOrder.isSuccess;
  const canResolveSourceBatch =
    readableSplitOrder !== null
      ? myCompanyIds.includes(readableSplitOrder.fromCompanyId)
      : currentSplitBatch !== null &&
        myCompanyIds.some((id) => id !== currentSplitBatch.companyId);
  const splitSourceBatch = useQuery({
    queryKey: inventoryQueryKeys.batch(splitFromBatchId),
    queryFn: () => inventoryApi.getBatch(splitFromBatchId!),
    enabled:
      splitFromBatchId !== null &&
      currentSplitBatch !== null &&
      me.isSuccess &&
      canReadInventoryQty &&
      orderSettled &&
      canResolveSourceBatch,
    retry: false,
  });
  const readableSourceBatch = (() => {
    const data = splitSourceBatch.data;
    if (
      !data ||
      !splitSourceBatch.isSuccess ||
      !splitFromBatchId ||
      !currentSplitBatch ||
      !me.isSuccess ||
      !canReadInventoryQty ||
      data.id !== splitFromBatchId ||
      !myCompanyIds.includes(data.companyId)
    ) {
      return null;
    }
    if (
      readableSplitOrder &&
      data.companyId !== readableSplitOrder.fromCompanyId
    ) {
      return null;
    }
    return data;
  })();
  const splitOrderNo = readableSplitOrder?.orderNo?.trim() || null;
  const splitSourceBatchNo = readableSourceBatch?.batchNo?.trim() || null;
  const splitTrace: SplitTraceView | null =
    splitOrderNo || splitSourceBatchNo
      ? {
          orderId:
            splitOrderNo && readableSplitOrder ? readableSplitOrder.id : null,
          orderNo: splitOrderNo,
          fromBatchNo: splitSourceBatchNo,
        }
      : null;
  const products = useQuery({
    queryKey: PRODUCT_DIRECTORY_KEY,
    queryFn: () => masterdataApi.listProducts({ limit: 200 }),
    enabled: me.isSuccess,
    retry: false,
  });
  const purchaseDocs = useQuery({
    queryKey: SOURCE_DOC_QUERY_KEYS.A,
    queryFn: () => purchaseApi.list({ cursor: null, limit: 200 }),
    enabled: me.isSuccess && canReadPurchase && sourceDocTypes.has('A'),
    retry: false,
  });
  const processingDocs = useQuery({
    queryKey: SOURCE_DOC_QUERY_KEYS.B,
    queryFn: () => processingApi.list({ cursor: null, limit: 200 }),
    enabled: me.isSuccess && canReadProcessing && sourceDocTypes.has('B'),
    retry: false,
  });
  const salesDocs = useQuery({
    queryKey: SOURCE_DOC_QUERY_KEYS.E,
    queryFn: () => salesApi.list({ cursor: null, limit: 200 }),
    enabled: me.isSuccess && canReadSales && sourceDocTypes.has('E'),
    retry: false,
  });
  const internalTradeDocs = useQuery({
    queryKey: SOURCE_DOC_QUERY_KEYS.N,
    queryFn: () => internalTradesApi.list({ cursor: null, limit: 200 }),
    enabled: me.isSuccess && canReadInternalTrade && sourceDocTypes.has('N'),
    retry: false,
  });
  const stocktakes = useQuery({
    queryKey: inventoryQueryKeys.stocktakes({
      cursor: null,
      limit: 200,
    }),
    queryFn: () =>
      inventoryApi.listStocktakes({
        cursor: null,
        limit: 200,
      }),
    enabled: me.isSuccess && canReadStocktake && sourceDocTypes.has('I'),
    retry: false,
  });
  const batchNoById = useMemo(
    () =>
      new Map(
        (batchDirectory.data?.items ?? []).map((batch) => [
          batch.id,
          displayBatchNo(batch.batchNo),
        ]),
      ),
    [batchDirectory.data],
  );
  const fullBatchNoById = useMemo(
    () =>
      new Map(
        (batchDirectory.data?.items ?? []).map((batch) => [
          batch.id,
          batch.batchNo,
        ]),
      ),
    [batchDirectory.data],
  );
  const productUnitById = useMemo(
    () =>
      new Map(
        (products.data?.items ?? []).map((product) => [
          product.id,
          product.unit,
        ]),
      ),
    [products.data],
  );
  const unitByBatchId = useMemo(
    () =>
      new Map(
        (batchDirectory.data?.items ?? []).map((batch) => [
          batch.id,
          productUnitById.get(batch.productId) ?? '',
        ]),
      ),
    [batchDirectory.data, productUnitById],
  );
  const sourceDocNoById = useMemo(() => {
    const numberById = new Map<string, string>();
    (purchaseDocs.data?.items ?? []).forEach((order) => {
      numberById.set(order.id, order.orderNo);
    });
    (processingDocs.data?.items ?? []).forEach((order) => {
      numberById.set(order.id, order.orderNo);
    });
    (salesDocs.data?.items ?? []).forEach((order) => {
      numberById.set(order.id, order.orderNo);
    });
    (internalTradeDocs.data?.items ?? []).forEach((order) => {
      numberById.set(order.id, order.orderNo);
    });
    (stocktakes.data?.items ?? []).forEach((stocktake) => {
      numberById.set(stocktake.id, stocktake.stocktakeNo);
    });
    return new Map(
      returnedRows.flatMap((flow) => {
        const orderNo = numberById.get(flow.sourceDocId);
        return orderNo
          ? [[`${flow.sourceDocType}:${flow.sourceDocId}`, orderNo] as const]
          : [];
      }),
    );
  }, [
    internalTradeDocs.data,
    processingDocs.data,
    purchaseDocs.data,
    returnedRows,
    salesDocs.data,
    stocktakes.data,
  ]);
  const searchedRows = returnedRows.filter((flow) =>
    flowMatchesKeyword(
      flow,
      keyword,
      batchNoById.get(flow.batchId) ?? null,
      employeeLabel(flow.handledBy),
      sourceDocNoById.get(`${flow.sourceDocType}:${flow.sourceDocId}`),
      fullBatchNoById.get(flow.batchId) ?? null,
    ),
  );
  const rows = searchedRows.filter(
    (flow) => direction === 'all' || flowDirection(flow.delta) === direction,
  );
  const listState = resolveListState({
    isPending: flows.isPending,
    hasError: flows.isError,
    isEmpty: returnedRows.length === 0,
  });
  const displayState =
    listState === 'filled' && rows.length === 0 ? 'empty' : listState;
  const canExport = allows(me.data?.scope, 'inventory_flow', 'export');

  const exportAll = async () => {
    const exportFlows = await collectCursorPages((cursor) =>
      inventoryApi.listFlows({
        batchId,
        cursor,
      }),
    );
    const exportBatches = await collectCursorPages((cursor) =>
      inventoryApi.listBatches({
        cursor,
        limit: 200,
      }),
    );
    const exportBatchNoById = new Map(
      exportBatches.map((batch) => [batch.id, displayBatchNo(batch.batchNo)]),
    );
    const exportUnitByBatchId = new Map(
      exportBatches.map((batch) => [
        batch.id,
        productUnitById.get(batch.productId) ?? '',
      ]),
    );
    const exportSourceDocNoById = new Map(sourceDocNoById);
    const sourceTypes = new Set(
      exportFlows.map((flow) => sourceDocTypeKey(flow.sourceDocType)),
    );
    if (sourceTypes.has('A') && canReadPurchase) {
      const docs = await collectCursorPages((cursor) =>
        purchaseApi.list({ cursor, limit: 200 }),
      );
      docs.forEach((order) => {
        exportSourceDocNoById.set(`A:${order.id}`, order.orderNo);
      });
    }
    if (sourceTypes.has('B') && canReadProcessing) {
      const docs = await collectCursorPages((cursor) =>
        processingApi.list({ cursor }),
      );
      docs.forEach((order) => {
        exportSourceDocNoById.set(`B:${order.id}`, order.orderNo);
      });
    }
    if (sourceTypes.has('E') && canReadSales) {
      const docs = await collectCursorPages((cursor) =>
        salesApi.list({ cursor, limit: 200 }),
      );
      docs.forEach((order) => {
        exportSourceDocNoById.set(`E:${order.id}`, order.orderNo);
      });
    }
    if (sourceTypes.has('N') && canReadInternalTrade) {
      const docs = await collectCursorPages((cursor) =>
        internalTradesApi.list({ cursor, limit: 200 }),
      );
      docs.forEach((order) => {
        exportSourceDocNoById.set(`N:${order.id}`, order.orderNo);
      });
    }
    if (sourceTypes.has('I') && canReadStocktake) {
      const docs = await collectCursorPages((cursor) =>
        inventoryApi.listStocktakes({ cursor, limit: 200 }),
      );
      docs.forEach((stocktake) => {
        exportSourceDocNoById.set(`I:${stocktake.id}`, stocktake.stocktakeNo);
        exportSourceDocNoById.set(
          `stocktake:${stocktake.id}`,
          stocktake.stocktakeNo,
        );
      });
    }
    const exportRows = exportFlows.filter((flow) => {
      const keywordMatches = flowMatchesKeyword(
        flow,
        keyword,
        exportBatchNoById.get(flow.batchId) ?? null,
        employeeLabel(flow.handledBy),
        exportSourceDocNoById.get(`${flow.sourceDocType}:${flow.sourceDocId}`),
        fullBatchNoById.get(flow.batchId) ?? null,
      );
      return (
        keywordMatches &&
        (direction === 'all' || flowDirection(flow.delta) === direction)
      );
    });
    downloadCsv(
      inventoryFlowsCsv(
        exportRows,
        exportBatchNoById,
        exportUnitByBatchId,
        exportSourceDocNoById,
        employeeLabel,
      ),
    );
  };

  const clearFilters = () => {
    setKeyword('');
    setDirection('all');
    setBatchId(undefined);
    setCursors([null]);
    setPageIndex(0);
  };

  return (
    <InventoryFlowsPageView
      state={displayState}
      rows={rows}
      batchNoById={batchNoById}
      unitByBatchId={unitByBatchId}
      sourceDocNoById={sourceDocNoById}
      employeeLabel={employeeLabel}
      keyword={keyword}
      direction={direction}
      filterCounts={filterCounts}
      batchLabel={
        batchId
          ? (initialBatch.batchNo ??
            batchNoById.get(batchId) ??
            shortId(batchId))
          : undefined
      }
      splitTrace={splitTrace}
      canExport={canExport}
      pageIndex={pageIndex}
      hasNext={Boolean(flows.data?.nextCursor)}
      onKeywordChange={setKeyword}
      onDirectionChange={(value) => {
        setDirection(value);
        setPageIndex(0);
      }}
      onClearBatchFilter={() => {
        setBatchId(undefined);
        setCursors([null]);
        setPageIndex(0);
      }}
      onExport={() => void exportAll()}
      onPrevious={() => setPageIndex((index) => Math.max(0, index - 1))}
      onNext={() => {
        const nextCursor = flows.data?.nextCursor;
        if (!nextCursor) return;
        setCursors((items) => [...items.slice(0, pageIndex + 1), nextCursor]);
        setPageIndex((index) => index + 1);
      }}
      onClearFilters={clearFilters}
      onRetry={() => void flows.refetch()}
    />
  );
}
