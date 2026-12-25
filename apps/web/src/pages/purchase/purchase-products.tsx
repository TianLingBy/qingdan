/**
 * 采购开单的商品候选与行内新增（#653）。
 *
 * 口径：
 * - 候选列表按「单据当前公司 + keyword + cursor + limit」查，禁止再拉 `limit: 200` 静默截断；
 * - 有无 `product.read` / `product.create` 分开判断：无读权限就不发商品列表请求，
 *   但仅有 `product.create` 时仍可点「新增商品」建档并选用返回的真实商品；
 * - 只允许点「保存并选用」时才 POST /products，且立即写主数据；取消采购单不会删除已建商品；
 * - 商品行不再提供 UUID 手填口，未选择/无效值在提交前拦截。
 */

import type { Product, ProductCreateInput } from '@qingdan/contracts';
import { useRef, useState } from 'react';
import { ApiError } from '../../api/client';
import { Button, FormGrid } from '../../ui';
import {
  REQUEST_ORIGIN_REJECTION_MESSAGE,
  isMissingScopeError,
  isRequestOriginRejection,
} from '../../lib/write-error';

export interface NewProductFields {
  readonly name: string;
  readonly unit: string;
  readonly specification: string;
}

export const EMPTY_NEW_PRODUCT: NewProductFields = {
  name: '',
  unit: '',
  specification: '',
};

export function validateNewProductFields(fields: NewProductFields): string[] {
  const errors: string[] = [];
  const name = fields.name.trim();
  const unit = fields.unit.trim();
  const specification = fields.specification.trim();
  if (name === '') errors.push('请填写商品名称');
  else if (name.length > 64) errors.push('商品名称最多 64 字');
  if (unit === '') errors.push('请填写单位');
  else if (unit.length > 16) errors.push('单位最多 16 字');
  if (specification.length > 128) errors.push('规格最多 128 字');
  return errors;
}

/** 草档 → 商品建档入参：只传当前公司、名称、单位和可选规格，不夹带默认售价/编号等未填字段。 */
export function buildNewProductInput(companyId: string, fields: NewProductFields): ProductCreateInput {
  const name = fields.name.trim();
  const unit = fields.unit.trim();
  const specification = fields.specification.trim();
  return {
    companyId,
    name,
    unit,
    ...(specification === '' ? {} : { specification }),
  };
}

const PRODUCT_ID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** 商品选择校验：空、手填 "1"、非 UUID 或不在当前公司候选内都拦截。 */
export function productSelectionError(
  productId: string,
  allowedProductIds?: ReadonlySet<string>,
): string | null {
  const id = productId.trim();
  if (id === '') return '请选择商品';
  if (id === '1' || !PRODUCT_ID_PATTERN.test(id)) return '商品选择无效，请重新选择';
  if (allowedProductIds && !allowedProductIds.has(id)) return '商品选择无效，请重新选择';
  return null;
}

function shortProductId(id: string): string {
  // UUID v7 同批次生成时前 8 位可能相同；补尾 4 位保证同名同规格商品也能选对。
  return id.length > 12 ? `${id.slice(0, 8)}…${id.slice(-4)}` : id;
}

/** 同名商品必须能区分：带上规格/单位/编号/短 id，但不展示完整 UUID。 */
export function productOptionLabel(product: Product): string {
  const specification = product.specification?.trim() ?? '';
  const productNo = product.productNo?.trim() ?? '';
  return [
    product.name,
    specification === '' ? '' : `（${specification}）`,
    ` · ${product.unit}`,
    productNo === '' ? '' : ` · 编号 ${productNo}`,
    ` · #${shortProductId(product.id)}`,
  ].join('');
}

/** 关键词匹配：与后端口径一致，按名称/别名做不区分大小写的包含匹配。 */
export function productMatchesKeyword(product: Product, keyword: string): boolean {
  const needle = keyword.trim().toLowerCase();
  if (needle === '') return true;
  return [product.name, ...(product.aliases ?? [])].some((value) =>
    value.toLowerCase().includes(needle),
  );
}

export interface SelectableProductOptionsInput {
  readonly companyId: string;
  readonly keyword: string;
  readonly canRead: boolean;
  readonly queryReady: boolean;
  readonly pageProducts: readonly Product[];
  readonly createdProducts: readonly Product[];
  readonly selectedId: string | null;
  readonly selectedProduct?: Product | null;
}

/**
 * 某一行商品下拉的候选范围：只包含
 * - 当前公司当前查询页（须有读权限且查询成功、非刷新中；失败/未就绪/撤权时旧页不可选）；
 * - 本次会话新建的商品（按公司隔离；有关键词时必须匹配，避免污染无匹配搜索）；
 * - 该行当前已选商品（来自独立查名缓存，跨页/失败/无读时也不丢失这一项）。
 * 其它页、其它公司或仅缓存的旧目录一律不进入选项。
 */
