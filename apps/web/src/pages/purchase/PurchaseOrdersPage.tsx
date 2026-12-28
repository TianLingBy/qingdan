/**
 * 采购单 A 页面（`/purchase-orders`，22 页 IA 第 3 页）。
 *
 * 视觉与字段对齐 `prototype.html` 的 `pages.a`：单号 / 供应商 / 物料 / 数量 / 货款 / 状态 / 经手，
 * 上面一条「新建采购单」工具条，金额列受「看价」权限控制（D27 / D79）。
 *
 * 与原型不同的地方，都是本批接口口径决定的：
 * - 原型里「审核」按钮本批没有对应端点（采购单没有审批状态机），不画假按钮；
 * - 「完成」已接入（D94 起权限是 `purchase.approve`，不再是 `update`）：服务端为每行创建
 *   库存批次并写库存流水，再把单据置为「已完成」；取消仍是另一个动作。
 * - 明细里只有 `productId`，商品名靠主数据映射（没有 `product.read` 时降级显示短 id）。
 *
 * D94（在途）在这一页落地为三个动作（`ship-flow.ts` 里是全部口径）：
 * 发货 `purchase.ship` + 进行中 → 在途（按明细行选去向）；撤销发货 `purchase.ship` + 在途
 * （原因必填）；到货确认 `purchase.approve` + 在途 → 已完成。进行中仍可直接完成（跳过在途）。
 */

import type {
  Product,
  PurchaseOrder,
  PurchaseOrderDetail,
  PurchaseOrderStatus,
  Supplier,
} from '@qingdan/contracts';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { ApiError } from '../../api/client';
import {
  DetailHead,
  DetailTrack,
  DetailMetaDot,
  DocMeta,
  DocPill,
  LinesFooter,
  type DocPillTone,
} from '../../components/OrderDetailUI';
import { ListPager } from '../../components/ListPager';
import { ListEmpty, ListError, ListLoading } from '../../components/ListStates';
import { PageAction, PageHeader } from '../../components/PageHeader';
import { Icon } from '../../components/icons/Icon';
import { StaleConflictNotice } from '../../components/StaleConflictNotice';
import { SuggestHint } from '../../components/SuggestHint';
import type { SuggestCandidate } from '../../components/masterdata-suggest-api';
import { allows, type ScopeAction } from '../../lib/access';
import { useOptionalActiveCompany } from '../../layouts/company-switcher';
import { Button } from '../../ui';
import { useCompanyName } from '../../lib/company-directory';
import { detailIdFromLocation } from '../../lib/detail-route';
import { useEmployeeLabel } from '../../lib/employee-directory';
import { resolveListState } from '../../lib/list-state';
import { orderEditBlockedText } from '../../lib/order-edit-guard';
import {
  describeWriteError,
  isStaleVersionError,
  recoverFromStaleVersion,
  staleActionRetryText,
  staleUnrecoveredText,
  staleVersionMergedText,
} from '../../lib/write-error';
import { authApi, authKeys } from '../auth/auth-api';
import { extractIssues, masterdataApi, optionalText } from '../masterdata/masterdata-api';
import {
  CANDIDATE_PAGE_SIZE,
  cursorAt,
  initialCursorStack,
  prevCursorStack,
  pushNextCursor,
  type CursorStackState,
} from '../reversals/candidate-state';
import {
  EMPTY_LINES_HINT,
  EMPTY_NEW_SUPPLIER,
  MASKED_AMOUNT,
  buildSupplierDraft,
  cancelDisabledReason,
  formatMoney,
  formatMoneyCompact,
  formatQty,
  isPositiveDecimal,
  multiplyDecimal,
  purchaseApi,
  purchaseQueryKeys,
  sumDecimal,
  type NewSupplierFields,
  type PurchaseOrderSort,
} from './purchase-api';
import { ShipDialog } from './ShipDialog';
import {
  NewProductInlineArea,
  buildNewProductInput,
  productListState,
  productOptionLabel,
  productSelectionError,
  selectableProductOptions,
  type NewProductFields,
  type ProductListState,
} from './purchase-products';
import {
  buildShipInput,
  defaultDirections,
  receiveBlockedText,
  revokeReasonError,
  revokeShipBlockedText,
  shipBlockedText,
  validateDirections,
  type ShipDirection,
} from './ship-flow';

/**
 * 四态 → v0.13 `.st` 语义档（与 N / C 同口径，`#337`）。
 *
 * `在途` 单独给 `transit`（蓝）：它和「进行中」会同时出现在列表里，
 * 颜色一样就分不清货到底出没出门（D94 的中间态就是为这个加的）。
 */
const STATUS_TONE: Readonly<Record<PurchaseOrderStatus, DocPillTone>> = {
  进行中: 'now',
  在途: 'transit',
  已完成: 'ok',
  已取消: 'cancel',
};

/**
 * 页头说明：一字不改照抄 `design/v3.0/index.html` 的 `DOC['purchase-orders'].sub`。
 * 以前这里是自写的三行长文（选供应商、填物料、费用摊入成本…），与稿子对不上，
 * #431 重做第一轮因此被打回 —— 稿子是验收基准，不是参考意见。
 */
/** 状态轨道（稿子 `.track`）：采购单三段流程；已取消是支路终态，不在这条线上。 */
const PURCHASE_STEPS = ['进行中', '在途', '已完成'] as const;

/**
 * 可排序表头（D95）。点一次切方向，再点换字段。
 *
 * 排序真发给服务端、不是只排当前页：一页 20 行，用户点「货款」想看的是
 * **全部单里最大的**，只排这 20 行会让最大值藏在第 3 页看不见——看起来还挺正常，
 * 比没有排序更糟。所以只有后端白名单里那三列（单号 / 货款 / 开单时间）能点，
 * 其余列表头保持纯文本，不画一个点了没反应的箭头。
 */
function SortableHead(props: {
  readonly field: PurchaseOrderSort;
  readonly current: PurchaseOrderSort;
  readonly order: 'asc' | 'desc';
  readonly onSort: (field: PurchaseOrderSort) => void;
  readonly className?: string;
  readonly children: React.ReactNode;
}) {
  const active = props.current === props.field;
  const ariaSort = active ? (props.order === 'asc' ? 'ascending' : 'descending') : 'none';
  /**
   * 稿子的排序表头是「`th.so` + 伪元素画 ↕ / ↑ / ↓」（`design/v3.0/index.html` L237–238），
   * 不是表头里再嵌一个自绘按钮。这里照稿子的结构写：整格可点、可聚焦，方向由 class 表达。
   */
  const direction = active ? (props.order === 'asc' ? 'asc' : 'desc') : '';
  return (
    <th
      className={`so ${direction}${props.className ? ` ${props.className}` : ''}`.trim()}
      aria-sort={ariaSort}
      data-sort={active ? '' : undefined}
      tabIndex={0}
      onClick={() => props.onSort(props.field)}
      onKeyDown={(event) => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault();
          props.onSort(props.field);
        }
      }}
      title={`按${typeof props.children === 'string' ? props.children : '该列'}排序`}
    >
      {props.children}
    </th>
  );
}

type LineTransitTo = 'warehouse' | 'processor';

interface LineDraft {
  productId: string;
  qty: string;
  unitPrice: string;
  /** 行级到货去向（D94 ①）：编辑时随草稿保留，保存时原样回传；新增行不带默认去向。 */
  transitTo?: LineTransitTo;
  /** 直发加工厂 id（仅 transitTo === 'processor' 时使用）；按行保存，不串行。 */
  processorId?: string;
}

/** 详情行 → 编辑草稿：只取允许编辑的字段，逐行保留 transitTo / processorId（缺失不补默认值）。 */
export function lineDraftFromDetail(line: PurchaseOrderDetail['lines'][number]): LineDraft {
  return {
    productId: line.productId,
    qty: line.qty,
    unitPrice: line.unitPrice ?? '',
    ...(line.transitTo === undefined ? {} : { transitTo: line.transitTo }),
    ...(line.processorId === undefined ? {} : { processorId: line.processorId }),
  };
}

/** 编辑草稿 → 修改入参行：只回传契约允许字段；缺失的去向字段不凭空补默认值。 */
export function linePayloadFromDraft(line: LineDraft): {
  productId: string;
  qty: string;
  unitPrice: string;
  amount: string;
  transitTo?: LineTransitTo;
  processorId?: string;
} {
  const processorId = line.processorId?.trim();
  return {
    productId: line.productId.trim(),
    qty: line.qty.trim(),
    unitPrice: line.unitPrice.trim(),
    amount: multiplyDecimal(line.qty.trim(), line.unitPrice.trim()),
    ...(line.transitTo === undefined ? {} : { transitTo: line.transitTo }),
    ...(processorId ? { processorId } : {}),
  };
}

interface FeeDraft {
  feeName: string;
  qty: string;
  unitPrice: string;
  /** 留空则按 数量 × 单价 自动算；不得为负，最低 0（费用一律增加成本）。 */
  amount: string;
  remark: string;
}

const EMPTY_LINE: LineDraft = { productId: '', qty: '', unitPrice: '' };
const EMPTY_FEE: FeeDraft = { feeName: '', qty: '1', unitPrice: '', amount: '', remark: '' };

function errorText(error: unknown): string {
  return describeWriteError(error);
}

function shortId(id: string): string {
  return id.length > 8 ? `${id.slice(0, 8)}…` : id;
}

function formatDateTime(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return new Intl.DateTimeFormat('zh-CN', {
    dateStyle: 'short',
    timeStyle: 'short',
    timeZone: 'Asia/Shanghai',
  }).format(date);
}

/** 列表用的短时间：`11-18 15:21`。表格里塞完整年月日会把「操作」列挤出卡片。 */
function formatShortDateTime(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return new Intl.DateTimeFormat('zh-CN', {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
    timeZone: 'Asia/Shanghai',
  }).format(date);
}

/**
 * 列表「日期」列：稿子这一列只写到天（`2026-11-22`），列表不再是「开单时间 + 操作」两列。
 * 具体到分钟的创建时间仍在详情面板里，列表不重复占宽度。
 */
function formatDateOnly(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return new Intl.DateTimeFormat('zh-CN', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    timeZone: 'Asia/Shanghai',
  })
    .format(date)
    .replace(/\//g, '-');
}

/** 商品名映射：没有 `product.read` 时回退短 id，不假装有名字。 */
function productName(products: readonly Product[], productId: string): string {
  const hit = products.find((item) => item.id === productId);
  return hit ? hit.name : `商品 ${shortId(productId)}`;
}

function lineSummary(order: PurchaseOrder, products: readonly Product[]): string {
  const first = order.lines[0];
  if (!first) return '—';
  const name = productName(products, first.productId);
  return order.lines.length > 1 ? `${name} 等 ${order.lines.length} 项` : name;
}

function qtySummary(order: PurchaseOrder): string {
  if (order.lines.length === 0) return '—';
  return formatQty(sumDecimal(order.lines.map((line) => line.qty)));
}

function StatusBadge({ status }: { status: PurchaseOrderStatus }) {
  return <DocPill label={status} tone={STATUS_TONE[status] ?? 'cancel'} />;
}

function autoFeeAmountOf(fee: FeeDraft): string {
  if (isPositiveDecimal(fee.qty) && isPositiveDecimal(fee.unitPrice)) {
    return multiplyDecimal(fee.qty, fee.unitPrice);
  }
  return '0';
}

/**
 * 费用金额预览值（求和 / placeholder 用）：
 * 手填输入保持原样存在 `fee.amount` 里；只有合法非负小数才参与合计，中间态（`1.`、`abc`、负数）
 * 先按 0 参与预览，由 validateDraft 拦截提交，绝不让 sumDecimal 抛错炸掉整页。
 */
export function feeAmountOf(fee: FeeDraft): string {
  const manual = fee.amount.trim();
  if (manual.length > 0) return isPositiveDecimal(manual) ? manual : '0';
  return autoFeeAmountOf(fee);
}

function lineAmountOf(line: LineDraft): string | null {
  if (!isPositiveDecimal(line.qty) || !isPositiveDecimal(line.unitPrice)) return null;
  return multiplyDecimal(line.qty, line.unitPrice);
}

