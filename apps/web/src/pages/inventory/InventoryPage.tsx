import type { InventoryAlertItem, InventoryBatch } from '@qingdan/contracts';
import { useQueries, useQuery } from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
import { useEffect, useMemo, useState } from 'react';
import { createPortal } from 'react-dom';
import { KpiStrip } from '../../components/KpiStrip';
import { Icon } from '../../components/icons/Icon';
import {
  COMPOSITION_SEGMENTS,
  Composition,
  InventoryClickableRow,
  InventoryPager,
  InventoryStateRows,
  NumericCell,
  RightHead,
  amountText,
  batchAgeDays,
} from '../../components/inventory/InventoryTableParts';
import { useActiveCompany } from '../../layouts/company-switcher';
import { allows } from '../../lib/access';
import { useCompanyLabel } from '../../lib/company-directory';
import { formatQty } from '../../lib/decimal';
import { useEmployeeLabel } from '../../lib/employee-directory';
import { resolveListState, type ListState } from '../../lib/list-state';
import { Alert, Button, PageHeader, Toolbar } from '../../ui';
import { authApi, authKeys } from '../auth/auth-api';
import { masterdataApi } from '../masterdata/masterdata-api';
import { BatchCostAdjustments } from './BatchCostAdjustments';
import { inventoryApi, inventoryQueryKeys } from './inventory-api';
import { displayBatchNo } from './inventory-ui';

export { batchAgeDays };

const PRODUCT_DIRECTORY_KEY = [
  'masterdata',
  'products',
  { limit: 200 },
] as const;

export type InventoryQuickFilter = 'all' | 'low' | 'transit' | 'hold';

/** 单个公司的预警查询状态（useQueries 返回的 isPending / isError 派生）。 */
export type AlertQueryStatus = 'loading' | 'error' | 'ready';
/** 当前页所有公司预警查询的汇总状态。 */
export type AlertsStatus = 'loading' | 'partial' | 'error' | 'ready';

/**
 * 统一重试入口：批次查询与预警查询一起重发。
 * 预警是多家公司各一条 query，部分失败时必须把失败/未决的公司也补发。
 */
export function refetchInventoryQueries(
  refetchBatches: () => Promise<unknown>,
  refetchAlerts: readonly (() => Promise<unknown>)[],
): Promise<unknown> {
  return Promise.allSettled([
    Promise.resolve().then(refetchBatches),
    ...refetchAlerts.map((refetch) => Promise.resolve().then(refetch)),
  ]);
}

const QUICK_FILTERS: readonly {
  readonly key: InventoryQuickFilter;
  readonly label: string;
  readonly icon: 'warn' | null;
}[] = [
  { key: 'all', label: '全部', icon: null },
  { key: 'low', label: '低库存预警', icon: 'warn' },
  { key: 'transit', label: '有在途', icon: null },
  { key: 'hold', label: '有占用', icon: null },
];

export function quickFilterMatches(
  batch: InventoryBatch,
  filter: InventoryQuickFilter,
  alertBatchIds: ReadonlySet<string>,
): boolean {
  if (filter === 'all') return true;
  if (filter === 'low') return alertBatchIds.has(batch.id);
  if (filter === 'transit') return Number(batch.inTransitQty) > 0;
  return Number(batch.pendingExecutionQty) > 0;
}