export function selectableProductOptions(input: SelectableProductOptionsInput): Product[] {
  const result: Product[] = [];
  const seen = new Set<string>();
  const push = (product: Product | null | undefined) => {
    if (!product || product.companyId !== input.companyId || seen.has(product.id)) return;
    seen.add(product.id);
    result.push(product);
  };

  if (input.canRead && input.queryReady) {
    for (const product of input.pageProducts) push(product);
  }
  for (const product of input.createdProducts) {
    if (productMatchesKeyword(product, input.keyword)) push(product);
  }
  if (input.selectedId && input.selectedProduct) push(input.selectedProduct);
  return result;
}

export type ProductListState =
  | 'no-read'
  | 'loading'
  | 'error'
  | 'empty'
  | 'no-result'
  | 'ready';

export function productListState(input: {
  readonly canRead: boolean;
  readonly isLoading: boolean;
  readonly isError: boolean;
  readonly itemCount: number;
  readonly hasKeyword: boolean;
}): ProductListState {
  if (!input.canRead) return 'no-read';
  if (input.isLoading) return 'loading';
  if (input.isError) return 'error';
  if (input.itemCount === 0) return input.hasKeyword ? 'no-result' : 'empty';
  return 'ready';
}

/** 新建商品失败的人话文案：不回显服务端原始 message / code / UUID。 */
export function describeProductCreateError(error: unknown): string {
  if (isRequestOriginRejection(error)) return REQUEST_ORIGIN_REJECTION_MESSAGE;
  if (!(error instanceof ApiError)) return '新增商品失败，请检查网络后重试。';
  if (isMissingScopeError(error, 'product.create')) {
    return '当前身份没有新增商品权限（需要 product.create），请联系管理员开通。';
  }
  if (error.status === 401 || error.code === 'UNAUTHENTICATED') {
    return '登录已失效，请重新登录后再试。';
  }
  if (error.status === 403) return '当前身份没有新增商品权限，请联系管理员开通。';
  if (error.status === 422 || error.status === 400) {
    return '商品名称、单位或规格不符合要求，请检查后重试。';
  }
  if (error.status >= 500) return '新增商品失败，服务暂时不可用，请稍后重试。';
  return '新增商品失败，请稍后重试。';
}

export interface ProductCatalogControlsProps {
  readonly companyId: string;
  readonly keyword: string;
  readonly onKeywordChange: (value: string) => void;
  readonly pageIndex: number;
  readonly hasPrev: boolean;
  readonly hasNext: boolean;
  readonly onPrev: () => void;
  readonly onNext: () => void;
  readonly state: ProductListState;
  readonly onRetry: () => void;
  readonly canCreateProduct: boolean;
  readonly itemCount: number;
}

export function ProductCatalogControls({
  companyId,
  keyword,
  onKeywordChange,
  pageIndex,
  hasPrev,
  hasNext,
  onPrev,
  onNext,
  state,
  onRetry,
  canCreateProduct,
  itemCount,
}: ProductCatalogControlsProps) {
  if (companyId === '') {
    return <p className="detail-why">请先选择所属公司，再选择商品。</p>;
  }
  if (state === 'no-read') {
    return (
      <div className="product-catalog form-stack">
        <p className="alert alert-warn alert-sm" role="status">
          当前身份没有 product.read 权限，不能读取商品列表。
          {canCreateProduct
            ? '仍可点商品行的「新增商品」创建并选用新商品。'
            : '也没有 product.create 权限，不能新增商品；请联系管理员配置权限。'}
        </p>
      </div>
    );
  }
  const loading = state === 'loading';
  return (
    <div className="product-catalog form-stack">
      <div className="candidate-tools">
        <label>
          <span>搜索商品</span>
          <input
            aria-label="搜索商品"
            value={keyword}
            onChange={(event) => onKeywordChange(event.target.value)}
            onKeyDown={(event) => {
              if (event.key !== 'Enter') return;
              // 搜索框回车（含中文输入法组合确认）只留在搜索框，绝不隐式提交外面的采购单。
              event.preventDefault();
              event.stopPropagation();
            }}
            placeholder="按名称或别名搜索"
            maxLength={64}
          />
        </label>
        <Button onClick={onPrev} disabled={!hasPrev || loading}>
          上一页商品
        </Button>
        <span className="detail-why">第 {pageIndex + 1} 页</span>
        <Button onClick={onNext} disabled={!hasNext || loading}>
          下一页商品
        </Button>
      </div>
      {state === 'loading' && (
        <p className="detail-why" role="status">
          正在加载当前公司商品…
        </p>
      )}
      {state === 'error' && (
        <div className="alert alert-bad alert-sm" role="alert">
          <p>商品列表加载失败，请点「重试」重新加载；仍失败请检查网络或 product.read 权限。</p>
          <Button onClick={onRetry}>重试</Button>
        </div>
      )}
      {state === 'empty' && (
        <p className="detail-why" role="status">
          当前公司暂无商品。
          {canCreateProduct
            ? '可点商品行的「新增商品」创建并选用。'
            : '当前身份也没有 product.create 权限，请联系管理员。'}
        </p>
      )}
      {state === 'no-result' && (
        <p className="detail-why" role="status">
          没有匹配的商品，请更换关键词或清空搜索。
        </p>
      )}
      {state === 'ready' && (
        <p className="detail-why">当前页显示 {itemCount} 个商品；未找到时可翻页或搜索。</p>
      )}
    </div>
  );
}

