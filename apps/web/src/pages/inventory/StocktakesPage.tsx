import type {
  Product,
  Stocktake,
  StocktakeCreateInput,
} from '@qingdan/contracts';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useMemo, useState } from 'react';
import { ApiError } from '../../api/client';
import {
  StocktakeCreateDialog,
  StocktakeRejectDialog,
  StocktakesPageView,
  type StocktakeCreateKind,
  type StocktakeStatusFilter,
} from '../../components/stocktakes/StocktakesPageView';
import { useActiveCompany } from '../../layouts/company-switcher';
import { allows } from '../../lib/access';
import { useCompanyLabel } from '../../lib/company-directory';
import { formatQty } from '../../lib/decimal';
import { resolveListState } from '../../lib/list-state';
import { authApi, authKeys } from '../auth/auth-api';
import {
  reversalsApi,
  reversalsQueryKeys,
  stocktakeDirection,
  validateStocktakeDraft,
  validateStocktakeRejectReason,
} from '../reversals/reversals-api';

export const stocktakeCountsQueryKey = (companyId: string) =>
  ['reversals', 'stocktake', 'counts', companyId] as const;

function stocktakeError(error: unknown, fallback: string): string {
  return error instanceof ApiError
    ? error.message
    : error instanceof Error
      ? error.message
      : fallback;
}

/**
 * 独立盘点页（`/stocktakes`）。
 *
 * 页面按 `design/v3.0/index.html` 的 `PG.stocktakes` 结构实现；冲正页的 I 分栏仍复用
 * `StocktakesPanel`，避免把整页页头塞进 `/reversals`。数据与权限全部走冻结契约：
 * 列表 `stocktake.read`、盘盈 `stocktake.create`、盘亏 `stocktake.delete`、
 * 批准/驳回 `stocktake.approve`，写请求由 API 封装带强 `If-Match`。
 */
