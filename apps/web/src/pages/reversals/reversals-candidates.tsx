/**
 * 候选原单 / 商品 / 批次的统一游标分页 Hook 与轻量控制条。
 *
 * 各分栏的候选下拉都用它：
 * - 关键字 + cursor + limit 都交给后端（不循环拉全量，也不截前 200）；
 * - `known` 合并所有已加载页，列表/详情标签与已选项标签都能解析；
 * - `state` 明确区分 loading / error / empty / no-result；
 * - `optionsFor(selectedId)` 保证已选项即使不在当前页也保留在下拉里。
 */

import type {
  InventoryBatch,
  Product,
  SalesOrder,
} from '@qingdan/contracts';
import { useQuery } from '@tanstack/react-query';
import { useEffect, useMemo, useState } from 'react';
import type { PageResult } from '../masterdata/masterdata-api';
import {
  batchOptionLabel,
  idLabel,
  reversalsApi,
  reversalsQueryKeys,
} from './reversals-api';
import {
  CANDIDATE_PAGE_SIZE,
  candidateListState,
  candidateOptionsWithSelected,
  cursorAt,
  initialCursorStack,
  mergeItemsById,
  prevCursorStack,
  pushNextCursor,
  type CandidateListState,
  type CursorStackState,
} from './candidate-state';

export interface CandidatePageParams {
  readonly keyword?: string;
  readonly cursor?: string;
  readonly limit: number;
}

export interface UseCursorCandidatesOptions<T extends { id: string }> {
  readonly scopeKey: string;
  readonly queryKey: (params: {
    keyword: string;
    cursor: string | null;
    limit: number;
  }) => readonly unknown[];
  readonly fetchPage: (params: CandidatePageParams) => Promise<PageResult<T>>;
  readonly enabled?: boolean;
  readonly limit?: number;
  readonly staleTime?: number;
}

export interface CursorCandidatesResult<T extends { id: string }> {
  readonly keyword: string;
  readonly setKeyword: (value: string) => void;
  readonly trimmedKeyword: string;
  readonly items: readonly T[];
  readonly known: ReadonlyMap<string, T>;
  readonly knownItems: readonly T[];
  readonly state: CandidateListState;
  readonly isSearching: boolean;
  readonly isFetching: boolean;
  readonly error: unknown;
  readonly pageIndex: number;
  readonly hasPrev: boolean;
  readonly hasNext: boolean;
  readonly nextCursor: string | null;
  readonly onPrev: () => void;
  readonly onNext: () => void;
  readonly optionsFor: (selectedId?: string | null) => T[];
}

export function useCursorCandidates<T extends { id: string }>(
  options: UseCursorCandidatesOptions<T>,
): CursorCandidatesResult<T> {
  const limit = options.limit ?? CANDIDATE_PAGE_SIZE;
  const [keyword, setKeyword] = useState('');
  const trimmedKeyword = keyword.trim();
  const scopeId = `${options.scopeKey}::${trimmedKeyword}`;

  // 游标栈与「公司/商品/关键词」绑定：条件一变立即回到第一页，不拿旧 cursor 去查新条件。
  const [paging, setPaging] = useState<{
    scopeId: string;
    state: CursorStackState;
  }>({ scopeId, state: initialCursorStack() });
  const active = paging.scopeId === scopeId ? paging.state : initialCursorStack();
  const cursor = cursorAt(active);

  const query = useQuery({
    queryKey: options.queryKey({ keyword: trimmedKeyword, cursor, limit }),
    queryFn: () =>
      options.fetchPage({
        keyword: trimmedKeyword || undefined,
        cursor: cursor ?? undefined,
        limit,
      }),
    enabled: options.enabled ?? true,
    staleTime: options.staleTime ?? 30_000,
  });

  // 已加载过的条目跨页/跨搜索保留，供已选项标签与列表/详情标签解析。
  const [loaded, setLoaded] = useState<Map<string, T>>(() => new Map());
  useEffect(() => {
    const pageItems = query.data?.items;
    if (!pageItems || pageItems.length === 0) return;
    setLoaded((current) => {
      let changed = false;
      for (const item of pageItems) {
        if (current.get(item.id) !== item) {
          changed = true;
          break;
        }
      }
      if (!changed) return current;
      return mergeItemsById([...current.values()], pageItems);
    });
  }, [query.data]);

  const known = useMemo(
    () => mergeItemsById([...loaded.values()], query.data?.items ?? []),
    [loaded, query.data],
  );
  const items = query.data?.items ?? [];
  const state = candidateListState({
    isError: query.isError,
    isPending: query.isPending && !query.data,
    itemCount: items.length,
    hasKeyword: trimmedKeyword.length > 0,
  });
  const nextCursor = query.data?.nextCursor ?? null;

  const updatePaging = (next: CursorStackState) => {
    setPaging({ scopeId, state: next });
  };

  return {
    keyword,
    setKeyword,
    trimmedKeyword,
    items,
    known,
    knownItems: [...known.values()],
    state,
    isSearching: trimmedKeyword.length > 0,
    isFetching: query.isFetching,
    error: query.error,
    pageIndex: active.pageIndex,
    hasPrev: active.pageIndex > 0,
    hasNext: nextCursor !== null,
    nextCursor,
    onPrev: () => updatePaging(prevCursorStack(active)),
    onNext: () => updatePaging(pushNextCursor(active, nextCursor)),
    optionsFor: (selectedId) =>
      candidateOptionsWithSelected(items, selectedId, known),
  };
}

