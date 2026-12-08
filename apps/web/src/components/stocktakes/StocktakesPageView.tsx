import type {
  InventoryBatch,
  Stocktake,
  StocktakeStatus,
} from '@qingdan/contracts';
import type { CSSProperties } from 'react';
import { createPortal } from 'react-dom';
import { formatQty } from '../../lib/decimal';
import type { ListState } from '../../lib/list-state';
import { STOCKTAKE_STATUS_TONE } from '../../pages/reversals/reversals-api';
import { Icon } from '../icons/Icon';

export type StocktakeStatusFilter = '' | StocktakeStatus;
export type StocktakeCreateKind = 'increase' | 'decrease';
type StocktakeKind = StocktakeCreateKind | 'none';

/** 把服务端 decimal 差异量转成稿子的 `+N` / `−N` 展示，零值不伪造方向。 */
export function formatStocktakeDifference(value: string): string {
  if (/^-?0+(?:\.0+)?$/.test(value.trim())) return '0';
  const formatted = formatQty(value.startsWith('-') ? value.slice(1) : value);
  return value.startsWith('-') ? `−${formatted}` : `+${formatted}`;
}

/** 类型只由服务端 `diffQty` 的正负派生；不读取不存在的 `kind` 字段。 */
export function stocktakeKind(value: string): StocktakeKind {
  const trimmed = value.trim();
  if (/^-?0+(?:\.0+)?$/.test(trimmed)) return 'none';
  return trimmed.startsWith('-') ? 'decrease' : 'increase';
}

/** 设计稿盘点单号：I-YYMM-NN；接口完整单号保留在 title 中。 */
export function displayStocktakeNo(value: string): string {
  const trimmed = value.trim();
  if (/^I-\d{4}-\d{2,}$/i.test(trimmed)) return trimmed.toUpperCase();
  const matched = /^I-\d{4}-(\d{4})(\d{2})\d{2}-(\d{1,4})$/i.exec(trimmed);
  if (!matched) return trimmed;
  const sequence = String(Number(matched[3])).padStart(2, '0');
  return `I-${matched[1]!.slice(-2)}${matched[2]}-${sequence}`;
}

export interface StocktakesPageViewProps {
  readonly state: ListState;
  readonly items: readonly Stocktake[];
  readonly status: StocktakeStatusFilter;
  readonly keyword: string;
  readonly companyLabel: (id: string | null) => string;
  readonly productNameByBatchId: ReadonlyMap<string, string>;
  readonly unitByBatchId: ReadonlyMap<string, string>;
  readonly canIncrease: boolean;
  readonly canDecrease: boolean;
  readonly canApprove: boolean;
  readonly batch: number;
  readonly pageSize: number;
  readonly hasPreviousBatch: boolean;
  readonly hasNextBatch: boolean;
  readonly busyId: string | null;
  readonly actionError: string | null;
  readonly onKeywordChange: (value: string) => void;
  readonly onStatusChange: (value: StocktakeStatusFilter) => void;
  readonly onFirstBatch: () => void;
  readonly onPreviousBatch: () => void;
  readonly onNextBatch: () => void;
  readonly onPageSizeChange: (value: number) => void;
  readonly onClearFilters: () => void;
  readonly onRetry: () => void;
  readonly onCreate: (kind: StocktakeCreateKind) => void;
  readonly onApprove: (row: Stocktake) => void;
  readonly onReject: (row: Stocktake) => void;
}

const STATUS_CHIPS: readonly {
  readonly value: StocktakeStatusFilter;
  readonly label: string;
}[] = [
  { value: '', label: '全部' },
  { value: '待审批', label: '待审批' },
  { value: '已批准', label: '已批准' },
  { value: '已驳回', label: '已驳回' },
];

function pageActionTitle(
  allowed: boolean,
  action: 'create' | 'delete',
  label: string,
): string {
  return allowed
    ? `发起${label} · 需要 stocktake.${action} 权限`
    : `需要 stocktake.${action} 权限`;
}

