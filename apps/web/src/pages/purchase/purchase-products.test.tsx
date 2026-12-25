import type { Product } from '@qingdan/contracts';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { ApiError } from '../../api/client';
import { REQUEST_ORIGIN_REJECTION_MESSAGE } from '../../lib/write-error';
import {
  EMPTY_NEW_PRODUCT,
  NewProductInlineArea,
  ProductCatalogControls,
  buildNewProductInput,
  describeProductCreateError,
  productListState,
  productOptionLabel,
  productSelectionError,
  selectableProductOptions,
  validateNewProductFields,
} from './purchase-products';

const COMPANY_ID = '01900000-0000-7000-8000-000000000001';
const PRODUCT_A_ID = '01900000-0000-7000-8000-000000000101';
const PRODUCT_B_ID = '01900000-0000-7000-8000-000000000102';
const PRODUCT_C_ID = '01900000-0000-7000-8000-000000000103';

function product(overrides: Partial<Product> = {}): Product {
  return {
    id: PRODUCT_A_ID,
    tenantId: 't1',
    companyId: COMPANY_ID,
    productNo: 'P-1001',
    name: '不锈钢合页 4寸',
    aliases: [],
    specification: '50/箱',
    unit: '箱',
    defaultSalePrice: '15.5',
    version: 1,
    createdAt: '2026-11-08T00:00:00.000Z',
    updatedAt: '2026-11-08T00:00:00.000Z',
    ...overrides,
  };
}

function renderControls(
  overrides: Partial<Parameters<typeof ProductCatalogControls>[0]> = {},
): string {
  return renderToStaticMarkup(
    <ProductCatalogControls
      companyId={COMPANY_ID}
      keyword=""
      onKeywordChange={() => undefined}
      pageIndex={0}
      hasPrev={false}
      hasNext={true}
      onPrev={() => undefined}
      onNext={() => undefined}
      state="ready"
      onRetry={() => undefined}
      canCreateProduct={true}
      itemCount={1}
      {...overrides}
    />,
  );
}

