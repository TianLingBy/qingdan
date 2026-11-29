/**
 * I 盘点盈亏分栏（`/reversals` 第三栏；D47 / D67 / D71）。
 *
 * 这一栏和 R / S 完全不同：**它可以真正改批次数量**。审批通过时由 inventory 的库存写入
 * 服务调整入库量并追加一条冲正流水（D67），历史行不删不改（D47）。
 *
 * 三个按契约做对的点：
 * - 状态是**审批流三态**（待审批 / 已批准 / 已驳回），不是单据的「进行中 / 已完成 / 已取消」；
 * - 差异量不由客户端传：只填账面量与实盘量，服务端算 `diffQty`；无差异直接不让开单；
 * - 盘盈走 `stocktake.create`、盘亏走 `stocktake.delete`（D71 把「仅删减」拆成独立权限），
 *   所以同一张表单会因为实盘量比账面量大小不同，落到两条不同权限口径上。
 */

import type {
  Stocktake,
  StocktakeDetail,
  StocktakeStatus,
} from '@qingdan/contracts';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useMemo, useState } from 'react';
import { ApiError } from '../../api/client';
import { Icon } from '../../components/icons/Icon';
import { useCompanyLabel } from '../../lib/company-directory';
import { formatQty } from '../../lib/decimal';
import { useEmployeeLabel } from '../../lib/employee-directory';
import {
  STOCKTAKE_STATUS_TONE,
  approveBlockedText,
  batchOptionLabel,
  idLabel,
  reversalsApi,
  reversalsQueryKeys,
  stocktakeDiffText,
  stocktakeDirection,
  stocktakeDirectionText,
  validateStocktakeDraft,
  validateStocktakeRejectReason,
} from './reversals-api';
import {
  BasisNote,
  ErrorBar,
  ErrorList,
  FIELD_CLASS,
  Field,
  ReversalListCard,
  TableSkeleton,
} from './reversals-ui';
import { BatchPager } from '../../components/ListPager';
import { DetailHead, DetailMetaDot, DocMeta, DocPill } from '../../components/OrderDetailUI';
import { resolveListState } from '../../lib/list-state';

export interface StocktakesPanelProps {
  /** `/stocktakes` 独立页：页头与建单按钮由本组件按稿子渲染。 */
  readonly standalone?: boolean;
  /** 盘盈：`stocktake.create`。 */
  readonly canIncrease: boolean;
  /** 盘亏：`stocktake.delete`（D71「仅删减」）。 */
  readonly canDecrease: boolean;
  readonly canApprove: boolean;
  readonly companyIds: readonly string[];
  readonly companyId: string;
  readonly onCompanyChange: (id: string) => void;
}

/** 盘点差异按稿子使用 `+` / U+2212，空值不伪造为 0。 */
export function stocktakeDiffDisplay(value: string): string {
  const text = formatQty(value);
  if (text === '0') return '0';
  return text.startsWith('-') ? text.replace(/^-/, '−') : `+${text}`;
}

