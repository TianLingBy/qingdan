import type {
  InventoryAlertItem,
  InventoryBatch,
} from '@qingdan/contracts';
import { useQueries, useQuery } from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
import {
  useEffect,
  useMemo,
  useState,
  type CSSProperties,
  type ReactNode,
} from 'react';
import { createPortal } from 'react-dom';
import { Icon } from '../../components/icons/Icon';
import { useActiveCompany } from '../../layouts/company-switcher';
import { allows } from '../../lib/access';
import { useCompanyLabel } from '../../lib/company-directory';
import { formatMoney, formatQty, MASKED_AMOUNT } from '../../lib/decimal';
import { useEmployeeLabel } from '../../lib/employee-directory';
import { resolveListState, type ListState } from '../../lib/list-state';
import { authApi, authKeys } from '../auth/auth-api';
import { masterdataApi } from '../masterdata/masterdata-api';
import { BatchCostAdjustments } from './BatchCostAdjustments';
import {
  inventoryApi,
  inventoryQueryKeys,
} from './inventory-api';
import { displayBatchNo } from './inventory-ui';

const PRODUCT_DIRECTORY_KEY = [
  'masterdata',
  'products',
  { limit: 200 },
] as const;

const PAGE_SIZE_OPTIONS = [10, 20, 50] as const;

export type InventoryQuickFilter = 'all' | 'low' | 'transit' | 'hold';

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

const COMPOSITION_SEGMENTS = [
  { key: 'referencedQty', label: '已引用', color: 'var(--ink-3)' },
  { key: 'inTransitQty', label: '在途', color: 'var(--transit)' },
  { key: 'pendingExecutionQty', label: '占用', color: 'var(--warn)' },
  { key: 'availableQty', label: '可用', color: 'var(--ok)' },
] as const;

/**
 * 批次锁定单价：无看价权限 → 破折号（D79）。
 * 有权限走 `formatMoney`，与单据页金额同格式（`¥8.60`）。
 */
function amountText(
  value: string | null | undefined,
  canViewPrice: boolean,
): string {
  if (!canViewPrice) return MASKED_AMOUNT;
  return value == null ? MASKED_AMOUNT : formatMoney(value);
}

/** 库龄按批次 createdAt 到当前日期计算；契约没有单独的 ageDays 字段。 */
export function batchAgeDays(createdAt: string, now = new Date()): number {
  const created = new Date(createdAt);
  if (Number.isNaN(created.getTime())) return 0;
  return Math.max(
    0,
    Math.floor((now.getTime() - created.getTime()) / 86_400_000),
  );
}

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

function Composition({ batch }: { readonly batch: InventoryBatch }) {
  const total = Number(batch.inboundQty);

  return (
    <div className="avail">
      <div
        className="trk"
        title={`已引用 ${formatQty(batch.referencedQty)} · 在途 ${formatQty(batch.inTransitQty)} · 占用 ${formatQty(batch.pendingExecutionQty)} · 可用 ${formatQty(batch.availableQty)}`}
      >
        {COMPOSITION_SEGMENTS.map((segment) => {
          const value = Number(batch[segment.key]);
          const width =
            total > 0 && Number.isFinite(value) ? (value / total) * 100 : 0;
          return (
            <i
              key={segment.key}
              style={{
                width: `${width}%`,
                background: segment.color,
              }}
            />
          );
        })}
      </div>
    </div>
  );
}