export interface NewProductInlineAreaProps {
  readonly rowNumber: number;
  readonly canCreateProduct: boolean;
  readonly open: boolean;
  readonly disabled?: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly onCreateProduct: (fields: NewProductFields) => Promise<Product>;
}

export function NewProductInlineArea({
  rowNumber,
  canCreateProduct,
  open,
  disabled = false,
  onOpenChange,
  onCreateProduct,
}: NewProductInlineAreaProps) {
  const [fields, setFields] = useState<NewProductFields>({ ...EMPTY_NEW_PRODUCT });
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);

  if (!canCreateProduct) return null;

  const locked = busy || disabled;

  const update = (patch: Partial<NewProductFields>) =>
    setFields((current) => ({ ...current, ...patch }));

  const submit = async () => {
    if (busyRef.current || locked) return;
    const errors = validateNewProductFields(fields);
    if (errors.length > 0) {
      setError(errors[0]!);
      return;
    }
    busyRef.current = true;
    setBusy(true);
    setError(null);
    try {
      await onCreateProduct(fields);
      setFields({ ...EMPTY_NEW_PRODUCT });
      setError(null);
      onOpenChange(false);
    } catch (createError) {
      // 保留草稿并留在面板内，用户可直接改或重试；错误文案不露技术细节。
      setError(describeProductCreateError(createError));
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  };

  const cancelInline = () => {
    if (locked) return;
    setFields({ ...EMPTY_NEW_PRODUCT });
    setError(null);
    onOpenChange(false);
  };

  return (
    <>
      <Button
        onClick={() => {
          if (locked) return;
          if (!open) setError(null);
          onOpenChange(!open);
        }}
        disabled={locked}
      >
        新增商品
      </Button>
      {open && (
        <div
          className="form-sec product-create"
          data-product-create="true"
          onKeyDown={(event) => {
            if (event.key === 'Escape') {
              event.preventDefault();
              event.stopPropagation();
              if (!locked) onOpenChange(false);
              return;
            }
            if (event.key === 'Enter' && event.target instanceof HTMLInputElement) {
              // 新建区输入回车（含中文输入法组合确认）只留在本区，绝不隐式提交外层采购单；
              // 按钮回车不拦截，保持原生键盘可达。
              event.preventDefault();
              event.stopPropagation();
            }
          }}
        >
          <FormGrid>
            <label>
              <span>商品名称（必填）</span>
              <input
                aria-label="新增商品名称"
                autoFocus
                value={fields.name}
                maxLength={64}
                disabled={locked}
                onChange={(event) => update({ name: event.target.value })}
              />
            </label>
            <label>
              <span>单位（必填）</span>
              <input
                aria-label="新增商品单位"
                value={fields.unit}
                maxLength={16}
                disabled={locked}
                onChange={(event) => update({ unit: event.target.value })}
              />
            </label>
            <label>
              <span>规格（选填）</span>
              <input
                aria-label="新增商品规格"
                value={fields.specification}
                maxLength={128}
                disabled={locked}
                onChange={(event) => update({ specification: event.target.value })}
              />
            </label>
            <p className="detail-why w">
              点击「保存并选用」会立即写入当前公司商品资料并选用到本行；取消采购单不会删除已建商品。
            </p>
            {error && (
              <p className="alert alert-bad alert-sm w" role="alert">
                第 {rowNumber} 行新增商品：{error}
              </p>
            )}
            <div className="detail-acts w">
              <Button variant="pri" onClick={() => void submit()} disabled={locked}>
                {busy ? '保存中…' : '保存并选用'}
              </Button>
              <Button onClick={cancelInline} disabled={locked}>
                取消新增
              </Button>
            </div>
          </FormGrid>
        </div>
      )}
    </>
  );
}