export function StocktakesPage() {
  const me = useQuery({
    queryKey: authKeys.me,
    queryFn: authApi.me,
  });
  const queryClient = useQueryClient();
  const activeCompany = useActiveCompany();
  const companyIds = me.data?.companyIds ?? [];
  const companyId = companyIds.includes(activeCompany.companyId)
    ? activeCompany.companyId
    : '';
  const companyLabel = useCompanyLabel();

  const [status, setStatus] = useState<StocktakeStatusFilter>('');
  const [keyword, setKeyword] = useState('');
  const [cursors, setCursors] = useState<(string | null)[]>([null]);
  const [pageIndex, setPageIndex] = useState(0);
  const [pageSize, setPageSize] = useState(10);
  const [createKind, setCreateKind] = useState<StocktakeCreateKind | null>(null);
  const [createBatchId, setCreateBatchId] = useState('');
  const [bookQty, setBookQty] = useState('');
  const [actualQty, setActualQty] = useState('');
  const [remark, setRemark] = useState('');
  const [createErrors, setCreateErrors] = useState<string[]>([]);
  const [rejectRow, setRejectRow] = useState<Stocktake | null>(null);
  const [rejectReason, setRejectReason] = useState('');
  const [rejectError, setRejectError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  useEffect(() => {
    setCursors([null]);
    setPageIndex(0);
  }, [companyId, status, keyword, pageSize]);

  const filters = useMemo(
    () => ({
      companyId: companyId || undefined,
      status: status || undefined,
      keyword: keyword.trim() || undefined,
      cursor: cursors[pageIndex] ?? null,
      limit: pageSize,
    }),
    [companyId, status, keyword, cursors, pageIndex, pageSize],
  );

  const list = useQuery({
    queryKey: reversalsQueryKeys.stocktakes(filters),
    queryFn: () => reversalsApi.listStocktakes(filters),
  });

  const counts = useQuery({
    queryKey: stocktakeCountsQueryKey(companyId),
    queryFn: () =>
      reversalsApi.listStocktakes({
        companyId: companyId || undefined,
        limit: 200,
      }),
    enabled: me.isSuccess,
  });

  const batches = useQuery({
    queryKey: reversalsQueryKeys.batches(companyId),
    queryFn: () => reversalsApi.listBatches(companyId || undefined),
    enabled: me.isSuccess,
  });

  const products = useQuery({
    queryKey: reversalsQueryKeys.products,
    queryFn: () => reversalsApi.listProducts(),
    enabled: me.isSuccess,
  });

  const items = list.data?.items ?? [];
  const batchOptions = batches.data?.items ?? [];
  const productById = useMemo(() => {
    const map = new Map<string, Product>();
    for (const product of products.data?.items ?? []) {
      map.set(product.id, product);
    }
    return map;
  }, [products.data]);
  const productNameByBatchId = useMemo(() => {
    const map = new Map<string, string>();
    for (const batch of batchOptions) {
      const product = productById.get(batch.productId);
      if (product) map.set(batch.id, product.name);
    }
    return map;
  }, [batchOptions, productById]);
  const unitByBatchId = useMemo(() => {
    const map = new Map<string, string>();
    for (const batch of batchOptions) {
      const product = productById.get(batch.productId);
      if (product) map.set(batch.id, product.unit);
    }
    return map;
  }, [batchOptions, productById]);

  const countItems = counts.data?.items ?? items;
  const chipCounts: Record<StocktakeStatusFilter, number> = {
    '': countItems.length,
    待审批: countItems.filter((item) => item.status === '待审批').length,
    已批准: countItems.filter((item) => item.status === '已批准').length,
    已驳回: countItems.filter((item) => item.status === '已驳回').length,
  };

  const create = useMutation({
    mutationFn: (input: {
      readonly kind: StocktakeCreateKind;
      readonly payload: StocktakeCreateInput;
    }) => reversalsApi.createStocktake(input.kind, input.payload),
    onSuccess: () => {
      setCreateKind(null);
      setCreateBatchId('');
      setBookQty('');
      setActualQty('');
      setRemark('');
      setCreateErrors([]);
      setActionError(null);
      void queryClient.invalidateQueries({
        queryKey: ['reversals', 'stocktake'],
      });
    },
    onError: (error) => {
      setCreateErrors([stocktakeError(error, '提交失败，请稍后重试')]);
    },
  });

  const approve = useMutation({
    mutationFn: (row: Pick<Stocktake, 'id' | 'version'>) =>
      reversalsApi.approveStocktake(row.id, row.version),
    onSuccess: () => {
      setActionError(null);
      void queryClient.invalidateQueries({
        queryKey: ['reversals', 'stocktake'],
      });
      void queryClient.invalidateQueries({
        queryKey: ['reversals', 'refs', 'batches'],
      });
    },
    onError: (error) => {
      setActionError(stocktakeError(error, '审批失败，请稍后重试'));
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

  const reject = useMutation({
    mutationFn: (input: {
      readonly row: Stocktake;
      readonly reason: string;
    }) =>
      reversalsApi.rejectStocktake(input.row.id, input.row.version, {
        confirm: true,
        reason: input.reason,
      }),
    onSuccess: () => {
      setRejectRow(null);
      setRejectReason('');
      setRejectError(null);
      setActionError(null);
      void queryClient.invalidateQueries({
        queryKey: ['reversals', 'stocktake'],
      });
    },
    onError: (error) => {
      setRejectError(stocktakeError(error, '驳回失败，请稍后重试'));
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

  const openCreate = (kind: StocktakeCreateKind) => {
    setCreateKind(kind);
    setCreateBatchId('');
    setBookQty('');
    setActualQty('');
    setRemark('');
    setCreateErrors([]);
    setActionError(null);
  };

  const selectBatch = (id: string) => {
    setCreateBatchId(id);
    const selected = batchOptions.find((batch) => batch.id === id);
    setBookQty(selected ? formatQty(selected.availableQty) : '');
    setActualQty('');
    setCreateErrors([]);
  };

  const submitCreate = () => {
    if (!createKind) return;
    const selected = batchOptions.find((batch) => batch.id === createBatchId);
    const nextErrors = validateStocktakeDraft({
      companyId: selected?.companyId ?? '',
      batchId: createBatchId,
      bookQty,
      actualQty,
    });
    const direction = stocktakeDirection(bookQty, actualQty);
    if (direction !== createKind) {
      nextErrors.push(
        createKind === 'increase'
          ? '盘盈单要求实盘量大于账面量（D71）'
          : '盘亏单要求实盘量小于账面量（D71）',
      );
    }
    const allowed =
      createKind === 'increase'
        ? allows(me.data?.scope, 'stocktake', 'create')
        : allows(me.data?.scope, 'stocktake', 'delete');
    if (!allowed) {
      nextErrors.push(
        createKind === 'increase'
          ? '需要 stocktake.create 权限'
          : '需要 stocktake.delete 权限',
      );
    }
    if (!selected) nextErrors.push('请选择盘点批次');
    setCreateErrors([...new Set(nextErrors)]);
    if (nextErrors.length > 0 || !selected) return;

    create.mutate({
      kind: createKind,
      payload: {
        companyId: selected.companyId,
        batchId: selected.id,
        bookQty: bookQty.trim(),
        actualQty: actualQty.trim(),
        remark: remark.trim() || null,
      },
    });
  };

  const beginReject = (row: Stocktake) => {
    setRejectRow(row);
    setRejectReason('');
    setRejectError(null);
    setActionError(null);
  };

  const submitReject = () => {
    if (!rejectRow) return;
    const errors = validateStocktakeRejectReason(rejectReason);
    if (errors.length > 0) {
      setRejectError(errors[0] ?? '必须填写驳回原因。');
      return;
    }
    reject.mutate({ row: rejectRow, reason: rejectReason.trim() });
  };

  const listState = resolveListState({
    isPending: list.isPending,
    hasError: list.isError,
    isEmpty: items.length === 0,
  });

  const busyId =
    approve.isPending && approve.variables
      ? approve.variables.id
      : reject.isPending && reject.variables
        ? reject.variables.row.id
        : null;

  return (
    <>
      <StocktakesPageView
        state={listState}
        items={items}
        counts={chipCounts}
        status={status}
        keyword={keyword}
        companyLabel={companyLabel}
        productNameByBatchId={productNameByBatchId}
        unitByBatchId={unitByBatchId}
        canIncrease={allows(me.data?.scope, 'stocktake', 'create')}
        canDecrease={allows(me.data?.scope, 'stocktake', 'delete')}
        canApprove={allows(me.data?.scope, 'stocktake', 'approve')}
        batch={pageIndex + 1}
        pageSize={pageSize}
        hasPreviousBatch={pageIndex > 0}
        hasNextBatch={list.data?.nextCursor != null}
        busyId={busyId}
        actionError={actionError}
        onKeywordChange={setKeyword}
        onStatusChange={setStatus}
        onFirstBatch={() => setPageIndex(0)}
        onPreviousBatch={() =>
          setPageIndex((current) => Math.max(0, current - 1))
        }
        onNextBatch={() => {
          const next = list.data?.nextCursor;
          if (!next) return;
          setCursors((current) => {
            const updated = current.slice(0, pageIndex + 1);
            updated[pageIndex + 1] = next;
            return updated;
          });
          setPageIndex((current) => current + 1);
        }}
        onPageSizeChange={setPageSize}
        onClearFilters={() => {
          setStatus('');
          setKeyword('');
        }}
        onRetry={() => void list.refetch()}
        onCreate={openCreate}
        onApprove={(row) => {
          setActionError(null);
          approve.mutate(row);
        }}
        onReject={beginReject}
      />

      {createKind ? (
        <StocktakeCreateDialog
          kind={createKind}
          batches={batchOptions}
          batchId={createBatchId}
          bookQty={bookQty}
          actualQty={actualQty}
          remark={remark}
          errors={createErrors}
          isPending={create.isPending}
          onBatchChange={selectBatch}
          onActualQtyChange={(value) => {
            setActualQty(value);
            setCreateErrors([]);
          }}
          onRemarkChange={setRemark}
          onClose={() => {
            setCreateKind(null);
            setCreateErrors([]);
          }}
          onSubmit={submitCreate}
        />
      ) : null}

      {rejectRow ? (
        <StocktakeRejectDialog
          stocktake={rejectRow}
          reason={rejectReason}
          error={rejectError}
          isPending={reject.isPending}
          onReasonChange={(value) => {
            setRejectReason(value);
            setRejectError(null);
          }}
          onClose={() => {
            setRejectRow(null);
            setRejectReason('');
            setRejectError(null);
          }}
          onSubmit={submitReject}
        />
      ) : null}
    </>
  );
}