function StocktakeRows({
  state,
  items,
  companyLabel,
  productNameByBatchId,
  unitByBatchId,
  canApprove,
  busyId,
  hasFilters,
  canCreate,
  onClearFilters,
  onRetry,
  onCreate,
  onApprove,
  onReject,
}: Pick<
  StocktakesPageViewProps,
  | 'state'
  | 'items'
  | 'companyLabel'
  | 'productNameByBatchId'
  | 'unitByBatchId'
  | 'canApprove'
  | 'busyId'
  | 'onClearFilters'
  | 'onRetry'
  | 'onCreate'
  | 'onApprove'
  | 'onReject'
> & {
  readonly hasFilters: boolean;
  readonly canCreate: boolean;
}) {
  return (
    <tbody data-state={state}>
      {items.map((item, index) => {
        const kind = stocktakeKind(item.diffQty);
        const typeLabel =
          kind === 'increase' ? '盘盈' : kind === 'decrease' ? '盘亏' : '—';
        const typeTone =
          kind === 'increase' ? 'ok' : kind === 'decrease' ? 'bad' : '';
        const diffTone =
          kind === 'increase' ? 'pos' : kind === 'decrease' ? 'neg' : '';
        const unit = unitByBatchId.get(item.batchId);

        return (
          <tr
            key={item.id}
            className="r-row"
            style={{ '--i': index } as CSSProperties}
          >
            <td className="mono">
              <b title={item.stocktakeNo}>
                {displayStocktakeNo(item.stocktakeNo)}
              </b>
            </td>
            <td>
              {kind === 'none' ? (
                <span className="muted">—</span>
              ) : (
                <span className={`st ${typeTone}`}>{typeLabel}</span>
              )}
            </td>
            <td>{companyLabel(item.companyId)}</td>
            <td>{productNameByBatchId.get(item.batchId) ?? '—'}</td>
            <td className={`r num ${diffTone}`}>
              <b>
                {formatStocktakeDifference(item.diffQty)}
                {unit ? ` ${unit}` : ''}
              </b>
            </td>
            <td>
              <span
                className={`st ${STOCKTAKE_STATUS_TONE[item.status] ?? 'warn'}`}
              >
                {item.status}
              </span>
            </td>
            <td>
              <span className="muted">
                {item.status === '已驳回'
                  ? item.rejectReason || item.remark || '—'
                  : item.remark || '—'}
              </span>
            </td>
            <td className="r">
              {item.status !== '待审批' ? (
                <span className="muted">—</span>
              ) : canApprove ? (
                <span className="rowacts">
                  <button
                    type="button"
                    className="btn sm btn-g"
                    disabled={busyId !== null}
                    title="驳回（必须写原因）· 需要 stocktake.approve 权限"
                    onClick={() => onReject(item)}
                  >
                    <Icon name="undo" className="ic" />
                    驳回
                  </button>
                  <button
                    type="button"
                    className="btn sm pri btn-p"
                    disabled={busyId !== null}
                    title="批准 · 需要 stocktake.approve 权限"
                    onClick={() => onApprove(item)}
                  >
                    <Icon name="check" className="ic" />
                    批准
                  </button>
                </span>
              ) : (
                <button
                  type="button"
                  className="btn sm btn-g"
                  disabled
                  title="需要 stocktake.approve 权限"
                >
                  <Icon name="check" className="ic" />
                  批准
                </button>
              )}
            </td>
          </tr>
        );
      })}

      <tr className="st-tr st-empty">
        <td colSpan={8}>
          <div className="st-center st-wrap">
            <div className="st-ico">
              <Icon name="inbox" className="ic" />
            </div>
            <div className="st-title">
              {hasFilters ? '没有符合条件的记录' : '还没有盘点单'}
            </div>
            <p className="st-desc">
              {hasFilters
                ? '换个关键词试试，或清除筛选条件。'
                : '盘盈与盘亏分别建单，实盘量与账面量一致时不需要开单。'}
            </p>
            <div className="st-actions">
              {hasFilters ? (
                <button
                  type="button"
                  className="btn btn-g"
                  onClick={onClearFilters}
                >
                  <Icon name="filter" className="ic" />
                  清除筛选
                </button>
              ) : canCreate ? (
                <button
                  type="button"
                  className="btn pri btn-p"
                  onClick={() => onCreate('increase')}
                >
                  <Icon name="plus" className="ic" />
                  盘盈单
                </button>
              ) : null}
            </div>
          </div>
        </td>
      </tr>
      <tr className="st-tr st-loading">
        <td colSpan={8}>
          <div className="st-wrap st-skel">
            <div className="sk" />
            <div className="sk" />
            <div className="sk" />
            <div className="sk" />
            <div className="sk" />
          </div>
        </td>
      </tr>
      <tr className="st-tr st-error">
        <td colSpan={8}>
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
    </tbody>
  );
}