describe('#653 商品行内新建：纯规则', () => {
  it('名称/单位必填、规格可选，长度按契约限制', () => {
    expect(validateNewProductFields(EMPTY_NEW_PRODUCT)).toEqual(
      expect.arrayContaining(['请填写商品名称', '请填写单位']),
    );
    expect(validateNewProductFields({ name: 'x'.repeat(65), unit: '个', specification: '' })).toContain(
      '商品名称最多 64 字',
    );
    expect(validateNewProductFields({ name: '螺丝', unit: 'x'.repeat(17), specification: '' })).toContain(
      '单位最多 16 字',
    );
    expect(
      validateNewProductFields({ name: '螺丝', unit: '个', specification: 'x'.repeat(129) }),
    ).toContain('规格最多 128 字');
    expect(validateNewProductFields({ name: '螺丝', unit: '个', specification: '' })).toEqual([]);
  });

  it('建档入参只传当前公司 + 名称/单位/可选规格，不夹带假字段', () => {
    expect(
      buildNewProductInput(COMPANY_ID, { name: ' 新螺丝 ', unit: ' 个 ', specification: ' M4 ' }),
    ).toEqual({
      companyId: COMPANY_ID,
      name: '新螺丝',
      unit: '个',
      specification: 'M4',
    });

    const input = buildNewProductInput(COMPANY_ID, {
      name: '新螺丝',
      unit: '个',
      specification: '   ',
    });
    expect(input).toEqual({ companyId: COMPANY_ID, name: '新螺丝', unit: '个' });
    expect(Object.keys(input).sort()).toEqual(['companyId', 'name', 'unit']);
    expect(input).not.toHaveProperty('defaultSalePrice');
    expect(input).not.toHaveProperty('productNo');
    expect(input).not.toHaveProperty('id');
  });

  it('商品选择必须是真实 UUID，空值/“1”/畸形值/当前候选外的值都拦截', () => {
    expect(productSelectionError('')).toBe('请选择商品');
    expect(productSelectionError('   ')).toBe('请选择商品');
    expect(productSelectionError('1')).toBe('商品选择无效，请重新选择');
    expect(productSelectionError('p1')).toBe('商品选择无效，请重新选择');
    expect(productSelectionError(PRODUCT_A_ID)).toBeNull();

    const allowed = new Set([PRODUCT_A_ID]);
    expect(productSelectionError(PRODUCT_A_ID, allowed)).toBeNull();
    expect(productSelectionError(PRODUCT_B_ID, allowed)).toBe('商品选择无效，请重新选择');
  });

  it('同名商品靠规格/单位/编号/短 id 区分，不把完整 UUID 塞进选项文本', () => {
    const sameNameA = product({ id: PRODUCT_A_ID, specification: '规格 A' });
    const sameNameB = product({ id: PRODUCT_B_ID, specification: '规格 B' });
    const sameAll = product({ id: PRODUCT_C_ID, specification: '规格 A' });

    const labels = [sameNameA, sameNameB, sameAll].map(productOptionLabel);
    expect(new Set(labels).size).toBe(3);
    expect(labels[0]).toContain('不锈钢合页 4寸');
    expect(labels[0]).toContain('规格 A');
    expect(labels[1]).toContain('规格 B');
    expect(labels[0]).toContain('箱');
    for (const label of labels) {
      expect(label).not.toContain(PRODUCT_A_ID);
      expect(label).not.toContain(PRODUCT_B_ID);
      expect(label).not.toContain(PRODUCT_C_ID);
    }
  });

  it('列表状态准确区分无读权限 / 加载 / 失败 / 空 / 无结果 / 就绪', () => {
    const base = { isLoading: false, isError: false, itemCount: 1, hasKeyword: false };
    // 无读权限优先：不能因为创建权限或其它状态就假装有列表。
    expect(productListState({ ...base, canRead: false, isLoading: true })).toBe('no-read');
    expect(productListState({ ...base, canRead: false, isError: true, itemCount: 0 })).toBe('no-read');
    expect(productListState({ ...base, canRead: true, isLoading: true, isError: true })).toBe('loading');
    expect(productListState({ ...base, canRead: true, isError: true, itemCount: 0 })).toBe('error');
    expect(productListState({ ...base, canRead: true, itemCount: 0, hasKeyword: false })).toBe('empty');
    expect(productListState({ ...base, canRead: true, itemCount: 0, hasKeyword: true })).toBe('no-result');
    expect(productListState({ ...base, canRead: true })).toBe('ready');
  });

  it('建档失败提示不暴露 UUID、服务端内部消息或技术错误码', () => {
    const uuid = '01900000-0000-7000-8000-000000000999';
    const missing = new ApiError({
      status: 403,
      code: 'FORBIDDEN',
      message: '缺少 product.create 权限',
    });
    expect(describeProductCreateError(missing)).toContain('product.create');
    expect(describeProductCreateError(missing)).not.toContain('FORBIDDEN');

    const internal = new ApiError({
      status: 500,
      code: 'INTERNAL_ERROR',
      message: `数据库异常 ${uuid} stack trace`,
    });
    const internalText = describeProductCreateError(internal);
    expect(internalText).not.toContain(uuid);
    expect(internalText).not.toContain('INTERNAL_ERROR');
    expect(internalText).not.toContain('数据库异常');
    expect(internalText).not.toContain('500');

    const invalid = new ApiError({
      status: 422,
      code: 'VALIDATION_FAILED',
      message: `字段 productId=${uuid} 非法`,
    });
    const invalidText = describeProductCreateError(invalid);
    expect(invalidText).not.toContain(uuid);
    expect(invalidText).not.toContain('VALIDATION_FAILED');
    expect(invalidText).not.toContain('productId');

    const origin = new ApiError({
      status: 403,
      code: 'FORBIDDEN',
      message: 'Cookie 认证的非安全请求必须携带同源 Origin 或 Referer',
    });
    expect(describeProductCreateError(origin)).toBe(REQUEST_ORIGIN_REJECTION_MESSAGE);
    expect(describeProductCreateError(new Error('network error 01900000-0000-7000-8000-000000009999'))).not.toContain(
      '01900000-0000-7000-8000-000000009999',
    );
    expect(describeProductCreateError(undefined)).not.toContain('undefined');
  });
});

