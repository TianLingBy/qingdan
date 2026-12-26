/**
 * 销售单 E 页面（`/sales-orders`，22 页 IA 第 5 页）。
 *
 * 视觉与字段对齐 `prototype.html` 的 `pages.e`：单号 / 客户 / 成交额 / 状态 / 经手，
 * 页头「+ 新建」开单，金额受「看价」权限控制（D27 / D79）；
 * 详情按 D24 内嵌「收款记录」块（退款是负数行，块内余额服务端算）。
 *
 * 与原型不同的地方，都是本批接口口径决定的：
 * - **商品行必须引用批次**（D22）：一行可引多批次，完成时按行内批次均分扣减（D72）；
 *   所以批次不是「附加信息」，是开单的硬门槛——没批次就没法出售；
 * - **售价低于加权平均批次成本会被服务端 422**（D20）：本批没有审批端点，
 *   页面如实展示服务端回的 `costFloor`，**不画「提交审批」的假按钮**；
 * - **完成会扣库存并生成 C 单草稿**（D72 / D19）：按钮带二次确认，不让人误点；
 * - 无看价权限时金额一律 `—`（D79），并且禁用「编辑」与「追加收款」——
 *   看不到原单价就改单、看不到金额就录收款，都会把钱账改错。
 */

import type {
  Customer,
  InventoryBatch,
  Product,
  SalesOrderDetail,
  SalesOrderStatus,
  SalesReceiptDirection,
} from '@qingdan/contracts';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { ApiError } from '../../api/client';
import { KpiStrip } from '../../components/KpiStrip';
import { ListPager } from '../../components/ListPager';
import { ListEmpty, ListError, ListLoading } from '../../components/ListStates';
import { PageAction, PageHeader } from '../../components/PageHeader';
import { StaleConflictNotice } from '../../components/StaleConflictNotice';
import { SuggestHint } from '../../components/SuggestHint';
import { Icon } from '../../components/icons/Icon';
import type { SuggestCandidate } from '../../components/masterdata-suggest-api';
import {
  DetailHead,
  DetailTrack,
  DetailMetaDot,
  DocMeta,
  DocPill,
  LinesFooter,
  type DocPillTone,
} from '../../components/OrderDetailUI';
import { allows, type ScopeAction } from '../../lib/access';
import { useOptionalActiveCompany } from '../../layouts/company-switcher';
import { resolveListState, type ListState } from '../../lib/list-state';
import { useCompanyLabel } from '../../lib/company-directory';
import { detailIdFromLocation } from '../../lib/detail-route';
import { useEmployeeLabel } from '../../lib/employee-directory';
import { orderEditBlockedText } from '../../lib/order-edit-guard';
import {
  describeWriteError,
  isStaleVersionError,
  recoverFromStaleVersion,
  staleActionRetryText,
  staleUnrecoveredText,
  staleVersionMergedText,
} from '../../lib/write-error';
import {
  MASKED_AMOUNT,
  cancelDisabledReason,
  formatMoney,
  formatMoneyCompact,
  formatQty,
  isPositiveNonZeroDecimal,
  sumDecimal,
} from '../../lib/decimal';
import { authApi, authKeys } from '../auth/auth-api';
import { extractIssues, masterdataApi, optionalText } from '../masterdata/masterdata-api';
import { PaymentRequestPanel } from './PaymentRequestPanel';
import {
  EMPTY_NEW_CUSTOMER,
  RECEIPT_METHODS,
  batchOptionLabel,
  buildCustomerDraft,
  feeAmountOf,
  lineAmountOf,
  nowLocalInput,
  orderTotalOf,
  receiptAmountText,
  salesApi,
  salesQueryKeys,
  signedReceiptAmount,
  sumNullable,
  toIsoDateTime,
  validateDraft,
  type NewCustomerFields,
  type SalesFeeDraft,
  type SalesLineDraft,
  type SalesOrderSort,
} from './sales-api';

/**
 * 状态色档（v0.13 `.st` 系列，选档规则见 `components/OrderDetailUI.tsx`）：
 * 进行中还要人干活 → `now`；已发货货在路上 → `transit`；已完成 → `ok`；已取消 → `cancel`。
 *
 * 原来这里是 Tailwind `bg-blue-50` / `bg-amber-50` 自拼色，同一个「已发货」在不同页
 * 会是不同深浅的琥珀 —— 换成 `.st` 之后六张单据页说的是同一种颜色。
 */
const STATUS_TONE: Readonly<Record<SalesOrderStatus, DocPillTone>> = {
  进行中: 'now',
  // D94：货已发出、等客户签收（签收走 sales.order.complete）。
  已发货: 'transit',
  已完成: 'ok',
  已取消: 'cancel',
};

/**
 * 状态统计片的排列顺序（稿子 `orderTools()` 的 `['bad','now','transit','ok','cancel']`）。
 * `已发货` 是 D94 新增的中间态（货已发出、等客户签收），不能漏——漏了它
 * 财务就筛不出发了货还没签收的单。
 *
 * **没有「待审批」这一档**：稿子的 `bad` 是「破下限待审批」，本仓破下限在保存时
 * 就被 422 挡回（D20 本批没有审批端点），库里不存在这个状态的单据。
 */
const SALES_STATUS_ORDER: readonly SalesOrderStatus[] = [
  '进行中',
  '已发货',
  '已完成',
  '已取消',
];

/** 状态轨道（稿子 `.track`）：发货与签收两个动作对应「已发货」一站（D94）；已取消在支路。 */
const SALES_STEPS = ['进行中', '已发货', '已完成'] as const;

const EMPTY_LINE: SalesLineDraft = { productId: '', batchIds: [], qty: '', unitPrice: '' };
const EMPTY_FEE: SalesFeeDraft = {
  feeName: '',
  qty: '1',
  unitPrice: '',
  amount: '',
  remark: '',
};

function errorText(error: unknown): string {
  return describeWriteError(error);
}

/**
 * 可排序表头（D95）。点一次切方向，再点换字段。
 *
 * 为什么排序要真发给服务端、不能只排当前页：一页只有 20 行，用户点「金额」是想看
 * **这批单里金额最大的**，不是「这 20 行里最大的」。假排序（只排前端拿到的数组）
 * 会让最大值藏在第 3 页看不见，而且看起来还挺正常——这比没有排序更糟。
 *
 * 稿子的排序表头是「`th.so` + 伪元素画 ↕ / ↑ / ↓」（`design/v3.0/index.html` L237–238），
 * 不是表头里再嵌一个自绘按钮：这里照稿子写，整格可点、可聚焦，方向由 class 表达。
 */
