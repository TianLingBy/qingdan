/**
 * 候选原单 / 商品 / 批次的游标分页纯状态助手。
 *
 * 后端四张列表都支持 `keyword + cursor + limit`（默认 50），前端不再用 `limit: 200`
 * 静默截断；这里把「游标栈翻页」和「跨页合并已知项」抽成纯函数，便于 SSR/单测直接
 * 验证第 201 条与已选项保留，不依赖 jsdom。
 */

export const CANDIDATE_PAGE_SIZE = 50;

export interface CursorStackState {
  readonly cursors: readonly (string | null)[];
  readonly pageIndex: number;
}

export function initialCursorStack(): CursorStackState {
  return { cursors: [null], pageIndex: 0 };
}

export function cursorAt(state: CursorStackState): string | null {
  return state.cursors[state.pageIndex] ?? null;
}

/** 点「下一页」：把服务端 nextCursor 压栈并前进一步；没有 nextCursor 原地不动。 */
export function pushNextCursor(
  state: CursorStackState,
  nextCursor: string | null | undefined,
): CursorStackState {
  if (!nextCursor) return state;
  const cursors = state.cursors.slice(0, state.pageIndex + 1);
  cursors[state.pageIndex + 1] = nextCursor;
  return { cursors, pageIndex: state.pageIndex + 1 };
}

/** 点「上一页」：只移动栈指针，保留之前记录的游标。 */
export function prevCursorStack(state: CursorStackState): CursorStackState {
  if (state.pageIndex <= 0) return state;
  return { ...state, pageIndex: state.pageIndex - 1 };
}

/** 把已加载的各页合并成 id → 实体 的已知映射（后加载覆盖更新版本）。 */
export function mergeItemsById<T extends { id: string }>(
  ...groups: readonly (readonly T[] | undefined)[]
): Map<string, T> {
  const map = new Map<string, T>();
  for (const group of groups) {
    if (!group) continue;
    for (const item of group) map.set(item.id, item);
  }
  return map;
}

export type CandidateListState =
  | 'loading'
  | 'error'
  | 'empty'
  | 'no-result'
  | 'ready';

export function candidateListState(input: {
  readonly isError?: boolean;
  readonly isPending?: boolean;
  readonly itemCount: number;
  readonly hasKeyword: boolean;
}): CandidateListState {
  if (input.isError) return 'error';
  if (input.isPending) return 'loading';
  if (input.itemCount === 0) return input.hasKeyword ? 'no-result' : 'empty';
  return 'ready';
}

/**
 * 下拉选项 = 当前页条目 + 已选项（若不在当前页，从已知映射补回）。
 * 这样翻到别的页或换了关键词后，已选中的原单/商品/批次仍然留在下拉里，标签不丢。
 */
export function candidateOptionsWithSelected<T extends { id: string }>(
  items: readonly T[],
  selectedId: string | null | undefined,
  known: ReadonlyMap<string, T>,
): T[] {
  const result = items.slice();
  if (selectedId && !result.some((item) => item.id === selectedId)) {
    const selected = known.get(selectedId);
    if (selected) result.push(selected);
  }
  return result;
}