export interface InventoryPageViewProps {
  readonly state: ListState;
  readonly rows: readonly InventoryBatch[];
  readonly total: number;
  readonly page: number;
  readonly pageSize: number;
  readonly keyword: string;
  readonly filter: InventoryQuickFilter;
  readonly alertsByBatch: ReadonlyMap<string, InventoryAlertItem>;
  readonly alertStatus: AlertsStatus;
  readonly alertLoadedCount: number;
  readonly alertTotalCount: number;
  readonly alertStateByCompany: ReadonlyMap<string, AlertQueryStatus>;
  /**
   * chips 计数：`all` 是整批结果总数，其余是当页命中数（后端没有这几个筛选参数）。
   * 低库存计数在预警查询未全部成功时为 `null`（未知），不能假装成 0。
   */
  readonly filterCounts: Readonly<Record<InventoryQuickFilter, number | null>>;
  readonly productNames: ReadonlyMap<string, string>;
  readonly companyLabel: (id: string) => string;
  readonly employeeLabel: (id: string) => string;
  readonly canViewPrice: boolean;
  readonly canExport: boolean;
  readonly canViewCostAdjustments: boolean;
  readonly canChangeCostAdjustments: boolean;
  readonly exportError: string | null;
  readonly onKeywordChange: (value: string) => void;
  readonly onFilterChange: (value: InventoryQuickFilter) => void;
  readonly onPageChange: (value: number) => void;
  readonly onPageSizeChange: (value: number) => void;
  readonly onExport: () => void;
  readonly onOpenFlows: (batch: InventoryBatch) => void;
  readonly onOpenCostAdjustment: () => void;
  readonly onClearFilters: () => void;
  readonly onRetry: () => void;
}