describe('#653 商品行内新建：静态渲染', () => {
  it('无 product.read + 有 product.create：不渲染搜索/翻页，明确说明仍可新增', () => {
    const html = renderControls({ state: 'no-read', canCreateProduct: true });
    expect(html).toContain('没有 product.read');
    expect(html).toContain('新增商品');
    expect(html).toContain('创建并选用');
    expect(html).not.toContain('aria-label="搜索商品"');
    expect(html).not.toContain('当前公司暂无商品');
    expect(html).not.toContain('加载失败');
    expect(html).not.toContain('正在加载');
  });

  it('无 product.read 且无 product.create：说明不能读取也不能新增', () => {
    const html = renderControls({ state: 'no-read', canCreateProduct: false });
    expect(html).toContain('没有 product.read');
    expect(html).toContain('没有 product.create');
    expect(html).toContain('不能新增商品');
    expect(html).not.toContain('aria-label="搜索商品"');
  });

  it('加载中 / 失败可重试 / 当前公司为空 / 搜索无结果各自有独立文案', () => {
    const loading = renderControls({ state: 'loading', itemCount: 0 });
    expect(loading).toContain('正在加载当前公司商品');
    expect(loading).not.toContain('当前公司暂无商品');
    expect(loading).not.toContain('加载失败');
    expect(loading).not.toContain('没有 product.read');

    const error = renderControls({ state: 'error', itemCount: 0 });
    expect(error).toContain('商品列表加载失败');
    expect(error).toContain('>重试</button>');
    expect(error).not.toContain('当前公司暂无商品');
    expect(error).not.toContain('正在加载');

    const empty = renderControls({ state: 'empty', itemCount: 0 });
    expect(empty).toContain('当前公司暂无商品');
    expect(empty).toContain('新增商品');
    expect(empty).not.toContain('加载失败');

    const noResult = renderControls({ state: 'no-result', itemCount: 0, keyword: '不存在' });
    expect(noResult).toContain('没有匹配的商品');
    expect(noResult).not.toContain('当前公司暂无商品');
  });

  it('有读权限时给出搜索与游标翻页，且上一页/下一页按状态禁用', () => {
    const html = renderControls({ state: 'ready', pageIndex: 1, hasPrev: true, hasNext: false });
    expect(html).toContain('aria-label="搜索商品"');
    expect(html).toContain('第 2 页');
    expect(html).toContain('>上一页商品</button>');
    expect(html).toContain('>下一页商品</button>');
    expect(html).toMatch(/<button[^>]*>上一页商品<\/button>/);
    const nextButton = /<button[^>]*>下一页商品<\/button>/.exec(html)?.[0] ?? '';
    expect(nextButton).toContain('disabled=""');
  });

  it('新增商品按钮只由 product.create 决定；展开后才出现表单和“保存并选用”说明', () => {
    expect(
      renderToStaticMarkup(
        <NewProductInlineArea
          rowNumber={1}
          canCreateProduct={false}
          open={false}
          onOpenChange={() => undefined}
          onCreateProduct={async () => product()}
        />,
      ),
    ).toBe('');

    const closed = renderToStaticMarkup(
      <NewProductInlineArea
        rowNumber={1}
        canCreateProduct={true}
        open={false}
        onOpenChange={() => undefined}
        onCreateProduct={async () => product()}
      />,
    );
    expect(closed).toContain('新增商品');
    expect(closed).not.toContain('保存并选用');
    expect(closed).not.toContain('新增商品名称');

    const open = renderToStaticMarkup(
      <NewProductInlineArea
        rowNumber={1}
        canCreateProduct={true}
        open={true}
        onOpenChange={() => undefined}
        onCreateProduct={async () => product()}
      />,
    );
    for (const label of ['新增商品名称', '新增商品单位', '新增商品规格']) {
      expect(open).toContain(`aria-label="${label}"`);
    }
    expect(open).toContain('保存并选用');
    expect(open).toContain('取消新增');
    expect(open).toContain('立即写入当前公司商品资料');
    expect(open).toContain('取消采购单不会删除已建商品');
    expect(open).not.toContain('商品 id');
    expect(open).not.toContain(PRODUCT_A_ID);
    // 表单只包含名称/单位/规格三个输入，没有可手填 UUID 的输入框
    expect((open.match(/<input/g) ?? []).length).toBe(3);
  });
});

