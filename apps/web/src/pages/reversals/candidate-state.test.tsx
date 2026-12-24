import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import {
  CANDIDATE_PAGE_SIZE,
  candidateListState,
  candidateOptionsWithSelected,
  cursorAt,
  initialCursorStack,
  mergeItemsById,
  prevCursorStack,
  pushNextCursor,
} from './candidate-state';
import { CandidateControls } from './reversals-candidates';

interface Item {
  readonly id: string;
}

function mockBackend(total: number) {
  const items: Item[] = Array.from({ length: total }, (_, index) => ({
    id: `item-${index + 1}`,
  }));
  const fetchPage = (
    cursor: string | null,
    limit: number,
  ): { items: Item[]; nextCursor: string | null } => {
    const offset = cursor === null ? 0 : Number(cursor);
    const page = items.slice(offset, offset + limit);
    const next = offset + limit;
    return {
      items: page,
      nextCursor: next < items.length ? String(next) : null,
    };
  };
  return { items, fetchPage };
}

describe('候选游标分页（第 201 条可达）', () => {
  it('每页 50、按 nextCursor 翻页，能取到第 201 条并合并全部 201 条', () => {
    const { items, fetchPage } = mockBackend(201);
    let stack = initialCursorStack();
    let merged = new Map<string, Item>();
    let pages = 0;

    for (;;) {
      const page = fetchPage(cursorAt(stack), CANDIDATE_PAGE_SIZE);
      pages += 1;
      merged = mergeItemsById([...merged.values()], page.items);
      if (page.nextCursor === null) break;
      stack = pushNextCursor(stack, page.nextCursor);
    }

    expect(CANDIDATE_PAGE_SIZE).toBe(50);
    expect(pages).toBe(5);
    expect(merged.size).toBe(201);
    const last = items[200]!;
    expect(last.id).toBe('item-201');
    expect(merged.get('item-201')).toEqual(last);
    // 游标栈保留历史游标，可以退回上一页。
    expect(prevCursorStack(stack).pageIndex).toBe(3);
  });

  it('已选项落在别页时仍保留在选项中，标签可从已知映射解析', () => {
    const known = mergeItemsById(
      Array.from({ length: 201 }, (_, index) => ({ id: `item-${index + 1}` })),
    );
    const firstPage = Array.from({ length: 50 }, (_, index) => ({
      id: `item-${index + 1}`,
    }));
    const options = candidateOptionsWithSelected(firstPage, 'item-201', known);
    expect(options).toHaveLength(51);
    expect(options.at(-1)).toEqual({ id: 'item-201' });
    expect(known.get('item-201')?.id).toBe('item-201');
  });

  it('无结果与初始空态/加载态是三种明确状态', () => {
    expect(
      candidateListState({ isPending: true, itemCount: 0, hasKeyword: false }),
    ).toBe('loading');
    expect(
      candidateListState({ isPending: false, itemCount: 0, hasKeyword: false }),
    ).toBe('empty');
    expect(
      candidateListState({ isPending: false, itemCount: 0, hasKeyword: true }),
    ).toBe('no-result');
    expect(
      candidateListState({ isPending: false, itemCount: 1, hasKeyword: true }),
    ).toBe('ready');
  });
});

describe('CandidateControls SSR 状态文案', () => {
  const baseProps = {
    keyword: '不存在',
    onKeywordChange: () => {},
    placeholder: '搜索',
    ariaLabel: '搜索候选',
    pageIndex: 0,
    hasPrev: false,
    hasNext: false,
    onPrev: () => {},
    onNext: () => {},
  } as const;

  it('搜索无结果时明确渲染「无结果」，不是加载中或空白', () => {
    const html = renderToStaticMarkup(
      <CandidateControls {...baseProps} state="no-result" />,
    );
    expect(html).toContain('无结果');
    expect(html).not.toContain('加载中');
  });

  it('加载中只渲染加载提示，不误报无结果', () => {
    const html = renderToStaticMarkup(
      <CandidateControls {...baseProps} state="loading" />,
    );
    expect(html).toContain('加载中');
    expect(html).not.toContain('无结果');
  });
});