function InventoryPageView({
  state,
  rows,
  total,
  page,
  pageSize,
  keyword,
  filter,
  alertsByBatch,
  alertStatus,
  alertLoadedCount,
  alertTotalCount,
  alertStateByCompany,
  filterCounts,
  productNames,
  companyLabel,
  employeeLabel,
  canViewPrice,
  canExport,
  canViewCostAdjustments,
  canChangeCostAdjustments,
  exportError,
  onKeywordChange,
  onFilterChange,
  onPageChange,
  onPageSizeChange,
  onExport,
  onOpenFlows,
  onOpenCostAdjustment,
  onClearFilters,
  onRetry,
}: InventoryPageViewProps) {
  const alertStatusLabel =
    alertStatus === 'loading'
      ? '加载中…'
      : alertStatus === 'error'
        ? '加载失败'
        : alertStatus === 'partial'
          ? '部分失败'
          : '';
  const alertFooterSuffix =
    alertStatus === 'loading'
      ? ' · 预警加载中…'
      : alertStatus === 'error'
        ? ' · 预警加载失败'
        : alertStatus === 'partial'
          ? ' · 部分公司预警加载失败'
          : '';
  return (
    <section className="page-body">
      <PageHeader
        title="库存数量"
        aside={
          <>
            <Button
              icon="arrow-in"
              disabled={!canExport}
              title={
                canExport
                  ? '导出当前公司 / 关键词下的全部库存批次（快捷筛选只筛当前页）· 需要 inventory_qty.export 权限'
                  : '需要 inventory_qty.export 权限'
              }
              onClick={onExport}
            >
              导出 CSV
            </Button>
            {canViewCostAdjustments ? (
              <Button
                icon="adjust"
                disabled={!canChangeCostAdjustments}
                title={
                  canChangeCostAdjustments
                    ? '按批次查看并处理成本更正 · 需要 inventory_qty.update 或 inventory_qty.approve 权限'
                    : '需要 inventory_qty.update 或 inventory_qty.approve 权限'
                }
                onClick={onOpenCostAdjustment}
              >
                成本更正
              </Button>
            ) : null}
          </>
        }
      />

      {state === 'filled' ? (
        <KpiStrip
          label="库存摘要"
          items={QUICK_FILTERS.map(({ key, label }) => {
            const count = filterCounts[key];
            const totalBatches = filterCounts.all;
            return {
              key,
              label,
              value: count ?? '—',
              sub: '本页批次',
              tone: key === 'low' && count !== null ? (count > 0 ? 'bad' : 'ok')
                : key === 'transit' ? 'transit' : 'default',
              percent: count !== null && totalBatches ? (count / totalBatches) * 100 : undefined,
              active: filter === key,
              onClick: () => onFilterChange(key),
            };
          })}
        />
      ) : null}

      <div id="dyn" data-state={state}>
        <Toolbar>
          <label className="field">
            <Icon name="search" className="ic" />
            <input
              value={keyword}
              onChange={(event) => onKeywordChange(event.target.value)}
              placeholder="搜索批次、商品、仓库…"
              aria-label="搜索批次、商品或公司"
              autoComplete="off"
            />
          </label>
          <div className="chips" aria-label="库存快速筛选">
            {/* 稿子 `PG.inventory.tools()`（index.html:1684-1687）：`<图标?>标签<b>计数</b>`。
                计数只在 chips 上，不在警报列上（测试断言警报列后面不许紧跟 `<b>`）。 */}
            {QUICK_FILTERS.map((item) => (
              <button
                key={item.key}
                type="button"
                className={`chip${filter === item.key ? ' on' : ''}`}
                aria-pressed={filter === item.key}
                data-fkey={`inv|${item.key}`}
                title={
                  item.key === 'all'
                    ? '不筛选，显示全部批次（当前页）'
                    : item.key === 'low' && alertStatus !== 'ready'
                      ? '后端列表没有该筛选参数，这里筛选当前页返回结果；预警未全部就绪，低库存计数未知'
                      : '后端列表没有该筛选参数，这里筛选当前页返回结果'
                }
                onClick={() => onFilterChange(item.key)}
              >
                {item.icon ? <Icon name={item.icon} className="ic" /> : null}
                {item.label}
                {filterCounts[item.key] === null ? (
                  <b title="预警未全部就绪，低库存计数未知">—</b>
                ) : (
                  <b>{filterCounts[item.key]}</b>
                )}
              </button>
            ))}
          </div>
          <div className="grow" />
          <div className="lg" aria-label="库存构成图例">
            {COMPOSITION_SEGMENTS.map((segment) => (
              <span key={segment.key}>
                <i style={{ background: segment.color }} />
                {segment.label}
              </span>
            ))}
          </div>
        </Toolbar>

        {exportError ? (
          <Alert kind="bad">{exportError}</Alert>
        ) : null}

        {alertStatus !== 'ready' ? (
          <div data-alert-status={alertStatus}>
            <Alert kind={alertStatus === 'loading' ? 'warn' : 'bad'}>
              {alertStatus === 'loading' ? (
                <span>{`预警加载中…（已加载 ${alertLoadedCount}/${alertTotalCount} 家公司）`}</span>
              ) : (
                <>
                  <span>
                    {alertStatus === 'error'
                      ? '预警加载失败，低库存状态未知'
                      : `部分公司预警加载失败（已加载 ${alertLoadedCount}/${alertTotalCount} 家），失败公司的批次预警状态未知`}
                  </span>
                  <Button variant="sm" onClick={onRetry}>
                    重试
                  </Button>
                </>
              )}
            </Alert>
          </div>
        ) : null}

        <div id="tbl">
          <div
            className="card list-card"
            data-state={state}
            data-rows={total}
            aria-busy={state === 'loading'}
          >
            <div className="tw tight">
              <table>
                <thead>
                  <tr>
                    <th>批次号</th>
                    <th>商品</th>
                    <th>公司 / 保管人</th>
                    <RightHead>入库</RightHead>
                    <th>构成</th>
                    <RightHead>已引用</RightHead>
                    <RightHead>在途</RightHead>
                    <RightHead>占用</RightHead>
                    <RightHead>可用</RightHead>
                    <RightHead>库龄</RightHead>
                    <th
                      data-alert-status={alertStatus}
                      title={
                        alertStatus === 'ready'
                          ? '预警已就绪'
                          : alertStatus === 'loading'
                            ? '预警加载中…'
                            : alertStatus === 'error'
                              ? '预警加载失败'
                              : '部分公司预警加载失败'
                      }
                    >
                      {`低库存预警${alertStatusLabel ? `（${alertStatusLabel}）` : ''}`}
                    </th>
                    <RightHead>锁定单价</RightHead>
                  </tr>
                </thead>
                <tbody data-state={state} data-rows={total}>
                  {rows.map((batch, index) => {
                    const age = batchAgeDays(batch.createdAt);
                    const alert = alertsByBatch.get(batch.id);
                    const alertCompanyStatus = alertStateByCompany.get(
                      batch.companyId,
                    );
                    const alertLoading =
                      alertCompanyStatus === 'loading' ||
                      (alertCompanyStatus === undefined &&
                        alertStatus === 'loading');
                    const alertUnavailable =
                      alertCompanyStatus === 'error' ||
                      (alertCompanyStatus === undefined &&
                        alertStatus === 'error');
                    return (
                      <InventoryClickableRow
                        key={batch.id}
                        index={index}
                        id={batch.id}
                        href={`/inventory-flows?batchId=${encodeURIComponent(batch.id)}&batchNo=${encodeURIComponent(displayBatchNo(batch.batchNo))}`}
                        onOpen={() => onOpenFlows(batch)}
                      >
                        <td className="mono" title={batch.batchNo}>
                          <b>{displayBatchNo(batch.batchNo)}</b>
                        </td>
                        <td>
                          {productNames.get(batch.productId) ?? (
                            <span className="muted" title={batch.productId}>
                              {batch.productId}
                            </span>
                          )}
                        </td>
                        {/* 稿子（index.html:1695）：公司名是单元格的裸文本，保管人是它下面的
                            `small`（块级小字），不是两个并排的 `span`。 */}
                        <td title={companyLabel(batch.companyId)}>
                          {companyLabel(batch.companyId)}
                          {/* 整串插值（不写成 `保管 {x}`）：稿子 `PG.inventory.table` 的
                              `small` 里是一个文本节点，拆成两段会让读屏把一个词读成两截，
                              `ui:dom` 也按节点逐个比对。 */}
                          <small>{`保管 ${employeeLabel(batch.custodianId)}`}</small>
                          {batch.processorHoldings && batch.processorHoldings.length > 0 ? (
                            <small>{`加工厂持仓：${batch.processorHoldings
                              .map((holding) => `${holding.processorName} ${formatQty(holding.qty)}`)
                              .join(' / ')}`}</small>
                          ) : batch.heldByProcessorId ? (
                            // 历史批次只有旧单列、没有明细与数量时不臆造数量，也不把 UUID 当工厂名。
                            <small>加工厂持仓：历史持有（无明细）</small>
                          ) : null}
                        </td>
                        <NumericCell>{formatQty(batch.inboundQty)}</NumericCell>
                        <td>
                          <Composition batch={batch} />
                        </td>
                        <NumericCell>
                          {formatQty(batch.referencedQty)}
                        </NumericCell>
                        <NumericCell>
                          {formatQty(batch.inTransitQty)}
                        </NumericCell>
                        <NumericCell>
                          {formatQty(batch.pendingExecutionQty)}
                        </NumericCell>
                        <NumericCell tone="pos">
                          <b>{formatQty(batch.availableQty)}</b>
                        </NumericCell>
                        <NumericCell>
                          <span className={`age${age >= 45 ? ' slow' : ''}`}>
                            <Icon name="clock" className="ic" />
                            {`${age} 天`}
                          </span>
                        </NumericCell>
                        <td>
                          {alert ? (
                            <span
                              className="st low"
                              title={`近 30 天日均出库 ${alert.avgDailyOut}，按当前可用量约剩 ${alert.daysLeft} 天（D104）`}
                            >
                              低于安全库存
                            </span>
                          ) : alertLoading ? (
                            <span className="muted">预警加载中…</span>
                          ) : alertUnavailable ? (
                            <span
                              className="st bad"
                              title="该公司预警查询失败，无法确认是否低库存"
                            >
                              预警加载失败
                            </span>
                          ) : state === 'filled' ? (
                            <span className="st ok">充足</span>
                          ) : (
                            <span className="muted">—</span>
                          )}
                        </td>
                        <td
                          className="r num"
                          title={
                            canViewPrice
                              ? '批次锁定单价'
                              : '需要 inventory_qty.view_price 权限'
                          }
                        >
                          {amountText(batch.lockedUnitCost, canViewPrice)}
                        </td>
                      </InventoryClickableRow>
                    );
                  })}
                  <InventoryStateRows
                    onClearFilters={onClearFilters}
                    onRetry={onRetry}
                  />
                </tbody>
              </table>
            </div>
            <div className="tf">
              <span>
                {`共 ${total} 条${alertFooterSuffix}`}
              </span>
              <InventoryPager
                page={page}
                total={total}
                pageSize={pageSize}
                onPage={onPageChange}
                onPageSize={onPageSizeChange}
              />
            </div>
          </div>
        </div>
      </div>
    </section>
  );
}