export function StocktakesPanel({
  standalone = false,
  canIncrease,
  canDecrease,
  canApprove,
  companyIds,
  companyId,
  onCompanyChange,
}: StocktakesPanelProps) {
  const employeeLabel = useEmployeeLabel();
  const companyLabel = useCompanyLabel();
  const queryClient = useQueryClient();
  const [status, setStatus] = useState<'' | StocktakeStatus>('');
  const [keyword, setKeyword] = useState('');
  const [cursors, setCursors] = useState<(string | null)[]>([null]);
  const [pageIndex, setPageIndex] = useState(0);

  const [formIntent, setFormIntent] = useState<'increase' | 'decrease' | null>(null);
  const [batchId, setBatchId] = useState('');
  const [bookQty, setBookQty] = useState('');
  const [actualQty, setActualQty] = useState('');
  const [remark, setRemark] = useState('');
  const [clientErrors, setClientErrors] = useState<string[]>([]);
  const [actionError, setActionError] = useState<string | null>(null);
  const [actionResult, setActionResult] = useState<string | null>(null);
  const [detailId, setDetailId] = useState<string | null>(null);
  const [rejectOpen, setRejectOpen] = useState(false);
  const [rejectReason, setRejectReason] = useState('');
  const [rejectError, setRejectError] = useState<string | null>(null);

  useEffect(() => {
    setCursors([null]);
    setPageIndex(0);
  }, [companyId]);

  const filters = useMemo(
    () => ({
      companyId: companyId || undefined,
      cursor: cursors[pageIndex] ?? null,
    }),
    [companyId, cursors, pageIndex],
  );

  const list = useQuery({
    queryKey: reversalsQueryKeys.stocktakes(filters),
    queryFn: () => reversalsApi.listStocktakes(filters),
  });

  const detail = useQuery({
    queryKey: reversalsQueryKeys.stocktake(detailId),
    queryFn: () => reversalsApi.stocktakeDetail(detailId!),
    enabled: detailId !== null,
  });

  const batches = useQuery({
    queryKey: reversalsQueryKeys.batches(companyId),
    queryFn: () => reversalsApi.listBatches(companyId || undefined),
    enabled: formIntent !== null || list.isSuccess,
  });
  const products = useQuery({
    queryKey: reversalsQueryKeys.products,
    queryFn: () => reversalsApi.listProducts(),
    retry: false,
  });
  const batchOptions = batches.data?.items ?? [];
  const batchById = useMemo(() => {
    const map = new Map<string, (typeof batchOptions)[number]>();
    for (const batch of batchOptions) map.set(batch.id, batch);
    return map;
  }, [batchOptions]);
  const productNameById = useMemo(
    () => new Map((products.data?.items ?? []).map((item) => [item.id, item.name])),
    [products.data],
  );

  const direction = stocktakeDirection(bookQty, actualQty);
  const needsIncreaseRight = direction === 'increase';
  const needsDecreaseRight = direction === 'decrease';
  const rightMissing =
    (needsIncreaseRight && !canIncrease) ||
    (needsDecreaseRight && !canDecrease);

  const submit = useMutation({
    mutationFn: () =>
      reversalsApi.createStocktake(
        direction === 'increase' ? 'increase' : 'decrease',
        {
          companyId,
          batchId,
          bookQty: bookQty.trim(),
          actualQty: actualQty.trim(),
          remark: remark.trim() || null,
        },
      ),
    onSuccess: () => {
      setFormIntent(null);
      setBatchId('');
      setBookQty('');
      setActualQty('');
      setRemark('');
      setClientErrors([]);
      setActionError(null);
      void queryClient.invalidateQueries({
        queryKey: ['reversals', 'stocktake'],
      });
    },
    onError: (error) => {
      setActionError(
        error instanceof ApiError ? error.message : '提交失败，请稍后重试',
      );
    },
  });

  const approve = useMutation({
    mutationFn: (row: Pick<StocktakeDetail, 'id' | 'version'>) =>
      reversalsApi.approveStocktake(row.id, row.version),
    onSuccess: () => {
      void queryClient.invalidateQueries({
        queryKey: ['reversals', 'stocktake'],
      });
      // 批准会真的改批次可用量（D67）：批次下拉是缓存过的，不失效就会继续显示批准前的数。
      void queryClient.invalidateQueries({
        queryKey: ['reversals', 'refs', 'batches'],
      });
      setActionError(null);
      setActionResult('盘点单已批准，批次数量与冲正流水已更新。');
    },
    onError: (error) => {
      setActionError(
        error instanceof ApiError ? error.message : '审批失败，请稍后重试',
      );
    },
  });

  const reject = useMutation({
    mutationFn: (input: { row: StocktakeDetail; reason: string }) =>
      reversalsApi.rejectStocktake(input.row.id, input.row.version, {
        confirm: true,
        reason: input.reason,
      }),
    onSuccess: () => {
      void queryClient.invalidateQueries({
        queryKey: ['reversals', 'stocktake'],
      });
      setRejectOpen(false);
      setRejectReason('');
      setRejectError(null);
      setActionError(null);
      setActionResult('盘点单已驳回；库存数量与流水均未改变。');
    },
    onError: (error) => {
      setActionResult(null);
      setRejectError(
        error instanceof ApiError ? error.message : '驳回失败，请稍后重试',
      );
      if (
        error instanceof ApiError &&
        (error.status === 409 || error.status === 428)
      ) {
        void queryClient.invalidateQueries({
          queryKey: ['reversals', 'stocktake'],
        });
      }
    },
  });

  const onSubmit = () => {
    setActionError(null);
    setActionResult(null);
    const errors = validateStocktakeDraft({
      companyId,
      batchId,
      bookQty,
      actualQty,
    });
    setClientErrors(errors);
    if (errors.length > 0) return;
    if (formIntent !== null && direction !== formIntent) {
      setClientErrors([
        formIntent === 'increase'
          ? '盘盈单要求实盘量大于账面量。'
          : '盘亏单要求实盘量小于账面量。',
      ]);
      return;
    }
    if (rightMissing) {
      setClientErrors([
        direction === 'increase'
          ? '当前身份没有盘盈权限（stocktake.create，D71）'
          : '当前身份没有盘亏权限（stocktake.delete = 仅删减，D71）',
      ]);
      return;
    }
    submit.mutate();
  };

  const submitReject = (row: StocktakeDetail) => {
    setRejectError(null);
    const errors = validateStocktakeRejectReason(rejectReason);
    if (errors.length > 0) {
      setRejectError(errors[0] ?? '必须填写驳回原因。');
      return;
    }
    reject.mutate({ row, reason: rejectReason.trim() });
  };

  const items = list.data?.items ?? [];
  const nextCursor = list.data?.nextCursor ?? null;
  const needle = keyword.trim().toLocaleLowerCase();
  const visibleItems = items.filter((item) => {
    if (status && item.status !== status) return false;
    if (!needle) return true;
    const batch = batchById.get(item.batchId);
    const productName = batch
      ? (productNameById.get(batch.productId) ?? '')
      : '';
    return [
      item.stocktakeNo,
      companyLabel(item.companyId),
      productName,
      item.remark ?? '',
      item.rejectReason ?? '',
    ]
      .join(' ')
      .toLocaleLowerCase()
      .includes(needle);
  });
  const listState = resolveListState({
    isPending: list.isPending,
    hasError: list.isError,
    isEmpty: visibleItems.length === 0,
  });

  return (
    <div className={standalone ? undefined : 'panel-stack'}>
      {standalone ? (
        <div className="ph">
          <div>
            <h1>盘点</h1>
            <p>
              盘盈 / 盘亏分别建单（`/stocktakes/increases` · `/stocktakes/decreases`），审批通过后追加 I
              单流水，不直接改批次数量（D47 / D67）；驳回必须写原因。
            </p>
          </div>
          <div className="acts">
            <button
              type="button"
              className="btn pri"
              disabled={!canIncrease || !companyId}
              title={
                canIncrease
                  ? '发起盘盈单 · 需要 stocktake.create 权限'
                  : '需要 stocktake.create 权限'
              }
              onClick={() => {
                setFormIntent('increase');
                setActionError(null);
              }}
            >
              <Icon name="plus" size={15} />
              盘盈单
            </button>
            <button
              type="button"
              className="btn"
              disabled={!canDecrease || !companyId}
              title={
                canDecrease
                  ? '发起盘亏单 · 需要 stocktake.delete 权限'
                  : '需要 stocktake.delete 权限'
              }
              onClick={() => {
                setFormIntent('decrease');
                setActionError(null);
              }}
            >
              <Icon name="trash" size={15} />
              盘亏单
            </button>
          </div>
        </div>
      ) : (
        <BasisNote>
          盘点是仓库里<b>唯一能直接改批次数量</b>
          的单据：审批通过后追加 I 单流水，历史行不改不删（D47 / D67）。
        </BasisNote>
      )}

      <div className="tools">
        <label className="field">
          <Icon name="search" size={15} />
          <input
            value={keyword}
            onChange={(event) => setKeyword(event.target.value)}
            placeholder="搜索盘点单、仓库、商品…"
            aria-label="搜索盘点单、公司或商品"
          />
        </label>
        <div className="chips" aria-label="盘点状态筛选">
          {([
            ['', '全部'],
            ['待审批', '待审批'],
            ['已批准', '已批准'],
            ['已驳回', '已驳回'],
          ] as const).map(([value, label]) => (
            <button
              key={label}
              type="button"
              className={`chip${status === value ? ' on' : ''}`}
              aria-pressed={status === value}
              onClick={() => setStatus(value)}
            >
              {label}
              <b>{value ? items.filter((item) => item.status === value).length : items.length}</b>
            </button>
          ))}
        </div>
        {!standalone && companyIds.length > 1 ? (
          <select
            className="sel"
            value={companyId}
            onChange={(event) => onCompanyChange(event.target.value)}
            aria-label="按公司筛选"
          >
            {companyIds.map((id) => (
              <option key={id} value={id}>
                {companyLabel(id)}
              </option>
            ))}
          </select>
        ) : null}
        <div className="grow" />
        {!standalone ? (
          <span className="rowacts">
            <button
              type="button"
              className="btn sm pri"
              disabled={!canIncrease || !companyId}
              title={
                canIncrease
                  ? '发起盘盈单 · 需要 stocktake.create 权限'
                  : '需要 stocktake.create 权限'
              }
              onClick={() => setFormIntent('increase')}
            >
              <Icon name="plus" size={14} />
              盘盈单
            </button>
            <button
              type="button"
              className="btn sm"
              disabled={!canDecrease || !companyId}
              title={
                canDecrease
                  ? '发起盘亏单 · 需要 stocktake.delete 权限'
                  : '需要 stocktake.delete 权限'
              }
              onClick={() => setFormIntent('decrease')}
            >
              <Icon name="trash" size={14} />
              盘亏单
            </button>
          </span>
        ) : null}
      </div>

      <p className="detail-why">
        当前筛选：公司 {companyId ? companyLabel(companyId) : '全部可见公司'} ·{' '}
        {status || '全部状态'} · 关键词 {keyword.trim() || '全部'}
      </p>

      {formIntent ? (
        <section className="card form-card">
          <div className="card-h">
            <h3>发起{formIntent === 'increase' ? '盘盈' : '盘亏'}单</h3>
            <button type="button" className="btn sm" onClick={() => setFormIntent(null)}>
              收起
            </button>
          </div>

          <div className="fm c3">
            <Field
              label="盘点批次"
              hint="选批次后自动带出可用量作为账面量，可改"
            >
              <select
                value={batchId}
                onChange={(event) => {
                  const next = event.target.value;
                  setBatchId(next);
                  const batch = batchOptions.find((item) => item.id === next);
                  // 账面量带出「能看的数」而不是 `300.000000`：人只填自己点的数，6 位小数由服务端管。
                  if (batch) setBookQty(formatQty(batch.availableQty));
                }}
                className={FIELD_CLASS}
              >
                <option value="">请选择批次</option>
                {batchOptions.map((batch) => (
                  <option key={batch.id} value={batch.id}>
                    {batchOptionLabel(batch)}
                  </option>
                ))}
              </select>
            </Field>
            <Field label="账面量" hint="系统账上的数量">
              <input
                value={bookQty}
                onChange={(event) => setBookQty(event.target.value)}
                inputMode="decimal"
                className={FIELD_CLASS}
              />
            </Field>
            <Field label="实盘量" hint="实际点出来的数量">
              <input
                value={actualQty}
                onChange={(event) => setActualQty(event.target.value)}
                inputMode="decimal"
                className={FIELD_CLASS}
              />
            </Field>
          </div>

          <div className="alert alert-info alert-sm">
            <span>
              差异量 <b className="mono">{stocktakeDiffText(bookQty, actualQty)}</b>
            </span>{' '}
            ·{' '}
            <span>
              方向{' '}
              <b>
                {direction === 'none'
                  ? '无差异（不能开单）'
                  : stocktakeDirectionText(
                      stocktakeDiffText(bookQty, actualQty),
                    )}
              </b>
            </span>{' '}
            ·{' '}
            <span>
              {direction === 'increase'
                ? '需要 stocktake.create 权限'
                : direction === 'decrease'
                  ? '需要 stocktake.delete 权限（仅删减，D71）'
                  : '实盘量与账面量相同'}
            </span>
          </div>

          <Field label="备注（选填）" hint="最多 200 字">
            <input
              value={remark}
              onChange={(event) => setRemark(event.target.value)}
              maxLength={200}
              className={FIELD_CLASS}
            />
          </Field>

          <ErrorList errors={clientErrors} />
          {actionError ? <ErrorBar message={actionError} /> : null}

          <div className="detail-acts">
            <button
              type="button"
              onClick={onSubmit}
              disabled={submit.isPending || direction === 'none' || rightMissing}
              className="btn btn-primary"
            >
              {submit.isPending
                ? '提交中…'
                : direction === 'increase'
                  ? '提交盘盈单'
                  : direction === 'decrease'
                    ? '提交盘亏单'
                    : '提交'}
            </button>
            <button
              type="button"
              onClick={() => {
                setFormIntent(null);
                setClientErrors([]);
                setActionError(null);
              }}
              className="btn"
            >
              取消
            </button>
          </div>
        </section>
      ) : null}

      <ReversalListCard
        state={listState}
        colCount={8}
        head={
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
        }
        emptyText={status || keyword.trim() ? '没有符合条件的记录' : '还没有盘点单'}
        emptyHint={
          status || keyword.trim()
            ? '换个关键词或状态筛选试试。'
            : '盘点只用于盘盈盘亏冲正；实盘量与账面量一致时不需要开单。'
        }
        errorTitle="盘点单加载失败"
        error={list.error}
        onRetry={() => void list.refetch()}
        summary={`共 ${visibleItems.length} 条 · 批准后才追加 I 单流水；驳回必须写原因`}
        pager={
          <BatchPager
            batch={pageIndex + 1}
            hasPrev={pageIndex > 0}
            hasNext={nextCursor !== null}
            onPrev={() => setPageIndex((index) => Math.max(0, index - 1))}
            onNext={() => {
              if (nextCursor === null) return;
              setCursors((current) => {
                const next = current.slice(0, pageIndex + 1);
                next[pageIndex + 1] = nextCursor;
                return next;
              });
              setPageIndex((index) => index + 1);
            }}
            label="盘点单分批翻页"
          />
        }
      >
        {visibleItems.map((item: Stocktake) => {
          const batch = batchById.get(item.batchId);
          const increase = !item.diffQty.startsWith('-') && item.diffQty !== '0';
          const note = item.status === '已驳回' ? item.rejectReason : item.remark;
          const pending = item.status === '待审批';
          const productName = batch
            ? (productNameById.get(batch.productId) ?? idLabel(batch.productId))
            : '—';
          return (
            <tr key={item.id} className="r-row">
              <td className="mono">
                <button
                  type="button"
                  onClick={() => setDetailId(item.id)}
                  className="doc-link"
                >
                  <b>{item.stocktakeNo}</b>
                </button>
              </td>
              <td>
                <span className={`st ${increase ? 'ok' : 'bad'}`}>
                  {increase ? '盘盈' : '盘亏'}
                </span>
              </td>
              <td>{companyLabel(item.companyId)}</td>
              <td className="cell-muted" title={batch?.productId ?? item.batchId}>
                {productName}
              </td>
              <td className="r num">
                <b className={increase ? 'pos' : 'neg'}>
                  {stocktakeDiffDisplay(item.diffQty)}
                </b>
              </td>
              <td>
                <span className={`st ${STOCKTAKE_STATUS_TONE[item.status] ?? 'warn'}`}>
                  {item.status}
                </span>
              </td>
              <td className="cell-muted" title={note ?? undefined}>
                {note || '—'}
              </td>
              <td className="r">
                {!pending ? (
                  <span className="muted">—</span>
                ) : canApprove ? (
                  <span className="rowacts">
                    <button
                      type="button"
                      className="btn sm"
                      disabled={approve.isPending || reject.isPending}
                      title="驳回（必须写原因）· 需要 stocktake.approve 权限"
                      onClick={() => {
                        setDetailId(item.id);
                        setRejectOpen(true);
                        setRejectReason('');
                        setRejectError(null);
                      }}
                    >
                      <Icon name="undo" size={14} />
                      驳回
                    </button>
                    <button
                      type="button"
                      className="btn sm pri"
                      disabled={approve.isPending || reject.isPending}
                      title="批准 · 需要 stocktake.approve 权限"
                      onClick={() => {
                        setDetailId(item.id);
                        setActionResult(null);
                        setActionError(null);
                        approve.mutate({ id: item.id, version: item.version });
                      }}
                    >
                      <Icon name="check" size={14} />
                      批准
                    </button>
                  </span>
                ) : (
                  <button
                    type="button"
                    className="btn sm"
                    disabled
                    title="需要 stocktake.approve 权限"
                  >
                    批准
                  </button>
                )}
              </td>
            </tr>
          );
        })}
      </ReversalListCard>

      {detailId !== null ? (
        <section className="card detail">
          {detail.isError ? (
            <ErrorBar
              message="详情加载失败"
              onRetry={() => void detail.refetch()}
            />
          ) : detail.isPending || !detail.data ? (
            <TableSkeleton rows={2} />
          ) : (
            <>
              <DetailHead
                docLabel="盘点单"
                orderNo={detail.data.stocktakeNo}
                pill={
                  <DocPill
                    label={detail.data.status}
                    tone={STOCKTAKE_STATUS_TONE[detail.data.status] ?? 'warn'}
                  />
                }
                meta={
                  <>
                    <span>{stocktakeDirectionText(detail.data.diffQty)}</span>
                    <DetailMetaDot />
                    <span>
                      批次{' '}
                      {batchById.get(detail.data.batchId)?.batchNo ??
                        idLabel(detail.data.batchId)}
                    </span>
                  </>
                }
                actions={
                  detail.data.approvable.allowed ? (
                    <>
                      <button
                        type="button"
                        onClick={() => {
                          setActionResult(null);
                          setActionError(null);
                          approve.mutate(detail.data!);
                        }}
                        disabled={
                          !canApprove || approve.isPending || reject.isPending
                        }
                        title={
                          canApprove
                            ? '执行「批准」· 需要 stocktake.approve 权限'
                            : '需要 stocktake.approve 权限'
                        }
                        className="btn btn-p"
                      >
                        {approve.isPending ? '审批中…' : '批准'}
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          setRejectOpen(true);
                          setRejectError(null);
                          setActionResult(null);
                        }}
                        disabled={
                          !canApprove || approve.isPending || reject.isPending
                        }
                        title={
                          canApprove
                            ? '执行「驳回」· 需要 stocktake.approve 权限'
                            : '需要 stocktake.approve 权限'
                        }
                        className="btn"
                      >
                        驳回
                      </button>
                    </>
                  ) : null
                }
                onClose={() => {
                  setDetailId(null);
                  setRejectOpen(false);
                  setRejectError(null);
                }}
              />

              <DocMeta
                columns={3}
                items={[
                  {
                    label: '批次',
                    mono: true,
                    value:
                      batchById.get(detail.data.batchId)?.batchNo ??
                      idLabel(detail.data.batchId),
                  },
                  {
                    label: '账面量',
                    mono: true,
                    value: formatQty(detail.data.bookQty),
                  },
                  {
                    label: '实盘量',
                    mono: true,
                    value: formatQty(detail.data.actualQty),
                  },
                  {
                    label: '差异量',
                    mono: true,
                    tone: 'money',
                    value: `${detail.data.diffQty.startsWith('-') ? '' : '+'}${formatQty(
                      detail.data.diffQty,
                    )}（${stocktakeDirectionText(detail.data.diffQty)}）`,
                  },
                  {
                    label: '发起人',
                    value: employeeLabel(detail.data.applicantId),
                  },
                  {
                    label: '审批人',
                    value: employeeLabel(detail.data.approverId),
                  },
                  {
                    label: '备注',
                    tone: detail.data.remark ? undefined : 'dim',
                    value: detail.data.remark ?? '—',
                  },
                ]}
              />

              {actionResult ? (
                <p className="alert alert-ok alert-sm">
                  {actionResult}
                </p>
              ) : null}
              {actionError ? <ErrorBar message={actionError} /> : null}

              {detail.data.approvable.allowed ? (
                <p className="detail-why">
                  批准后会调整批次可用量并追加一条冲正流水（D47 /
                  D67）；驳回只终止审批流，不改库存、不写流水。
                </p>
              ) : (
                <p className="alert alert-info alert-sm">
                  {approveBlockedText(detail.data.approvable.reason) ??
                    '当前状态不可审批'}
                </p>
              )}

              {rejectOpen && detail.data.approvable.allowed ? (
                <section className="alert alert-bad">
                  <h4>驳回盘点单</h4>
                  <p>驳回后不可再次审批；库存数量与流水不会改变。</p>
                  <div className="detail-acts">
                    <label className="reason-field">
                      <span>驳回原因</span>
                      <input
                        value={rejectReason}
                        onChange={(event) => setRejectReason(event.target.value)}
                        maxLength={200}
                        className="ipt"
                      />
                    </label>
                    <button
                      type="button"
                      disabled={reject.isPending}
                      onClick={() => submitReject(detail.data)}
                      className="btn btn-primary"
                    >
                      {reject.isPending ? '驳回中…' : '确认驳回'}
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setRejectOpen(false);
                        setRejectReason('');
                        setRejectError(null);
                      }}
                      className="btn"
                    >
                      取消
                    </button>
                  </div>
                  {rejectError ? <p className="detail-why">{rejectError}</p> : null}
                </section>
              ) : null}
            </>
          )}
        </section>
      ) : null}
    </div>
  );
}