function Pager({
  page,
  total,
  pageSize,
  onPage,
  onPageSize,
}: {
  readonly page: number;
  readonly total: number;
  readonly pageSize: number;
  readonly onPage: (page: number) => void;
  readonly onPageSize: (pageSize: number) => void;
}) {
  const pages = Math.max(1, Math.ceil(total / pageSize));

  const pageButton = (value: number) => (
    <button
      key={value}
      type="button"
      className={value === page ? 'on' : undefined}
      aria-current={value === page ? 'page' : undefined}
      onClick={() => onPage(value)}
    >
      {value}
    </button>
  );

  const numbers: ReactNode[] = [];
  if (pages <= 7) {
    for (let value = 1; value <= pages; value += 1) {
      numbers.push(pageButton(value));
    }
  } else {
    numbers.push(pageButton(1));
    if (page > 3) {
      numbers.push(
        <span key="dots-before" className="dots">
          …
        </span>,
      );
    }
    for (
      let value = Math.max(2, page - 1);
      value <= Math.min(pages - 1, page + 1);
      value += 1
    ) {
      numbers.push(pageButton(value));
    }
    if (page < pages - 2) {
      numbers.push(
        <span key="dots-after" className="dots">
          …
        </span>,
      );
    }
    numbers.push(pageButton(pages));
  }

  return (
    <div className="pager" aria-label="库存批次分页">
      <button
        type="button"
        aria-label="第一页"
        disabled={page === 1}
        onClick={() => onPage(1)}
      >
        <Icon name="pg-first" className="ic" />
      </button>
      <button
        type="button"
        aria-label="上一页"
        disabled={page === 1}
        onClick={() => onPage(Math.max(1, page - 1))}
      >
        <Icon name="pg-prev" className="ic" />
      </button>
      {numbers}
      <button
        type="button"
        aria-label="下一页"
        disabled={page === pages}
        onClick={() => onPage(Math.min(pages, page + 1))}
      >
        <Icon name="pg-next" className="ic" />
      </button>
      <button
        type="button"
        aria-label="最后一页"
        disabled={page === pages}
        onClick={() => onPage(pages)}
      >
        <Icon name="pg-last" className="ic" />
      </button>
      <select
        className="per"
        aria-label="每页条数"
        value={pageSize}
        onChange={(event) => onPageSize(Number(event.target.value))}
      >
        {PAGE_SIZE_OPTIONS.map((value) => (
          <option key={value} value={value}>
            {value} 条/页
          </option>
        ))}
      </select>
    </div>
  );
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
        <td colSpan={12}>
          <div className="st-center st-wrap">
            <div className="st-ico">
              <Icon name="filter" className="ic" />
            </div>
            <div className="st-title">没有符合条件的记录</div>
            <p className="st-desc">换个关键词试试，或清除筛选条件。</p>
            <div className="st-actions">
              <button type="button" className="btn" onClick={onClearFilters}>
                清除筛选
              </button>
            </div>
          </div>
        </td>
      </tr>
      <tr className="st-tr st-loading">
        <td colSpan={12}>
          <div className="st-wrap st-skel">
            {[92, 78, 86, 64, 80].map((width) => (
              <div
                key={width}
                className="sk"
                style={{ height: '12px', margin: '11px 0', width: `${width}%` }}
              />
            ))}
          </div>
        </td>
      </tr>
      <tr className="st-tr st-error">
        <td colSpan={12}>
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

export interface InventoryPageViewProps {
  readonly state: ListState;
  readonly rows: readonly InventoryBatch[];
  readonly total: number;
  readonly page: number;
  readonly pageSize: number;
  readonly keyword: string;
  readonly filter: InventoryQuickFilter;
  readonly counts: Readonly<Record<InventoryQuickFilter, number>>;
  readonly alertsByBatch: ReadonlyMap<string, InventoryAlertItem>;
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
  counts,
  alertsByBatch,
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
  return (
    <section>
      <div className="ph">
        <div>
          <h1>库存数量</h1>
          <p>
            按批次看可用量、库龄与低库存预警。可用量 = 入库 − 已引用 − 在途 −
            占用，是唯一可引用数字（D38）；预警口径见 `/inventory/alerts`（D104）。
          </p>
        </div>
        <div className="acts">
          <button
            type="button"
            className="btn"
            disabled={!canExport}
            title={
              canExport
                ? '导出当前筛选条件下的库存批次 · 需要 inventory_qty.export 权限'
                : '需要 inventory_qty.export 权限'
            }
            onClick={onExport}
          >
            <Icon name="arrow-in" className="ic" />
            导出 CSV
          </button>
          {canViewCostAdjustments ? (
            <button
              type="button"
              className="btn"
              disabled={!canChangeCostAdjustments}
              title={
                canChangeCostAdjustments
                  ? '按批次查看并处理成本更正 · 需要 inventory_qty.update 或 inventory_qty.approve 权限'
                  : '需要 inventory_qty.update 或 inventory_qty.approve 权限'
              }
              onClick={onOpenCostAdjustment}
            >
              <Icon name="adjust" className="ic" />
              成本更正
            </button>
          ) : null}
        </div>
      </div>

      <div id="dyn" data-state={state}>
        <div className="tools">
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
            {QUICK_FILTERS.map((item) => (
              <button
                key={item.key}
                type="button"
                className={`chip${filter === item.key ? ' on' : ''}`}
                aria-pressed={filter === item.key}
                data-fkey={`inv|${item.key}`}
                title={
                  item.key === 'all'
                    ? '显示当前页全部批次'
                    : '后端列表没有该筛选参数，这里筛选当前页返回结果'
                }
                onClick={() => onFilterChange(item.key)}
              >
                {item.icon ? (
                  <span className="rowacts">
                    <Icon name={item.icon} className="ic" />
                    {item.label}
                  </span>
                ) : (
                  item.label
                )}
                <b>{counts[item.key] ?? 0}</b>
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
        </div>

        {exportError ? (
          <div className="alert alert-bad alert-sm" role="alert">
            <div className="alert-row">
              <span>{exportError}</span>
            </div>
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
                    <th className="r">入库</th>
                    <th>构成</th>
                    <th className="r">已引用</th>
                    <th className="r">在途</th>
                    <th className="r">占用</th>
                    <th className="r">可用</th>
                    <th className="r">库龄</th>
                    <th>低库存预警</th>
                    <th className="r">锁定单价</th>
                  </tr>
                </thead>
                <tbody data-state={state} data-rows={total}>
                  {rows.map((batch, index) => {
                    const age = batchAgeDays(batch.createdAt);
                    const alert = alertsByBatch.get(batch.id);
                    return (
                      <tr
                        key={batch.id}
                        className="r-row click"
                        style={{ '--i': index } as CSSProperties}
                        data-act="batch"
                        data-id={batch.id}
                        data-href={`/inventory-flows?batchId=${encodeURIComponent(batch.id)}&batchNo=${encodeURIComponent(displayBatchNo(batch.batchNo))}`}
                        tabIndex={0}
                        onClick={() => onOpenFlows(batch)}
                        onKeyDown={(event) => {
                          if (event.key === 'Enter' || event.key === ' ') {
                            event.preventDefault();
                            onOpenFlows(batch);
                          }
                        }}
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
                        <td>
                          {companyLabel(batch.companyId)}
                          <small
                            style={{
                              display: 'block',
                              color: 'var(--ink-3)',
                              fontSize: '11px',
                            }}
                          >
                            保管 {employeeLabel(batch.custodianId)}
                          </small>
                        </td>
                        <td className="r num">{formatQty(batch.inboundQty)}</td>
                        <td>
                          <Composition batch={batch} />
                        </td>
                        <td className="r num">
                          {formatQty(batch.referencedQty)}
                        </td>
                        <td className="r num">
                          {formatQty(batch.inTransitQty)}
                        </td>
                        <td className="r num">
                          {formatQty(batch.pendingExecutionQty)}
                        </td>
                        <td className="r num pos">
                          <b>{formatQty(batch.availableQty)}</b>
                        </td>
                        <td className="r num">
                          <span className={`age${age >= 45 ? ' slow' : ''}`}>
                            <Icon name="clock" className="ic" />
                            {age} 天
                          </span>
                        </td>
                        <td>
                          {alert ? (
                            <span
                              className="st low"
                              title={`近 30 天日均出库 ${alert.avgDailyOut}，按当前可用量约剩 ${alert.daysLeft} 天（D104）`}
                            >
                              低于安全库存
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
                      </tr>
                    );
                  })}
                  <StateRows
                    onClearFilters={onClearFilters}
                    onRetry={onRetry}
                  />
                </tbody>
              </table>
            </div>
            <div className="tf">
              <span>
                共 {total} 条 · 预警阈值按 /inventory/alerts 口径（D104，服务端实时判定）·
                点击行查看该批次流水
              </span>
              <Pager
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
  const displayState =
    listState === 'filled' && rows.length === 0 ? 'empty' : listState;
  const alertsByBatch = new Map(alerts.map((item) => [item.batchId, item]));
  const productNames = new Map(
    (products.data?.items ?? []).map((product) => [product.id, product.name]),
  );
  const quickFilterCount = (nextFilter: InventoryQuickFilter): number => {
    if (nextFilter === 'all') return allRows.length;
    return allRows.filter((batch) =>
      quickFilterMatches(batch, nextFilter, alertBatchIds),
    ).length;
  };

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
        counts={{
          all: quickFilterCount('all'),
          low: quickFilterCount('low'),
          transit: quickFilterCount('transit'),
          hold: quickFilterCount('hold'),
        }}
        alertsByBatch={alertsByBatch}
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
        onRetry={() => void batches.refetch()}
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
            <small>库存 · 按批次更正锁定成本</small>
            <h2>{selected ? displayBatchNo(selected.batchNo) : '成本更正'}</h2>
          </div>
          <button type="button" className="btn" onClick={onClose}>
            关闭
          </button>
        </div>
        <div
          className="dw-b"
          data-state={selectedBatchId ? 'filled' : 'empty'}
        >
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
              <p className="st-desc">
                成本更正只改批次锁价、不改数量；档位和审批要求由服务端判定。
              </p>
            </div>
          </div>
        </div>
      </aside>
    </>,
    document.body,
  );
}