function saveBlob(blob: Blob, filename: string): void {
  const href = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = href;
  link.download = filename;
  link.click();
  URL.revokeObjectURL(href);
}

export function InventoryPage() {
  const navigate = useNavigate();
  const [keyword, setKeyword] = useState('');
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState<number>(10);
  const [filter, setFilter] = useState<InventoryQuickFilter>('all');
  const [costPanelOpen, setCostPanelOpen] = useState(false);
  const [costBatchId, setCostBatchId] = useState('');
  const [exportError, setExportError] = useState<string | null>(null);
  const employeeLabel = useEmployeeLabel();
  // 公司名簿：批次只带 companyId，直接渲染 UUID 业务用户读不懂（与单据页同口径）。
  const companyLabel = useCompanyLabel();

  const activeCompany = useActiveCompany();
  const me = useQuery({
    queryKey: authKeys.me,
    queryFn: authApi.me,
  });
  const companyIds = me.data?.companyIds ?? [];
  const companyId = companyIds.includes(activeCompany.companyId)
    ? activeCompany.companyId
    : '';
  const products = useQuery({
    queryKey: PRODUCT_DIRECTORY_KEY,
    queryFn: () => masterdataApi.listProducts({ limit: 200 }),
    retry: false,
  });
  const canViewPrice = allows(me.data?.scope, 'inventory_qty', 'view_price');
  const canExport = allows(me.data?.scope, 'inventory_qty', 'export');
  const canReadCostAdjustments = allows(
    me.data?.scope,
    'inventory_qty',
    'read',
  );
  const canUpdateCostAdjustments = allows(
    me.data?.scope,
    'inventory_qty',
    'update',
  );
  const canApproveCostAdjustments = allows(
    me.data?.scope,
    'inventory_qty',
    'approve',
  );
  const canChangeCostAdjustments =
    canUpdateCostAdjustments || canApproveCostAdjustments;

  const filters = {
    companyId: companyId || undefined,
    keyword: keyword.trim() || undefined,
    page,
    pageSize,
    sort: 'createdAt' as const,
    order: 'desc' as const,
  };
  const batches = useQuery({
    queryKey: inventoryQueryKeys.batches(filters),
    queryFn: () => inventoryApi.listBatches(filters),
  });
  const alertCompanyIds = companyId ? [companyId] : companyIds;
  const alertQueries = useQueries({
    queries: alertCompanyIds.map((id) => ({
      queryKey: inventoryQueryKeys.alerts(id),
      queryFn: () => inventoryApi.listAlerts(id),
    })),
  });
  useEffect(() => {
    setPage(1);
    setFilter('all');
  }, [companyId, keyword, pageSize]);

  const allRows = batches.data?.items ?? [];
  const alertQueryStates = alertQueries.map((query, index) => ({
    companyId: alertCompanyIds[index] ?? '',
    status: (query.isError
      ? 'error'
      : query.isPending
        ? 'loading'
        : 'ready') as AlertQueryStatus,
  }));
  const alertStateByCompany = new Map(
    alertQueryStates.map((item) => [item.companyId, item.status] as const),
  );
  const alertFailureCount = alertQueryStates.filter(
    (item) => item.status === 'error',
  ).length;
  const alertStatus: AlertsStatus =
    alertFailureCount > 0
      ? alertFailureCount === alertQueryStates.length
        ? 'error'
        : 'partial'
      : alertQueryStates.some((item) => item.status === 'loading')
        ? 'loading'
        : 'ready';
  const alertLoadedCount = alertQueryStates.filter(
    (item) => item.status === 'ready',
  ).length;
  const alertTotalCount = alertQueryStates.length;
  const alerts = alertQueries.flatMap((query) => query.data?.items ?? []);
  const alertBatchIds = useMemo(
    () => new Set(alerts.map((item) => item.batchId)),
    [alerts],
  );
  const rows = allRows.filter((batch) =>
    quickFilterMatches(batch, filter, alertBatchIds),
  );
  const total = batches.data?.total ?? allRows.length;
  const listState = resolveListState({
    isPending: batches.isPending,
    hasError: batches.isError,
    isEmpty: allRows.length === 0,
  });
  // 低库存筛选在预警未加载完/全失败时没有可信结果，不能把「未知」显示成「没有符合条件的记录」。
  const alertUnknownForLowFilter =
    filter === 'low' && (alertStatus === 'loading' || alertStatus === 'error');
  const displayState =
    listState === 'filled' && rows.length === 0
      ? alertUnknownForLowFilter
        ? alertStatus
        : 'empty'
      : listState;
  const alertsByBatch = new Map(alerts.map((item) => [item.batchId, item]));
  // 四个状态片统一数「当前页返回的批次」：后端列表没有 low/transit/hold 参数，
  // 用 total（全量）混在三个当前页计数里会让同排数字口径不同。
  // 低库存计数只在所有公司预警查询都成功时才是确定值，否则显示 —。
  const filterCounts = useMemo(
    () => ({
      all: allRows.length,
      low:
        alertStatus === 'ready'
          ? allRows.filter((batch) => quickFilterMatches(batch, 'low', alertBatchIds)).length
          : null,
      transit: allRows.filter((batch) => quickFilterMatches(batch, 'transit', alertBatchIds)).length,
      hold: allRows.filter((batch) => quickFilterMatches(batch, 'hold', alertBatchIds)).length,
    }),
    [allRows, alertBatchIds, alertStatus],
  );
  const productNames = new Map(
    (products.data?.items ?? []).map((product) => [product.id, product.name]),
  );
  const exportCsv = async () => {
    setExportError(null);
    try {
      const file = await inventoryApi.exportBatches({
        companyId: companyId || undefined,
        keyword: keyword.trim() || undefined,
      });
      saveBlob(file.blob, file.filename);
    } catch (error) {
      setExportError(
        error instanceof Error ? `导出失败：${error.message}` : '导出失败',
      );
    }
  };

  const openFlows = (batch: InventoryBatch) => {
    void navigate({
      to: '/inventory-flows',
      search: {
        batchId: batch.id,
        batchNo: displayBatchNo(batch.batchNo),
      },
    });
  };

  return (
    <>
      <InventoryPageView
        state={displayState}
        rows={rows}
        total={total}
        page={page}
        pageSize={pageSize}
        keyword={keyword}
        filter={filter}
        alertsByBatch={alertsByBatch}
        alertStatus={alertStatus}
        alertLoadedCount={alertLoadedCount}
        alertTotalCount={alertTotalCount}
        alertStateByCompany={alertStateByCompany}
        filterCounts={filterCounts}
        productNames={productNames}
        companyLabel={companyLabel}
        employeeLabel={employeeLabel}
        canViewPrice={canViewPrice}
        canExport={canExport}
        canViewCostAdjustments={canReadCostAdjustments}
        canChangeCostAdjustments={canChangeCostAdjustments}
        exportError={exportError}
        onKeywordChange={setKeyword}
        onFilterChange={(nextFilter) => {
          setFilter(nextFilter);
          setPage(1);
        }}
        onPageChange={setPage}
        onPageSizeChange={setPageSize}
        onExport={() => void exportCsv()}
        onOpenFlows={openFlows}
        onOpenCostAdjustment={() => setCostPanelOpen(true)}
        onClearFilters={() => {
          setKeyword('');
          setFilter('all');
          setPage(1);
        }}
        onRetry={() =>
          void refetchInventoryQueries(
            () => batches.refetch(),
            alertQueries
              .filter((query) => query.isError || query.isPending)
              .map((query) => () => query.refetch()),
          )
        }
      />

      {costPanelOpen ? (
        <CostAdjustmentDrawer
          batches={rows}
          selectedBatchId={costBatchId}
          canReadCostAdjustments={canReadCostAdjustments}
          canUpdateCostAdjustments={canUpdateCostAdjustments}
          canApproveCostAdjustments={canApproveCostAdjustments}
          canViewPrice={canViewPrice}
          onBatchChange={setCostBatchId}
          onClose={() => {
            setCostPanelOpen(false);
            setCostBatchId('');
          }}
        />
      ) : null}
    </>
  );
}