/** 提交前的本地校验：只挡「明显错」，字段级口径仍以服务端 422 为准。 */
export function validateDraft(
  supplierId: string,
  lines: readonly LineDraft[],
  fees: readonly FeeDraft[],
  /**
   * 开单现场建档（D100）：传了它就**不再要求** `supplierId`，改为要求供应商名称。
   * 与 E 销售单同一口径 —— 这两条是互斥的同一件事，分成两个函数必然被同时调用。
   */
  newSupplier?: { readonly name: string } | null,
  /** 当前公司真实候选 + 编辑原行的历史商品；传入后越界/伪造的 productId 一律拦截。 */
  allowedProductIds?: ReadonlySet<string>,
): string[] {
  const errors: string[] = [];
  if (newSupplier) {
    const name = newSupplier.name.trim();
    if (name === '') errors.push('新建供应商：请填写供应商名称');
    else if (name.length > 64) errors.push('新建供应商：名称最多 64 字');
  } else if (!supplierId) {
    errors.push('请选择供应商');
  }
  if (lines.length === 0) errors.push(EMPTY_LINES_HINT);

  lines.forEach((line, index) => {
    const row = `第 ${index + 1} 行商品`;
    const productError = productSelectionError(line.productId, allowedProductIds);
    if (productError !== null) errors.push(`${row}：${productError}`);
    if (!isPositiveDecimal(line.qty)) errors.push(`${row}：数量必须是非负数字（最多 6 位小数）`);
    else if (Number(line.qty) === 0) errors.push(`${row}：数量必须大于 0`);
    if (!isPositiveDecimal(line.unitPrice)) errors.push(`${row}：单价必须是非负数字`);
    if (line.transitTo === 'processor' && !line.processorId?.trim()) {
      errors.push(`${row}：直发加工厂必须选择加工厂`);
    }
  });

  fees.forEach((fee, index) => {
    const row = `第 ${index + 1} 行费用`;
    if (fee.feeName.trim().length === 0) errors.push(`${row}：请填写费用名称`);
    if (!isPositiveDecimal(fee.qty)) errors.push(`${row}：数量必须是非负数字`);
    if (!isPositiveDecimal(fee.unitPrice)) errors.push(`${row}：单价必须是非负数字`);
    const amount = fee.amount.trim();
    if (amount.length > 0 && !/^\d{1,12}(\.\d{1,6})?$/.test(amount)) {
      errors.push(`${row}：金额必须是非负数字（最多 6 位小数）`);
    }
    if (fee.remark.trim().length > 255) errors.push(`${row}：备注最多 255 字`);
  });

  return errors;
}

/**
 * 开单现场建档的内联小表单（D100「静默建档」）。
 *
 * 对外导出是为了能在本仓不带 jsdom 的测试里静态渲染（`OrderForm` props 二十多个，
 * 为一条断言造二十个 mock 不值）。只收名称 + 联系人 + 电话：供货物料这类字段属于
 * 主数据页的事，开单现场不该顺手猜。
 */
export function NewSupplierInlineForm({
  fields,
  onChange,
  companyId,
  onPickExisting,
}: {
  readonly fields: NewSupplierFields;
  readonly onChange: (patch: Partial<NewSupplierFields>) => void;
  /** 当前单据公司：建档防重查询的必传参数（D99，漏传 422）。 */
  readonly companyId: string;
  /** 点了「已有相同供应商」的候选：调用方改回从下拉里选这条档案。 */
  readonly onPickExisting: (candidate: SuggestCandidate) => void;
}) {
  return (
    <div
      className="form-sec"
      onKeyDown={(event) => {
        if (event.key === 'Enter' && event.target instanceof HTMLInputElement) {
          // 新建供应商输入回车（含中文输入法组合确认）只留在草档内，不隐式提交外层采购单。
          event.preventDefault();
          event.stopPropagation();
        }
      }}
    >
      <div className="form-sec-b fm c3">
        <label>
          <span>供应商名称（必填）</span>
          <input
            aria-label="新建供应商名称"
            value={fields.name}
            onChange={(event) => onChange({ name: event.target.value })}
          />
        </label>
        <label>
          <span>联系人（选填）</span>
          <input
            aria-label="新建供应商联系人"
            value={fields.contactName}
            onChange={(event) => onChange({ contactName: event.target.value })}
          />
        </label>
        <label>
          <span>电话（选填）</span>
          <input
            aria-label="新建供应商电话"
            value={fields.contactPhone}
            onChange={(event) => onChange({ contactPhone: event.target.value })}
          />
        </label>
        {/*
          开单联想（#431 必做点 7）：边打名字边问「是不是已经有这条档案」。

          `SuggestHint` 与请求层（`masterdata-suggest-api`）早就写好了，此前这里只有
          `import` 而没挂上 —— 于是「新建供应商」这条路上，打完名字也没有任何提示，
          用户很可能为一个已有档案再建一份（D99 防重就是为这个）。命中候选点一下即转回
          「从已有供应商里选」，`onPickExisting` 负责清草档、填 supplierId、关新建。

          `w` 是 `.fm > .w` 的通栏类：提示条要占满三列，挤在 1/3 格里读不全。
          没有候选时 `SuggestHint` 自己返回 `null`，这个包裹层高度为 0，不影响排版。
        */}
        <div className="w">
          <SuggestHint
            kind="supplier"
            name={fields.name}
            companyId={companyId}
            onPick={onPickExisting}
          />
        </div>
      </div>
    </div>
  );
}

export interface ProductCatalogView {
  readonly companyId: string;
  readonly keyword: string;
  readonly onKeywordChange: (value: string) => void;
  readonly optionsFor: (selectedId: string | null) => readonly Product[];
  readonly state: ProductListState;
  readonly itemCount: number;
  readonly onRetry: () => void;
  readonly pageIndex: number;
  readonly hasPrev: boolean;
  readonly hasNext: boolean;
  readonly onPrev: () => void;
  readonly onNext: () => void;
  readonly canRead: boolean;
  readonly canCreate: boolean;
}

interface OrderFormProps {
  readonly editing: PurchaseOrderDetail | null;
  readonly companyIds: readonly string[];
  readonly suppliers: readonly Supplier[];
  readonly productCatalog: ProductCatalogView;
  /** 稳定行 key：新建商品异步返回时按它回填发起行，避免删行/并发时错行。 */
  readonly lineKeys?: readonly string[];
  readonly onCreateProduct: (rowKey: string, fields: NewProductFields) => Promise<Product>;
  readonly productBusy?: boolean;
  readonly handlerName: string;
  readonly lines: readonly LineDraft[];
  readonly fees: readonly FeeDraft[];
  readonly companyId: string;
  readonly supplierId: string;
  /** 开单现场建档（D100）：打开后供应商走草档，下拉被替换。 */
  readonly newSupplierOpen: boolean;
  readonly newSupplier: NewSupplierFields;
  readonly onNewSupplierToggle: (open: boolean) => void;
  readonly onNewSupplierChange: (patch: Partial<NewSupplierFields>) => void;
  /** 草档里打了名字、命中已有供应商：改回从下拉里选这条档案（D99）。 */
  readonly onNewSupplierPick: (candidate: SuggestCandidate) => void;
  readonly busy: boolean;
  readonly errors: readonly string[];
  readonly serverIssues: readonly { path: string; message: string }[];
  readonly onCompanyChange: (value: string) => void;
  readonly onSupplierChange: (value: string) => void;
  readonly onLineChange: (index: number, patch: Partial<LineDraft>) => void;
  readonly onAddLine: () => void;
  readonly onRemoveLine: (index: number) => void;
  readonly onFeeChange: (index: number, patch: Partial<FeeDraft>) => void;
  readonly onAddFee: () => void;
  readonly onRemoveFee: (index: number) => void;
  readonly onSubmit: (event: FormEvent) => void;
  readonly onCancel: () => void;
  /** 保存接口失败时显示在弹窗内的错误；弹窗外会被遮罩盖住。 */
  readonly submitError?: string | null;
  /** 弹窗内的提示（如冲突合并后的确认），避免被遮罩盖住。 */
  readonly formNotice?: string | null;
  /** 版本冲突时必须显式选择读取/合并；未解决前禁用保存，防盲写。 */
  readonly conflictNotice?: ReactNode;
  readonly submitDisabled?: boolean;
}