export function StocktakesPageView({
  state,
  items,
  status,
  keyword,
  companyLabel,
  productNameByBatchId,
  unitByBatchId,
  canIncrease,
  canDecrease,
  canApprove,
  batch,
  pageSize,
  hasPreviousBatch,
  hasNextBatch,
  busyId,
  actionError,
  onKeywordChange,
  onStatusChange,
  onFirstBatch,
  onPreviousBatch,
  onNextBatch,
  onPageSizeChange,
  onClearFilters,
  onRetry,
  onCreate,
  onApprove,
  onReject,
}: StocktakesPageViewProps) {
  const hasFilters = status !== '' || keyword.trim() !== '';

  return (
    <section>
      <div className="ph">
        <div>
          <h1>盘点</h1>
          <p>
            盘盈 / 盘亏分别建单（`/stocktakes/increases` ·
            `/stocktakes/decreases`），审批通过后追加 I
            单流水，不直接改批次数量（D47 / D67）；驳回必须写原因。
          </p>
        </div>
        <div className="acts">
          <button
            type="button"
            className="btn pri btn-p"
            disabled={!canIncrease}
            title={pageActionTitle(canIncrease, 'create', '盘盈单')}
            onClick={() => onCreate('increase')}
          >
            <Icon name="plus" className="ic" />
            盘盈单
          </button>
          <button
            type="button"
            className="btn btn-g"
            disabled={!canDecrease}
            title={pageActionTitle(canDecrease, 'delete', '盘亏单')}
            onClick={() => onCreate('decrease')}
          >
            <Icon name="trash" className="ic" />
            盘亏单
          </button>
        </div>
      </div>

      <div id="dyn" data-state={state}>
        <div className="tools">
          <label className="field">
            <Icon name="search" className="ic" />
            <input
              value={keyword}
              onChange={(event) => onKeywordChange(event.target.value)}
              placeholder="搜索盘点单、仓库、商品…"
              aria-label="搜索盘点单、公司或商品"
              autoComplete="off"
            />
          </label>
          <div className="chips" aria-label="盘点状态筛选">
            {STATUS_CHIPS.map((chip) => (
              <button
                key={chip.value || 'all'}
                type="button"
                className={`chip${status === chip.value ? ' on' : ''}`}
                data-fkey={`stk|${chip.value || 'all'}`}
                aria-pressed={status === chip.value}
                onClick={() => onStatusChange(chip.value)}
              >
                {chip.label}
              </button>
            ))}
          </div>
        </div>

        {actionError ? (
          <div className="alert alert-bad alert-sm">
            <div className="alert-row">
              <span>{actionError}</span>
              <button
                type="button"
                className="btn btn-g btn-row"
                onClick={onRetry}
              >
                重试
              </button>
            </div>
          </div>
        ) : null}

        <div id="tbl">
          <div className="card list-card" data-state={state}>
            <div className="tw">
              <table>
                <thead>
                  <tr>
                    <th>盘点单</th>
                    <th>类型</th>
                    <th>公司</th>
                    <th>商品</th>
                    <th className="r">差异</th>
                    <th>状态</th>
                    <th>说明</th>
                    <th className="r">操作</th>
                  </tr>
                </thead>
                <StocktakeRows
                  state={state}
                  items={items}
                  companyLabel={companyLabel}
                  productNameByBatchId={productNameByBatchId}
                  unitByBatchId={unitByBatchId}
                  canApprove={canApprove}
                  busyId={busyId}
                  hasFilters={hasFilters}
                  canCreate={canIncrease}
                  onClearFilters={onClearFilters}
                  onRetry={onRetry}
                  onCreate={onCreate}
                  onApprove={onApprove}
                  onReject={onReject}
                />
              </table>
            </div>
            <div className="tf">
              <span>
                本批 {items.length} 条 · 批准后才追加 I 单流水；驳回必须写原因
              </span>
              <div className="pager" aria-label="盘点单分批翻页">
                <button
                  type="button"
                  aria-label="第一批"
                  title="第一批"
                  disabled={!hasPreviousBatch}
                  onClick={onFirstBatch}
                >
                  <Icon name="pg-first" className="ic" />
                </button>
                <button
                  type="button"
                  aria-label="上一批"
                  title="上一批"
                  disabled={!hasPreviousBatch}
                  onClick={onPreviousBatch}
                >
                  <Icon name="pg-prev" className="ic" />
                </button>
                <button
                  type="button"
                  className="on"
                  aria-current="page"
                  aria-label={`第 ${batch} 批`}
                >
                  {batch}
                </button>
                <button
                  type="button"
                  aria-label="下一批"
                  title="下一批"
                  disabled={!hasNextBatch}
                  onClick={onNextBatch}
                >
                  <Icon name="pg-next" className="ic" />
                </button>
                <button
                  type="button"
                  aria-label="最后一批"
                  title="游标分页无法可靠跳到末批"
                  disabled
                >
                  <Icon name="pg-last" className="ic" />
                </button>
                <select
                  className="per"
                  aria-label="每批条数"
                  value={pageSize}
                  onChange={(event) =>
                    onPageSizeChange(Number(event.target.value))
                  }
                >
                  <option value={10}>10 条/页</option>
                  <option value={20}>20 条/页</option>
                  <option value={50}>50 条/页</option>
                </select>
              </div>
            </div>
          </div>
        </div>
      </div>
    </section>
  );
}