function CostAdjustmentDrawer({
  batches,
  selectedBatchId,
  canReadCostAdjustments,
  canUpdateCostAdjustments,
  canApproveCostAdjustments,
  canViewPrice,
  onBatchChange,
  onClose,
}: {
  readonly batches: readonly InventoryBatch[];
  readonly selectedBatchId: string;
  readonly canReadCostAdjustments: boolean;
  readonly canUpdateCostAdjustments: boolean;
  readonly canApproveCostAdjustments: boolean;
  readonly canViewPrice: boolean;
  readonly onBatchChange: (batchId: string) => void;
  readonly onClose: () => void;
}) {
  if (typeof document === 'undefined') return null;
  const selected = batches.find((batch) => batch.id === selectedBatchId);

  return createPortal(
    <>
      <div className="mask on" onClick={onClose} aria-hidden="true" />
      <aside
        className="drawer on"
        role="dialog"
        aria-modal="true"
        aria-label="成本更正"
      >
        <div className="dw-h">
          <div>
            <h2>{selected ? displayBatchNo(selected.batchNo) : '成本更正'}</h2>
          </div>
          <button type="button" className="btn" onClick={onClose}>
            关闭
          </button>
        </div>
        <div className="dw-b" data-state={selectedBatchId ? 'filled' : 'empty'}>
          <div className="fm">
            <label className="w">
              选择批次
              <select
                className="sel"
                value={selectedBatchId}
                onChange={(event) => onBatchChange(event.target.value)}
              >
                <option value="">请选择要更正的批次</option>
                {batches.map((batch) => (
                  <option key={batch.id} value={batch.id}>
                    {displayBatchNo(batch.batchNo)}
                    {` · ${batch.batchNo}`}
                  </option>
                ))}
              </select>
            </label>
          </div>

          <div className="st-block st-filled">
            {selected ? (
              <BatchCostAdjustments
                key={selected.id}
                batchId={selected.id}
                canRead={canReadCostAdjustments}
                canUpdate={canUpdateCostAdjustments}
                canApprove={canApproveCostAdjustments}
                canViewPrice={canViewPrice}
              />
            ) : null}
          </div>
          <div className="st-block st-empty">
            <div className="st-center st-wrap">
              <div className="st-title">先选择要更正的批次</div>
            </div>
          </div>
        </div>
      </aside>
    </>,
    document.body,
  );
}