export function OrderForm({
  editing,
  companyIds,
  suppliers,
  productCatalog,
  lineKeys,
  onCreateProduct,
  productBusy = false,
  handlerName,
  lines,
  fees,
  companyId,
  supplierId,
  newSupplierOpen,
  newSupplier,
  onNewSupplierToggle,
  onNewSupplierChange,
  onNewSupplierPick,
  busy,
  errors,
  serverIssues,
  onCompanyChange,
  onSupplierChange,
  onLineChange,
  onAddLine,
  onRemoveLine,
  onFeeChange,
  onAddFee,
  onRemoveFee,
  onSubmit,
  onCancel,
  submitError = null,
  formNotice = null,
  conflictNotice = null,
  submitDisabled = false,
}: OrderFormProps) {
  const dialogRef = useRef<HTMLElement | null>(null);
  const triggerRef = useRef<HTMLElement | null>(null);
  const companyLabel = useCompanyName();
  const goodsPreview = sumDecimal(
    lines.map((line) => lineAmountOf(line) ?? '0'),
  );
  const feePreview = sumDecimal(fees.map((fee) => feeAmountOf(fee)));
  const totalPreview = sumDecimal([goodsPreview, feePreview]);
  const title = editing ? `编辑采购单 ${editing.orderNo}` : '新建采购单';
  /** 行内新增面板按打开顺序记栈：Esc/遮罩只关最近一层，不误关其它行。 */
  const [openInlineProductRows, setOpenInlineProductRows] = useState<string[]>(() => []);
  const [inlineBlockError, setInlineBlockError] = useState<string | null>(null);
  const rowKeyAt = (index: number) => lineKeys?.[index] ?? `row-${index}`;
  const liveOpenInlineRowKeys = openInlineProductRows.filter((key) =>
    lines.some((_, index) => rowKeyAt(index) === key),
  );
  const hasOpenInlineProduct = liveOpenInlineRowKeys.length > 0;
  const setInlineRowOpen = (rowKey: string, open: boolean) => {
    setOpenInlineProductRows((current) => {
      const live = current.filter((key) =>
        lines.some((_, index) => rowKeyAt(index) === key),
      );
      if (open) return live.includes(rowKey) ? live : [...live, rowKey];
      return live.filter((key) => key !== rowKey);
    });
  };
  const closeLatestInlineRow = () => {
    if (busy || productBusy) return;
    setOpenInlineProductRows((current) => {
      const live = current.filter((key) =>
        lines.some((_, index) => rowKeyAt(index) === key),
      );
      return live.slice(0, -1);
    });
  };
  useEffect(() => {
    // 行被删除/换键后清理失效面板记录，但保留其它行已打开的面板。
    setOpenInlineProductRows((current) => {
      const live = current.filter((key) =>
        lines.some((_, index) => rowKeyAt(index) === key),
      );
      return live.length === current.length ? current : live;
    });
  }, [lines, lineKeys]);
  useEffect(() => {
    // 换公司时收起行内新增面板（组件也会按公司重挂载清掉旧草稿），避免跨公司混填。
    setOpenInlineProductRows([]);
    setInlineBlockError(null);
  }, [productCatalog.companyId]);
  useEffect(() => {
    if (!hasOpenInlineProduct) setInlineBlockError(null);
  }, [hasOpenInlineProduct]);

  useEffect(() => {
    const previous = document.activeElement;
    triggerRef.current = previous instanceof HTMLElement ? previous : null;
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      document.body.style.overflow = prevOverflow;
      const trigger = triggerRef.current;
      if (trigger?.isConnected && !trigger.hasAttribute('disabled')) {
        trigger.focus();
      }
    };
  }, []);

  useEffect(() => {
    const dialogEl = dialogRef.current;
    if (!dialogEl) return;
    const focusable = () =>
      Array.from(
        dialogEl.querySelectorAll<HTMLElement>(
          'a[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
        ),
      ).filter((el) => el.getAttribute('aria-hidden') !== 'true' && el.getClientRects().length > 0);
    const first = focusable()[0] ?? dialogEl;
    first.focus();
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Tab') return;
      const items = focusable();
      if (items.length === 0) {
        event.preventDefault();
        dialogEl.focus();
        return;
      }
      const active = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      const index = active ? items.indexOf(active) : -1;
      if (event.shiftKey) {
        if (index <= 0) {
          event.preventDefault();
          items[items.length - 1]!.focus();
        }
      } else if (index === -1 || index === items.length - 1) {
        event.preventDefault();
        items[0]!.focus();
      }
    };
    document.addEventListener('keydown', onKeyDown, true);
    return () => document.removeEventListener('keydown', onKeyDown, true);
  }, []);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      // 新增商品建档进行中（含防误关）：弹窗不能关，避免请求回来没有发起行可回填。
      if (busy || productBusy) return;
      if (hasOpenInlineProduct) {
        event.preventDefault();
        closeLatestInlineRow();
        return;
      }
      onCancel();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [busy, productBusy, hasOpenInlineProduct, onCancel, lines, lineKeys]);

  const modal = (
    <div
      className="mask-scroll mask-blur"
      onClick={(event) => {
        if (event.target !== event.currentTarget || busy || productBusy) return;
        if (hasOpenInlineProduct) {
          closeLatestInlineRow();
          return;
        }
        onCancel();
      }}
    >
      <section
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-label={title}
        className="sheet sheet-wide"
        tabIndex={-1}
      >
        <form
          onSubmit={(event) => {
            if (hasOpenInlineProduct) {
              event.preventDefault();
              event.stopPropagation();
              setInlineBlockError(
                '有尚未完成的新增商品：请先保存并选用或取消新增，再提交采购单。',
              );
              return;
            }
            setInlineBlockError(null);
            onSubmit(event);
          }}
          noValidate
        >
          <div className="sheet-h">
            <h2>{title}</h2>
            <button
              type="button"
              onClick={onCancel}
              disabled={busy || productBusy}
              className="sheet-close"
            >
              关闭
            </button>
          </div>

          <div className="sheet-b form-stack">

      <div className="fm c3">
        <label>
          <span>所属公司</span>
          <select
            value={companyId}
            onChange={(event) => onCompanyChange(event.target.value)}
            disabled={editing !== null || productBusy}
          >
            {companyIds.length === 0 && <option value="">当前账号没有可用公司</option>}
            {companyIds.map((id) => (
              <option key={id} value={id} title={id}>
                {companyLabel(id)}
              </option>
            ))}
          </select>
        </label>
        <label>
          <span>供应商</span>
          {newSupplierOpen ? (
            <p className="fm-readonly">
              开单时新建：
              <b className="cell-clip">
                {newSupplier.name.trim() === '' ? '在下方填名称' : newSupplier.name.trim()}
              </b>
            </p>
          ) : (
            <select
              required
              value={supplierId}
              onChange={(event) => onSupplierChange(event.target.value)}
            >
              <option value="">请选择供应商</option>
              {suppliers.map((supplier) => (
                <option key={supplier.id} value={supplier.id}>
                  {supplier.name}
                </option>
              ))}
            </select>
          )}
        </label>
        {/* 经手人 = 当前登录人，改不了；用只读块而不是输入框，免得像「填了没生效」 */}
        <label>
          <span>经手人</span>
          <p className="fm-readonly">{handlerName}</p>
        </label>
      </div>

      {/**
       * 开单现场建档（D100）：只能开单时用。改单顺带建新供应商会让「这张单原来向谁买」
       * 无从追溯，所以编辑态不提供。
       */}
      {editing === null && (
        <div className="form-stack">
          {/* `.form-add` 把按钮收回内容宽：表单是纵向 flex，不给就会拉成整条 */}
          <button
            type="button"
            onClick={() => onNewSupplierToggle(!newSupplierOpen)}
            className="btn form-add"
          >
            {newSupplierOpen ? '取消新建，改从已有供应商里选' : '+ 新建供应商'}
          </button>
          {newSupplierOpen && (
            <NewSupplierInlineForm
              fields={newSupplier}
              onChange={onNewSupplierChange}
              companyId={companyId}
              onPickExisting={onNewSupplierPick}
            />
          )}
        </div>
      )}

      {productCatalog.state === 'no-read' && (
        <div className="alert alert-warn alert-sm" role="status">
          <p>
            当前身份没有 product.read 权限，不能读取商品列表。
            {productCatalog.canCreate
              ? '仍可点商品行的「新增商品」创建并选用新商品。'
              : '也没有 product.create 权限，不能新增商品；请联系管理员配置权限。'}
          </p>
        </div>
      )}

      {productCatalog.state === 'error' && (
        <div className="alert alert-bad alert-sm" role="alert">
          <p>商品列表加载失败，请重试。</p>
          <Button onClick={productCatalog.onRetry}>重试</Button>
        </div>
      )}

      {suppliers.length === 0 && (
        <div className="alert alert-warn alert-sm">
          <p>还没有可选供应商：先去「主数据 → 供应商」新增，或当前身份没有 supplier.read。</p>
        </div>
      )}

      {/*
        商品明细从表格改成「一行商品一张卡」（v3.0 `.line-card` + `.fm lines`）：
        表格版要 640px 才不挤，窄屏得横向滚；改成卡之后 860px 以下自动落成单列。
      */}
      <div className="form-stack">
        <div className="form-head">
          <h3 className="form-title">商品明细（至少 1 行）</h3>
        </div>

        {lines.map((line, index) => {
          const amount = lineAmountOf(line);
          const rowNumber = index + 1;
          const rowKey = rowKeyAt(index);
          const options = productCatalog.optionsFor(line.productId);
          const selectedMissing =
            line.productId !== '' && !options.some((product) => product.id === line.productId);
          const invalidProduct = errors.some(
            (message) =>
              message.startsWith(`第 ${rowNumber} 行商品：`) &&
              (message.includes('请选择商品') || message.includes('商品选择无效')),
          );
          return (
            <div
              key={rowKey}
              className={invalidProduct ? 'line-card line-card-error' : 'line-card'}
              data-product-invalid={invalidProduct ? 'true' : undefined}
            >
              <div className="fm lines">
                <label>
                  <span>第 {rowNumber} 行商品</span>
                  <select
                    required
                    aria-label={`第 ${rowNumber} 行商品`}
                    aria-invalid={invalidProduct || undefined}
                    value={line.productId}
                    onChange={(event) => onLineChange(index, { productId: event.target.value })}
                    disabled={busy || productBusy}
                  >
                    <option value="">请选择商品</option>
                    {selectedMissing && (
                      <option value={line.productId}>{`当前商品 ${shortId(line.productId)}`}</option>
                    )}
                    {options.map((product) => (
                      <option key={product.id} value={product.id}>
                        {productOptionLabel(product)}
                      </option>
                    ))}
                  </select>
                </label>
                <label>
                  <span>数量</span>
                  <input
                    required
                    inputMode="decimal"
                    value={line.qty}
                    onChange={(event) => onLineChange(index, { qty: event.target.value })}
                    placeholder="如 500"
                  />
                </label>
                <label>
                  <span>单价</span>
                  <input
                    required
                    inputMode="decimal"
                    value={line.unitPrice}
                    onChange={(event) => onLineChange(index, { unitPrice: event.target.value })}
                    placeholder="如 8.6"
                  />
                </label>
                <div className="line-amount">金额 {amount ? formatMoney(amount) : '—'}</div>
                <button
                  type="button"
                  onClick={() => onRemoveLine(index)}
                  disabled={lines.length === 1 || busy || productBusy}
                  className="btn btn-row"
                >
                  删除
                </button>
              </div>
              <NewProductInlineArea
                key={`${rowKey}:${productCatalog.companyId}`}
                rowNumber={rowNumber}
                canCreateProduct={productCatalog.canCreate}
                open={liveOpenInlineRowKeys.includes(rowKey)}
                disabled={busy || productBusy}
                onOpenChange={(open) => setInlineRowOpen(rowKey, open)}
                onCreateProduct={(fields) => onCreateProduct(rowKey, fields)}
              />
            </div>
          );
        })}

        <button
          type="button"
          onClick={onAddLine}
          disabled={busy || productBusy}
          className="btn form-add"
        >
          + 加一行商品
        </button>
      </div>

      <div className="form-stack">
        <div className="form-head">
          <h3 className="form-title">费用明细（运费 / 杂费，可选）</h3>
          <button type="button" onClick={onAddFee} className="btn btn-row">
            + 加一行
          </button>
        </div>
        {fees.length === 0 ? (
          <p className="form-empty">暂无费用行。</p>
        ) : (
          <div className="ln">
            <table>
              <thead>
                <tr>
                  <th>费用名称</th>
                  <th className="num">数量</th>
                  <th className="num">单价</th>
                  <th className="num">金额（非负，留空自动算）</th>
                  <th>备注</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {fees.map((fee, index) => (
                  <tr key={index}>
                    <td>
                      <input
                        required
                        value={fee.feeName}
                        onChange={(event) => onFeeChange(index, { feeName: event.target.value })}
                        placeholder="如 运费"
                        className="ipt"
                      />
                    </td>
                    <td>
                      <input
                        inputMode="decimal"
                        value={fee.qty}
                        onChange={(event) => onFeeChange(index, { qty: event.target.value })}
                        className="ipt"
                      />
                    </td>
                    <td>
                      <input
                        inputMode="decimal"
                        value={fee.unitPrice}
                        onChange={(event) => onFeeChange(index, { unitPrice: event.target.value })}
                        className="ipt"
                      />
                    </td>
                    <td>
                      <input
                        inputMode="decimal"
                        value={fee.amount}
                        onChange={(event) => onFeeChange(index, { amount: event.target.value })}
                        placeholder={autoFeeAmountOf(fee)}
                        className="ipt"
                      />
                    </td>
                    <td>
                      <input
                        value={fee.remark}
                        onChange={(event) => onFeeChange(index, { remark: event.target.value })}
                        placeholder="可选"
                        className="ipt"
                      />
                    </td>
                    <td className="row-acts">
                      <button
                        type="button"
                        onClick={() => onRemoveFee(index)}
                        className="btn btn-row"
                      >
                        删除
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      <div className="sum-bar">
        <span>
          货款 <b>{formatMoney(goodsPreview)}</b>
        </span>
        <span>
          费用 <b>{formatMoney(feePreview)}</b>
        </span>
        <span>
          合计 <b>{formatMoney(totalPreview)}</b>
        </span>
      </div>

      {inlineBlockError && (
        <p className="alert alert-bad alert-sm" role="alert">
          {inlineBlockError}
        </p>
      )}
      {errors.length > 0 && (
        <ul className="alert alert-bad alert-sm">
          {errors.map((message) => (
            <li key={message}>· {message}</li>
          ))}
        </ul>
      )}
      {serverIssues.length > 0 && (
        <ul className="alert alert-bad alert-sm">
          {serverIssues.map((issue) => (
            <li key={`${issue.path}-${issue.message}`}>
              · {issue.path ? `${issue.path}：` : ''}
              {issue.message}
            </li>
          ))}
        </ul>
      )}
      {submitError && (
        <p className="alert alert-bad alert-sm" role="alert">
          {submitError}
        </p>
      )}
      {formNotice && (
        <p className="alert alert-warn alert-sm" role="status">
          {formNotice}
        </p>
      )}
      {conflictNotice}

          </div>

          <div className="sheet-f">
            <button
              type="button"
              onClick={onCancel}
              disabled={busy || productBusy}
              className="btn"
            >
              取消
            </button>
            <button
              type="submit"
              disabled={busy || productBusy || !companyId || submitDisabled}
              className="btn pri"
            >
              {busy ? '提交中…' : editing ? '保存修改' : '开单'}
            </button>
          </div>
        </form>
      </section>
    </div>
  );

  return typeof document === 'undefined' ? modal : createPortal(modal, document.body);
}

export function DetailPanel({
  order,
  products,
  handlerLabel,
  canCancel,
  canceling,
  canComplete,
  completing,
  canUpdate,
  canViewPrice,
  canShip,
  canApprove,
  isOwnOrder = false,
  shipping,
  receiving,
  revoking,
  revokeBusy,
  revokeReason,
  revokeError,
  onClose,
  onEdit,
  onCancel,
  onComplete,
  onShip,
  onReceive,
  onStartRevoke,
  onRevokeReasonChange,
  onCancelRevoke,
  onSubmitRevoke,
}: {
  order: PurchaseOrderDetail;
  products: readonly Product[];
  /** 经手人显示名：列表不再占一列（宽度不够），改成在详情里给。 */
  handlerLabel: string;
  canCancel: boolean;
  canceling: boolean;
  canComplete: boolean;
  completing: boolean;
  canUpdate: boolean;
  canViewPrice: boolean;
  /** 发货 / 撤销发货：`purchase.ship`。 */
  canShip: boolean;
  /** 到货确认：`purchase.approve`。 */
  canApprove: boolean;
  /** D106：当前登录人是本单经手人时，各动作按后端 `requireScopeOrHandler` 各自放行。 */
  isOwnOrder?: boolean;
  shipping: boolean;
  receiving: boolean;
  /** 这一单正在填撤销原因（点「撤销发货」只展开输入区，不发请求）。 */
  revoking: boolean;
  revokeBusy: boolean;
  revokeReason: string;
  revokeError: string | null;
  onClose: () => void;
  onEdit: () => void;
  onCancel: () => void;
  onComplete: () => void;
  onShip: () => void;
  onReceive: () => void;
  onStartRevoke: () => void;
  onRevokeReasonChange: (value: string) => void;
  onCancelRevoke: () => void;
  onSubmitRevoke: () => void;
}) {
  const disabledReason = cancelDisabledReason(order.cancelable.reason);
  // D106：每个动作各自是「该动作 scope 或本单经手人」，不互相借用。
  const mayUpdate = canUpdate || isOwnOrder;
  const mayCancel = canCancel || isOwnOrder;
  const mayComplete = canComplete || isOwnOrder;
  const mayShip = canShip || isOwnOrder;
  const mayApprove = canApprove || isOwnOrder;
  /**
   * 详情面板的「编辑」要和列表行用同一把尺子（#261 同型缺陷）：
   * 只判状态会让人点得动，点开改完保存才 403。
   */
  const editBlocked = orderEditBlockedText({
    domain: 'purchase',
    canUpdate: mayUpdate,
    canViewPrice,
    status: order.status,
  });
  // 三个在途动作的可点判定全在 `ship-flow.ts`（纯函数、有测试），这里只取结果渲染。
  const shipBlocked = shipBlockedText({ canShip: mayShip, status: order.status });
  const revokeBlocked = revokeShipBlockedText({ canShip: mayShip, status: order.status });
  const receiveBlocked = receiveBlockedText({ canApprove: mayApprove, status: order.status });
  /**
   * 「完成」的权限点：D94 之后是 `purchase.approve`（此前是 `update`）。
   * 顺序照旧——先权限后状态，否则没 `approve` 的人会以为换个状态就能完成。
   */
  const completeBlocked = !mayComplete
    ? '当前身份没有 purchase.approve 权限（完成采购单会建批次入库，属于审批动作）'
    : order.status === '在途'
      ? '这张单在途，请点「到货确认」入库；要退回可点「撤销发货」。'
      : order.status === '进行中'
        ? null
        : `只有「进行中」的采购单能直接完成，当前是「${order.status}」`;
  return (
    <section className="card detail">
      <DetailHead
        docLabel="采购单"
        orderNo={order.orderNo}
        pill={<StatusBadge status={order.status} />}
        meta={
          <>
            <span>{order.supplierName}</span>
            <DetailMetaDot />
            <span>开单 {formatDateTime(order.createdAt)}</span>
            <DetailMetaDot />
            <span>最近更新 {formatDateTime(order.updatedAt)}</span>
            <DetailMetaDot />
            <span>版本 {order.version}</span>
          </>
        }
        onClose={onClose}
        closeLabel="收起"
      />
      <DetailTrack steps={PURCHASE_STEPS} current={order.status} />

      <div className="ln">
        <table>
          <thead>
            <tr>
              <th>商品</th>
              <th className="num">数量</th>
              <th className="num">单价</th>
              <th className="num">金额</th>
            </tr>
          </thead>
          <tbody>
            {order.lines.map((line, index) => (
              <tr key={`${line.productId}-${index}`}>
                <td>{productName(products, line.productId)}</td>
                <td className="num">{formatQty(line.qty)}</td>
                <td className="num">{formatMoney(line.unitPrice)}</td>
                <td className="num">{formatMoney(line.amount)}</td>
              </tr>
            ))}
          </tbody>
          <LinesFooter
            colSpan={3}
            note={`共 ${order.lines.length} 行`}
            sum={formatMoney(order.goodsAmount)}
          />
        </table>
      </div>

      {order.fees.length > 0 && (
        <div className="ln">
          <table>
            <thead>
              <tr>
                <th>费用</th>
                <th className="num">数量</th>
                <th className="num">单价</th>
                <th>备注</th>
                <th className="num">金额</th>
              </tr>
            </thead>
            <tbody>
              {order.fees.map((fee, index) => (
                <tr key={`${fee.feeName}-${index}`}>
                  <td>{fee.feeName}</td>
                  <td className="num">{formatQty(fee.qty)}</td>
                  <td className="num">{formatMoney(fee.unitPrice)}</td>
                  <td className="cell-muted">{fee.remark ?? '—'}</td>
                  <td className="num">{formatMoney(fee.amount)}</td>
                </tr>
              ))}
            </tbody>
            <LinesFooter
              colSpan={4}
              note={`共 ${order.fees.length} 行费用`}
              sum={formatMoney(order.feeAmount)}
            />
          </table>
        </div>
      )}

      <DocMeta
        columns={3}
        items={[
          { label: '供应商', value: order.supplierName },
          { label: '经手', value: handlerLabel },
          { label: '货款', mono: true, tone: 'money', value: formatMoney(order.goodsAmount) },
          { label: '费用', mono: true, value: formatMoney(order.feeAmount) },
          { label: '合计', mono: true, tone: 'money', value: formatMoney(order.totalAmount) },
          { label: '开单时间', mono: true, value: formatDateTime(order.createdAt) },
          { label: '最近更新', mono: true, value: formatDateTime(order.updatedAt) },
        ]}
      />

      <div className="detail-acts">
        <button
          type="button"
          onClick={onEdit}
          disabled={editBlocked !== null}
          title={editBlocked ?? undefined}
          className="btn"
        >
          编辑
        </button>
        {/* 发货只在「进行中」出现；有权限才亮（D94 ①） */}
        {order.status === '进行中' && (
          <button
            type="button"
            onClick={onShip}
            disabled={shipBlocked !== null || shipping}
            title={shipBlocked ?? undefined}
            className="btn"
          >
            {shipping ? '发货中…' : '发货'}
          </button>
        )}
        {/* 到货确认与撤销发货只在「在途」出现（D94 ④/⑤） */}
        {order.status === '在途' && (
          <>
            <button
              type="button"
              onClick={onReceive}
              disabled={receiveBlocked !== null || receiving}
              title={receiveBlocked ?? undefined}
              className="btn btn-p"
            >
              {receiving ? '确认中…' : '到货确认'}
            </button>
            <button
              type="button"
              onClick={onStartRevoke}
              disabled={revokeBlocked !== null || revokeBusy || revoking}
              title={revokeBlocked ?? undefined}
              className="btn"
            >
              撤销发货
            </button>
          </>
        )}
        <button
          type="button"
          onClick={onComplete}
          disabled={completeBlocked !== null || completing}
          title={completeBlocked ?? undefined}
          className="btn btn-p"
        >
          {completing ? '完成中…' : '完成采购单'}
        </button>
        <button
          type="button"
          onClick={onCancel}
          disabled={!order.cancelable.allowed || !mayCancel || canceling}
          className="btn danger act-end"
        >
          {canceling ? '取消中…' : '取消采购单'}
        </button>
        {disabledReason && <span className="detail-why">{disabledReason}</span>}
        {editBlocked && <span className="detail-why">{editBlocked}</span>}
        {!mayCancel && order.cancelable.allowed && (
          <span className="detail-why">当前身份无取消权限</span>
        )}
        {/*
          三个在途动作的禁用原因都要说出口，不能只挂在 title 上——
          鼠标不在按钮上时，用户只会看到「点不动」。
        */}
        {shipBlocked && order.status === '进行中' && (
          <span className="detail-why">{shipBlocked}</span>
        )}
        {order.status === '在途' && receiveBlocked && (
          <span className="detail-why">{receiveBlocked}</span>
        )}
        {order.status === '在途' && revokeBlocked && (
          <span className="detail-why">{revokeBlocked}</span>
        )}
        {completeBlocked && <span className="detail-why">{completeBlocked}</span>}
      </div>

      {revoking && (
        <div className="alert alert-bad">
          <h4>撤销发货</h4>
          <p>
            撤销会把单据退回「进行中」，并清掉这一单的在途批次。
          </p>
          <div className="detail-acts">
            <label className="reason-field">
              <span>撤销原因（必填，会记审计）</span>
              <input
                value={revokeReason}
                onChange={(event) => onRevokeReasonChange(event.target.value)}
                maxLength={200}
                placeholder="例如：供应商发错货，重新安排发货"
                className="ipt"
              />
            </label>
            <button
              type="button"
              disabled={revokeBusy}
              onClick={onSubmitRevoke}
              className="btn btn-primary"
            >
              {revokeBusy ? '撤销中…' : '确认撤销'}
            </button>
            <button
              type="button"
              disabled={revokeBusy}
              onClick={onCancelRevoke}
              className="btn btn-ghost"
            >
              取消
            </button>
          </div>
          {revokeError && <p className="detail-why">{revokeError}</p>}
        </div>
      )}
    </section>
  );
}

export function PurchaseOrdersPage() {
  // 顶栏公司切换器是全局筛选：选中哪家，列表就只看哪家（空串 = 全部公司）。
  const activeCompanyId = useOptionalActiveCompany()?.companyId ?? '';
  const employeeLabel = useEmployeeLabel();
  const queryClient = useQueryClient();
  const me = useQuery({ queryKey: authKeys.me, queryFn: authApi.me });
  const meData = me.data;
  const can = (action: ScopeAction) => allows(meData?.scope, 'purchase', action);
  const canViewPrice = can('view_price');
  const canReadProducts = allows(meData?.scope, 'product', 'read');
  const canCreateProduct = allows(meData?.scope, 'product', 'create');
  const companyIds = meData?.companyIds ?? [];

  /*
   * 列表过滤只留「状态 / 关键字 / 看谁的」三样 —— 与稿子的工具栏一一对应。
   * 公司由顶栏的公司切换器决定（外壳已有），供应商名走关键字（后端 keyword 就搜单号与供应商名），
   * 所以页面里不再各摆一个下拉：两个下拉会把工具栏挤到换行（1440 下实测），也和稿子对不上。
   */
  const [status, setStatus] = useState<'' | PurchaseOrderStatus>('');
  /**
   * 看谁的（D106）。空串 = 不传参数，由服务端按权限定。
   *
   * 只在有 `purchase.read_all` 时给这个开关 —— 没权限的人拿到一个切不动的下拉框
   * 比没有更糟：他会以为「全部」里应该有别人的单，只是自己点不动。
   */
  const [scopeFilter, setScopeFilter] = useState<'' | 'mine' | 'all'>('');
  const [keyword, setKeyword] = useState('');
  /**
   * 经手人（稿子工具栏那个 `select.sel`，`title="handlerId：经手人"`）。
   *
   * 后端列表没有 `handlerId` 参数（`PurchaseOrderListQuerySchema` 只有 companyId /
   * supplierId / status / keyword / scope），所以这里筛的是**已加载的这一页**，
   * 下拉框 `title` 里写明「本页内筛选」，不假装是服务端全量。
   */
  const [handlerFilter, setHandlerFilter] = useState('');
  /**
   * 页码模式（D95）。原来是 `cursors: (string|null)[]` + `pageIndex` 的游标栈：
   * 游标下「上一页」得靠回退栈、页码只能显示「第 N 批」且不知道总页数。
   * 采购单是后端三个试点之一，列表已回 `total`，页码条能画 `1 / 12 页 · 共 N 张`。
   */
  const [page, setPage] = useState(1);
  /**
   * 每页条数由用户在页脚选（v3.0 `.pager` 的 `10 / 20 / 50 条/页`）。
   * 改条数必须回第 1 页：原来停在第 5 页是因为 20 条/页，换成 50 条后总页数可能只剩 2 页。
   */
  const [pageSize, setPageSize] = useState(20);
  const [sort, setSort] = useState<PurchaseOrderSort>('createdAt');
  const [order, setOrder] = useState<'asc' | 'desc'>('desc');

  const savingRef = useRef(false);
  const [formOpen, setFormOpen] = useState(false);
  const [editing, setEditing] = useState<PurchaseOrderDetail | null>(null);
  const [formCompanyId, setFormCompanyId] = useState('');
  const [formSupplierId, setFormSupplierId] = useState('');
  /** 非错误提示（如「已选中已有供应商」）。与 `actionError` 互斥 —— 成功的事别挂在红条上。 */
  const [notice, setNotice] = useState<string | null>(null);
  /**
   * 开单现场建档（D100）：打开后供应商不选下拉，改为填草档随单据一起提交。
   * 与 `formSupplierId` 分开是因为「打开了但没填名称」与「没打开」提交时报的错不同。
   */
  const [newSupplierOpen, setNewSupplierOpen] = useState(false);
  const [newSupplier, setNewSupplier] = useState<NewSupplierFields>({ ...EMPTY_NEW_SUPPLIER });
  const [lines, setLines] = useState<LineDraft[]>([{ ...EMPTY_LINE }]);
  /** 行 key 与 lines 同步；商品异步建档成功后按 key 回填，避免错行或串行。 */
  const [lineKeys, setLineKeys] = useState<string[]>(['purchase-line-1']);
  const lineKeysRef = useRef<string[]>(['purchase-line-1']);
  const lineKeySeqRef = useRef(1);
  const nextLineKey = () => {
    lineKeySeqRef.current += 1;
    return `purchase-line-${lineKeySeqRef.current}`;
  };
  const syncLineKeys = (next: string[]) => {
    lineKeysRef.current = next;
    setLineKeys(next);
  };
  /** 商品候选：单据当前公司 + 关键词 + 游标分页；无 product.read 时不查询。 */
  const [productKeyword, setProductKeyword] = useState('');
  const [productPaging, setProductPaging] = useState<{
    scopeId: string;
    state: CursorStackState;
  }>({ scopeId: '', state: initialCursorStack() });
  const [loadedProducts, setLoadedProducts] = useState<Map<string, Product>>(() => new Map());
  /** 本页会话内已建商品按公司隔离保留（取消采购单不丢、翻页/换关键词不丢）。 */
  const [createdProducts, setCreatedProducts] = useState<Map<string, Product>>(() => new Map());
  const [fees, setFees] = useState<FeeDraft[]>([]);
  const [clientErrors, setClientErrors] = useState<string[]>([]);
  const [actionError, setActionError] = useState<string | null>(null);
  /** 版本冲突后已把最新 version 接上时的提示（与红色报错互斥）。 */
  const [staleNotice, setStaleNotice] = useState<string | null>(null);
  /** 编辑保存撞版本冲突：保存最新详情供用户显式选择，绝不自动把草稿接上新版本。 */
  const [staleConflict, setStaleConflict] = useState<PurchaseOrderDetail | null>(null);
  const [detailId, setDetailId] = useState<string | null>(
    detailIdFromLocation,
  );

  /* -------------------------- D94 在途：发货 / 撤销 / 到货 -------------------------- */
  /** 发货弹层所在的单（点「发货」时重新取的最详情，version 与 lines 都是最新的）。 */
  const [shipTarget, setShipTarget] = useState<PurchaseOrderDetail | null>(null);
  const [shipDirections, setShipDirections] = useState<ShipDirection[]>([]);
  const [shipErrors, setShipErrors] = useState<string[]>([]);
  /** 正在填撤销原因的单 id（只展开输入区，不发请求）。 */
  const [revokingId, setRevokingId] = useState<string | null>(null);
  const [revokeReason, setRevokeReason] = useState('');
  const [revokeError, setRevokeError] = useState<string | null>(null);

  const productFormCompanyId = editing ? editing.companyId : formCompanyId;
  const productFormCompanyIdRef = useRef(productFormCompanyId);
  productFormCompanyIdRef.current = productFormCompanyId;
  const lookupCompanyId = activeCompanyId || companyIds[0] || '';
  const productCatalogCompanyId = formOpen ? productFormCompanyId : lookupCompanyId;
  const trimmedProductKeyword = productKeyword.trim();
  const productScopeId = `${productCatalogCompanyId}::${trimmedProductKeyword}`;
  const activeProductPaging =
    productPaging.scopeId === productScopeId ? productPaging.state : initialCursorStack();
  const productCursor = cursorAt(activeProductPaging);
  const productCatalogQuery = useQuery({
    queryKey: purchaseQueryKeys.productCandidates(productCatalogCompanyId, {
      keyword: trimmedProductKeyword,
      cursor: productCursor,
      limit: CANDIDATE_PAGE_SIZE,
    }),
    queryFn: () =>
      masterdataApi.listProducts({
        companyId: productCatalogCompanyId,
        keyword: trimmedProductKeyword || undefined,
        cursor: productCursor ?? undefined,
        limit: CANDIDATE_PAGE_SIZE,
      }),
    enabled: canReadProducts && productCatalogCompanyId !== '',
    staleTime: 30_000,
  });
  useEffect(() => {
    const items = productCatalogQuery.data?.items;
    if (!items || items.length === 0) return;
    setLoadedProducts((current) => {
      let changed = false;
      const next = new Map(current);
      for (const item of items) {
        if (next.get(item.id) !== item) {
          next.set(item.id, item);
          changed = true;
        }
      }
      return changed ? next : current;
    });
  }, [productCatalogQuery.data]);
  /** 当前查询页数据只有在「有读权限 + 查询成功 + 不在刷新中」时才是可选候选；失败/撤权/刷新中不保留旧目录。 */
  const productCatalogQueryReady =
    canReadProducts &&
    productCatalogCompanyId !== '' &&
    productCatalogQuery.isSuccess &&
    !productCatalogQuery.isFetching;
  const firstPageNextCursor =
    formOpen &&
    canReadProducts &&
    productCatalogCompanyId !== '' &&
    trimmedProductKeyword === '' &&
    productCursor === null &&
    productCatalogQueryReady
      ? (productCatalogQuery.data?.nextCursor ?? null)
      : null;
  // 弹窗已移除手工翻页条，超过单页（50 条）时后台自动按游标续拉，避免第 51+ 个商品在下拉框不可选。
  const extraProductPagesQuery = useQuery({
    queryKey: [
      ...purchaseQueryKeys.productCandidates(productCatalogCompanyId, {
        keyword: '',
        cursor: firstPageNextCursor,
        limit: CANDIDATE_PAGE_SIZE,
      }),
      'auto-drain',
    ],
    queryFn: async () => {
      const collected: Product[] = [];
      const MAX_AUTO_PAGES = 20;
      let cursor: string | null = firstPageNextCursor;
      const seenCursors = new Set<string>();
      for (let page = 0; page < MAX_AUTO_PAGES && cursor !== null; page += 1) {
        if (seenCursors.has(cursor)) break;
        seenCursors.add(cursor);
        const res = await masterdataApi.listProducts({
          companyId: productCatalogCompanyId,
          cursor,
          limit: CANDIDATE_PAGE_SIZE,
        });
        collected.push(...res.items);
        cursor = res.nextCursor ?? null;
      }
      return collected;
    },
    enabled: firstPageNextCursor !== null,
    staleTime: 30_000,
    retry: false,
    throwOnError: false,
  });
  useEffect(() => {
    const items = extraProductPagesQuery.data;
    if (!items || items.length === 0) return;
    setLoadedProducts((current) => {
      let changed = false;
      const next = new Map(current);
      for (const item of items) {
        if (next.get(item.id) !== item) {
          next.set(item.id, item);
          changed = true;
        }
      }
      return changed ? next : current;
    });
  }, [extraProductPagesQuery.data]);
  const productCatalogItems = useMemo(() => {
    if (!productCatalogQueryReady) return [];
    const byId = new Map<string, Product>();
    for (const item of productCatalogQuery.data?.items ?? []) byId.set(item.id, item);
    for (const item of extraProductPagesQuery.data ?? []) {
      if (!byId.has(item.id)) byId.set(item.id, item);
    }
    return [...byId.values()];
  }, [productCatalogQueryReady, productCatalogQuery.data, extraProductPagesQuery.data]);
  const knownProducts = useMemo(() => {
    // 独立查名缓存：用于历史/已选商品的名字与校验，不会整包倒进下拉选项。
    const map = new Map<string, Product>();
    for (const item of loadedProducts.values()) map.set(item.id, item);
    for (const item of createdProducts.values()) map.set(item.id, item);
    for (const item of extraProductPagesQuery.data ?? []) map.set(item.id, item);
    for (const item of productCatalogQuery.data?.items ?? []) map.set(item.id, item);
    return map;
  }, [loadedProducts, createdProducts, extraProductPagesQuery.data, productCatalogQuery.data]);
  const products = useMemo(() => [...knownProducts.values()], [knownProducts]);
  const productCatalogIsLoading =
    canReadProducts &&
    productCatalogCompanyId !== '' &&
    (productCatalogQuery.isPending || productCatalogQuery.isFetching);
  const productCatalogState = productListState({
    canRead: canReadProducts,
    isLoading: productCatalogIsLoading,
    isError: productCatalogQuery.isError && !productCatalogQuery.isFetching,
    itemCount: productCatalogItems.length,
    hasKeyword: trimmedProductKeyword.length > 0,
  });
  const productNextCursor = productCatalogQueryReady
    ? (productCatalogQuery.data?.nextCursor ?? null)
    : null;

  const suppliersQuery = useQuery({
    queryKey: purchaseQueryKeys.suppliers,
    queryFn: () => masterdataApi.listSuppliers({ limit: 200 }),
    staleTime: 5 * 60_000,
  });
  /**
   * 加工厂下拉（发货弹层里的「直发加工厂」）。
   * 需要 `processor.read`：没有权限时这个列表会是 403，页面必须说清楚「不是没有加工厂，
   * 是你看不到」，否则用户会以为主数据没录。
   */
  const processorsQuery = useQuery({
    queryKey: purchaseQueryKeys.processors,
    queryFn: () => masterdataApi.listProcessors({ limit: 200 }),
    staleTime: 5 * 60_000,
  });
  const suppliers = suppliersQuery.data?.items ?? [];
  const processors = processorsQuery.data?.items ?? [];
  const processorsError = processorsQuery.isError
    ? `加工厂列表读不到（需要 processor.read）：${describeWriteError(processorsQuery.error, '请稍后重试')}`
    : null;

  useEffect(() => {
    if (formCompanyId.length === 0 && companyIds[0]) setFormCompanyId(companyIds[0]);
  }, [companyIds, formCompanyId]);

  useEffect(() => {
    setPage(1);
  }, [status, keyword]);

  const filters = useMemo(
    () => ({
      status: status || undefined,
      keyword: optionalText(keyword),
      page,
      pageSize,
      sort,
      order,
      scope: scopeFilter || undefined,
      companyId: activeCompanyId || undefined,
    }),
    [status, keyword, page, pageSize, sort, order, scopeFilter, activeCompanyId],
  );

  const list = useQuery({
    queryKey: purchaseQueryKeys.list(filters),
    queryFn: () => purchaseApi.list(filters),
  });

  const detail = useQuery({
    queryKey: purchaseQueryKeys.detail(detailId),
    queryFn: () => purchaseApi.detail(detailId!),
    enabled: detailId !== null,
  });

  const save = useMutation({
    mutationFn: async () => {
      if (!meData) throw new Error('会话未就绪，请刷新后重试');
      const payloadLines = lines.map(linePayloadFromDraft);
      const payloadFees = fees.map((fee) => ({
        feeName: fee.feeName.trim(),
        qty: fee.qty.trim(),
        unitPrice: fee.unitPrice.trim(),
        amount: feeAmountOf(fee),
        remark: optionalText(fee.remark) ?? null,
      }));

      if (editing) {
        return purchaseApi.update(
          editing.id,
          {
            supplierId: formSupplierId,
            lines: payloadLines,
            fees: payloadFees,
          },
          editing.version,
        );
      }
      return purchaseApi.create({
        companyId: formCompanyId,
        /** 二选一（D100）：两个都给会被服务端 422（`details.field = supplierId`）。 */
        ...(newSupplierOpen
          ? { supplierDraft: buildSupplierDraft(newSupplier) }
          : { supplierId: formSupplierId }),
        handlerId: meData.employeeId,
        lines: payloadLines,
        ...(payloadFees.length > 0 ? { fees: payloadFees } : {}),
      });
    },
    onSuccess: async (order) => {
      await queryClient.invalidateQueries({ queryKey: ['purchase-orders'] });
      setStaleNotice(null);
      setStaleConflict(null);
      setFormOpen(false);
      setEditing(null);
      setFormSupplierId('');
      setNewSupplierOpen(false);
      setNewSupplier({ ...EMPTY_NEW_SUPPLIER });
      syncLineKeys([nextLineKey()]);
      setLines([{ ...EMPTY_LINE }]);
      setFees([]);
      setClientErrors([]);
      setProductKeyword('');
      setProductPaging({ scopeId: '', state: initialCursorStack() });
      setDetailId(order.id);
    },
    /**
     * 版本冲突（别人先改过）：保留草稿并把最新详情摆到用户面前，**不自动把
     * version 改成最新版本**——否则用户再点保存就拿旧草稿覆盖别人的并发修改。
     * 必须显式「重新读取最新版本」或「保留草稿并基于最新版本继续」后才能再存（D60）。
     */
    onError: async (error) => {
      if (!editing) return;
      const fresh = await recoverFromStaleVersion(error, editing.id, purchaseApi.detail);
      if (!fresh) {
        // 非 stale 的红条由 `save.error` 渲染；stale 但读不到最新版本时那条被抑制，必须在这里兜底
        if (isStaleVersionError(error)) setActionError(staleUnrecoveredText());
        return;
      }
      setStaleConflict(fresh);
      setStaleNotice(null);
      await queryClient.invalidateQueries({ queryKey: ['purchase-orders'] });
    },
    onSettled: () => {
      savingRef.current = false;
    },
  });

  const createProduct = useMutation({
    mutationFn: (input: {
      rowKey: string;
      companyId: string;
      fields: NewProductFields;
      expectedProductId: string;
    }) =>
      masterdataApi.createProduct(buildNewProductInput(input.companyId, input.fields)),
    onSuccess: async (saved, input) => {
      setCreatedProducts((current) => {
        const next = new Map(current);
        next.set(saved.id, saved);
        return next;
      });
      // 未换公司、发起行还在且该行仍是发起时的选择时，只回填发起行；绝不覆盖用户后来改选或其它行。
      if (productFormCompanyIdRef.current === input.companyId) {
        const rowIndex = lineKeysRef.current.indexOf(input.rowKey);
        if (rowIndex >= 0) {
          setLines((current) => {
            const row = current[rowIndex];
            if (!row || row.productId !== input.expectedProductId) return current;
            return current.map((line, index) =>
              index === rowIndex ? { ...line, productId: saved.id } : line,
            );
          });
        }
      }
      // 只刷新采购页自己的候选缓存，不污染主数据页共享缓存。
      await queryClient.invalidateQueries({
        queryKey: purchaseQueryKeys.productCandidatesPrefix(input.companyId),
      });
    },
  });

  const resetForm = () => {
    if (save.isPending || savingRef.current || createProduct.isPending) return;
    setFormOpen(false);
    setEditing(null);
    setStaleNotice(null);
    setStaleConflict(null);
    setFormSupplierId('');
    setNewSupplierOpen(false);
    setNewSupplier({ ...EMPTY_NEW_SUPPLIER });
    syncLineKeys([nextLineKey()]);
    setLines([{ ...EMPTY_LINE }]);
    setFees([]);
    setClientErrors([]);
    setProductKeyword('');
    setProductPaging({ scopeId: '', state: initialCursorStack() });
    save.reset();
  };

  const cancelOrder = useMutation({
    mutationFn: (order: PurchaseOrderDetail) => purchaseApi.cancel(order.id, order.version),
    onSuccess: async () => {
      setActionError(null);
      await queryClient.invalidateQueries({ queryKey: ['purchase-orders'] });
    },
    /**
     * 取消撞版本冲突（别人刚改过、或刚把这张单取消了）：
     * 把最新版本同步过来并说清楚，**不自动重提**——取消不可逆，得让用户看清当前状态再点（D60）。
     */
    onError: async (error, order) => {
      const fresh = await recoverFromStaleVersion(error, order.id, purchaseApi.detail);
      if (!fresh) {
        setActionError(describeWriteError(error, '取消失败，请稍后重试'));
        return;
      }
      setActionError(null);
      setStaleNotice(staleActionRetryText(fresh.version, '取消'));
      await queryClient.invalidateQueries({ queryKey: ['purchase-orders'] });
    },
  });

  const completeOrder = useMutation({
    mutationFn: (order: PurchaseOrderDetail) => purchaseApi.complete(order.id, order.version),
    onSuccess: async () => {
      setActionError(null);
      await queryClient.invalidateQueries({ queryKey: ['purchase-orders'] });
    },
    /**
     * 完成撞版本冲突（别人刚改过、或刚把这张单完成了）：
     * 把最新版本同步过来并说清楚，**不自动重提**——完成不可逆（状态单向），
     * 得让用户看清当前状态再点（D60）。
     */
    onError: async (error, order) => {
      const fresh = await recoverFromStaleVersion(error, order.id, purchaseApi.detail);
      if (!fresh) {
        setActionError(describeWriteError(error, '完成失败，请稍后重试'));
        return;
      }
      setActionError(null);
      setStaleNotice(staleActionRetryText(fresh.version, '完成'));
      await queryClient.invalidateQueries({ queryKey: ['purchase-orders'] });
    },
  });

  /* ---------------------------- D94：发货 ---------------------------- */
  const shipOrder = useMutation({
    mutationFn: (input: { order: PurchaseOrderDetail; directions: readonly ShipDirection[] }) =>
      purchaseApi.ship(
        input.order.id,
        buildShipInput(input.order, input.directions),
        input.order.version,
      ),
    onSuccess: async () => {
      setActionError(null);
      setShipErrors([]);
      setShipTarget(null);
      await queryClient.invalidateQueries({ queryKey: ['purchase-orders'] });
    },
    /**
     * 发货撞版本冲突（别人刚改过这张单 / 刚发过货）：**不自动重提**。
     * 行号是按 `order.lines` 的顺序算的，别人改过明细后同一行号可能已是另一个商品——
     * 拿旧行号重发等于把货发错地方（D94 ①）。关弹层、说清楚，让人重新看过再发。
     */
    onError: async (error, input) => {
      const fresh = await recoverFromStaleVersion(error, input.order.id, purchaseApi.detail);
      if (!fresh) {
        setShipErrors([describeWriteError(error, '发货失败，请稍后重试')]);
        return;
      }
      setShipTarget(null);
      setShipErrors([]);
      setStaleNotice(staleActionRetryText(fresh.version, '发货'));
      await queryClient.invalidateQueries({ queryKey: ['purchase-orders'] });
    },
  });

  /* -------------------------- D94：撤销发货 -------------------------- */
  const revokeShip = useMutation({
    mutationFn: (input: { order: PurchaseOrderDetail; reason: string }) =>
      purchaseApi.revokeShip(input.order.id, input.order.version, input.reason),
    onSuccess: async () => {
      setActionError(null);
      setRevokeError(null);
      setRevokingId(null);
      setRevokeReason('');
      await queryClient.invalidateQueries({ queryKey: ['purchase-orders'] });
    },
    onError: async (error, input) => {
      const fresh = await recoverFromStaleVersion(error, input.order.id, purchaseApi.detail);
      if (!fresh) {
        setRevokeError(describeWriteError(error, '撤销发货失败，请稍后重试'));
        return;
      }
      setRevokingId(null);
      setRevokeReason('');
      setStaleNotice(staleActionRetryText(fresh.version, '撤销发货'));
      await queryClient.invalidateQueries({ queryKey: ['purchase-orders'] });
    },
  });

  /* -------------------------- D94：到货确认 -------------------------- */
  const receiveOrder = useMutation({
    mutationFn: (order: PurchaseOrderDetail) => purchaseApi.receive(order.id, order.version),
    onSuccess: async () => {
      setActionError(null);
      await queryClient.invalidateQueries({ queryKey: ['purchase-orders'] });
    },
    onError: async (error, order) => {
      const fresh = await recoverFromStaleVersion(error, order.id, purchaseApi.detail);
      if (!fresh) {
        setActionError(describeWriteError(error, '到货确认失败，请稍后重试'));
        return;
      }
      setActionError(null);
      setStaleNotice(staleActionRetryText(fresh.version, '到货确认'));
      await queryClient.invalidateQueries({ queryKey: ['purchase-orders'] });
    },
  });

  /** 打开发货弹层：单据必须是这份**刚取回来的**详情（version 与行序都不能是列表里的旧值）。 */
  const openShipDialog = (order: PurchaseOrderDetail) => {
    const blocked = shipBlockedText({ canShip: can('ship'), status: order.status });
    if (blocked !== null) {
      setActionError(blocked);
      return;
    }
    setActionError(null);
    setShipErrors([]);
    setShipDirections(defaultDirections(order));
    setShipTarget(order);
  };

  const submitShip = () => {
    if (!shipTarget) return;
    // 直发没选加工厂的话，本地先拦一次，别等 422（服务端还会再校）
    const errors = validateDirections(shipTarget, shipDirections, {
      processorReadable: processorsError === null ? undefined : false,
    });
    setShipErrors(errors);
    if (errors.length > 0) return;
    shipOrder.mutate({ order: shipTarget, directions: shipDirections });
  };

  const startRevoke = (order: PurchaseOrderDetail) => {
    const blocked = revokeShipBlockedText({ canShip: can('ship'), status: order.status });
    if (blocked !== null) {
      setActionError(blocked);
      return;
    }
    setActionError(null);
    setRevokeError(null);
    setRevokeReason('');
    setRevokingId(order.id);
  };

  const submitRevoke = (order: PurchaseOrderDetail) => {
    if (revokingId !== order.id) return;
    const error = revokeReasonError(revokeReason);
    setRevokeError(error);
    if (error !== null) return;
    revokeShip.mutate({ order, reason: revokeReason.trim() });
  };

  const askReceive = (order: PurchaseOrderDetail) => {
    const blocked = receiveBlockedText({ canApprove: can('approve'), status: order.status });
    if (blocked !== null) {
      setActionError(blocked);
      return;
    }
    setActionError(null);
    if (
      globalThis.confirm?.(
        `确认采购单 ${order.orderNo} 的货已到？确认后按行入批次：回仓库的直接可用，直发加工厂的挂在加工厂名下。`,
      ) === false
    ) {
      return;
    }
    receiveOrder.mutate(order);
  };

  const beginCreate = () => {
    setEditing(null);
    setStaleConflict(null);
    setStaleNotice(null);
    setFormSupplierId('');
    setNewSupplierOpen(false);
    setNewSupplier({ ...EMPTY_NEW_SUPPLIER });
    syncLineKeys([nextLineKey()]);
    setLines([{ ...EMPTY_LINE }]);
    setFees([]);
    setClientErrors([]);
    setProductKeyword('');
    setProductPaging({ scopeId: '', state: initialCursorStack() });
    setFormCompanyId((current) => current || companyIds[0] || '');
    savingRef.current = false;
    save.reset();
    setFormOpen(true);
    setDetailId(null);
  };

  const beginEdit = (order: PurchaseOrderDetail) => {
    savingRef.current = false;
    setEditing(order);
    setFormCompanyId(order.companyId);
    setFormSupplierId(order.supplierId);
    // 无看价权限时单价是 null，改单会把这些行改成 0：干脆不让改（按钮已禁用，这里再兜一层）。
    // 逐行带回 transitTo / processorId：只改数量不能把直发加工厂去向洗掉。
    syncLineKeys(order.lines.map(() => nextLineKey()));
    setLines(order.lines.map(lineDraftFromDetail));
    setProductKeyword('');
    setProductPaging({ scopeId: '', state: initialCursorStack() });
    setFees(
      order.fees.map((fee) => ({
        feeName: fee.feeName,
        qty: fee.qty,
        unitPrice: fee.unitPrice ?? '',
        amount: fee.amount ?? '',
        remark: fee.remark ?? '',
      })),
    );
    setClientErrors([]);
    save.reset();
    setStaleNotice(null);
    setStaleConflict(null);
    setFormOpen(true);
  };

  /** 冲突已展示后，用户显式点「重新读取最新版本」：再取一次最新详情并替换草稿。 */
  const reloadLatestConflict = async () => {
    if (!editing) return;
    setActionError(null);
    try {
      const fresh = await purchaseApi.detail(editing.id);
      beginEdit(fresh);
    } catch (error) {
      setActionError(errorText(error));
    }
  };

  /** 用户显式选择「保留我的草稿并基于最新版本继续」；不自动提交，仍需再点保存。 */
  const keepDraftConflict = () => {
    if (!editing || !staleConflict) return;
    const fresh = staleConflict;
    setEditing(fresh);
    setStaleConflict(null);
    setStaleNotice(staleVersionMergedText(fresh.version));
    save.reset();
  };

  const handleFormCompanyChange = (value: string) => {
    if (editing) return;
    setFormCompanyId(value);
    // 换公司不能把旧公司的商品继续挂在行上提交/混选。
    setLines((current) =>
      current.map((line) => (line.productId === '' ? line : { ...line, productId: '' })),
    );
    setProductKeyword('');
    setProductPaging({ scopeId: '', state: initialCursorStack() });
    setClientErrors((current) => current.filter((message) => !message.includes('商品')));
  };

  const handleProductKeywordChange = (value: string) => {
    setProductKeyword(value);
    setProductPaging({ scopeId: '', state: initialCursorStack() });
  };

  const updateProductPaging = (next: CursorStackState) => {
    setProductPaging({ scopeId: productScopeId, state: next });
  };

  /**
   * 当前公司候选 = 当前查询页（查询成功且可读）+ 该行已选 + 本次会话新建且匹配关键词的商品；
   * 按公司隔离，绝不把跨页/旧缓存目录整包塞进下拉。
   */
  const productOptionsFor = (selectedId: string | null): Product[] =>
    selectableProductOptions({
      companyId: productFormCompanyId,
      // 无读权限时搜索框已隐藏；此时只展示本次新建项，不受残留关键词过滤影响。
      keyword: canReadProducts ? trimmedProductKeyword : '',
      canRead: canReadProducts,
      queryReady: productCatalogQueryReady,
      pageProducts: productCatalogItems,
      createdProducts: [...createdProducts.values()],
      selectedId,
      selectedProduct: selectedId ? (knownProducts.get(selectedId) ?? null) : null,
    });

  const askCancel = (order: PurchaseOrderDetail) => {
    /**
     * 列表行的按钮只按「进行中」判断是否可点，服务端的 `cancelable` 还可能因为
     * 「已完成 / 已被别人取消 / 有下游单据」而不允许。以前这里直接 return，
     * 用户点了取消毫无反应、也不知道为什么——必须把原因说出来。
     */
    if (!order.cancelable.allowed) {
      setActionError(cancelDisabledReason(order.cancelable.reason) ?? '当前状态不能取消这张单');
      return;
    }
    setActionError(null);
    if (
      globalThis.confirm?.(`确认取消采购单 ${order.orderNo} 吗？取消后不可恢复，错账请走冲正。`) ===
      false
    ) {
      return;
    }
    cancelOrder.mutate(order);
  };

  const askComplete = (order: PurchaseOrderDetail) => {
    setActionError(null);
    if (
      globalThis.confirm?.(
        `确认完成采购单 ${order.orderNo} 吗？完成后状态变为「已完成」，不可撤销。`,
      ) === false
    ) {
      return;
    }
    completeOrder.mutate(order);
  };

  /**
   * 取消 / 编辑都要**先取最新详情**：列表里的是旧版本，直接拿它的 version 去写会 409（D60）。
   * 这里把「取详情失败」也接住，避免 async onClick 变成静默失败。
   */
  const withFreshDetail = async (
    orderId: string,
    action: (fresh: PurchaseOrderDetail) => void,
  ): Promise<void> => {
    setActionError(null);
    try {
      const fresh = await purchaseApi.detail(orderId);
      setDetailId(orderId);
      action(fresh);
    } catch (error) {
      setActionError(errorText(error));
    }
  };

  const serverIssues = save.error instanceof ApiError ? extractIssues(save.error.details) : [];
  const submitError =
    save.error && serverIssues.length === 0 && !isStaleVersionError(save.error)
      ? errorText(save.error)
      : null;
  /**
   * 切排序。点同一列就翻方向，点别的列换字段并回到 `desc`（列表默认看最新的）。
   * 换排序后必须回第 1 页：第 5 页的「货款最大」在新排序下没有意义，还可能直接超界。
   */
  const handleSort = (field: PurchaseOrderSort) => {
    if (field === sort) {
      setOrder((current) => (current === 'asc' ? 'desc' : 'asc'));
    } else {
      setSort(field);
      setOrder('desc');
    }
    setPage(1);
  };
  const rows = list.data?.items ?? [];
  /**
   * 页码模式（D95）：`total` 才是真的总条数。为 null 说明后端走了游标模式（老端点），
   * 这时不画页码条——画了也点不动，用户会以为翻页坏了。
   */
  const total = list.data?.total ?? null;
  const totalPages = total === null ? null : Math.max(1, Math.ceil(total / pageSize));
  /**
   * 页脚合计。后端列表只回条数（`total`），不回「全部筛选结果的货款汇总」，
   * 所以只能算手上这一页——但把本页和标成「合计」是骗人（翻一页数字就变）。
   * 折中：只有「一页装得下全部」（`rows.length >= total`）时合计才等于全量，
   * 这时给合计；翻页态只写条数。无看价权限时金额是 `null`，同样不画
   * （除了看 `null` 再按 `canViewPrice` 兜一道：遮罩页面里冒出「合计 ¥…」比不显示更糟）。
   *
   * 三点别改：
   * 1. `rows.length > 0` 不能省——空列表时 `0 >= 0` 也成立，会算出一个
   *    「共 0 条 · 合计 ¥0」。库是空的却说合计是零，读起来像金额算错了。
   * 2. 合计算 `rows` 而不是 `visibleRows`：经手人下拉是「本页内筛选」（`title` 里写着），
   *    只换表里显示哪些行，不换页脚说的是哪一批。页脚「共 N 条」的 N 是 `total`，
   *    合计要是只算筛出来的那几行，同一句话里两个数说的就不是一批货了。
   * 3. 分母永远是 `total`，不是 `rows.length`：`rows.length >= total` 才成立，
   *    少一行都说明还有没装下的，这时给「合计」等于把部分和当全量。
   */
  const amounts = rows.map((row) => row.goodsAmount);
  const allAmountsVisible = amounts.every((value) => value !== null);
  const goodsSum =
    canViewPrice && total !== null && rows.length > 0 && rows.length >= total && allAmountsVisible
      ? sumDecimal(amounts.filter((value): value is string => value !== null))
      : null;
  const detailOrder = detail.data;

  /**
   * 状态统计片（稿子 `orderTools()` 的 `div.chips`）。
   *
   * **片恒列四档**：稿子按「数据里出现过哪些状态」裁剪，是因为它 `base = rows(pg, 1)`
   * 拿的是**未筛选的整份演示数据**。我们的 `rows` 是「当前查询结果的一页」，
   * 一旦按状态筛过，返回里只剩那一档 —— 照搬裁剪就会把其余三档从界面抹掉，
   * 用户只能先点回「全部」才能切，且看起来像「这类单据一张都没有」。
   *
   * **数字只在能算准的时候画**（`showCounts`）：后端只回 `total`、不回分组计数，
   * 所以两个前提都不成立时 `<b>` 里的数会骗人 ——
   *   · 按状态筛过：`countOf('已完成')` 恒为 0，读起来像「一张都没有」；
   *   · 翻过页：`countOf('')` 是 20，读起来像「一共 20 张」。
   * 详见 `docs/ui/v3.0-redo/decisions.md` 的 D10。
   */
  const statusOptions = ['进行中', '在途', '已完成', '已取消'] as const;
  const showCounts = status === '' && total !== null && rows.length >= total;
  const countOf = (value: '' | PurchaseOrderStatus) =>
    value === '' ? rows.length : rows.filter((row) => row.status === value).length;

  /**
   * 负责人列照稿子 `who()`（`design/v3.0/index.html` L1018）：
   * 经手人是当前登录人时在后面缀「（我）」—— 一张表里三个人名，看不出哪张是自己的。
   *
   * 只用于**单元格渲染**：下拉选项与页面筛选的比较仍是纯姓名，
   * 否则 `employeeLabel(id) === handlerFilter` 这条会因后缀对不上而永远不成立。
   */
  const handlerDisplay = (handlerId: string | null | undefined) => {
    const name = employeeLabel(handlerId);
    return handlerId && handlerId === meData?.employeeId ? `${name}（我）` : name;
  };

  /** 经手人下拉的选项（本页出现过的负责人，按名字去重排序）。 */
  const handlerOptions = useMemo(
    () => [...new Set(rows.map((row) => employeeLabel(row.handlerId)))].sort(),
    [rows, employeeLabel],
  );
  /** 表格真正画出来的行：经手人筛选只在页内生效，其余筛选都走服务端。 */
  const visibleRows = handlerFilter
    ? rows.filter((row) => employeeLabel(row.handlerId) === handlerFilter)
    : rows;

  /**
   * 四态由**真正画出来的行数**决定，不是 `rows.length`。
   *
   * 经手人这个下拉是页内筛选（后端没有 `handlerId` 参数），筛到 0 行时
   * `rows` 仍有数据、`visibleRows` 是空的 —— 只看 `rows` 的话 `tbody` 会是
   * 「data-state=filled 但一行也没有」的空白表格，用户以为加载坏了。
   */
  const listState = resolveListState({
    isPending: list.isPending,
    hasError: list.isError,
    isEmpty: visibleRows.length === 0,
  });

  /**
   * 「有没有筛过」——决定空态说哪一套话，照稿子 `stateRows()` 的两套渲染
   * （`design/v3.0/index.html` L1626 `emptyOpts`）：
   *
   * - 没筛过 = 真没数据 → `EMPTY['purchase-orders']`：「还没有采购单」+ `btn pri`「新建采购单」；
   * - 筛过 = 数据被条件筛掉了 → 「没有符合条件的单据」+ `filter` 图标 + 普通 `btn`「清除筛选」。
   *
   * 两者混成一句「暂无采购单」是错的：用户明明有单，只是筛没了，
   * 却被告知「还没有采购单」，接着会去点新建、建出重复单据。
   */
  const hasFilter = keyword !== '' || status !== '' || scopeFilter === 'mine' || handlerFilter !== '';

  const clearFilters = () => {
    setKeyword('');
    setStatus('');
    setScopeFilter('');
    setHandlerFilter('');
    setPage(1);
  };

  const exportCsv = useMutation({
    mutationFn: () => purchaseApi.exportCsv(filters),
    onSuccess: ({ blob, filename }) => {
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = filename;
      anchor.click();
      URL.revokeObjectURL(url);
      setNotice(`已导出 ${filename}`);
    },
    onError: (error) => setNotice(`导出失败：${errorText(error)}`),
  });

  return (
    <section className="page-body">
      {/* 页头照稿子 `.ph`：一行大标题 + 一行短说明，右侧放「导出 CSV」与「+ 新建采购单」。 */}
      <PageHeader
        title="采购单 A"
        actions={
          <>
            <PageAction
              label={exportCsv.isPending ? '导出中…' : '导出 CSV'}
              icon="dl"
              onClick={() => exportCsv.mutate()}
              disabled={!can('export') || exportCsv.isPending}
              title={
                !can('export')
                  ? '需要 purchase.export 权限'
                  : '导出当前筛选下的全部单据（服务端按敏感读记审计，D54②）'
              }
            />
            <PageAction
              label="新建采购单"
              icon="plus"
              primary
              onClick={beginCreate}
              disabled={!can('create') || companyIds.length === 0}
              title={
                !can('create')
                  ? '需要 purchase.create 权限'
                  : companyIds.length === 0
                    ? '当前账号没有可下单的公司，请联系管理员分配公司权限'
                    : '执行「新建采购单」· 需要 purchase.create 权限'
              }
            />
          </>
        }
      />

      {/*
        看价提示放在 `.ph` 与四态块之间，**不进** `div[data-state]`：
        稿子的 `#dyn` 里只有 `div.tools` + `div#tbl` 两个孩子，多塞一个节点会让
        `ui:dom` 的块序列整体错位。这条提示只在「无看价权限」时才渲染，
        验收场景（老板号）里不存在，所以放外面既不影响块序列、也不丢提示。
      */}
      {meData && !canViewPrice && (
        <p className="note">
          当前账号无看价权限，金额已隐藏
        </p>
      )}

      {/*
        工具栏照稿子 `orderTools()`（`design/v3.0/index.html` L1612–1620）**逐节点搬**：
        `div#dyn[data-state]` → `div.tools`（`label.field` 搜索 → `div.chips` 统计片 →
        `div.grow` 撑开 → `div.seg` 范围 → `select.sel` 经手人）→ `div#tbl` → `div.card.list-card`。

        两层 wrapper 不是冗余：稿子把它们当「四态切块」的宿主（`#dyn` / `#tbl`），
        `ui:dom` 比的是块序列，少一层就整体错位一条 —— 上一版就是少了这两层。
      */}
      <div data-state={listState}>
        <div className="tools">
          <label className="field">
            <Icon name="search" />
            <input
              value={keyword}
              onChange={(event) => setKeyword(event.target.value)}
              placeholder="搜索单号、供应商、物料…"
              aria-label="搜索单号、供应商或物料"
              autoComplete="off"
            />
          </label>
          <div
            className="chips"
            title={
              showCounts
                ? '状态统计：本页即全部单据'
                : '条数未显示 —— 后端无分组计数，仅在「未按状态筛选且一页装下全部」时才画'
            }
          >
            <button
              type="button"
              className={status === '' ? 'chip on' : 'chip'}
              aria-pressed={status === ''}
              onClick={() => {
                setStatus('');
                setPage(1);
              }}
            >
              全部
              {showCounts ? <b>{countOf('')}</b> : null}
            </button>
            {statusOptions.map((value) => (
              <button
                key={value}
                type="button"
                className={status === value ? 'chip on' : 'chip'}
                aria-pressed={status === value}
                onClick={() => {
                  setStatus(value);
                  setPage(1);
                }}
              >
                {value}
                {showCounts ? <b>{countOf(value)}</b> : null}
              </button>
            ))}
          </div>
          <div className="grow" />
          {/*
            看谁的（D106）：有 `purchase.read_all` 才给开关；没有就直说「仅显示本人单据」，
            不画一个切不动的框 —— 那会让人以为「全部」里该有别人的单。
            经手人下拉后端没有对应查询参数（`PurchaseOrderListQuerySchema` 只有 companyId /
            supplierId / status / keyword / scope），所以它筛的是**本页已加载的行**，
            `title` 里写明，避免让人以为是服务端全量。
          */}
          {can('read_all') ? (
            <>
              <div className="seg">
                <button
                  type="button"
                  className={scopeFilter !== 'mine' ? 'on' : undefined}
                  aria-pressed={scopeFilter !== 'mine'}
                  onClick={() => {
                    setScopeFilter('all');
                    setPage(1);
                  }}
                >
                  全部单据
                </button>
                <button
                  type="button"
                  className={scopeFilter === 'mine' ? 'on' : undefined}
                  aria-pressed={scopeFilter === 'mine'}
                  onClick={() => {
                    setScopeFilter('mine');
                    setPage(1);
                  }}
                >
                  只看我的
                </button>
              </div>
              <select
                className="sel"
                title="handlerId：经手人（本页内筛选，服务端暂无该参数）"
                aria-label="经手人"
                value={handlerFilter}
                /*
                  稿子（`orderTools()` L1618）：`${S.scope === 'mine' ? 'disabled' : ''}`。
                  「只看我的」时下拉一起禁用 —— 自己名下已经只剩一个人，留着它点也没用，
                  反而让人以为还能再筛出别人的单。
                */
                disabled={scopeFilter === 'mine'}
                onChange={(event) => setHandlerFilter(event.target.value)}
              >
                <option value="">全部经手人</option>
                {handlerOptions.map((name) => (
                  <option key={name} value={name}>
                    {name}
                  </option>
                ))}
              </select>
            </>
          ) : (
            <span className="note">
              <Icon name="lock" />
              仅显示本人单据
            </span>
          )}
        </div>

      {formOpen && (
        <OrderForm
          editing={editing}
          companyIds={companyIds}
          suppliers={suppliers}
          productCatalog={{
            companyId: productFormCompanyId,
            keyword: productKeyword,
            onKeywordChange: handleProductKeywordChange,
            optionsFor: productOptionsFor,
            state: productCatalogState,
            itemCount: productCatalogItems.length,
            onRetry: () => void productCatalogQuery.refetch(),
            pageIndex: activeProductPaging.pageIndex,
            hasPrev: activeProductPaging.pageIndex > 0,
            hasNext: productNextCursor !== null && productNextCursor !== '',
            onPrev: () =>
              updateProductPaging(prevCursorStack(activeProductPaging)),
            onNext: () =>
              updateProductPaging(pushNextCursor(activeProductPaging, productNextCursor)),
            canRead: canReadProducts,
            canCreate: canCreateProduct,
          }}
          lineKeys={lineKeys}
          onCreateProduct={(rowKey, fields) => {
            const rowIndex = lineKeys.indexOf(rowKey);
            const expectedProductId = rowIndex >= 0 ? (lines[rowIndex]?.productId ?? '') : '';
            return createProduct.mutateAsync({
              rowKey,
              companyId: productFormCompanyId,
              fields,
              expectedProductId,
            });
          }}
          productBusy={createProduct.isPending}
          handlerName={meData?.displayName ?? '当前登录人'}
          lines={lines}
          fees={fees}
          companyId={productFormCompanyId}
          supplierId={formSupplierId}
          newSupplierOpen={newSupplierOpen}
          newSupplier={newSupplier}
          onNewSupplierToggle={(open) => {
            setNewSupplierOpen(open);
            // 双向清空另一条路：服务端对「supplierId 与 supplierDraft 都给」是 422。
            if (open) setFormSupplierId('');
            else setNewSupplier({ ...EMPTY_NEW_SUPPLIER });
          }}
          onNewSupplierChange={(patch) => setNewSupplier((current) => ({ ...current, ...patch }))}
          onNewSupplierPick={(candidate) => {
            // 选中已有档案就不再建档：清草档、关新建，否则 supplierId 与 supplierDraft 同时给会 422。
            setFormSupplierId(candidate.id);
            setNewSupplierOpen(false);
            setNewSupplier({ ...EMPTY_NEW_SUPPLIER });
            setNotice(`已选中已有供应商「${candidate.name}」，这次不再新建档案。`);
          }}
          busy={save.isPending}
          errors={clientErrors}
          serverIssues={serverIssues}
          onCompanyChange={handleFormCompanyChange}
          onSupplierChange={setFormSupplierId}
          onLineChange={(index, patch) => {
            if (patch.productId) {
              const picked = knownProducts.get(patch.productId);
              if (picked) {
                // 已选/曾选的合法商品留在独立查名缓存，翻页或刷新失败后当前行仍能显示名称。
                setLoadedProducts((current) =>
                  current.get(picked.id) === picked ? current : new Map(current).set(picked.id, picked),
                );
              }
            }
            setLines((current) =>
              current.map((line, i) => (i === index ? { ...line, ...patch } : line)),
            );
          }}
          onAddLine={() => {
            if (save.isPending || savingRef.current || createProduct.isPending) return;
            const key = nextLineKey();
            syncLineKeys([...lineKeysRef.current, key]);
            setLines((current) => [...current, { ...EMPTY_LINE }]);
          }}
          onRemoveLine={(index) => {
            if (save.isPending || savingRef.current || createProduct.isPending) return;
            if (lineKeysRef.current.length <= 1) return;
            syncLineKeys(lineKeysRef.current.filter((_, i) => i !== index));
            setLines((current) =>
              current.length > 1 ? current.filter((_, i) => i !== index) : current,
            );
          }}
          onFeeChange={(index, patch) =>
            setFees((current) => current.map((fee, i) => (i === index ? { ...fee, ...patch } : fee)))
          }
          onAddFee={() => setFees((current) => [...current, { ...EMPTY_FEE }])}
          onRemoveFee={(index) => setFees((current) => current.filter((_, i) => i !== index))}
          onSubmit={(event) => {
            event.preventDefault();
            if (staleConflict !== null) return;
            if (save.isPending || savingRef.current || createProduct.isPending) return;
            const allowedProductIds = new Set<string>();
            // 每行自己的已选商品（独立查名缓存）与当前页/新建项都算合法，避免翻页/刷新后误拦截已有选择。
            for (const line of lines) {
              for (const product of productOptionsFor(line.productId)) allowedProductIds.add(product.id);
            }
            if (editing) {
              for (const line of editing.lines) allowedProductIds.add(line.productId);
            }
            const errors = validateDraft(
              formSupplierId,
              lines,
              fees,
              newSupplierOpen ? newSupplier : null,
              allowedProductIds,
            );
            setClientErrors(errors);
            if (errors.length > 0) return;
            savingRef.current = true;
            save.mutate();
          }}
          onCancel={resetForm}
          submitError={submitError}
          formNotice={staleNotice}
          submitDisabled={staleConflict !== null || createProduct.isPending}
          conflictNotice={
            staleConflict ? (
              <StaleConflictNotice
                version={staleConflict.version}
                onReloadLatest={() => void reloadLatestConflict()}
                onKeepDraft={keepDraftConflict}
                busy={save.isPending}
              />
            ) : null
          }
        />
      )}

      {staleNotice && <p className="alert alert-warn">{staleNotice}</p>}
      {!formOpen && submitError && <p className="alert alert-bad">{submitError}</p>}
      {actionError && <p className="alert alert-bad">{actionError}</p>}
      {notice && <p className="alert alert-warn">{notice}</p>}

      {/*
        列表（v3.0 `list-card`）：容器与 tbody 挂同一个 data-state，数据行 `r-row`、
        三行状态行常驻且带 `st-tr st-*`，显隐交给 `app-v013.css`；
        `.tf` 页脚在空 / 加载 / 错误态自动收起分页（`app-v30.css`）。
        分页走页码模式（D95）：后端回 `total`，页脚画「共 N 张 / 首上下末 / 条数」，
        可点的表头只限排序白名单里的单号 / 货款 / 开单时间三列。

        外面那层 `div`（稿子的 `#tbl`）不能省：`ui:dom` 比的是块序列，少一层就整体错位一条。
      */}
      <div>
        <div className="card list-card" data-state={listState}>
          <div className="tw">
            {/*
              列头照稿子 `orderTable()`（L1627）：单号 / 供应商 / 物料 / 数量 / 金额 / 状态 /
              负责人 / 日期，共 8 列。此前是「货款 / 开单时间 + 一个操作列」，少了两列、
              却多塞了三个行内按钮 —— 重做第一轮被打回的第二条就是这个。
              宽度靠 `.tw` 横向滚，不再挂 Tailwind 的 `min-w-[920px]`。
            */}
            <table>
              <thead>
                <tr>
                  <SortableHead field="orderNo" current={sort} order={order} onSort={handleSort}>
                    单号
                  </SortableHead>
                  <th>供应商</th>
                  <th>物料</th>
                  <th className="r">数量</th>
                  <SortableHead
                    field="totalAmount"
                    current={sort}
                    order={order}
                    onSort={handleSort}
                    className="r"
                  >
                    金额
                  </SortableHead>
                  <th>状态</th>
                  <th>负责人</th>
                  <SortableHead field="createdAt" current={sort} order={order} onSort={handleSort}>
                    日期
                  </SortableHead>
                </tr>
              </thead>
              <tbody data-state={listState}>
                {visibleRows.map((order, rowIndex) => (
                /*
                  整行可点进详情（稿子 `tr.r-row.click`）：行内不再放「详情 / 编辑 / 取消」，
                  编辑与取消都在详情面板里，列表只负责「找到并打开」。
                  键盘用户 Enter 同效，`tabIndex` 让行可以聚焦。
                */
                <tr
                  key={order.id}
                  className="r-row click"
                  /*
                    稿子给每行 `style="--i:${i}"`（`orderTable()` L1631），配合
                    `tbody tr { animation-delay: calc(var(--i, 0) * 28ms) }` 做逐行淡入。
                    缺了它十行同时出现，整片「啪」地闪一下；有了才是稿子的阶梯效果。
                    不是装饰：像素关在入场动画期间截图，同时出现与依次出现是两帧不同的画面。
                  */
                  style={{ '--i': rowIndex } as React.CSSProperties}
                  tabIndex={0}
                  onClick={() => setDetailId(order.id)}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter' || event.key === ' ') {
                      event.preventDefault();
                      setDetailId(order.id);
                    }
                  }}
                >
                  <td className="mono">
                    <b>{order.orderNo}</b>
                  </td>
                  <td>{order.supplierName}</td>
                  <td>{lineSummary(order, products)}</td>
                  <td className="r num">{qtySummary(order)}</td>
                  <td className="r num">{formatMoneyCompact(order.goodsAmount)}</td>
                  <td>
                    <StatusBadge status={order.status} />
                  </td>
                  <td>{handlerDisplay(order.handlerId)}</td>
                  <td className="mono muted">{formatDateOnly(order.createdAt)}</td>
                </tr>
              ))}
                {/*
                  三行状态行照稿子 `stateRows()`：**数据行之后**，顺序是「空 → 加载 → 错误」。
                  位置与顺序都不是随便定的 —— 稿子 `orderTable()` 是
                  `pageRows.map(...) + stateRows(...)`，即先数据行再状态行；三行同在一个
                  `tbody` 里、由 `.list-card[data-state]` 显隐。放在数据行之前时，
                  `ui:dom` 会看到「第一行是 st-empty」而稿子是数据行，逐节点全部错位。
                */}
                <tr className="st-tr st-empty">
                  <td colSpan={8}>
                    {hasFilter ? (
                      <ListEmpty
                        icon="filter"
                        title="没有符合条件的单据"
                        actionLabel="清除筛选"
                        actionIcon={null}
                        actionPrimary={false}
                        onAction={clearFilters}
                      />
                    ) : (
                      <ListEmpty
                        title="还没有采购单"
                        actionLabel={can('create') && companyIds.length > 0 ? '新建采购单' : undefined}
                        onAction={beginCreate}
                      />
                    )}
                  </td>
                </tr>
                <tr className="st-tr st-loading">
                  <td colSpan={8}>
                    <ListLoading />
                  </td>
                </tr>
                <tr className="st-tr st-error">
                  <td colSpan={8}>
                    <ListError
                      title="采购单加载失败"
                      error={list.error}
                      onRetry={() => void list.refetch()}
                    />
                  </td>
                </tr>
              </tbody>
            </table>
          </div>

          {/*
            页脚条照稿子（`.tf`）：左边「共 N 条 · 合计」，右边首 / 上 / 页码 / 下 / 末 + 条数。
            `total` 为 null 说明后端还走游标模式（老端点），这时不画分页——画了也点不动。
            非 filled 态整条分页由 `.list-card:not([data-state="filled"])` 收起，只留汇总。
          */}
          <div className="tf">
            <span>
              {/*
                稿子是一整串模板串「共 N 条 · 合计 」后面跟 `<b class="num">`。
                写成 `共 {n} 条 · 合计 <b>` 的话，JSX 会把它切成「共」「4」「条」
                「· 合计」好几个文本节点，`ui:dom` 比文本叶子时逐条对不上。
              */}
              {`共 ${total ?? rows.length} 条${goodsSum !== null ? ' · 合计 ' : ''}`}
              {goodsSum !== null ? <b className="num">{formatMoneyCompact(goodsSum)}</b> : null}
            </span>
            {totalPages !== null && (
              <ListPager
                page={page}
                totalPages={totalPages}
                pageSize={pageSize}
                onPage={setPage}
                onPageSize={(size) => {
                  setPageSize(size);
                  setPage(1);
                }}
                label="采购单分页"
              />
            )}
          </div>
        </div>
      </div>
      </div>

      {detailId !== null && (
        <>
          {detail.isPending && <p className="alert alert-info">正在加载采购单详情…</p>}
          {detail.error && <p className="alert alert-bad">{errorText(detail.error)}</p>}
          {detailOrder && (
            <DetailPanel
              order={detailOrder}
              products={products}
              handlerLabel={
                detailOrder.handlerId === meData?.employeeId
                  ? `${meData?.displayName ?? '本人'}（我）`
                  : employeeLabel(detailOrder.handlerId)
              }
              canCancel={can('delete')}
              canceling={cancelOrder.isPending}
              canComplete={can('approve')}
              completing={completeOrder.isPending}
              canUpdate={can('update')}
              canViewPrice={canViewPrice}
              canShip={can('ship')}
              canApprove={can('approve')}
              isOwnOrder={
                detailOrder.handlerId !== null && detailOrder.handlerId === meData?.employeeId
              }
              shipping={shipOrder.isPending}
              receiving={receiveOrder.isPending}
              revoking={revokingId === detailOrder.id}
              revokeBusy={revokeShip.isPending}
              revokeReason={revokeReason}
              revokeError={revokeError}
              onClose={() => setDetailId(null)}
              onEdit={() => beginEdit(detailOrder)}
              onCancel={() => askCancel(detailOrder)}
              onComplete={() => askComplete(detailOrder)}
              onShip={() => void withFreshDetail(detailOrder.id, openShipDialog)}
              onReceive={() => askReceive(detailOrder)}
              onStartRevoke={() => startRevoke(detailOrder)}
              onRevokeReasonChange={(value) => {
                setRevokeReason(value);
                setRevokeError(null);
              }}
              onCancelRevoke={() => {
                setRevokingId(null);
                setRevokeReason('');
                setRevokeError(null);
              }}
              onSubmitRevoke={() => submitRevoke(detailOrder)}
            />
          )}
        </>
      )}

      {shipTarget && (
        <ShipDialog
          order={shipTarget}
          productLabel={(productId) => productName(products, productId)}
          processors={processors}
          processorsError={processorsError}
          directions={shipDirections}
          errors={shipErrors}
          busy={shipOrder.isPending}
          onChange={(index, patch) =>
            setShipDirections((current) =>
              current.map((item, i) => (i === index ? { ...item, ...patch } : item)),
            )
          }
          onClose={() => {
            if (shipOrder.isPending) return;
            setShipTarget(null);
            setShipErrors([]);
          }}
          onSubmit={submitShip}
        />
      )}
    </section>
  );
}