describe('#653 候选商品选项范围：当前公司当前页 + 该行已选 + 本次新建', () => {
  const OTHER_PAGE_ID = '01900000-0000-7000-8000-000000000104';
  const CREATED_MATCH_ID = '01900000-0000-7000-8000-000000000105';
  const CREATED_OTHER_ID = '01900000-0000-7000-8000-000000000106';
  const OTHER_COMPANY_ID = '01900000-0000-7000-8000-000000000002';
  const OTHER_COMPANY_PRODUCT_ID = '01900000-0000-7000-8000-000000000107';

  const ids = (products: Product[]) => products.map((item) => item.id);
  const options = (overrides: Partial<Parameters<typeof selectableProductOptions>[0]> = {}) =>
    selectableProductOptions({
      companyId: COMPANY_ID,
      keyword: '',
      canRead: true,
      queryReady: true,
      pageProducts: [],
      createdProducts: [],
      selectedId: null,
      selectedProduct: null,
      ...overrides,
    });

  it('只包含当前页、该行已选和本次新建；其他公司/旧页目录不会混入', () => {
    const page = product({ id: PRODUCT_B_ID, name: '当前页商品' });
    const selected = product({ id: PRODUCT_A_ID, name: '已选商品' });
    const createdMatch = product({ id: CREATED_MATCH_ID, name: '本次新建商品' });
    const createdOther = product({ id: CREATED_OTHER_ID, name: '另一个新建' });
    const otherCompany = product({
      id: OTHER_COMPANY_PRODUCT_ID,
      companyId: OTHER_COMPANY_ID,
      name: '别的公司商品',
    });
    const otherPage = product({ id: OTHER_PAGE_ID, name: '旧页缓存商品' });

    const all = options({
      pageProducts: [page, otherCompany],
      createdProducts: [createdMatch, createdOther, otherCompany],
      selectedId: selected.id,
      selectedProduct: selected,
    });
    expect(ids(all)).toEqual([page.id, createdMatch.id, createdOther.id, selected.id]);
    expect(ids(all)).not.toContain(otherPage.id);
    expect(ids(all)).not.toContain(otherCompany.id);
  });

  it('无匹配关键词：本次新建不匹配也不出现；只有该行已选保留', () => {
    const selected = product({ id: PRODUCT_A_ID, name: '已选商品' });
    const createdMatch = product({ id: CREATED_MATCH_ID, name: '本次新建商品' });
    expect(
      options({
        keyword: '无此商品',
        createdProducts: [createdMatch],
      }),
    ).toEqual([]);
    expect(
      ids(
        options({
          keyword: '无此商品',
          createdProducts: [createdMatch],
          selectedId: selected.id,
          selectedProduct: selected,
        }),
      ),
    ).toEqual([selected.id]);
    expect(
      ids(
        options({
          keyword: '本次',
          createdProducts: [createdMatch],
        }),
      ),
    ).toEqual([createdMatch.id]);
  });

  it('无读权限只使用本次新建项；刷新失败/未就绪时不保留旧页目录，但该行已选不丢', () => {
    const page = product({ id: PRODUCT_B_ID, name: '旧页商品' });
    const selected = product({ id: PRODUCT_A_ID, name: '已选商品' });
    const created = product({ id: CREATED_MATCH_ID, name: '本次新建商品' });

    expect(
      ids(
        options({
          canRead: false,
          pageProducts: [page],
          createdProducts: [created],
        }),
      ),
    ).toEqual([created.id]);

    expect(
      options({
        queryReady: false,
        pageProducts: [page],
      }),
    ).toEqual([]);

    const failedWithSelection = options({
      queryReady: false,
      pageProducts: [page],
      createdProducts: [created],
      selectedId: selected.id,
      selectedProduct: selected,
    });
    expect(ids(failedWithSelection)).toEqual([created.id, selected.id]);
    expect(ids(failedWithSelection)).not.toContain(page.id);
  });
});