function SortableHead(props: {
  readonly field: SalesOrderSort;
  readonly current: SalesOrderSort;
  readonly order: 'asc' | 'desc';
  readonly onSort: (field: SalesOrderSort) => void;
  readonly className?: string;
  readonly children: React.ReactNode;
}) {
  const active = props.current === props.field;
  const ariaSort = active ? (props.order === 'asc' ? 'ascending' : 'descending') : 'none';
  const direction = active ? (props.order === 'asc' ? 'asc' : 'desc') : '';
  return (
    <th
      className={['so', direction, props.className].filter(Boolean).join(' ')}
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

/**
 * 列表用的日期：`2026/11/22`（到天）。
 *
 * 稿子的「日期」列只有年月日（`design/v3.0/index.html` 的 `o.date`），没有时分；
 * 原来这一列是 `11-19 08:12`，和稿子对不上，也让 8 列挤不进卡片。
 * 需要精确时间的地方（详情页头、收款记录）仍用 `formatDateTime`。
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
    // `zh-CN` 给的是 `2026/11/22`，稿子写的是 `2026-11-22`：差一个分隔符，肉眼很显眼。
    .replace(/\//g, '-');
}

function productLabel(products: readonly Product[], productId: string): string {
  const hit = products.find((item) => item.id === productId);
  return hit ? hit.name : `商品 ${shortId(productId)}`;
}

function batchLabel(batches: readonly InventoryBatch[], batchId: string): string {
  const hit = batches.find((item) => item.id === batchId);
  return hit ? hit.batchNo : `批次 ${shortId(batchId)}`;
}

function totalLineQty(lines: readonly { readonly qty: string }[]): string {
  return lines.length === 0 ? '0' : sumDecimal(lines.map((line) => line.qty));
}

/**
 * 列表「商品」列：一单可能多行多商品。
 *
 * 只写首行商品名会让人以为整单就这一种货（视觉稿的样例数据恰好都是单行单商品）；
 * 全列出来又会把「操作」列挤出卡片。折中：首行名 + 「等 N 种」，
 * N 取**不同商品数**而不是行数——同一商品两行仍然只有一种货。
 */
function orderProductSummary(
  products: readonly Product[],
  lines: readonly { readonly productId: string }[],
): string {
  const first = lines[0];
  if (!first) return '—';
  const distinct = new Set(lines.map((line) => line.productId)).size;
  const label = productLabel(products, first.productId);
  return distinct > 1 ? `${label} 等 ${distinct} 种` : label;
}

function StatusBadge({ status }: { status: SalesOrderStatus }) {
  return <DocPill label={status} tone={STATUS_TONE[status] ?? 'cancel'} />;
}

// ============================ 开单 / 改单表单 ============================

/**
 * 开单现场建档的内联小表单（D100「静默建档」）。
 *
 * 为什么单独一个组件：它要在本仓「不带 jsdom」的测试里能被静态渲染断言
 * （`OrderForm` 未导出且 props 二十多个，为一条断言造二十个 mock 不值），
 * 而且「保存后才建档、界面不提示」这条口径集中在这里，读的时候不用翻整张表单。
 *
 * 字段只收「开单现场能知道」的四个（名称 + 联系人 + 电话 + 账期），其余留给主数据页补。
 */
export function NewCustomerInlineForm({
  fields,
  onChange,
  companyId,
  onPickExisting,
}: {
  readonly fields: NewCustomerFields;
  readonly onChange: (patch: Partial<NewCustomerFields>) => void;
  /** 当前单据公司：建档防重查询的必传参数（D99，漏传 422）。 */
  readonly companyId: string;
  /** 点了「已有相同客户」的候选：调用方改回从下拉里选这条档案。 */
  readonly onPickExisting: (candidate: SuggestCandidate) => void;
}) {
  return (
    <div className="form-sec">
      <div className="form-sec-b fm c4">
        <label>
          <span>客户名称（必填）</span>
          <input
            aria-label="新建客户名称"
            value={fields.name}
            onChange={(event) => onChange({ name: event.target.value })}
          />
        </label>
        <label>
          <span>联系人（选填）</span>
          <input
            aria-label="新建客户联系人"
            value={fields.contactName}
            onChange={(event) => onChange({ contactName: event.target.value })}
          />
        </label>
        <label>
          <span>电话（选填）</span>
          <input
            aria-label="新建客户电话"
            value={fields.contactPhone}
            onChange={(event) => onChange({ contactPhone: event.target.value })}
          />
        </label>
        <label>
          <span>账期天数（选填）</span>
          <input
            aria-label="新建客户账期"
            inputMode="numeric"
            placeholder="留空 = 现结"
            value={fields.creditTermDays}
            onChange={(event) => onChange({ creditTermDays: event.target.value })}
          />
        </label>
        {/*
          开单联想（#431 必做点 7）：边打名字边问「是不是已经有这条档案」。

          `SuggestHint` 与请求层（`masterdata-suggest-api`）早就写好了，此前这里只有
          `import` 与两个空转的 props（`companyId` / `onPickExisting` 收进来没用）——
          于是「新建客户」这条路上，打完名字也没有任何提示，用户很可能为一个已有档案
          再建一份（D99 防重就是为这个）。命中候选点一下即转回「从已有客户里选」。

          `w` 是 `.fm > .w` 的通栏类：提示条要占满整行，挤在 1/4 格里读不全。
          没有候选时 `SuggestHint` 自己返回 `null`，这一层高度为 0，不影响排版。
        */}
        <div className="w">
          <SuggestHint
            kind="customer"
            name={fields.name}
            companyId={companyId}
            onPick={onPickExisting}
          />
        </div>
      </div>
    </div>
  );
}

interface OrderFormProps {
  readonly editing: SalesOrderDetail | null;
  readonly companyIds: readonly string[];
  readonly customers: readonly Customer[];
  readonly customersError: string | null;
  readonly products: readonly Product[];
  readonly batches: readonly InventoryBatch[];
  readonly batchesError: string | null;
  readonly handlerName: string;
  readonly companyId: string;
  readonly customerId: string;
  /**
   * 开单现场建档（D100）：打开后客户不再从下拉里选，改为填一份最小草档，
   * 随单据一起提交；服务端在同一事务里先建客户再建单。
   */
  readonly newCustomerOpen: boolean;
  readonly newCustomer: NewCustomerFields;
  readonly onNewCustomerToggle: (open: boolean) => void;
  readonly onNewCustomerChange: (patch: Partial<NewCustomerFields>) => void;
  /** 草档里打了名字、命中已有客户：改回从下拉里选这条档案（D99）。 */
  readonly onNewCustomerPick: (candidate: SuggestCandidate) => void;
  readonly lines: readonly SalesLineDraft[];
  readonly fees: readonly SalesFeeDraft[];
  readonly busy: boolean;
  readonly errors: readonly string[];
  readonly serverIssues: readonly { path: string; message: string }[];
  readonly onCompanyChange: (value: string) => void;
  readonly onCustomerChange: (value: string) => void;
  readonly onLineChange: (index: number, patch: Partial<SalesLineDraft>) => void;
  readonly onAddLine: () => void;
  readonly onRemoveLine: (index: number) => void;
  readonly onFeeChange: (index: number, patch: Partial<SalesFeeDraft>) => void;
  readonly onAddFee: () => void;
  readonly onRemoveFee: (index: number) => void;
  readonly onSubmit: (event: FormEvent) => void;
  readonly onCancel: () => void;
  readonly formNotice?: string | null;
  readonly conflictNotice?: ReactNode;
  readonly submitDisabled?: boolean;
}

export function OrderForm({
  editing,
  companyIds,
  customers,
  customersError,
  products,
  batches,
  batchesError,
  handlerName,
  companyId,
  customerId,
  newCustomerOpen,
  newCustomer,
  onNewCustomerToggle,
  onNewCustomerChange,
  onNewCustomerPick,
  lines,
  fees,
  busy,
  errors,
  serverIssues,
  onCompanyChange,
  onCustomerChange,
  onLineChange,
  onAddLine,
  onRemoveLine,
  onFeeChange,
  onAddFee,
  onRemoveFee,
  onSubmit,
  onCancel,
  formNotice = null,
  conflictNotice = null,
  submitDisabled = false,
}: OrderFormProps) {
  const companyLabel = useCompanyLabel();
  const lineTotal = sumDecimal(lines.map((line) => lineAmountOf(line)));
  const feeTotal = sumDecimal(fees.map((fee) => feeAmountOf(fee)));
  const total = orderTotalOf(lines, fees);

  const batchesOf = (productId: string) =>
    batches.filter((batch) => batch.productId === productId);

  return (
    <form onSubmit={onSubmit} className="form-card">
      <div className="form-head">
        <h2>{editing ? `编辑销售单 ${editing.orderNo}` : '新建销售单'}</h2>
      </div>

      <div className="fm c4">
        <label>
          <span>所属公司</span>
          <select
            value={companyId}
            onChange={(event) => onCompanyChange(event.target.value)}
            disabled={editing !== null}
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
          <span>客户</span>
          {newCustomerOpen ? (
            <p className="fm-readonly">
              开单时新建：
              <b className="cell-clip">
                {newCustomer.name.trim() === '' ? '在下方填名称' : newCustomer.name.trim()}
              </b>
            </p>
          ) : (
            <select
              required
              value={customerId}
              onChange={(event) => onCustomerChange(event.target.value)}
            >
              <option value="">请选择客户</option>
              {customers.map((customer) => (
                <option key={customer.id} value={customer.id}>
                  {customer.name}
                </option>
              ))}
              {customerId.length > 0 && !customers.some((item) => item.id === customerId) && (
                <option value={customerId}>{`客户 ${shortId(customerId)}（已停用或不可见）`}</option>
              )}
            </select>
          )}
        </label>
        {/* 经手人 = 当前登录人，改不了；用只读块而不是输入框 */}
        <label>
          <span>经手人</span>
          <p className="fm-readonly">{handlerName}</p>
        </label>
        <label>
          <span>单据合计（预览）</span>
          <p className="fm-readonly mono">{formatMoney(total)}</p>
        </label>
      </div>

      {/**
       * 开单现场建档（D100）：只能开单时用，编辑已有单据换客户得去主数据页选已有档案
       * ——改单顺带建新客户会让「这张单原来卖给谁」无从追溯。
       */}
      {editing === null && (
        <div className="form-stack">
          <button
            type="button"
            onClick={() => onNewCustomerToggle(!newCustomerOpen)}
            className="btn sm form-add"
          >
            {newCustomerOpen ? '取消新建，改从已有客户里选' : '+ 新建客户'}
          </button>
          {newCustomerOpen && (
            <NewCustomerInlineForm
              fields={newCustomer}
              onChange={onNewCustomerChange}
              companyId={companyId}
              onPickExisting={onNewCustomerPick}
            />
          )}
        </div>
      )}

      {(customers.length === 0 || products.length === 0 || batches.length === 0) && (
        <div className="alert alert-warn alert-sm">
          {customers.length === 0 && (
            <p>
              {customersError ??
                '本公司还没有可选客户：先去「主数据 → 客户」新增，或当前身份没有 customer.read。'}
            </p>
          )}
          {products.length === 0 && (
            <p>还没有可选商品：先去「主数据 → 商品资料」新增，或当前身份没有 product.read。</p>
          )}
          {batches.length === 0 && (
            <p>
              {batchesError ??
                '本公司还没有可用批次，请先完成采购入库或加工入库。'}
            </p>
          )}
        </div>
      )}

      <div className="form-stack">
        <div className="form-head">
          <h3 className="form-title">商品明细</h3>
          <span className="detail-why">
            行合计 <b className="mono">{formatMoney(lineTotal)}</b>
          </span>
        </div>

        <div className="ln">
          <table>
            <thead>
              <tr>
                <th>商品</th>
                <th className="num">数量</th>
                <th className="num">单价（售价）</th>
                <th className="num">金额</th>
                <th>引用批次</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {lines.map((line, index) => {
                const candidates = batchesOf(line.productId);
                const available = candidates.filter(
                  (batch) => !line.batchIds.includes(batch.id),
                );
                return (
                  <tr key={index} className="vtop">
                    <td>
                      <select
                        required
                        value={line.productId}
                        onChange={(event) =>
                          onLineChange(index, { productId: event.target.value, batchIds: [] })
                        }
                        className="ipt"
                      >
                        <option value="">请选择商品</option>
                        {products.map((product) => (
                          <option key={product.id} value={product.id}>
                            {product.name}
                            {product.specification ? `（${product.specification}）` : ''}
                          </option>
                        ))}
                      </select>
                    </td>
                    <td>
                      <input
                        required
                        inputMode="decimal"
                        value={line.qty}
                        onChange={(event) => onLineChange(index, { qty: event.target.value })}
                        placeholder="0"
                        className="ipt"
                      />
                    </td>
                    <td>
                      <input
                        required
                        inputMode="decimal"
                        value={line.unitPrice}
                        onChange={(event) =>
                          onLineChange(index, { unitPrice: event.target.value })
                        }
                        placeholder="0"
                        className="ipt"
                      />
                    </td>
                    <td className="mono">{formatMoney(lineAmountOf(line))}</td>
                    <td>
                      <div className="chip-row">
                        {line.batchIds.map((batchId) => (
                          <span key={batchId} className="chip">
                            <span className="mono">{batchLabel(batches, batchId)}</span>
                            <button
                              type="button"
                              aria-label={`移除批次 ${batchLabel(batches, batchId)}`}
                              onClick={() =>
                                onLineChange(index, {
                                  batchIds: line.batchIds.filter((id) => id !== batchId),
                                })
                              }
                              className="chip-x"
                            >
                              ×
                            </button>
                          </span>
                        ))}
                        {line.productId.length === 0 ? (
                          <span className="chip-none">先选商品，再挑批次</span>
                        ) : candidates.length === 0 ? (
                          <span className="chip-none text-warn">
                            该商品暂无可用批次，先在 A / B 单里入库
                          </span>
                        ) : available.length === 0 ? (
                          <span className="chip-none">已引用全部可选批次</span>
                        ) : (
                          <select
                            aria-label={`第 ${index + 1} 行添加批次`}
                            value=""
                            onChange={(event) => {
                              if (!event.target.value) return;
                              onLineChange(index, {
                                batchIds: [...line.batchIds, event.target.value],
                              });
                            }}
                            className="ipt"
                          >
                            <option value="">+ 添加批次</option>
                            {available.map((batch) => (
                              <option key={batch.id} value={batch.id}>
                                {batchOptionLabel(batch)}
                              </option>
                            ))}
                          </select>
                        )}
                      </div>
                    </td>
                    <td className="row-acts">
                      <button
                        type="button"
                        onClick={() => onRemoveLine(index)}
                        disabled={lines.length <= 1}
                        className="btn btn-row"
                      >
                        删除
                      </button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>

        <button type="button" onClick={onAddLine} className="btn form-add">
          + 加一行商品
        </button>
      </div>


      <div className="form-stack">
        <div className="form-head">
          <h3 className="form-title">费用明细（选填）</h3>
          <span className="detail-why">
            合计 <b className="mono">{formatMoney(feeTotal)}</b>
          </span>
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
                  <th className="num">金额</th>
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
                        onChange={(event) =>
                          onFeeChange(index, { feeName: event.target.value })
                        }
                        placeholder="运费 / 包装费"
                        className="ipt"
                      />
                    </td>
                    <td>
                      <input
                        required
                        inputMode="decimal"
                        value={fee.qty}
                        onChange={(event) => onFeeChange(index, { qty: event.target.value })}
                        className="ipt"
                      />
                    </td>
                    <td>
                      <input
                        required
                        inputMode="decimal"
                        value={fee.unitPrice}
                        onChange={(event) =>
                          onFeeChange(index, { unitPrice: event.target.value })
                        }
                        className="ipt"
                      />
                    </td>
                    <td>
                      <input
                        readOnly
                        value={feeAmountOf(fee)}
                        aria-label={`第 ${index + 1} 行费用金额`}
                        className="ipt"
                      />
                    </td>
                    <td>
                      <input
                        value={fee.remark}
                        onChange={(event) => onFeeChange(index, { remark: event.target.value })}
                        maxLength={255}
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

        <button type="button" onClick={onAddFee} className="btn form-add">
          + 加一行费用
        </button>
      </div>

      <div className="sum-bar">
        <span>
          商品行 <b>{formatMoney(lineTotal)}</b>
        </span>
        <span>
          费用 <b>{formatMoney(feeTotal)}</b>
        </span>
        <span>
          单据合计 <b>{formatMoney(total)}</b>
        </span>
      </div>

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
              · {issue.path && <code className="mono">{issue.path}</code>} {issue.message}
            </li>
          ))}
        </ul>
      )}

      {formNotice && (
        <p className="alert alert-warn alert-sm" role="status">
          {formNotice}
        </p>
      )}
      {conflictNotice}

      <div className="detail-acts">
        <button type="submit" disabled={busy || submitDisabled} className="btn btn-primary">
          {busy ? '提交中…' : editing ? '保存修改' : '开单'}
        </button>
        <button type="button" onClick={onCancel} className="btn">
          取消
        </button>
      </div>
    </form>
  );
}

// ============================ 收款记录块 ============================

interface ReceiptBlockProps {
  readonly orderId: string;
  readonly receipts: SalesOrderDetail['receipts'];
  readonly balance: string | null;
  readonly canViewPrice: boolean;
  readonly canAdd: boolean;
  /**
   * `payment.create`（#101 发起收款）。与 `canAdd` 是两件事：`canAdd` 是 `sales.update`
   * （线下补录收款行），这个是把二维码给客户去扫码付。能补录不等于能收钱 ——
   * 同 D85 把「出库」与「认收入」拆开的理由。
   */
  readonly canCreatePayment: boolean;
  readonly status: SalesOrderStatus;
  readonly onError: (message: string) => void;
  /** 扫码收款入账后让详情重拉（余额/收款记录/状态都可能变）。 */
  readonly onRefresh: () => void;
}

function ReceiptBlock({
  orderId,
  receipts,
  balance,
  canViewPrice,
  canAdd,
  canCreatePayment,
  status,
  onError,
  onRefresh,
}: ReceiptBlockProps) {
  const queryClient = useQueryClient();
  const [open, setOpen] = useState(false);
  const [payOpen, setPayOpen] = useState(false);
  const [direction, setDirection] = useState<SalesReceiptDirection>('收款');
  const [amount, setAmount] = useState('');
  const [method, setMethod] = useState<(typeof RECEIPT_METHODS)[number]>('线下转账');
  const [occurredAt, setOccurredAt] = useState(nowLocalInput);
  const [remark, setRemark] = useState('');
  const [localError, setLocalError] = useState<string | null>(null);

  const create = useMutation({
    mutationFn: () =>
      salesApi.createReceipt(orderId, {
        direction,
        amount: signedReceiptAmount(direction, amount),
        method,
        occurredAt: toIsoDateTime(occurredAt),
        remark: optionalText(remark) ?? null,
      }),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: salesQueryKeys.detail(orderId) });
      await queryClient.invalidateQueries({ queryKey: ['sales-orders', 'list'] });
      setOpen(false);
      setAmount('');
      setRemark('');
      setLocalError(null);
    },
    onError: (error) => onError(describeWriteError(error, '追加收款失败，请稍后重试')),
  });

  const submit = (event: FormEvent) => {
    event.preventDefault();
    /**
     * D54：金额是 decimal 字符串，校验不能过 Number——`Number('0.0000001') !== 0` 会放行，
     * 但入库按 numeric(18,6) 会截成 0。`isPositiveNonZeroDecimal` 走 BigInt 定点，安全。
     */
    if (!isPositiveNonZeroDecimal(amount.trim())) {
      setLocalError('金额必须是大于 0 的数字（退款也填正数，系统按负数行追加）');
      return;
    }
    setLocalError(null);
    create.mutate();
  };

  return (
    <section className="form-sec">
      {/* 标题条：`form-head` 只用来把「收款记录」与「块内余额」挤在一起（它本身 space-between，
          但这一组是 auto 宽、没有多余空间，等于左对齐 + gap 8），右侧另起一组按钮。 */}
      <div className="form-sec-h">
        <div className="form-head">
          <h3>收款记录</h3>
          <span className="detail-why">
            块内余额{' '}
            <b className="mono">{balance === null ? MASKED_AMOUNT : formatMoney(balance)}</b>
          </span>
        </div>
        {(canAdd || canCreatePayment) && status !== '已取消' && (
          <div className="detail-tools">
            {/*
              扫码收款与线下补录并列但不混：一个让客户自己付、一个由操作员录入已发生的钱。
              两道权限（`payment.create` / `sales.update`）各自判、各自置灰 ——
              用 `canAdd || canCreatePayment` 作为是否渲染的依据，否则「有收款权没改单权」
              的人会连按钮都看不见。
            */}
            <button
              type="button"
              onClick={() => setPayOpen((value) => !value)}
              disabled={!canCreatePayment}
              title={canCreatePayment ? undefined : '发起收款需要 payment.create 权限'}
              className="btn btn-row"
            >
              {payOpen ? '收起收款码' : '+ 发起扫码收款'}
            </button>
            <button
              type="button"
              onClick={() => setOpen((value) => !value)}
              disabled={!canAdd}
              title={canAdd ? undefined : '追加收款需要 sales.update 权限'}
              className="btn btn-row"
            >
              {open ? '收起' : '+ 追加收款 / 退款'}
            </button>
          </div>
        )}
      </div>

      <div className="form-sec-b form-stack">
        {payOpen && canCreatePayment && status !== '已取消' && (
          <PaymentRequestPanel
            orderId={orderId}
            canCreate={canCreatePayment}
            canViewPrice={canViewPrice}
            onClose={() => setPayOpen(false)}
            onPaid={onRefresh}
            onError={onError}
          />
        )}

        {!canViewPrice && (
          <p className="detail-why text-warn">无看价权限，不能追加收款。</p>
        )}
        {canViewPrice && !canAdd && (
          <p className="detail-why">当前身份只能查看收款台账。</p>
        )}
        {canViewPrice && canAdd && status === '已取消' && (
          <p className="detail-why">已取消的销售单不可追加收款或退款。</p>
        )}

        {receipts.length === 0 ? (
          <p className="detail-why">还没有收款记录。</p>
        ) : (
          <div className="ln">
            <table>
              <thead>
                <tr>
                  <th>方向</th>
                  <th className="num">金额</th>
                  <th>方式</th>
                  <th>发生时间</th>
                  <th>备注</th>
                </tr>
              </thead>
              <tbody>
                {receipts.map((receipt) => (
                  <tr key={receipt.id}>
                    <td>
                      <span className={`st ${receipt.direction === '退款' ? 'warn' : 'ok'}`}>
                        {receipt.direction}
                      </span>
                    </td>
                    <td className="num">
                      {canViewPrice && receipt.amount !== null
                        ? formatMoney(receiptAmountText(receipt.direction, receipt.amount))
                        : MASKED_AMOUNT}
                    </td>
                    <td>{receipt.method}</td>
                    <td className="cell-muted">{formatDateTime(receipt.occurredAt)}</td>
                    <td className="cell-muted">{receipt.remark ?? '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}

        {open && canAdd && canViewPrice && status !== '已取消' && (
          <div className="form-sec">
            <form onSubmit={submit} className="form-sec-b form-stack">
              <div className="fm c4">
                <label>
                  <span>方向</span>
                  <select
                    value={direction}
                    onChange={(event) => {
                      const next = event.target.value as SalesReceiptDirection;
                      setDirection(next);
                      setMethod(next === '退款' ? '原路退款' : '线下转账');
                    }}
                  >
                    <option value="收款">收款</option>
                    <option value="退款">退款</option>
                  </select>
                </label>
                <label>
                  <span>金额（填正数）</span>
                  <input
                    required
                    inputMode="decimal"
                    value={amount}
                    onChange={(event) => setAmount(event.target.value)}
                    placeholder="0.00"
                  />
                </label>
                <label>
                  <span>方式</span>
                  <select
                    value={method}
                    onChange={(event) => setMethod(event.target.value as typeof method)}
                  >
                    {RECEIPT_METHODS.map((item) => (
                      <option key={item} value={item}>
                        {item}
                      </option>
                    ))}
                  </select>
                </label>
                <label>
                  <span>发生时间</span>
                  <input
                    required
                    type="datetime-local"
                    value={occurredAt}
                    onChange={(event) => setOccurredAt(event.target.value)}
                  />
                </label>
                <label className="w">
                  <span>备注（选填）</span>
                  <input
                    value={remark}
                    onChange={(event) => setRemark(event.target.value)}
                    maxLength={200}
                  />
                </label>
              </div>

              <div className="detail-acts">
                <button type="submit" disabled={create.isPending} className="btn btn-primary">
                  {create.isPending ? '提交中…' : direction === '退款' ? '追加退款行' : '追加收款行'}
                </button>
                {localError && <span className="detail-why text-warn">{localError}</span>}
              </div>
            </form>
          </div>
        )}
      </div>
    </section>
  );
}

// ============================ 详情面板 ============================

interface DetailPanelProps {
  readonly order: SalesOrderDetail;
  readonly products: readonly Product[];
  readonly batches: readonly InventoryBatch[];
  readonly canViewPrice: boolean;
  readonly canUpdate: boolean;
  readonly canShip: boolean;
  readonly canComplete: boolean;
  readonly canCancel: boolean;
  /** `payment.create`（#101 扫码收款），与 `canUpdate` 不是一回事。 */
  readonly canCreatePayment: boolean;
  /** D106：当前登录人是本单经手人时，各动作按后端规则各自放行（追加收款除外）。 */
  readonly isOwnOrder?: boolean;
  readonly busy: boolean;
  readonly onClose: () => void;
  readonly onEdit: () => void;
  readonly onShip: () => void;
  readonly onComplete: () => void;
  readonly onCancel: () => void;
  readonly onPrint: () => void;
  /** 扫码收款入账后重拉详情。 */
  readonly onRefresh: () => void;
  readonly onError: (message: string) => void;
}

export function DetailPanel({
  order,
  products,
  batches,
  canViewPrice,
  canUpdate,
  canShip,
  canComplete,
  canCancel,
  canCreatePayment,
  isOwnOrder = false,
  busy,
  onClose,
  onEdit,
  onShip,
  onComplete,
  onCancel,
  onPrint,
  onRefresh,
  onError,
}: DetailPanelProps) {
  const employeeLabel = useEmployeeLabel();
  const lineTotal = sumNullable(order.lines.map((line) => line.amount));
  const feeTotal = sumNullable(order.fees.map((fee) => fee.amount));
  const cancelReason = cancelDisabledReason(order.cancelable.reason);
  // D106：每个动作各自是「该动作 scope 或本单经手人」，不互相借用。
  const mayUpdate = canUpdate || isOwnOrder;
  const mayShip = canShip || isOwnOrder;
  const mayComplete = canComplete || isOwnOrder;
  const mayCancel = canCancel || isOwnOrder;
  /**
   * 详情面板的「编辑」要和列表行同一把尺子（#261 同型缺陷）：
   * 列表行判了 `sales.update`，这里原先只判了看价与状态，于是「按钮点得动，保存才 403」。
   */
  const editBlocked = orderEditBlockedText({
    domain: 'sales',
    canUpdate: mayUpdate,
    canViewPrice,
    status: order.status,
  });

  return (
    <section className="card detail">
      <DetailHead
        docLabel="销售单"
        orderNo={order.orderNo}
        pill={<StatusBadge status={order.status} />}
        meta={
          <>
            <span>{order.customerName}</span>
            <DetailMetaDot />
            <span>经手 {employeeLabel(order.handlerId)}</span>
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
      <DetailTrack steps={SALES_STEPS} current={order.status} />

      {/*
        明细列序把「引用批次」挪到商品后面：批次是这一行的来源（D22 一行可引多批次），
        贴着商品读才顺；也为了把 `LinesFooter` 的合计放到最后一列「金额」下面 ——
        合计落在「引用批次」列下会被读成批次的数量。
      */}
      <div className="ln">
        <table>
          <thead>
            <tr>
              <th>商品</th>
              <th>引用批次</th>
              <th className="num">数量</th>
              <th className="num">单价</th>
              <th className="num">金额</th>
            </tr>
          </thead>
          <tbody>
            {order.lines.map((line, index) => (
              <tr key={`${line.productId}-${index}`}>
                <td>{productLabel(products, line.productId)}</td>
                <td>
                  <div className="chip-row">
                    {line.batchIds.map((batchId) => (
                      <span key={batchId} className="chip chip-static">
                        <span className="mono">{batchLabel(batches, batchId)}</span>
                      </span>
                    ))}
                  </div>
                </td>
                <td className="num">{formatQty(line.qty)}</td>
                <td className="num">
                  {canViewPrice ? formatMoney(line.unitPrice) : MASKED_AMOUNT}
                </td>
                <td className="num">
                  {canViewPrice ? formatMoney(line.amount) : MASKED_AMOUNT}
                </td>
              </tr>
            ))}
          </tbody>
          <LinesFooter
            colSpan={4}
            note={`共 ${order.lines.length} 行 · 数量合计 ${formatQty(totalLineQty(order.lines))}`}
            sum={canViewPrice ? formatMoney(lineTotal) : MASKED_AMOUNT}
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
                  <td className="num">
                    {canViewPrice ? formatMoney(fee.unitPrice) : MASKED_AMOUNT}
                  </td>
                  <td className="cell-muted">{fee.remark ?? '—'}</td>
                  <td className="num">
                    {canViewPrice ? formatMoney(fee.amount) : MASKED_AMOUNT}
                  </td>
                </tr>
              ))}
            </tbody>
            <LinesFooter
              colSpan={4}
              note={`共 ${order.fees.length} 行费用`}
              sum={canViewPrice ? formatMoney(feeTotal) : MASKED_AMOUNT}
            />
          </table>
        </div>
      )}

      <DocMeta
        columns={3}
        items={[
          { label: '客户', value: order.customerName },
          { label: '经手', value: employeeLabel(order.handlerId) },
          { label: '数量合计', mono: true, value: formatQty(totalLineQty(order.lines)) },
          {
            label: '商品合计',
            mono: true,
            value: canViewPrice ? formatMoney(lineTotal) : MASKED_AMOUNT,
          },
          {
            label: '费用合计',
            mono: true,
            value: canViewPrice ? formatMoney(feeTotal) : MASKED_AMOUNT,
          },
          {
            label: '单据合计',
            mono: true,
            tone: 'money',
            value: canViewPrice ? formatMoney(order.totalAmount) : MASKED_AMOUNT,
          },
          {
            label: '收款余额',
            mono: true,
            value: canViewPrice ? formatMoney(order.receiptBalance) : MASKED_AMOUNT,
          },
          { label: '开单时间', mono: true, value: formatDateTime(order.createdAt) },
          { label: '最近更新', mono: true, value: formatDateTime(order.updatedAt) },
        ]}
      />

      <ReceiptBlock
        orderId={order.id}
        receipts={order.receipts}
        balance={order.receiptBalance}
        canViewPrice={canViewPrice}
        canAdd={canUpdate}
        canCreatePayment={canCreatePayment}
        status={order.status}
        onError={onError}
        onRefresh={onRefresh}
      />

      {/*
        按钮常驻 + 禁用 + 说原因（D85：能改单不等于能出库，只有 sales.update 时「发货」
        仍在但置灰，并写明缺 sales.ship）—— 与 A / B 页「按状态分段画」不同，
        这里两个动作是同一批货的两步，并排才看得出「先发货再签收」。
        主色只给当前状态该做的那一个，避免出现两个同等重要的按钮。
      */}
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
        <button
          type="button"
          onClick={onShip}
          disabled={order.status !== '进行中' || !mayShip || busy}
          title={
            !mayShip
              ? '当前身份没有 sales.ship 权限'
              : order.status !== '进行中'
                ? '仅「进行中」状态的销售单可发货'
                : undefined
          }
          className={order.status === '进行中' && mayShip ? 'btn btn-p' : 'btn'}
        >
          发货
        </button>
        {/*
          签收单独一个按钮（D94）：发货只让货走出去，签收才认收入、才生成结算草稿。
          两个动作的权限不同（sales.ship / sales.approve），合并会把「谁发的货」与
          「谁确认的收入」压成同一件事。
        */}
        <button
          type="button"
          onClick={onComplete}
          disabled={order.status !== '已发货' || !mayComplete || busy}
          title={
            !mayComplete
              ? '当前身份没有 sales.approve 权限'
              : order.status !== '已发货'
                ? '仅「已发货」状态的销售单可签收'
                : undefined
          }
          className={order.status === '已发货' && mayComplete ? 'btn btn-p' : 'btn'}
        >
          客户签收
        </button>
        <button
          type="button"
          onClick={onPrint}
          title={canViewPrice ? undefined : '无看价权限：打印件上的金额是「—」（D79），不会印出具体金额'}
          className="btn"
        >
          打印客户联
        </button>
        <button
          type="button"
          onClick={onCancel}
          disabled={!order.cancelable.allowed || !mayCancel || busy}
          className="btn danger act-end"
        >
          取消销售单
        </button>

        {/* 禁用原因说出口（不能只挂 title）：与采购 / 加工同口径，跟在按钮同一行 */}
        {cancelReason && <span className="detail-why">{cancelReason}</span>}
        {editBlocked && <span className="detail-why">{editBlocked}</span>}
        {!mayCancel && order.cancelable.allowed && (
          <span className="detail-why">当前身份无取消权限</span>
        )}
        {!mayShip && order.status === '进行中' && (
          <span className="detail-why">当前身份没有 sales.ship 权限</span>
        )}
        {!mayComplete && order.status === '已发货' && (
          <span className="detail-why">签收需要 sales.approve 权限</span>
        )}
      </div>
    </section>
  );
}

// ============================ 页面 ============================

export function SalesOrdersPage() {
  // 顶栏公司切换器是全局筛选：选中哪家，列表就只看哪家（空串 = 全部公司）。
  const activeCompanyId = useOptionalActiveCompany()?.companyId ?? '';
  /** 列表「经手」列要姓名不要 id 前缀；与详情共用同一册姓名簿（5 分钟缓存，不额外拉）。 */
  const employeeLabel = useEmployeeLabel();
  const queryClient = useQueryClient();
  const me = useQuery({ queryKey: authKeys.me, queryFn: authApi.me });
  const meData = me.data;
  const can = (action: ScopeAction) => allows(meData?.scope, 'sales', action);
  const canViewPrice = can('view_price');
  const companyIds = meData?.companyIds ?? [];

  const [status, setStatus] = useState<'' | SalesOrderStatus>('');
  /**
   * 看谁的（D106）。空串 = 不传参数，由服务端按权限定。
   *
   * 只在有 `sales.read_all` 时给这个开关 —— 没权限的人拿到一个切不动的下拉框
   * 比没有更糟：他会以为「全部」里应该有别人的单，只是自己点不动。
   */
  const [scopeFilter, setScopeFilter] = useState<'' | 'mine' | 'all'>('');
  /**
   * 经手人筛选（稿子 `select.sel`）。`SalesOrderListQuerySchema` 没有 `handlerId` 参数，
   * 所以它筛的是**本页已加载的行**，不是服务端全量 —— 控件 `title` 里写明了。
   * 值是姓名（下拉选项就来自 `employeeLabel()`），空串 = 不筛。
   */
  const [handlerFilter, setHandlerFilter] = useState('');
  const [keyword, setKeyword] = useState('');
  /**
   * 页码模式（D95）。原来是 `cursors: (string|null)[]` + `pageIndex` 的游标栈：
   * 游标模式下「上一页」得靠回退栈、页码只能显示「第 N 页」而不知道总页数。
   * 现在后端给 `total`，页码条能画 `1 / 12 页`，也能直接跳。
   */
  const [page, setPage] = useState(1);
  /**
   * 每页条数由用户在页脚选（v3.0 `.pager` 的 10/20/50）。改条数回第 1 页：
   * 原来停在第 5 页是因为 20 条/页，换 50 条后总页数可能只剩 2 页，直接超界。
   */
  const [pageSize, setPageSize] = useState(20);
  const [sort, setSort] = useState<SalesOrderSort>('createdAt');
  const [order, setOrder] = useState<'asc' | 'desc'>('desc');

  const [formOpen, setFormOpen] = useState(false);
  const [editing, setEditing] = useState<SalesOrderDetail | null>(null);
  const [formCompanyId, setFormCompanyId] = useState('');
  const [formCustomerId, setFormCustomerId] = useState('');
  /**
   * 开单现场建档（D100）：`newCustomerOpen` 打开后客户不选下拉，改为填草档。
   *
   * 两个状态分开而不是「草档为空 = 没打开」：用户点了「+ 新建客户」但还没填名称时，
   * 提交要报「请填客户名称」；没打开时提交要报「请选择客户」。合成一个状态这两句就分不清。
   */
  const [newCustomerOpen, setNewCustomerOpen] = useState(false);
  const [newCustomer, setNewCustomer] = useState<NewCustomerFields>({ ...EMPTY_NEW_CUSTOMER });
  const [lines, setLines] = useState<SalesLineDraft[]>([{ ...EMPTY_LINE }]);
  const [fees, setFees] = useState<SalesFeeDraft[]>([]);
  const [clientErrors, setClientErrors] = useState<string[]>([]);
  const [actionError, setActionError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  /** 版本冲突后已把最新 version 接上时的提示（与红色报错互斥）。 */
  const [staleNotice, setStaleNotice] = useState<string | null>(null);
  /** 编辑保存撞版本冲突：保存最新详情供用户显式选择，绝不自动把草稿接上新版本。 */
  const [staleConflict, setStaleConflict] = useState<SalesOrderDetail | null>(null);
  const [detailId, setDetailId] = useState<string | null>(
    detailIdFromLocation,
  );
  const printUrlRef = useRef<string | null>(null);

  const productsQuery = useQuery({
    queryKey: salesQueryKeys.products,
    queryFn: () => masterdataApi.listProducts({ limit: 200 }),
    staleTime: 5 * 60_000,
  });
  const products = productsQuery.data?.items ?? [];

  /** 表单客户下拉按「表单公司」查：客户归属公司（D15）。 */
  const formCustomersQuery = useQuery({
    queryKey: salesQueryKeys.customers(formCompanyId, 'form'),
    queryFn: () => salesApi.listCustomers({ companyId: formCompanyId, limit: 200 }),
    enabled: formCompanyId.length > 0,
    staleTime: 5 * 60_000,
  });
  const formCustomers = formCustomersQuery.data?.items ?? [];
  const customersError = formCustomersQuery.error ? errorText(formCustomersQuery.error) : null;

  useEffect(() => {
    if (formCompanyId.length === 0 && companyIds[0]) setFormCompanyId(companyIds[0]);
  }, [companyIds, formCompanyId]);

  /** 批次按「表单公司」查：只能引用本公司批次（D22），商品行再按 productId 过滤。 */
  const batchesQuery = useQuery({
    queryKey: salesQueryKeys.batches(formCompanyId, ''),
    queryFn: () => salesApi.listBatches({ companyId: formCompanyId, limit: 200 }),
    enabled: formCompanyId.length > 0,
    staleTime: 60_000,
  });
  const batches = batchesQuery.data?.items ?? [];
  const batchesError = batchesQuery.error ? errorText(batchesQuery.error) : null;

  useEffect(() => {
    setPage(1);
  }, [status, keyword]);

  useEffect(() => {
    return () => {
      if (printUrlRef.current) URL.revokeObjectURL(printUrlRef.current);
    };
  }, []);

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
    queryKey: salesQueryKeys.list(filters),
    queryFn: () => salesApi.list(filters),
  });

  const detail = useQuery({
    queryKey: salesQueryKeys.detail(detailId),
    queryFn: () => salesApi.detail(detailId!),
    enabled: detailId !== null,
  });

  /** 详情行里只有 batchId，批次号要靠批次表回填；按详情单所属公司再查一次。 */
  const detailCompanyId = detail.data?.companyId ?? '';
  const detailBatchesQuery = useQuery({
    queryKey: salesQueryKeys.batches(detailCompanyId, 'detail'),
    queryFn: () => salesApi.listBatches({ companyId: detailCompanyId, limit: 200 }),
    enabled: detailCompanyId.length > 0,
    staleTime: 60_000,
  });
  const detailBatches = useMemo(() => {
    const merged = new Map<string, InventoryBatch>();
    for (const batch of [...batches, ...(detailBatchesQuery.data?.items ?? [])]) {
      merged.set(batch.id, batch);
    }
    return [...merged.values()];
  }, [batches, detailBatchesQuery.data]);

  const resetForm = () => {
    setFormOpen(false);
    setEditing(null);
    setFormCustomerId('');
    setNewCustomerOpen(false);
    setNewCustomer({ ...EMPTY_NEW_CUSTOMER });
    setLines([{ ...EMPTY_LINE }]);
    setFees([]);
    setClientErrors([]);
    save.reset();
    setStaleNotice(null);
    setStaleConflict(null);
  };

  const save = useMutation({
    mutationFn: async () => {
      if (!meData) throw new Error('会话未就绪，请刷新后重试');
      const payloadLines = lines.map((line) => {
        const qty = line.qty.trim();
        const unitPrice = line.unitPrice.trim();
        return {
          productId: line.productId,
          batchIds: line.batchIds,
          qty,
          unitPrice,
          amount: lineAmountOf(line),
        };
      });
      const payloadFees = fees.map((fee) => ({
        feeName: fee.feeName.trim(),
        qty: fee.qty.trim(),
        unitPrice: fee.unitPrice.trim(),
        amount: feeAmountOf(fee),
        remark: optionalText(fee.remark) ?? null,
      }));

      if (editing) {
        return salesApi.update(
          editing.id,
          {
            customerId: formCustomerId,
            lines: payloadLines,
            fees: payloadFees,
          },
          editing.version,
        );
      }
      return salesApi.create({
        companyId: formCompanyId,
        /**
         * 二选一（D100）：开了「+ 新建客户」就只发草档，把 `customerId` 整个省掉。
         * 两个都发会被服务端 422（`details.field = customerId`），所以这里必须是二选一
         * 而不是「优先用草档」。
         */
        ...(newCustomerOpen
          ? { customerDraft: buildCustomerDraft(newCustomer) }
          : { customerId: formCustomerId }),
        handlerId: meData.employeeId,
        lines: payloadLines,
        fees: payloadFees,
      });
    },
    onSuccess: async (order) => {
      await queryClient.invalidateQueries({ queryKey: ['sales-orders'] });
      resetForm();
      setDetailId(order.id);
    },
    /**
     * 版本冲突（别人先改过）：保留草稿并把最新详情摆到用户面前，**不自动把
     * version 改成最新版本**——否则用户再点保存就拿旧草稿覆盖别人的并发修改。
     * 必须显式「重新读取最新版本」或「保留草稿并基于最新版本继续」后才能再存（D60）。
     */
    onError: async (error) => {
      if (!editing) return;
      const fresh = await recoverFromStaleVersion(error, editing.id, salesApi.detail);
      if (!fresh) {
        // 非 stale 的红条由 `save.error` 渲染；stale 但读不到最新版本时那条被抑制，必须在这里兜底
        if (isStaleVersionError(error)) setActionError(staleUnrecoveredText());
        return;
      }
      setStaleConflict(fresh);
      setStaleNotice(null);
      await queryClient.invalidateQueries({ queryKey: ['sales-orders'] });
    },
  });

  const shipOrder = useMutation({
    mutationFn: (order: SalesOrderDetail) => salesApi.ship(order.id, order.version),
    onSuccess: async (order) => {
      await queryClient.invalidateQueries({ queryKey: ['sales-orders'] });
      setNotice(
        `销售单 ${order.orderNo} 已发货：批次可用量已扣减，等待客户签收后再确认收入（D94）。`,
      );
    },
    /**
     * 完成撞版本冲突（别人刚改过 / 刚取消了这张单）：同步最新版本并说明当前状态。
     * **不自动重提**——完成会扣库存、生成 C 草稿，不可逆，必须让用户看清再点（D60）。
     */
    onError: async (error, order) => {
      const fresh = await recoverFromStaleVersion(error, order.id, salesApi.detail);
      if (!fresh) {
        setActionError(describeWriteError(error, '完成失败，请稍后重试'));
        return;
      }
      setActionError(null);
      setStaleNotice(staleActionRetryText(fresh.version, '完成'));
      await queryClient.invalidateQueries({ queryKey: ['sales-orders'] });
    },
  });

  /**
   * 客户签收（D94）：`已发货` → `已完成`，同事务生成结算单 C 草稿。
   *
   * 与发货是两个权限：仓管有 `sales.ship` 但通常没有 `sales.approve`。合并成一个按钮的话，
   * 「谁把货发出去了」与「谁认了这笔记收入」就再分不开。
   */
  const completeOrder = useMutation({
    mutationFn: (order: SalesOrderDetail) => salesApi.complete(order.id, order.version),
    onSuccess: async (order) => {
      await queryClient.invalidateQueries({ queryKey: ['sales-orders'] });
      setNotice(
        `销售单 ${order.orderNo} 已完成签收：已生成结算单 C 草稿，待财务确认（D72 / D94）。`,
      );
    },
    /** 撞版本冲突时不自动重提：完成会生成 C 草稿，不可逆，要让用户看清当前状态再点（D60）。 */
    onError: async (error, order) => {
      const fresh = await recoverFromStaleVersion(error, order.id, salesApi.detail);
      if (!fresh) {
        setActionError(describeWriteError(error, '签收失败，请稍后重试'));
        return;
      }
      setActionError(null);
      setStaleNotice(staleActionRetryText(fresh.version, '签收'));
      await queryClient.invalidateQueries({ queryKey: ['sales-orders'] });
    },
  });

  const cancelOrder = useMutation({

    mutationFn: (order: SalesOrderDetail) => salesApi.cancel(order.id, order.version),
    onSuccess: async () => {
      setActionError(null);
      await queryClient.invalidateQueries({ queryKey: ['sales-orders'] });
    },
    onError: async (error, order) => {
      const reason =
        error instanceof ApiError &&
        error.details !== null &&
        typeof error.details === 'object' &&
        'reason' in (error.details as Record<string, unknown>)
          ? (error.details as { reason?: unknown }).reason
          : null;
      if (reason === 'has_receipt_balance') {
        // 余额未清：正负余额都只提示核对收退款记录并结清到 0，不自动调账；刷新详情同步按钮与原因。
        setActionError(
          error instanceof Error && error.message !== ''
            ? error.message
            : '仍有未结清收款余额，请核对收退款记录、将余额结清至 0 后再取消（系统不自动调账）',
        );
        await queryClient.invalidateQueries({ queryKey: ['sales-orders'] });
        return;
      }
      const fresh = await recoverFromStaleVersion(error, order.id, salesApi.detail);
      if (!fresh) {
        setActionError(describeWriteError(error, '取消失败，请稍后重试'));
        return;
      }
      setActionError(null);
      setStaleNotice(staleActionRetryText(fresh.version, '取消'));
      await queryClient.invalidateQueries({ queryKey: ['sales-orders'] });
    },
  });

  const print = useMutation({
    mutationFn: (id: string) => salesApi.print(id),
    onSuccess: (doc) => {
      if (printUrlRef.current) URL.revokeObjectURL(printUrlRef.current);
      const url = URL.createObjectURL(new Blob([doc.content], { type: doc.contentType }));
      printUrlRef.current = url;
      setNotice(null);
      window.open(url, '_blank', 'noopener');
    },
    onError: (error) => setNotice(`打印失败：${errorText(error)}`),
  });

  const exportCsv = useMutation({
    mutationFn: () => salesApi.exportCsv(filters),
    onSuccess: ({ blob, filename }) => {
      // 后端给的是原生 CSV（D96），blob 直接用；文件名来自 content-disposition。
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = filename;
      anchor.click();
      URL.revokeObjectURL(url);
      setNotice(`已导出 ${filename}（敏感读，服务端已记审计）。`);
    },
    onError: (error) => setNotice(`导出失败：${errorText(error)}`),
  });

  /**
   * 切排序。点同一列就翻方向，点别的列换字段并回到 `desc`（列表默认看最新的）。
   * 换排序后必须回到第 1 页：第 5 页的「金额最大」在新排序下没意义，而且可能直接超界。
   */
  const handleSort = (field: SalesOrderSort) => {
    if (field === sort) {
      setOrder((current) => (current === 'asc' ? 'desc' : 'asc'));
    } else {
      setSort(field);
      setOrder('desc');
    }
    setPage(1);
  };

  const beginCreate = () => {
    setEditing(null);
    setStaleConflict(null);
    setStaleNotice(null);
    setFormCustomerId('');
    setNewCustomerOpen(false);
    setNewCustomer({ ...EMPTY_NEW_CUSTOMER });
    setLines([{ ...EMPTY_LINE }]);
    setFees([]);
    setClientErrors([]);
    save.reset();
    setFormOpen(true);
    setDetailId(null);
  };

  const beginEdit = (order: SalesOrderDetail) => {
    setEditing(order);
    setFormCompanyId(order.companyId);
    setFormCustomerId(order.customerId);
    setLines(
      order.lines.length > 0
        ? order.lines.map((line) => ({
            productId: line.productId,
            batchIds: [...line.batchIds],
            qty: line.qty,
            // 无看价时 unitPrice 为 null（D79）；编辑按钮已禁用，这里兜底避免类型错。
            unitPrice: line.unitPrice ?? '0',
          }))
        : [{ ...EMPTY_LINE }],
    );
    setFees(
      order.fees.map((fee) => ({
        feeName: fee.feeName,
        qty: fee.qty,
        unitPrice: fee.unitPrice ?? '0',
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
      const fresh = await salesApi.detail(editing.id);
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

  const askShip = (order: SalesOrderDetail) => {
    /** 列表行按钮只按「进行中」判断，但列表可能是旧的（别人刚取消 / 刚发货了）。别静默失败。 */
    if (!can('ship')) {
      setActionError('当前身份没有 sales.ship 权限');
      return;
    }
    if (order.status !== '进行中') {
      setActionError(`这张单当前是「${order.status}」，不能再发货；请刷新列表查看最新状态。`);
      return;
    }
    setActionError(null);
    const message = `确认发出销售单 ${order.orderNo} 吗？\n\n发货后会：\n· 按行内批次均分扣减库存可用量（D72）\n· 单据转为「已发货」，等客户签收\n\n这一步不可撤销，错发请走冲正。`;
    if (globalThis.confirm?.(message) === false) return;
    shipOrder.mutate(order);
  };

  /**
   * 客户签收（D94）：`已发货` → `已完成`，这一步才生成结算草稿。
   *
   * 与发货分开确认，因为后果不同：发货只是货走出去，签收才认收入、才引出对账与退款。
   * 而且两个动作权限不同（`sales.ship` 与 `sales.approve`），能发货的人往往不能确认收入。
   */
  const askComplete = (order: SalesOrderDetail) => {
    if (!can('approve')) {
      setActionError('当前身份没有 sales.approve 权限');
      return;
    }
    if (order.status !== '已发货') {
      setActionError(`这张单当前是「${order.status}」，不能签收；请刷新列表查看最新状态。`);
      return;
    }
    setActionError(null);
    const message = `确认客户已签收销售单 ${order.orderNo} 吗？\n\n签收后会：\n· 单据转为「已完成」\n· 同事务生成结算单 C 草稿，财务确认后才算结算（D19）\n\n完成后不可取消，错账请走冲正。`;
    if (globalThis.confirm?.(message) === false) return;
    completeOrder.mutate(order);
  };

  const askCancel = (order: SalesOrderDetail) => {
    /**
     * 列表行按钮只按「进行中」判断，服务端还可能因为「已完成 / 已被别人取消 / 有下游结算单」
     * 拒绝取消。以前这里直接 return，用户点了取消毫无反应——必须把原因说出来。
     */
    if (!order.cancelable.allowed) {
      setActionError(cancelDisabledReason(order.cancelable.reason) ?? '当前状态不能取消这张单');
      return;
    }
    setActionError(null);
    if (
      globalThis.confirm?.(`确认取消销售单 ${order.orderNo} 吗？取消后不可恢复，错账请走冲正。`) ===
      false
    ) {
      return;
    }
    cancelOrder.mutate(order);
  };

  const serverIssues = save.error instanceof ApiError ? extractIssues(save.error.details) : [];
  const rows = list.data?.items ?? [];
  /** 经手人下拉的选项：本页出现过的经手人姓名（去重、保序）。 */
  const handlerOptions = [
    ...new Set(
      rows.map((row) => (row.handlerId ? employeeLabel(row.handlerId) : '')).filter(Boolean),
    ),
  ];
  /** 经手人筛的是「本页已加载的行」（契约无该参数）；其余筛选都在服务端。 */
  const visibleRows = handlerFilter
    ? rows.filter((row) => (row.handlerId ? employeeLabel(row.handlerId) : '') === handlerFilter)
    : rows;
  /**
   * 页码模式（D95）：`total` 才是真的总条数。老游标模式返回 null，
   * 这时退化成「没有页码条」而不是显示 0 条——否则用户会以为库是空的。
   */
  const total = list.data?.total ?? null;
  const totalPages = total === null ? null : Math.max(1, Math.ceil(total / pageSize));
  /**
   * 页脚合计：后端只回条数，不回「全部筛选结果的金额汇总」，所以只在
   * 「一页装得下全部」（`rows.length >= total`）时给；翻页态只写条数。
   * 无 `sales.view_price` 时后端根本不回 `totalAmount`（D79），这里再按 `canViewPrice`
   * 兜一道：金额遮罩的页面里出现一个「合计 ¥…」比不显示更糟。
   *
   * 合计算 `rows` 不算 `visibleRows`：经手人下拉是「本页内筛选」，只换表里显示哪几行，
   * 不换页脚说的是哪一批。页脚「共 N 条」的 N 是 `total`，合计要是只算筛出来的几行，
   * 同一句话里两个数说的就不是一批货；按 `visibleRows` 算还会让合计在选了经手人之后
   * 整个消失（`visibleRows.length < total`），看着像坏掉。与采购单 A 同一口径。
   */
  const amounts = rows.map((row) => row.totalAmount);
  const allAmountsVisible = amounts.every((value) => value !== null);
  const salesSum =
    // `rows.length > 0`：空列表时 `0 >= 0` 也成立，会算出「合计 ¥0」——
    // 一张单都没有的页面上写「合计 ¥0」，读起来像「金额算出来是零」而不是「没有单据」。
    canViewPrice && total !== null && rows.length > 0 && rows.length >= total && allAmountsVisible
      ? sumDecimal(amounts.filter((value): value is string => value !== null))
      : null;
  /** 列表四态：由服务端状态决定，交给 CSS 的 `data-state` 驱动，不在 JSX 里三元分支。 */
  const listState: ListState = resolveListState({
    isPending: list.isPending,
    hasError: list.error !== null,
    // 判据用实际画出来的行：经手人筛到 0 行时要显示空态，用 rows.length 会渲染
    // 「filled 但一行没有」的空白表（与采购单 A / 加工单 B 同一条处理）。
    isEmpty: visibleRows.length === 0,
  });
  const detailOrder = detail.data;
  /** D20：破下限被拒时服务端带回 costFloor，如实展示，不自己编审批入口。 */
  const priceFloorIssue =
    save.error instanceof ApiError &&
    save.error.details !== null &&
    typeof save.error.details === 'object' &&
    'costFloor' in (save.error.details as Record<string, unknown>)
      ? (save.error.details as { lineNo?: number; costFloor?: string })
      : null;

  /**
   * 状态统计片的条数（稿子 `.chip > b`）。后端只回 `total`、不回分组计数，
   * 所以**只有「没按状态筛 + 一页装得下全部」时**计数才等于全量；
   * 其余情形不画数字，免得把「本页 1 张进行中」读成「全部 1 张」、
   * 或把筛过之后的 `countOf('已完成') === 0` 读成「这类单据一张都没有」（D10）。
   *
   * 片本身恒列契约四档（`SALES_STATUS_ORDER`），不随数据裁剪：
   * 稿子能裁剪是因为它拿的是**未筛选**的整份数据，我们拿的是「当前查询结果的一页」，
   * 裁剪会把别的档从界面抹掉，用户得先点回「全部」才能切。
   */
  const showCounts = status === '' && total !== null && rows.length >= total;
  const countOf = (value: '' | SalesOrderStatus) =>
    value === '' ? visibleRows.length : visibleRows.filter((row) => row.status === value).length;

  /**
   * 空态分两套（稿子 `orderTable()` 的 `emptyOpts`）：
   * 筛过但没结果 → `filter` 图标 +「没有符合条件的单据」+ 清除筛选；
   * 真没数据 → 稿子 `EMPTY['sales-orders']` 的文案 + 新建。两种混成一句会让人以为单据丢了。
   */
  const hasFilter =
    keyword !== '' || status !== '' || scopeFilter === 'mine' || handlerFilter !== '';
  const clearFilters = () => {
    setKeyword('');
    setStatus('');
    setScopeFilter('');
    setHandlerFilter('');
    setPage(1);
  };

  return (
    <section className="page-body">
      {/*
        页头照稿子 `.ph`（`head()`，L1556）：标题 + 一行原文说明，右侧
        「导出 CSV」（`btn` + `dl` 图标）与「新建销售单」（`btn pri` + `plus` 图标）。
        以前手写的 `btn btn-p`、`" + 新建销售单"`（`+` 是独立文本节点）、无图标的按钮，
        块序列上对不上稿子，也少了稿子 `.acts` 里的图标节点 —— 统一收进 `PageHeader`。
      */}
      <PageHeader
        title="销售单 E"
        actions={
          <>
            {/*
              导出走 #425 之后接上的 `GET /sales-orders/export`（E 单不在「本期不接」清单里），
              按钮是真接线的，不是空壳；无 `sales.export` 时置灰并在 `title` 里说缺哪个 scope
              —— 与「新建」同一套做法，不按权限把按钮从稿子的位置上抹掉。
            */}
            <PageAction
              icon="dl"
              label={exportCsv.isPending ? '导出中…' : '导出 CSV'}
              onClick={() => exportCsv.mutate()}
              disabled={!can('export') || exportCsv.isPending}
              title={
                !can('export')
                  ? '需要 sales.export 权限'
                  : '导出当前筛选下的全部单据（服务端按敏感读记审计，D54②）'
              }
            />
            <PageAction
              primary
              icon="plus"
              label="新建销售单"
              onClick={beginCreate}
              disabled={!can('create') || companyIds.length === 0}
              title={
                !can('create')
                  ? '需要 sales.create 权限'
                  : companyIds.length === 0
                    ? '当前账号没有可下单的公司，请联系管理员分配公司权限'
                    : '执行「新建销售单」· 需要 sales.create 权限'
              }
            />
          </>
        }
      />

      {listState === 'filled' ? (
        <KpiStrip
          label="销售单摘要"
          items={[
            {
              key: 'in-progress',
              label: '进行中',
              value: showCounts ? countOf('进行中') : rows.filter((r) => r.status === '进行中').length,
              sub: showCounts ? '单' : '本页',
              tone: 'now',
              active: status === '进行中',
              onClick: () => setStatus('进行中'),
            },
            {
              key: 'shipped',
              label: '已发货',
              value: showCounts ? countOf('已发货') : rows.filter((r) => r.status === '已发货').length,
              sub: showCounts ? '单' : '本页',
              tone: 'transit',
              active: status === '已发货',
              onClick: () => setStatus('已发货'),
            },
            {
              key: 'total',
              label: salesSum !== null ? '单据总额' : '当前显示',
              value:
                salesSum !== null
                  ? formatMoneyCompact(salesSum)
                  : !canViewPrice
                    ? MASKED_AMOUNT
                    : `${total ?? rows.length} 单`,
              sub: salesSum !== null ? `共 ${total ?? rows.length} 单` : undefined,
              active: status === '',
              onClick: () => setStatus(''),
            },
            {
              key: 'done',
              label: '已完成',
              value: showCounts ? countOf('已完成') : rows.filter((r) => r.status === '已完成').length,
              sub: showCounts ? '单' : '本页',
              tone: 'ok',
              active: status === '已完成',
              onClick: () => setStatus('已完成'),
            },
          ]}
        />
      ) : null}

      {/*
        工具栏照稿子 `orderTools()`（`design/v3.0/index.html` L1608–1618）的顺序：
        搜索框 → 状态统计片 →（撑开）→ 范围控件 → 经手人。
        - 状态从 `.seg` 分段改成 `.chips` 统计片（稿子就是统计片，带条数）；
        - 范围从「默认 / 只看我 / 全部」三档下拉改成稿子的两档分段；
        - 公司、客户两个下拉删掉：公司归顶栏切换器（外壳），客户名走关键词
          （服务端 `keyword` 就是匹配单号 + 客户名，`repo.ts` L352–359）；
        - 「全部经手人」不画：列表契约没有 `handlerId` 参数，接了也筛不动
          （`SalesOrderListQuerySchema` 只有 companyId / customerId / customerContactId /
          scope / status / keyword）。
      */}
      {/*
        四态宿主照稿子：`div#dyn[data-state]` → `div.tools` + `div#tbl` → `div.card.list-card`。
        两层 wrapper 不是冗余 —— `ui:dom` 比的是块序列，少一层后面整棵子树就整体错位一条
        （改前这一页就没有这两层，页头之后的差异全是这么来的）。
      */}
      <div data-state={listState}>
      <div className="tools">
        <label className="field">
          <Icon name="search" />
          <input
            value={keyword}
            onChange={(event) => setKeyword(event.target.value)}
            placeholder="搜索单号、客户…"
            aria-label="搜索单号或客户名"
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
            onClick={() => setStatus('')}
          >
            全部
            {showCounts ? <b>{countOf('')}</b> : null}
          </button>
          {SALES_STATUS_ORDER.map((value) => (
            <button
              key={value}
              type="button"
              className={status === value ? 'chip on' : 'chip'}
              aria-pressed={status === value}
              onClick={() => setStatus(value)}
            >
              {value}
              {showCounts ? <b>{countOf(value)}</b> : null}
            </button>
          ))}
        </div>
        <div className="grow" />
        {/*
          看谁的（D106）：有 `sales.read_all` 才给开关；没有就直说「仅显示本人单据」，
          不画一个切不动的框 —— 那会让人以为「全部」里该有别人的单。
          不传 scope 时由服务端按权限定，所以「全部单据」是默认亮着的那一档。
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
            {/*
              经手人（稿子 `orderTools()` L1619 的 `select.sel`）。契约里没有 `handlerId`
              参数，所以筛的是本页已加载的行 —— `title` 写明，不让人以为是服务端全量。
              「只看我的」时禁用（稿子同款）：自己名下已经只剩一个人。
            */}
            <select
              className="sel"
              title="handlerId：经手人（本页内筛选，服务端暂无该参数）"
              aria-label="经手人"
              value={handlerFilter}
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
          <span className="note">仅显示本人单据</span>
        )}
        {meData && !canViewPrice && (
          <span className="note">
            当前账号无看价权限，金额已隐藏
          </span>
        )}
      </div>

      {formOpen && (
        <OrderForm
          editing={editing}
          companyIds={companyIds}
          customers={formCustomers}
          customersError={customersError}
          products={products}
          batches={batches}
          batchesError={batchesError}
          handlerName={meData?.displayName ?? '当前登录人'}
          companyId={formCompanyId}
          customerId={formCustomerId}
          newCustomerOpen={newCustomerOpen}
          newCustomer={newCustomer}
          onNewCustomerToggle={(open) => {
            setNewCustomerOpen(open);
            // 双向切换时把另一条路清干净：否则「先选了客户、再改新建」会把旧 id 带着，
            // 服务端两个都给 → 422。
            if (open) setFormCustomerId('');
            else setNewCustomer({ ...EMPTY_NEW_CUSTOMER });
          }}
          onNewCustomerChange={(patch) => setNewCustomer((current) => ({ ...current, ...patch }))}
          onNewCustomerPick={(candidate) => {
            // 选中已有档案就**不再建档**：清掉草档、关掉新建、把下拉指过去，
            // 否则保存时 customerId 与 customerDraft 同时带上去会 422。
            setFormCustomerId(candidate.id);
            setNewCustomerOpen(false);
            setNewCustomer({ ...EMPTY_NEW_CUSTOMER });
            setNotice(`已选中已有客户「${candidate.name}」，这次不再新建档案。`);
          }}
          lines={lines}
          fees={fees}
          busy={save.isPending}
          errors={clientErrors}
          serverIssues={serverIssues}
          onCompanyChange={(value) => {
            setFormCompanyId(value);
            setFormCustomerId('');
            setLines((current) => current.map((line) => ({ ...line, batchIds: [] })));
          }}
          onCustomerChange={setFormCustomerId}
          onLineChange={(index, patch) =>
            setLines((current) =>
              current.map((line, i) => (i === index ? { ...line, ...patch } : line)),
            )
          }
          onAddLine={() => setLines((current) => [...current, { ...EMPTY_LINE }])}
          onRemoveLine={(index) =>
            setLines((current) =>
              current.length > 1 ? current.filter((_, i) => i !== index) : current,
            )
          }
          onFeeChange={(index, patch) =>
            setFees((current) => current.map((fee, i) => (i === index ? { ...fee, ...patch } : fee)))
          }
          onAddFee={() => setFees((current) => [...current, { ...EMPTY_FEE }])}
          onRemoveFee={(index) =>
            setFees((current) => current.filter((_, i) => i !== index))
          }
          onSubmit={(event) => {
            event.preventDefault();
            if (staleConflict !== null || save.isPending) return;
            const errors = validateDraft(
              formCustomerId,
              lines,
              fees,
              newCustomerOpen ? newCustomer : null,
            );
            setClientErrors(errors);
            if (errors.length > 0) return;
            save.mutate();
          }}
          onCancel={resetForm}
          formNotice={staleNotice}
          submitDisabled={staleConflict !== null}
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
      {save.error && serverIssues.length === 0 && !isStaleVersionError(save.error) && (
        <div className="alert alert-bad">
          <p>{errorText(save.error)}</p>
          {priceFloorIssue && (
            <p className="detail-why">
              第 {priceFloorIssue.lineNo ?? '?'} 行售价低于加权平均批次成本（下限{' '}
              {priceFloorIssue.costFloor ?? '—'}）。请先完成审批再重试。
            </p>
          )}
        </div>
      )}
      {shipOrder.error && <p className="alert alert-bad">发货失败：{errorText(shipOrder.error)}</p>}
      {completeOrder.error && (
        <p className="alert alert-bad">签收失败：{errorText(completeOrder.error)}</p>
      )}
      {actionError && <p className="alert alert-bad">{actionError}</p>}
      {notice && <p className="alert alert-warn">{notice}</p>}

      {/*
        列表区（v0.13）。四态由容器与 tbody 上的 `data-state` 驱动，**不写 JSX 分支**：
        `app-v013.css` 的 `[data-state] > .st-block` 与 `tbody[data-state="…"] > tr.st-tr.st-*`
        负责显隐，这样状态切换时表头宽度不变、列不会塌。

        **数据行只带 `r-row`，不要带 `st-tr`**：`tbody > tr.st-tr` 是「默认隐藏、按状态显露」
        的规则，`st-tr` 又带 `td{padding:0;border-bottom:none}`。数据行一旦也标 `st-tr`，
        `filled` 状态下没有任何规则把它改回 `display:table-row`，整张表只剩表头（已修，见 #337）。

        表头照稿子（`orderTable()`）：单号 / 客户 / 商品 / 数量 / 金额 /〔毛利率〕/ 状态 /
        负责人 / 日期，整行可点进详情、行内不再放按钮。宽度靠 `.tw` 横向滚，
        不再挂 Tailwind 的 `min-w-[1120px]`。
      */}
      <div>
      <div className="card list-card" data-state={listState}>
        <div className="tw">
          <table>
            <thead>
              <tr>
                <SortableHead field="orderNo" current={sort} order={order} onSort={handleSort}>
                  单号
                </SortableHead>
                <th>客户</th>
                <th>商品</th>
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
              {visibleRows.map((order) => (
                /*
                  整行可点进详情（稿子 `tr.r-row.click`）：行内不再放「编辑 / 发货 / 取消」，
                  三个动作都在详情面板里（那儿能看到金额、批次和权限说明），
                  列表只负责「找到并打开」。键盘用户 Enter / 空格同效。
                */
                <tr
                  key={order.id}
                  className="r-row click"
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
                  <td>{order.customerName}</td>
                  <td>{orderProductSummary(products, order.lines)}</td>
                  <td className="r num">{formatQty(totalLineQty(order.lines))}</td>
                  <td className="r num">
                    {canViewPrice ? formatMoneyCompact(order.totalAmount) : MASKED_AMOUNT}
                  </td>
                  <td>
                    <StatusBadge status={order.status} />
                  </td>
                  <td>
                    {/*
                      负责人列原先直接 `shortId(handlerId)` —— 界面上是一串 8 位十六进制，
                      对使用者没有意义（详情里同一个字段明明显示的是姓名）。走姓名簿，
                      `null`（无权查看负责人，Issue #227）才回破折号。
                    */}
                    {order.handlerId ? employeeLabel(order.handlerId) : '—'}
                  </td>
                  <td className="mono muted">{formatDateOnly(order.createdAt)}</td>
                </tr>
              ))}
              {/*
                三个状态行在**数据行之后**（稿子 `orderTable()` 是 `pageRows.map` + `stateRows()`）。
                顺序也是稿子的「空 → 加载 → 错误」：同一 tbody 内 CSS 按 `data-state` 只显示一个。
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
                      title="还没有销售单"
                      actionLabel={can('create') && companyIds.length > 0 ? '新建销售单' : undefined}
                      onAction={beginCreate}
                    />
                  )}
                </td>
              </tr>
              <tr className="st-tr st-loading">
                <td colSpan={8}>
                  <ListLoading label="正在加载销售单…" />
                </td>
              </tr>
              <tr className="st-tr st-error">
                <td colSpan={8}>
                  <ListError
                    title="销售单加载失败"
                    error={list.error ?? null}
                    onRetry={() => void list.refetch()}
                  />
                </td>
              </tr>
            </tbody>
          </table>
        </div>
        {/*
          页脚条（v3.0 `.tf`）：左「共 N 条（· 合计）」，右首 / 上 / 页码 / 下 / 末 + 条数。
          `total` 为 null 说明后端还走游标模式（老端点），这时不画分页——画了也点不动。
        */}
        <div className="tf">
          {/*
            文案必须整串插值：`共 {n} 条` 拆成三个 JSX 文本节点时，`ui:dom` 逐叶子比
            会对不上稿子的单节点 `共 12 条 · 合计 `（采购单 / 加工单同样的坑）。
          */}
          <span>
            {salesSum !== null
              ? `共 ${total ?? rows.length} 条 · 合计 `
              : `共 ${total ?? rows.length} 条`}
            {salesSum !== null ? <b className="num">{formatMoneyCompact(salesSum)}</b> : null}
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
              label="销售单分页"
            />
          )}
        </div>
      </div>
      </div>
      </div>

      {detailId !== null && (
        <>
          {detail.isPending && <p className="alert alert-info">正在加载销售单详情…</p>}
          {detail.error && <p className="alert alert-bad">{errorText(detail.error)}</p>}
          {detailOrder && (
            <DetailPanel
              order={detailOrder}
              products={products}
              batches={detailBatches}
              canViewPrice={canViewPrice}
              canUpdate={can('update')}
              canShip={can('ship')}
              canComplete={can('approve')}
              canCancel={can('delete')}
              canCreatePayment={allows(meData?.scope, 'payment', 'create')}
              isOwnOrder={
                detailOrder.handlerId !== null && detailOrder.handlerId === meData?.employeeId
              }
              busy={shipOrder.isPending || completeOrder.isPending || cancelOrder.isPending}
              onClose={() => setDetailId(null)}
              onEdit={() => beginEdit(detailOrder)}
              onShip={() => askShip(detailOrder)}
              onComplete={() => askComplete(detailOrder)}
              onCancel={() => askCancel(detailOrder)}
              onPrint={() => print.mutate(detailOrder.id)}
              onRefresh={() => void queryClient.invalidateQueries({ queryKey: ['sales-orders'] })}
              onError={setActionError}
            />
          )}
        </>
      )}
    </section>
  );
}