export interface CandidateControlsProps {
  readonly keyword: string;
  readonly onKeywordChange: (value: string) => void;
  readonly placeholder: string;
  readonly ariaLabel: string;
  readonly pageIndex: number;
  readonly hasPrev: boolean;
  readonly hasNext: boolean;
  readonly onPrev: () => void;
  readonly onNext: () => void;
  readonly state: CandidateListState;
  readonly loadingText?: string;
  readonly emptyText?: string;
  readonly noResultText?: string;
}

/** 搜索框 + 上一页/下一页 + 明确的加载/空/无结果提示。 */
export function CandidateControls({
  keyword,
  onKeywordChange,
  placeholder,
  ariaLabel,
  pageIndex,
  hasPrev,
  hasNext,
  onPrev,
  onNext,
  state,
  loadingText = '加载中…',
  emptyText = '暂无可选项',
  noResultText = '无结果',
}: CandidateControlsProps) {
  return (
    <div className="candidate-tools">
      <input
        value={keyword}
        onChange={(event) => onKeywordChange(event.target.value)}
        placeholder={placeholder}
        aria-label={ariaLabel}
        className="search"
      />
      <button
        type="button"
        onClick={onPrev}
        disabled={!hasPrev}
        className="btn btn-row"
      >
        上一页
      </button>
      <span className="detail-why">第 {pageIndex + 1} 页</span>
      <button
        type="button"
        onClick={onNext}
        disabled={!hasNext}
        className="btn btn-row"
      >
        下一页
      </button>
      {state === 'loading' ? <span role="status">{loadingText}</span> : null}
      {state === 'error' ? <span className="alert alert-bad alert-sm">加载失败</span> : null}
      {state === 'empty' ? <span className="chip-none">{emptyText}</span> : null}
      {state === 'no-result' ? (
        <span className="chip-none">{noResultText}</span>
      ) : null}
    </div>
  );
}

/** 原订单选标签（客户名 / 供应商名 + 状态），用于原销售单 / 原采购单。 */
export function salesOrderOptionLabel(order: SalesOrder): string {
  return `${order.orderNo} · ${order.customerName}（${order.status}）`;
}

export function productOptionLabel(product: Product): string {
  return product.name;
}

export interface ReturnLineBatchPickerProps {
  readonly companyId: string;
  readonly productId: string;
  readonly selectedIds: readonly string[];
  readonly onToggle: (batchId: string) => void;
}

/**
 * 某一行商品的可选批次：按公司 + 商品 + 关键词走服务端游标分页。
 * 已勾选但不在当前页的批次用已加载映射补回标签，不会因搜索/翻页丢失。
 */
export function ReturnLineBatchPicker({
  companyId,
  productId,
  selectedIds,
  onToggle,
}: ReturnLineBatchPickerProps) {
  const batches = useCursorCandidates<InventoryBatch>({
    scopeKey: `batches:${companyId}:${productId}`,
    queryKey: ({ keyword, cursor, limit }) =>
      reversalsQueryKeys.batches({
        companyId: companyId || undefined,
        productId: productId || undefined,
        keyword: keyword || undefined,
        cursor,
        limit,
      }),
    fetchPage: (params) =>
      reversalsApi.listBatches({
        companyId: companyId || undefined,
        productId: productId || undefined,
        ...params,
      }),
    enabled: Boolean(productId),
  });

  const options = batches.optionsFor(null);
  const selectedOutside = selectedIds
    .filter((id) => !options.some((batch) => batch.id === id))
    .map((id) => batches.known.get(id));

  return (
    <div className="line-batches">
      <span>引用批次（至少 1 个）</span>
      <CandidateControls
        keyword={batches.keyword}
        onKeywordChange={batches.setKeyword}
        placeholder="搜索批次号 / 商品名"
        ariaLabel="搜索候选批次"
        pageIndex={batches.pageIndex}
        hasPrev={batches.hasPrev}
        hasNext={batches.hasNext}
        onPrev={batches.onPrev}
        onNext={batches.onNext}
        state={batches.state}
        emptyText="本公司该商品暂无批次"
        noResultText="无结果：没有匹配的批次"
      />
      <div className="chip-row">
        {batches.state === 'loading' && options.length === 0 ? (
          <span className="chip-none">批次加载中…</span>
        ) : options.length === 0 && selectedOutside.length === 0 ? (
          batches.state === 'no-result' ? (
            <span className="chip-none">无结果：没有匹配的批次</span>
          ) : batches.state === 'empty' ? (
            <span className="chip-none">本公司该商品暂无批次</span>
          ) : null
        ) : (
          <>
            {options.map((batch) => {
              const checked = selectedIds.includes(batch.id);
              return (
                <button
                  key={batch.id}
                  type="button"
                  onClick={() => onToggle(batch.id)}
                  className={checked ? 'chip on' : 'chip'}
                >
                  {batchOptionLabel(batch)}
                </button>
              );
            })}
            {selectedIds.map((id) => {
              if (options.some((batch) => batch.id === id)) return null;
              const known = batches.known.get(id);
              return (
                <button
                  key={id}
                  type="button"
                  onClick={() => onToggle(id)}
                  className="chip on"
                >
                  {known ? batchOptionLabel(known) : idLabel(id)}
                </button>
              );
            })}
          </>
        )}
      </div>
    </div>
  );
}