export interface StocktakeCreateDialogProps {
  readonly kind: StocktakeCreateKind;
  readonly batches: readonly InventoryBatch[];
  readonly batchId: string;
  readonly bookQty: string;
  readonly actualQty: string;
  readonly remark: string;
  readonly errors: readonly string[];
  readonly isPending: boolean;
  readonly onBatchChange: (id: string) => void;
  readonly onActualQtyChange: (value: string) => void;
  readonly onRemarkChange: (value: string) => void;
  readonly onClose: () => void;
  readonly onSubmit: () => void;
}

export function StocktakeCreateDialog({
  kind,
  batches,
  batchId,
  bookQty,
  actualQty,
  remark,
  errors,
  isPending,
  onBatchChange,
  onActualQtyChange,
  onRemarkChange,
  onClose,
  onSubmit,
}: StocktakeCreateDialogProps) {
  if (typeof document === 'undefined') return null;
  const increase = kind === 'increase';

  return createPortal(
    <>
      <div className="mask on" onClick={onClose} aria-hidden="true" />
      <div
        className="modal on"
        aria-label={`发起${increase ? '盘盈' : '盘亏'}单`}
      >
        <h3>发起{increase ? '盘盈' : '盘亏'}单</h3>
        <p>
          {increase ? (
            <>
              实盘量 &gt; 账面量：走{' '}
              <span className="mono">/stocktakes/increases</span>
              （stocktake.create）
            </>
          ) : (
            <>
              实盘量 &lt; 账面量：走{' '}
              <span className="mono">/stocktakes/decreases</span>
              （stocktake.delete，只追加冲正、不物理删除）
            </>
          )}
          ，差异量由服务端算。
        </p>
        <div className="fm">
          <label className="w">
            盘点批次
            <select
              className="sel"
              value={batchId}
              onChange={(event) => onBatchChange(event.target.value)}
            >
              <option value="">请选择批次</option>
              {batches.map((batch) => (
                <option key={batch.id} value={batch.id}>
                  {batch.batchNo}
                </option>
              ))}
            </select>
          </label>
          <label className="w">
            账面量
            <input value={bookQty} readOnly />
          </label>
          <label className="w">
            实盘量
            <input
              value={actualQty}
              onChange={(event) => onActualQtyChange(event.target.value)}
              inputMode="decimal"
              autoComplete="off"
            />
          </label>
          <label className="w">
            说明
            <input
              value={remark}
              onChange={(event) => onRemarkChange(event.target.value)}
              maxLength={200}
              placeholder={increase ? '为什么会盘盈' : '为什么会盘亏'}
              autoComplete="off"
            />
          </label>
        </div>
        {errors.length > 0 ? (
          <div className="alert alert-warn alert-sm">
            <ul>
              {errors.map((error) => (
                <li key={error}>· {error}</li>
              ))}
            </ul>
          </div>
        ) : null}
        <div className="acts">
          <button type="button" className="btn btn-g" onClick={onClose}>
            取消
          </button>
          <button
            type="button"
            className="btn pri btn-p"
            disabled={isPending}
            onClick={onSubmit}
          >
            {isPending ? '提交中…' : '提交待审批'}
          </button>
        </div>
      </div>
    </>,
    document.body,
  );
}

export interface StocktakeRejectDialogProps {
  readonly stocktake: Stocktake;
  readonly reason: string;
  readonly error: string | null;
  readonly isPending: boolean;
  readonly onReasonChange: (value: string) => void;
  readonly onClose: () => void;
  readonly onSubmit: () => void;
}

export function StocktakeRejectDialog({
  stocktake,
  reason,
  error,
  isPending,
  onReasonChange,
  onClose,
  onSubmit,
}: StocktakeRejectDialogProps) {
  if (typeof document === 'undefined') return null;

  return createPortal(
    <>
      <div className="mask on" onClick={onClose} aria-hidden="true" />
      <div className="modal on" aria-label={`驳回 ${stocktake.stocktakeNo}`}>
        <h3>驳回 {stocktake.stocktakeNo}</h3>
        <p>
          驳回不动库存、不写流水；原因必填（后端{' '}
          <span className="mono">{'/stocktakes/{id}/reject'}</span>{' '}
          要求带原因，权限 <span className="mono">stocktake.approve</span>）。
        </p>
        <div className="fm">
          <label className="w">
            驳回原因
            <input
              value={reason}
              onChange={(event) => onReasonChange(event.target.value)}
              placeholder="如 实盘数量与照片不符，需复核"
              maxLength={200}
              autoComplete="off"
            />
          </label>
        </div>
        {error ? <p className="alert alert-bad alert-sm">{error}</p> : null}
        <div className="acts">
          <button type="button" className="btn btn-g" onClick={onClose}>
            取消
          </button>
          <button
            type="button"
            className="btn pri btn-p"
            disabled={isPending}
            onClick={onSubmit}
          >
            {isPending ? '驳回中…' : '确认驳回'}
          </button>
        </div>
      </div>
    </>,
    document.body,
  );
}
