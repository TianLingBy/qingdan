/**
 * 内部交易单 N 页面（`/internal-trades`，22 页 IA 第 6 页；D22 / D31 / D68）。
 *
 * 这张单干的事：把货从一个公司搬到另一个公司（同一租户内），内部价由制单人手填。
 * 与 A / B / E 单最大的不同，是它的**状态是独立四态**（进行中 / 在途 / 已完成 / 已取消），
 * `在途` 这段时间货已经锁定但**批次仍归发出公司**，到货确认后才转司（D22 / D31 / D68③）。
 *
 * 接口已给全 8 条端点（列表 / 开单 / 详情 / 改单 / 取消 / 到货确认 / 发货 / 撤销发货）。
 * 「发货」把「进行中」推进「在途」并锁住发出公司批次的可用量，权限点 `internal_trade.ship`；
 * 「撤销发货」把「在途」退回「进行中」并释放占用，权限点同为 `internal_trade.ship`，必须填原因。
 * 「到货确认」已接入（D31 / D68③）：仅「在途」可点，确认后批次在同一事务里转入接收公司、
 * N 单置为已完成，不可撤销。
 */

import type {
  InternalTradeOrder,
  InternalTradeOrderDetail,
  InternalTradeOrderStatus,
  InternalTradeProductMapping,
  InventoryBatch,
  Product,
} from '@qingdan/contracts';
import { useMutation, useQueries, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useMemo, useRef, useState, type CSSProperties, type FormEvent, type ReactNode } from 'react';
import { ApiError } from '../../api/client';
import { BatchPager } from '../../components/ListPager';
import { StaleConflictNotice } from '../../components/StaleConflictNotice';
import { ListEmpty, ListError, ListLoading } from '../../components/ListStates';
import { Icon } from '../../components/icons/Icon';
import { PageAction, PageHeader } from '../../components/PageHeader';
import {
  DetailHead,
  DetailTrack,
  DetailMetaDot,
  DocMeta,
  DocPill,
  LinesFooter,
} from '../../components/OrderDetailUI';
import { allows, type ScopeAction } from '../../lib/access';
import { detailIdFromLocation } from '../../lib/detail-route';
import { formatShanghaiDate, formatShanghaiDateTimeMinute } from '../../lib/date';
import { useEmployeeLabel } from '../../lib/employee-directory';
import { resolveListState, type ListState } from '../../lib/list-state';
import {
  describeWriteError,
  isStaleVersionError,
  recoverFromStaleVersion,
  staleActionRetryText,
  staleUnrecoveredText,
  staleVersionMergedText,
} from '../../lib/write-error';
import {
  formatMoney,
  formatMoneyCompact,
  formatQty,
  cancelDisabledReason,
  sumDecimal,
} from '../../lib/decimal';
import { authApi, authKeys } from '../auth/auth-api';
import { extractIssues, masterdataApi } from '../masterdata/masterdata-api';
import {
  INTERNAL_TRADE_STATES,
  INTERNAL_TRADE_STATE_HINT,
  INTERNAL_TRADE_STATE_TONE,
  batchLabelOf,
  batchOptionLabel,
  buildReceiveMappings,
  canEdit,
  dispatchDisabledReason,
  internalPriceGap,
  internalTradeQueryKeys,
  internalTradesApi,
  lineAmountOf,
  linesTotal,
  productNameOf,
  productOptionLabel,
  receiveDisabledReason,
  receiveMappingError,
  receiveSourceProductIds,
  totalLineQty,
  tradeRouteText,
  updateInputOf,
  validateDraft,
  type InternalTradeLineDraft,
} from './internal-trades-api';
import { CandidateControls, useCursorCandidates } from '../reversals/reversals-candidates';

const PAGE_DESCRIPTION = '兄弟公司间调拨与往来，在途批次锁定，签收后转司（D22/D31）。';

/** 状态轨道（稿子 `.track`）：在途批次锁定，签收后转司（D31）。 */
const TRADE_STEPS = ['进行中', '在途', '已完成'] as const;

const EMPTY_LINE: InternalTradeLineDraft = { productId: '', batchIds: [], qty: '1', unitPrice: '' };

/* ------------------------------ 小工具 ------------------------------ */

function errorText(error: unknown): string {
  return describeWriteError(error);
}

// 日期与时间统一走 `lib/date.ts` 的东八区口径：列表 `YYYY-MM-DD`、详情 `YYYY-MM-DD HH:mm`，
// 同一个 createdAt 在列表与详情不会因为浏览器时区不同而差一天（与采购 / 销售 / 加工一致）。

/**
 * 列表「商品」文案：首行商品名（超长截断、悬停看全名），多商品时补「等 N 种」。
 *
 * `N` 按**不同商品数**算，不是按行数——同一商品拆两行（分两个批次发）仍是一种货。
 * 「等 N 种」放在截断之外：名字被截掉的时候，那才是这一列唯一还有信息量的部分。
 */
function ProductCell({
  products,
  lines,
}: {
  readonly products: readonly Product[];
  readonly lines: readonly { readonly productId: string }[];
}) {
  const first = lines[0];
  if (!first) return <span className="cell-none">—</span>;
  const name = productNameOf(products, first.productId);
  const kinds = new Set(lines.map((line) => line.productId)).size;
  return (
    <>
      <span className="cell-clip" title={name}>
        {name}
      </span>
      {kinds > 1 ? <span className="cell-sub">等 {kinds} 种</span> : null}
    </>
  );
}

/**
 * 四态 → v0.13 `.st` 色档（映射本身在 api 层，这里只负责渲染）。
 *
 * **在途单独一档（`transit` 蓝）**：它是 D68② 给 N 单加的中间态，和「进行中」长得一样
 * 会让人分不清货到底出没出门。已取消用 `cancel`（灰 + 删除线），一眼看出是废单。
 */
function StatusBadge({ status }: { readonly status: InternalTradeOrderStatus }) {
  return (
    <DocPill
      label={status}
      tone={INTERNAL_TRADE_STATE_TONE[status]}
      title={INTERNAL_TRADE_STATE_HINT[status]}
    />
  );
}

/* ------------------------------ 表单 ------------------------------ */

interface CompanyOption {
  readonly id: string;
  readonly name: string;
  /** 公司码（4 位）；`/companies` 还没回来时用 id 兜底，所以可能为空串。 */
  readonly code: string;
}

interface OrderFormProps {
  readonly editing: InternalTradeOrderDetail | null;
  readonly companies: readonly CompanyOption[];
  readonly products: readonly Product[];
  readonly productControls?: ReactNode;
  readonly batches: readonly InventoryBatch[];
  readonly batchesError: string | null;
  readonly handlerName: string;
  readonly fromCompanyId: string;
  readonly toCompanyId: string;
  readonly internalPrice: string;
  readonly lines: readonly InternalTradeLineDraft[];
  readonly busy: boolean;
  readonly errors: readonly string[];
  readonly serverIssues: readonly { readonly path: string; readonly message: string }[];
  readonly onFromCompanyChange: (value: string) => void;
  readonly onToCompanyChange: (value: string) => void;
  readonly onInternalPriceChange: (value: string) => void;
  readonly onLineChange: (index: number, patch: Partial<InternalTradeLineDraft>) => void;
  readonly onAddLine: () => void;
  readonly onRemoveLine: (index: number) => void;
  readonly onSubmit: (event: FormEvent) => void;
  readonly onCancel: () => void;
  readonly formNotice?: string | null;
  readonly conflictNotice?: ReactNode;
  readonly submitDisabled?: boolean;
}

function OrderForm({
  editing,
  companies,
  products,
  productControls = null,
  batches,
  batchesError,
  handlerName,
  fromCompanyId,
  toCompanyId,
  internalPrice,
  lines,
  busy,
  errors,
  serverIssues,
  onFromCompanyChange,
  onToCompanyChange,
  onInternalPriceChange,
  onLineChange,
  onAddLine,
  onRemoveLine,
  onSubmit,
  onCancel,
  formNotice = null,
  conflictNotice = null,
  submitDisabled = false,
}: OrderFormProps) {
  const total = linesTotal(lines);
  const gap = internalPriceGap(internalPrice.trim(), lines);
  const toOptions = companies.filter((company) => company.id !== fromCompanyId);

  return (
    <form onSubmit={onSubmit} className="form-card">
      <div className="form-head">
        <h2>{editing ? `修改内部交易单 ${editing.orderNo}` : '新建内部交易单'}</h2>
        <span className="detail-why">
          经手人 {handlerName}（{editing ? '原经手人不变' : '当前登录人'}）· 单号由服务端按 D16 生成
        </span>
      </div>

      <div className="fm c3">
        <label>
          <span>发出公司</span>
          {editing ? (
            <p className="fm-readonly">{editing.fromCompanyName}</p>
          ) : (
            <select
              value={fromCompanyId}
              onChange={(event) => onFromCompanyChange(event.target.value)}
            >
              <option value="">请选择发出公司</option>
              {companies.map((company) => (
                <option key={company.id} value={company.id}>
                  {company.code ? `${company.name}（${company.code}）` : company.name}
                </option>
              ))}
            </select>
          )}
          <small>明细里的批次必须是这家公司的（D22）</small>
        </label>

        <label>
          <span>接收公司</span>
          {editing ? (
            <p className="fm-readonly">{editing.toCompanyName}</p>
          ) : (
            <select
              value={toCompanyId}
              onChange={(event) => onToCompanyChange(event.target.value)}
            >
              <option value="">请选择接收公司</option>
              {toOptions.map((company) => (
                <option key={company.id} value={company.id}>
                  {company.code ? `${company.name}（${company.code}）` : company.name}
                </option>
              ))}
            </select>
          )}
          <small>到货确认后批次归属才转到这家（D31）</small>
        </label>

        <label>
          <span>内部价</span>
          <input
            value={internalPrice}
            onChange={(event) => onInternalPriceChange(event.target.value)}
            inputMode="decimal"
            placeholder="手工填，如 1200.00"
          />
          <small>系统不按成本价 / 加成自动算（D68①）；一期只记录，不做利润抵消（D45）</small>
        </label>
      </div>

      {editing ? (
        <p className="alert alert-info alert-sm">
          发出 / 接收公司不在本批修改范围（契约：是否允许在「进行中」换接收公司尚未拍板），
          所以这里只读展示。
        </p>
      ) : null}

      {batchesError ? (
        <p className="alert alert-warn alert-sm">
          批次列表加载失败：{batchesError}——没有批次就没法开单（D22），请先重试。
        </p>
      ) : null}

      <div className="form-stack">
        <div className="form-head">
          <h3 className="form-title">商品明细（至少 1 行）</h3>
          <span className="chip-none">
            明细合计 {formatMoney(total)} · 共{' '}
            {formatQty(sumDecimal(lines.map((line) => line.qty)))} 件
          </span>
        </div>
        {productControls}

        {lines.map((line, index) => {
          const rowBatches = batches.filter(
            (batch) => !line.productId || batch.productId === line.productId,
          );
          return (
            <div key={index} className="line-card">
              <div className="fm lines">
                <label>
                  <span>第 {index + 1} 行商品</span>
                  <select
                    value={line.productId}
                    onChange={(event) =>
                      onLineChange(index, { productId: event.target.value, batchIds: [] })
                    }
                  >
                    <option value="">请选择商品</option>
                    {products.map((product) => (
                      <option key={product.id} value={product.id}>
                        {productOptionLabel(product)}
                      </option>
                    ))}
                  </select>
                </label>
                <label>
                  <span>数量</span>
                  <input
                    value={line.qty}
                    onChange={(event) => onLineChange(index, { qty: event.target.value })}
                    inputMode="decimal"
                  />
                </label>
                <label>
                  <span>单价</span>
                  <input
                    value={line.unitPrice}
                    onChange={(event) => onLineChange(index, { unitPrice: event.target.value })}
                    inputMode="decimal"
                  />
                </label>
                <div className="line-amount">
                  金额 {formatMoney(lineAmountOf(line))}
                </div>
                <button
                  type="button"
                  onClick={() => onRemoveLine(index)}
                  disabled={lines.length <= 1}
                  className="btn btn-row"
                >
                  删除
                </button>
              </div>

              <div className="line-batches">
                <span className="chip-none">
                  引用批次（至少 1 个，只能是发出公司批次 D22）
                </span>
                <div className="chip-row">
                  {!line.productId ? (
                    <span className="chip-none">先选商品，再选批次</span>
                  ) : rowBatches.length === 0 ? (
                    <span className="chip-none">
                      发出公司该商品暂无批次（跨公司的批次不会出现）
                    </span>
                  ) : (
                    rowBatches.map((batch) => {
                      const checked = line.batchIds.includes(batch.id);
                      return (
                        <button
                          key={batch.id}
                          type="button"
                          onClick={() =>
                            onLineChange(index, {
                              batchIds: checked
                                ? line.batchIds.filter((id) => id !== batch.id)
                                : [...line.batchIds, batch.id],
                            })
                          }
                          className={`chip${checked ? ' on' : ''}`}
                        >
                          {batchOptionLabel(batch)}
                        </button>
                      );
                    })
                  )}
                </div>
              </div>
            </div>
          );
        })}

        <button type="button" onClick={onAddLine} className="btn form-add">
          + 加一行商品
        </button>
      </div>

      {gap ? <p className="alert alert-warn alert-sm">{gap}</p> : null}

      {errors.length > 0 ? (
        <ul className="alert alert-bad alert-sm">
          {errors.map((item) => (
            <li key={item}>· {item}</li>
          ))}
        </ul>
      ) : null}
      {serverIssues.length > 0 ? (
        <ul className="alert alert-bad alert-sm">
          {serverIssues.map((issue) => (
            <li key={`${issue.path}-${issue.message}`}>
              ·{' '}
              {issue.path ? <code className="mono">{issue.path}</code> : null}{' '}
              {issue.message}
            </li>
          ))}
        </ul>
      ) : null}

      {formNotice ? (
        <p className="alert alert-warn alert-sm" role="status">
          {formNotice}
        </p>
      ) : null}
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

/* ------------------------------ 详情 ------------------------------ */

interface DetailPanelProps {
  readonly order: InternalTradeOrderDetail;
  readonly products: readonly Product[];
  readonly batches: readonly InventoryBatch[];
  readonly canUpdate: boolean;
  readonly canCancel: boolean;
  readonly canReceive: boolean;
  /** `internal_trade.ship`：发货与撤销发货共用这个权限点，不是 update。 */
  readonly canShip: boolean;
  /**
   * D106：当前登录人就是本单经手人（`handlerId !== null && handlerId === me.employeeId`）。
   * 各动作判权 = 对应 scope **或** isOwnOrder；`handlerId` 被服务端脱敏成 null 时只能按 scope。
   */
  readonly isOwnOrder: boolean;
  readonly busy: boolean;
  readonly receiveBusy: boolean;
  readonly dispatchBusy: boolean;
  readonly revokeBusy: boolean;
  /** 该单正在填撤销原因（点「撤销发货」只展开输入区，不发请求）。 */
  readonly revoking: boolean;
  readonly revokeReason: string;
  readonly revokeError: string | null;
  readonly onClose: () => void;
  readonly onEdit: () => void;
  readonly onCancel: () => void;
  readonly onReceive: () => void;
  readonly onDispatch: () => void;
  readonly onStartRevoke: () => void;
  readonly onRevokeReasonChange: (value: string) => void;
  readonly onSubmitRevoke: () => void;
  readonly onCancelRevoke: () => void;
}

export function DetailPanel({
  order,
  products,
  batches,
  canUpdate,
  canCancel,
  canReceive,
  canShip,
  isOwnOrder,
  busy,
  receiveBusy,
  dispatchBusy,
  revokeBusy,
  revoking,
  revokeReason,
  revokeError,
  onClose,
  onEdit,
  onCancel,
  onReceive,
  onDispatch,
  onStartRevoke,
  onRevokeReasonChange,
  onSubmitRevoke,
  onCancelRevoke,
}: DetailPanelProps) {
  const employeeLabel = useEmployeeLabel();
  // 金额按 view_price 脱敏时是 null：整单合计只能一起显示「—」，不能把 null 当 0 累加。
  const lineAmounts = order.lines.map((line) => line.amount);
  const lineTotal = lineAmounts.some((value) => value === null)
    ? null
    : sumDecimal(lineAmounts as readonly string[]);
  const cancelReason = cancelDisabledReason(order.cancelable.reason);
  // D106：每个动作各自是「该动作 scope 或本单经手人」，不互相借用（update 不能顶 ship）。
  const canUpdateNow = canUpdate || isOwnOrder;
  const canCancelNow = canCancel || isOwnOrder;
  const canReceiveNow = canReceive || isOwnOrder;
  const canShipNow = canShip || isOwnOrder;

  return (
    <section className="card detail">
      <DetailHead
        docLabel="内部交易单"
        orderNo={order.orderNo}
        pill={<StatusBadge status={order.status} />}
        meta={
          <>
            <span>{tradeRouteText(order)}</span>
            <DetailMetaDot />
            <span>经手人 {employeeLabel(order.handlerId)}</span>
            <DetailMetaDot />
            <span>开单 {formatShanghaiDateTimeMinute(order.createdAt)}</span>
          </>
        }
        onClose={onClose}
      />
      <DetailTrack steps={TRADE_STEPS} current={order.status} />

      <DocMeta
        columns={4}
        items={[
          { label: '内部价', value: formatMoney(order.internalPrice), tone: 'money' },
          { label: '明细合计', value: formatMoney(lineTotal), tone: 'money' },
          { label: '在途量', value: formatQty(order.inTransitQty), mono: true },
          { label: '明细行数', value: `${order.lines.length} 行`, mono: true },
        ]}
      />

      <div className="ln">
        <table>
          <thead>
            <tr>
              <th>商品</th>
              <th>批次（D22）</th>
              <th className="num">数量</th>
              <th className="num">单价</th>
              <th className="num">金额</th>
            </tr>
          </thead>
          <tbody>
            {order.lines.map((line, index) => (
              <tr key={`${line.productId}-${index}`}>
                <td>{productNameOf(products, line.productId)}</td>
                <td className="cell-muted">
                  {line.batchIds.map((id) => batchLabelOf(batches, id)).join(' / ')}
                </td>
                <td className="num">{formatQty(line.qty)}</td>
                <td className="num">{formatMoney(line.unitPrice)}</td>
                <td className="num">{formatMoney(line.amount)}</td>
              </tr>
            ))}
          </tbody>
          <LinesFooter
            colSpan={4}
            note={`共 ${order.lines.length} 行 · 数量合计 ${formatQty(totalLineQty(order.lines))}`}
            sum={formatMoney(lineTotal)}
          />
        </table>
      </div>

      <div className="detail-acts">
        <button
          type="button"
          disabled={!canUpdateNow || !canEdit(order.status)}
          onClick={onEdit}
          className="btn btn-ghost"
          title={canEdit(order.status) ? undefined : '只有「进行中」能改单（D68②）'}
        >
          修改
        </button>
        {canShipNow && order.status === '进行中' ? (
          <button
            type="button"
            disabled={dispatchBusy}
            onClick={onDispatch}
            className="btn btn-primary"
          >
            {dispatchBusy ? '发货中…' : '发货'}
          </button>
        ) : null}
        {canShipNow && order.status === '在途' && !revoking ? (
          <button
            type="button"
            disabled={revokeBusy}
            onClick={onStartRevoke}
            className="btn btn-ghost"
          >
            撤销发货
          </button>
        ) : null}
        {order.status === '在途' ? (
          <button
            type="button"
            disabled={!canReceiveNow || receiveBusy}
            onClick={onReceive}
            title={!canReceiveNow ? '当前身份没有 internal_trade.approve 权限' : undefined}
            className="btn btn-primary"
          >
            到货确认
          </button>
        ) : order.status === '进行中' ? (
          <span className="detail-why">{receiveDisabledReason(order.status)}</span>
        ) : (
          <span className="detail-why">{dispatchDisabledReason(order.status)}</span>
        )}
        {order.status === '在途' && !canReceiveNow ? (
          <span className="detail-why">当前身份没有 internal_trade.approve 权限</span>
        ) : null}
        <button
          type="button"
          disabled={!canCancelNow || !order.cancelable.allowed || busy}
          onClick={onCancel}
          className="btn danger act-end"
        >
          取消单据
        </button>
        {!order.cancelable.allowed && cancelReason ? (
          <span className="detail-why">{cancelReason}</span>
        ) : null}
      </div>

      {revoking ? (
        <div className="alert alert-warn">
          <h4>撤销发货</h4>
          <p>撤销会把单据退回「进行中」并释放这笔在途占用（不转司）。</p>
          <div className="detail-acts">
            <label className="reason-field">
              <span>撤销原因（必填）</span>
              <input
                value={revokeReason}
                onChange={(event) => onRevokeReasonChange(event.target.value)}
                maxLength={200}
                placeholder="例如：批次锁错，需要重新发货"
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
            <button type="button" onClick={onCancelRevoke} className="btn btn-ghost">
              取消
            </button>
          </div>
          {revokeError ? <p className="detail-why">{revokeError}</p> : null}
        </div>
      ) : null}

      <p className="detail-why">
        「发货」（权限点 internal_trade.ship）把「进行中」推进「在途」，并锁住发出公司批次的可用量；
        「撤销发货」（同为 internal_trade.ship）退回「进行中」并释放这笔在途占用，必须填原因。
        「到货确认」已接入（D31 / D68③）：仅「在途」可点，确认后批次在同一事务里转入接收公司、
        N 单置为已完成，不可撤销。
      </p>
    </section>
  );
}

/* ------------------------------ 撤销发货草稿 ------------------------------ */

/**
 * 撤销原因校验（与服务端契约一致：trim 后 1–200 字）。
 *
 * 抽成纯函数是刻意的：本仓 Web 测试不带 jsdom（`renderToStaticMarkup` 做静态断言），
 * 交互路径只能靠纯逻辑 + 静态渲染断言覆盖，不能再依赖原生 prompt 的效果。
 */
export function revokeReasonError(reason: string): string | null {
  const trimmed = reason.trim();
  if (trimmed === '') return '撤销发货必须填写原因，本次未提交。';
  if (trimmed.length > 200) return '撤销原因不能超过 200 字，本次未提交。';
  return null;
}

/**
 * 「撤销发货」第一步：只打开原因输入区，**不发请求**；非「在途」时给状态原因。
 * 返回 `orderId` 表示要锁定哪张单的草稿，由页面写进 `revokingId`。
 */
export function openRevokeDispatch(
  order: InternalTradeOrderDetail,
): { readonly orderId: string } | { readonly error: string } {
  if (order.status !== '在途') {
    return { error: dispatchDisabledReason(order.status) ?? '只有「在途」能撤销发货' };
  }
  return { orderId: order.id };
}

/**
 * 「确认撤销」的提交入参：校验通过才把 trim 后的原因交给 mutation；
 * 返回 `error` 时页面只展示提示，不调接口。
 */
export function confirmRevokeDispatch(
  order: InternalTradeOrderDetail,
  reason: string,
):
  | { readonly input: { readonly order: InternalTradeOrderDetail; readonly reason: string } }
  | { readonly error: string } {
  const error = revokeReasonError(reason);
  if (error !== null) return { error };
  return { input: { order, reason: reason.trim() } };
}

/* ------------------------------ 页面 ------------------------------ */

export function InternalTradeOrdersPage() {
  const queryClient = useQueryClient();
  const me = useQuery({ queryKey: authKeys.me, queryFn: () => authApi.me(), retry: false });
  /** 列表「经手人」列回显姓名，不再露 id 前 8 位（详情面板早就这么做了）。 */
  const employeeLabel = useEmployeeLabel();

  const [status, setStatus] = useState<'' | InternalTradeOrderStatus>('');
  /**
   * 看谁的（D106）。空串 = 不传参数，由服务端按权限定。
   *
   * 只在有 `internal_trade.read_all` 时给这个开关 —— 没权限的人拿到一个切不动的下拉框
   * 比没有更糟：他会以为「全部」里应该有别人的单，只是自己点不动。
   */
  const [scopeFilter, setScopeFilter] = useState<'' | 'mine' | 'all'>('');
  const [keyword, setKeyword] = useState('');
  /**
   * 经手人（稿子工具栏那个 `select.sel`，`title="handlerId：经手人"`）。
   *
   * `InternalTradeOrderListQuerySchema` 没有 `handlerId` 参数，所以它筛的是**本页已加载的行**，
   * 与采购单 A / 加工单 B / 销售单 E 同一口径（`title` 里写明「本页内筛选」）。
   * 存在理由是稿子有：不画的话工具栏右侧就只剩分段开关，看着像少了一半。
   */
  const [handlerFilter, setHandlerFilter] = useState('');
  const [cursors, setCursors] = useState<(string | null)[]>([null]);
  const [pageIndex, setPageIndex] = useState(0);

  const [formOpen, setFormOpen] = useState(false);
  const [editing, setEditing] = useState<InternalTradeOrderDetail | null>(null);
  const [formFrom, setFormFrom] = useState('');
  const [formTo, setFormTo] = useState('');
  const [internalPrice, setInternalPrice] = useState('');
  const [lines, setLines] = useState<InternalTradeLineDraft[]>([{ ...EMPTY_LINE }]);
  const [clientErrors, setClientErrors] = useState<string[]>([]);
  const [actionError, setActionError] = useState<string | null>(null);
  /** 版本冲突后已把最新 version 接上时的提示（与红色报错互斥）。 */
  const [staleNotice, setStaleNotice] = useState<string | null>(null);
  /** 编辑保存撞版本冲突：保存最新详情供用户显式选择，绝不自动把草稿接上新版本。 */
  const [staleConflict, setStaleConflict] = useState<InternalTradeOrderDetail | null>(null);
  const [detailId, setDetailId] = useState<string | null>(
    detailIdFromLocation,
  );
  const detailIdRef = useRef<string | null>(detailId);
  const receivingIdRef = useRef<string | null>(null);
  const receiveSessionRef = useRef(0);
  const receiveDraftRef = useRef(0);
  const createPendingRef = useRef(false);
  const [createdProducts, setCreatedProducts] = useState<Record<string, Product>>({});
  /** 撤销发货的原因草稿：点「撤销发货」只展开输入区，确认为空时不发请求。 */
  const [revokingId, setRevokingId] = useState<string | null>(null);
  const [revokeReason, setRevokeReason] = useState('');
  const [revokeError, setRevokeError] = useState<string | null>(null);
  /** 到货确认必须先逐一选好接收公司商品；未确认映射前不提交。 */
  const [receivingId, setReceivingId] = useState<string | null>(null);
  const [receiveMappings, setReceiveMappings] = useState<Record<string, string>>({});
  const [receiveError, setReceiveError] = useState<string | null>(null);
  const [newProductFor, setNewProductFor] = useState<string | null>(null);
  const [newProductName, setNewProductName] = useState('');
  const [newProductUnit, setNewProductUnit] = useState('');
  const [newProductNo, setNewProductNo] = useState('');

  const scope = me.data?.scope;
  const can = (action: ScopeAction) => allows(scope, 'internal_trade', action);
  const canReadProducts = allows(scope, 'product', 'read');
  const canCreateProduct = allows(scope, 'product', 'create');
  const myCompanyIds = me.data?.companyIds ?? [];

  useEffect(() => {
    setCursors([null]);
    setPageIndex(0);
  }, [status, keyword]);

  const filters = useMemo(
    () => ({
      status: status || undefined,
      keyword: keyword.trim() || undefined,
      cursor: cursors[pageIndex] ?? null,
      scope: scopeFilter || undefined,
    }),
    [status, keyword, cursors, pageIndex, scopeFilter],
  );

  const list = useQuery({
    queryKey: internalTradeQueryKeys.list(filters),
    queryFn: () => internalTradesApi.list(filters),
  });

  const detail = useQuery({
    queryKey: internalTradeQueryKeys.detail(detailId),
    queryFn: () => internalTradesApi.detail(detailId!),
    enabled: detailId !== null,
  });

  const companies = useQuery({
    queryKey: internalTradeQueryKeys.companies,
    queryFn: () => internalTradesApi.listCompanies(),
    staleTime: 5 * 60_000,
  });

  const listItems = list.data?.items ?? [];
  const detailData = detail.data ?? null;
  const receivingCompanyId =
    receivingId !== null && detailData?.id === receivingId ? detailData.toCompanyId : '';

  const sourceProducts = useCursorCandidates<Product>({
    scopeKey: `internal-trade-source:${formFrom || 'all'}`,
    queryKey: ({ keyword, cursor, limit }) => internalTradeQueryKeys.products(formFrom || undefined, { keyword, cursor, limit }),
    fetchPage: (params) => internalTradesApi.listProducts(formFrom || undefined, params),
    enabled: canReadProducts,
    staleTime: 30_000,
  });

  const targetProducts = useCursorCandidates<Product>({
    scopeKey: `internal-trade-target:${receivingCompanyId}`,
    queryKey: ({ keyword, cursor, limit }) =>
      internalTradeQueryKeys.receiveProducts(receivingCompanyId, { keyword, cursor, limit }),
    fetchPage: (params) => internalTradesApi.listProducts(receivingCompanyId, params),
    enabled: receivingCompanyId.length > 0 && canReadProducts,
    staleTime: 30_000,
  });

  // 明细只回 productId：已加载候选 + 当前引用商品的精确回填，保证第 201 条以后也能正确识别。
  const referencedProductIds = useMemo(() => {
    const ids = new Set<string>();
    for (const order of listItems) {
      for (const line of order.lines) ids.add(line.productId);
    }
    if (detailData) {
      for (const line of detailData.lines) ids.add(line.productId);
    }
    for (const line of lines) {
      if (line.productId) ids.add(line.productId);
    }
    return [...ids];
  }, [list.data, detail.data, lines]);

  const knownProductMap = useMemo(() => {
    const map = new Map<string, Product>();
    for (const product of sourceProducts.known.values()) map.set(product.id, product);
    for (const product of targetProducts.known.values()) map.set(product.id, product);
    for (const product of Object.values(createdProducts)) map.set(product.id, product);
    return map;
  }, [sourceProducts.known, targetProducts.known, createdProducts]);
  const missingProductIds = referencedProductIds.filter((id) => !knownProductMap.has(id));
  const productDetailQueries = useQueries({
    queries: missingProductIds.map((id) => ({
      queryKey: internalTradeQueryKeys.productDetail(id),
      queryFn: () => internalTradesApi.getProduct(id),
      enabled: canReadProducts,
      staleTime: 5 * 60_000,
      retry: false,
    })),
  });
  const lookupProductMap = new Map(knownProductMap);
  for (const query of productDetailQueries) {
    if (query.data) lookupProductMap.set(query.data.id, query.data);
  }
  const lookupProducts = [...lookupProductMap.values()];

  const sourceOptionMap = new Map<string, Product>();
  for (const product of sourceProducts.items) sourceOptionMap.set(product.id, product);
  for (const product of sourceProducts.knownItems) {
    if (formFrom && product.companyId !== formFrom) continue;
    sourceOptionMap.set(product.id, product);
  }
  for (const line of lines) {
    if (!line.productId) continue;
    const product = lookupProductMap.get(line.productId);
    if (product && (!formFrom || product.companyId === formFrom)) {
      sourceOptionMap.set(product.id, product);
    }
  }
  const sourceOptionProducts = [...sourceOptionMap.values()];

  const targetValidationMap = new Map<string, Product>();
  for (const product of targetProducts.knownItems) {
    if (!receivingCompanyId || product.companyId === receivingCompanyId) {
      targetValidationMap.set(product.id, product);
    }
  }
  for (const product of Object.values(createdProducts)) {
    if (!receivingCompanyId || product.companyId === receivingCompanyId) {
      targetValidationMap.set(product.id, product);
    }
  }
  const targetValidationProducts = [...targetValidationMap.values()];
  const targetOptionsFor = (sourceProductId: string): Product[] => {
    const selectedId = receiveMappings[sourceProductId] ?? '';
    const map = new Map<string, Product>();
    for (const product of targetProducts.optionsFor(selectedId)) {
      if (!receivingCompanyId || product.companyId === receivingCompanyId) {
        map.set(product.id, product);
      }
    }
    for (const product of Object.values(createdProducts)) {
      if (!receivingCompanyId || product.companyId === receivingCompanyId) {
        map.set(product.id, product);
      }
    }
    return [...map.values()];
  };

  // 批次只取**发出公司**的：跨公司的批次不该出现在下拉里（D22）。
  const batches = useQuery({
    queryKey: internalTradeQueryKeys.batches(formFrom),
    queryFn: () => internalTradesApi.listBatches(formFrom || undefined),
    enabled: formFrom.length > 0,
  });

  /** 列表与详情里的批次号回显用（发出公司可能各不相同，这里按可见范围取一份）。 */
  const detailBatches = useQuery({
    queryKey: internalTradeQueryKeys.batches(''),
    queryFn: () => internalTradesApi.listBatches(),
    staleTime: 60_000,
  });

  const companyOptions: readonly CompanyOption[] = useMemo(() => {
    const items = companies.data?.items ?? [];
    if (items.length > 0) {
      return items.map((item) => ({ id: item.id, name: item.name, code: item.code ?? '' }));
    }
    // `/companies` 还没回来时先用 me 的公司 id 占位，至少不会阻塞开单。
    return myCompanyIds.map((id) => ({ id, name: id, code: '' }));
  }, [companies.data, myCompanyIds]);

  const save = useMutation({
    mutationFn: () => {
      const handlerId = me.data?.employeeId ?? '';
      const drafts = lines.map((line) => ({
        productId: line.productId,
        batchIds: line.batchIds,
        qty: line.qty.trim(),
        unitPrice: line.unitPrice.trim(),
        amount: lineAmountOf(line),
      }));
      if (editing) {
        // D106/契约：改单不带 handlerId 即保留原经手人（不默认写成修改者，结算归属不漂移）。
        return internalTradesApi.update(
          editing.id,
          updateInputOf(lines, internalPrice),
          editing.version,
        );
      }
      return internalTradesApi.create({
        fromCompanyId: formFrom,
        toCompanyId: formTo,
        handlerId,
        lines: drafts,
        internalPrice: internalPrice.trim(),
      });
    },
    onSuccess: async (order) => {
      await queryClient.invalidateQueries({ queryKey: ['internal-trades'] });
      resetForm();
      selectDetail(order.id);
    },
    /**
     * 版本冲突（别人先改过）：保留草稿并把最新详情摆到用户面前，**不自动把
     * version 改成最新版本**——否则用户再点保存就拿旧草稿覆盖别人的并发修改。
     * 必须显式「重新读取最新版本」或「保留草稿并基于最新版本继续」后才能再存（D60）。
     */
    onError: async (error) => {
      if (!editing) return;
      const fresh = await recoverFromStaleVersion(error, editing.id, internalTradesApi.detail);
      if (!fresh) {
        // 非 stale 的红条由 `save.error` 渲染；stale 但读不到最新版本时那条被抑制，必须在这里兜底
        if (isStaleVersionError(error)) setActionError(staleUnrecoveredText());
        return;
      }
      setStaleConflict(fresh);
      setStaleNotice(null);
      await queryClient.invalidateQueries({ queryKey: ['internal-trades'] });
    },
  });

  const cancelOrder = useMutation({
    mutationFn: (order: InternalTradeOrderDetail) =>
      internalTradesApi.cancel(order.id, order.version),
    onSuccess: async () => {
      setActionError(null);
      await queryClient.invalidateQueries({ queryKey: ['internal-trades'] });
    },
    /**
     * 取消撞版本冲突（别人刚改过 / 刚取消了这张单）：同步最新版本并说明，
     * 不自动重提——取消不可逆，让用户看清当前状态再点（D60）。
     */
    onError: async (error, order) => {
      const fresh = await recoverFromStaleVersion(error, order.id, internalTradesApi.detail);
      if (!fresh) {
        setActionError(describeWriteError(error, '取消失败，请稍后重试'));
        return;
      }
      setActionError(null);
      setStaleNotice(staleActionRetryText(fresh.version, '取消'));
      await queryClient.invalidateQueries({ queryKey: ['internal-trades'] });
    },
  });

  const receiveOrder = useMutation({
    mutationFn: (input: {
      readonly order: InternalTradeOrderDetail;
      readonly productMappings: readonly InternalTradeProductMapping[];
      readonly receiveOrderId: string;
      readonly detailId: string;
      readonly sessionToken: number;
      readonly draftToken: number;
    }) =>
      internalTradesApi.receive(input.order.id, input.order.version, input.productMappings),
    onSuccess: async (_saved, input) => {
      if (isCurrentReceiveDraft(input)) {
        setActionError(null);
        setReceiveError(null);
        closeReceiveSession();
      }
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ['internal-trades'] }),
        queryClient.invalidateQueries({ queryKey: ['inventory'] }),
        queryClient.invalidateQueries({ queryKey: ['masterdata', 'products'] }),
      ]);
    },
    /**
     * 到货确认撞版本冲突（别人刚改过 / 刚确认了这张单）：同步最新版本并说明，
     * 不自动重提——到货确认不可逆，让用户看清当前状态再点（D60）。
     */
    onError: async (error, input) => {
      if (!isCurrentReceiveDraft(input)) return;
      const fresh = await recoverFromStaleVersion(error, input.order.id, internalTradesApi.detail);
      if (!isCurrentReceiveDraft(input)) return;
      if (!fresh) {
        setReceiveError(describeWriteError(error, '到货确认失败，请稍后重试'));
        return;
      }
      setActionError(null);
      setReceiveError(null);
      closeReceiveSession();
      setStaleNotice(staleActionRetryText(fresh.version, '到货确认'));
      await queryClient.invalidateQueries({ queryKey: ['internal-trades'] });
    },
  });

  const createTargetProduct = useMutation({
    mutationFn: (input: {
      readonly sourceProductId: string;
      readonly companyId: string;
      readonly name: string;
      readonly unit: string;
      readonly productNo?: string;
      readonly receiveOrderId: string;
      readonly detailId: string;
      readonly sessionToken: number;
      readonly draftToken: number;
    }) =>
      masterdataApi.createProduct({
        companyId: input.companyId,
        name: input.name,
        unit: input.unit,
        ...(input.productNo ? { productNo: input.productNo } : {}),
      }),
    onSuccess: async (saved, input) => {
      if (isCurrentCreateDraft(input)) {
        setCreatedProducts((current) => ({ ...current, [saved.id]: saved }));
        setReceiveMappings((current) => ({ ...current, [input.sourceProductId]: saved.id }));
        setReceiveError(null);
        setNewProductFor(null);
        setNewProductName('');
        setNewProductUnit('');
        setNewProductNo('');
      }
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ['masterdata', 'products'] }),
        queryClient.invalidateQueries({
          queryKey: ['internal-trades', 'refs', 'receive-products', input.companyId],
        }),
      ]);
    },
    onError: (error, input) => {
      if (!isCurrentCreateDraft(input)) return;
      setReceiveError(describeWriteError(error, '新建接收公司商品失败，请稍后重试'));
    },
    onSettled: () => {
      createPendingRef.current = false;
    },
  });

  const dispatchOrder = useMutation({
    mutationFn: (order: InternalTradeOrderDetail) =>
      internalTradesApi.dispatch(order.id, order.version),
    onSuccess: async () => {
      setActionError(null);
      await queryClient.invalidateQueries({ queryKey: ['internal-trades'] });
    },
    /**
     * 发货撞版本冲突（别人刚改过 / 刚发了货）：同步最新版本并说明，不自动重提——
     * 状态可能已经推进到「在途」，重复发货会被服务端拒（D60）。
     */
    onError: async (error, order) => {
      const fresh = await recoverFromStaleVersion(error, order.id, internalTradesApi.detail);
      if (!fresh) {
        setActionError(describeWriteError(error, '发货失败，请稍后重试'));
        return;
      }
      setActionError(null);
      setStaleNotice(staleActionRetryText(fresh.version, '发货'));
      await queryClient.invalidateQueries({ queryKey: ['internal-trades'] });
    },
  });

  const revokeDispatchOrder = useMutation({
    mutationFn: (input: { readonly order: InternalTradeOrderDetail; readonly reason: string }) =>
      internalTradesApi.dispatchRevoke(input.order.id, input.order.version, input.reason),
    onSuccess: async () => {
      setActionError(null);
      setRevokingId(null);
      setRevokeReason('');
      setRevokeError(null);
      await queryClient.invalidateQueries({ queryKey: ['internal-trades'] });
    },
    /**
     * 撤销发货撞版本冲突（别人刚改过 / 刚刚到货确认）：同步最新版本并说明，不自动重提——
     * 单子可能已经「已完成」，再撤销只会被服务端拒（D60）。
     */
    onError: async (error, input) => {
      const fresh = await recoverFromStaleVersion(error, input.order.id, internalTradesApi.detail);
      if (!fresh) {
        setActionError(describeWriteError(error, '撤销发货失败，请稍后重试'));
        return;
      }
      setActionError(null);
      // 状态可能已经变了：收起草稿，让用户看清最新状态后再点一次（与 staleActionRetryText 一致）。
      setRevokingId(null);
      setRevokeReason('');
      setRevokeError(null);
      setStaleNotice(staleActionRetryText(fresh.version, '撤销发货'));
      await queryClient.invalidateQueries({ queryKey: ['internal-trades'] });
    },
  });

  function resetForm() {
    setFormOpen(false);
    setEditing(null);
    setFormFrom('');
    setFormTo('');
    setInternalPrice('');
    setLines([{ ...EMPTY_LINE }]);
    setClientErrors([]);
    save.reset();
    setStaleNotice(null);
    setStaleConflict(null);
  }

  const beginCreate = () => {
    setEditing(null);
    setStaleConflict(null);
    setStaleNotice(null);
    setFormFrom(myCompanyIds.length === 1 ? myCompanyIds[0]! : '');
    setFormTo('');
    setInternalPrice('');
    setLines([{ ...EMPTY_LINE }]);
    setClientErrors([]);
    save.reset();
    setFormOpen(true);
    selectDetail(null);
  };

  const beginEdit = (order: InternalTradeOrderDetail) => {
    setEditing(order);
    setStaleConflict(null);
    setStaleNotice(null);
    setFormFrom(order.fromCompanyId);
    setFormTo(order.toCompanyId);
    setInternalPrice(order.internalPrice ?? '');
    setLines(
      order.lines.length > 0
        ? order.lines.map((line) => ({
            productId: line.productId,
            batchIds: [...line.batchIds],
            qty: line.qty,
            unitPrice: line.unitPrice ?? '',
          }))
        : [{ ...EMPTY_LINE }],
    );
    setClientErrors([]);
    save.reset();
    setFormOpen(true);
  };

  /** 冲突已展示后，用户显式点「重新读取最新版本」：再取一次最新详情并替换草稿。 */
  const reloadLatestConflict = async () => {
    if (!editing) return;
    setActionError(null);
    try {
      const fresh = await internalTradesApi.detail(editing.id);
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

  /** 改单 / 取消都要先取最新详情：列表里的是旧版本，直接拿它的 version 会 409（D60）。 */
  const askCancel = (order: InternalTradeOrderDetail) => {
    /**
     * 列表行按钮只按「进行中」判断，服务端还可能因为「已完成 / 已被别人取消 / 有下游单据」拒绝。
     * 以前这里直接 return，用户点了没反应——必须把原因说出来。
     */
    if (!order.cancelable.allowed) {
      setActionError(cancelDisabledReason(order.cancelable.reason) ?? '当前状态不能取消这张单');
      return;
    }
    setActionError(null);
    if (
      globalThis.confirm?.(
        `确认取消内部交易单 ${order.orderNo} 吗？取消后不可恢复，错账请另开一张（D47）。`,
      ) === false
    ) {
      return;
    }
    cancelOrder.mutate(order);
  };

  function selectDetail(id: string | null) {
    if (detailIdRef.current === id) return;
    detailIdRef.current = id;
    // 切单即让旧单在途回调失效；旧回调只能刷新服务端数据，不能回写当前草稿。
    if (receivingIdRef.current !== null && receivingIdRef.current !== id) {
      receiveSessionRef.current += 1;
      receiveDraftRef.current += 1;
    }
    setDetailId(id);
  }

  function closeReceiveSession() {
    receivingIdRef.current = null;
    receiveSessionRef.current += 1;
    receiveDraftRef.current += 1;
    setReceivingId(null);
    setReceiveMappings({});
    setReceiveError(null);
    setNewProductFor(null);
    setNewProductName('');
    setNewProductUnit('');
    setNewProductNo('');
  }

  function isCurrentReceiveDraft(input: {
    readonly receiveOrderId: string;
    readonly detailId: string;
    readonly sessionToken: number;
    readonly draftToken: number;
  }): boolean {
    return (
      receivingIdRef.current === input.receiveOrderId &&
      detailIdRef.current === input.detailId &&
      receiveSessionRef.current === input.sessionToken &&
      receiveDraftRef.current === input.draftToken
    );
  }

  function isCurrentCreateDraft(input: {
    readonly receiveOrderId: string;
    readonly detailId: string;
    readonly sessionToken: number;
    readonly draftToken: number;
  }): boolean {
    return isCurrentReceiveDraft(input);
  }

  const askReceive = (order: InternalTradeOrderDetail) => {
    // 仅「在途」能确认到货；其余状态即便因旧数据点到，也要把原因说出来。
    const reason = receiveDisabledReason(order.status);
    if (reason !== null) {
      setActionError(reason);
      return;
    }
    setActionError(null);
    setReceiveError(null);
    setStaleNotice(null);
    if (receivingIdRef.current !== order.id) {
      receivingIdRef.current = order.id;
      receiveSessionRef.current += 1;
      receiveDraftRef.current += 1;
      setReceivingId(order.id);
      setReceiveMappings({});
      setNewProductFor(null);
      setNewProductName('');
      setNewProductUnit('');
      setNewProductNo('');
    } else {
      receiveDraftRef.current += 1;
    }
  };

  const cancelReceive = () => {
    closeReceiveSession();
  };

  const beginCreateTargetProduct = (sourceProductId: string) => {
    receiveDraftRef.current += 1;
    const source =
      lookupProductMap.get(sourceProductId) ?? sourceProducts.known.get(sourceProductId);
    setReceiveError(null);
    setNewProductFor(sourceProductId);
    setNewProductName(source?.name ?? '');
    setNewProductUnit(source?.unit ?? '');
    setNewProductNo('');
  };

  const cancelNewProduct = () => {
    receiveDraftRef.current += 1;
    setNewProductFor(null);
    setNewProductName('');
    setNewProductUnit('');
    setNewProductNo('');
  };

  const submitCreateTargetProduct = (order: InternalTradeOrderDetail) => {
    if (newProductFor === null || createPendingRef.current || createTargetProduct.isPending) {
      return;
    }
    if (!canCreateProduct) {
      setReceiveError('当前身份没有 product.create 权限，不能新建接收公司商品，请选择已有商品');
      return;
    }
    const name = newProductName.trim();
    const unit = newProductUnit.trim();
    if (!name || !unit) {
      setReceiveError('新建接收公司商品必须填写商品名称和单位');
      return;
    }
    setReceiveError(null);
    createPendingRef.current = true;
    createTargetProduct.mutate({
      sourceProductId: newProductFor,
      companyId: order.toCompanyId,
      name,
      unit,
      productNo: newProductNo.trim() || undefined,
      receiveOrderId: order.id,
      detailId: detailIdRef.current ?? order.id,
      sessionToken: receiveSessionRef.current,
      draftToken: receiveDraftRef.current,
    });
  };

  const submitReceive = (order: InternalTradeOrderDetail) => {
    if (receiveOrder.isPending) return;
    if (createPendingRef.current || createTargetProduct.isPending) {
      setReceiveError('新建接收公司商品尚未完成，请等待完成或取消后再确认到货，不能用旧映射提交');
      return;
    }
    if (!canReadProducts) {
      setReceiveError(
        '当前身份没有 product.read 权限，无法核对接收公司商品，本次未提交；请先让有权限的人配置接收公司商品',
      );
      return;
    }
    if (targetProducts.error) {
      setReceiveError('接收公司商品列表加载失败，本次未提交；请先重试加载商品');
      return;
    }
    if (targetProducts.state === 'loading' || targetProducts.isFetching) {
      setReceiveError('正在加载接收公司商品，请稍候再确认到货');
      return;
    }
    const error = receiveMappingError(order, receiveMappings, targetValidationProducts);
    if (error !== null) {
      setReceiveError(error);
      return;
    }
    setReceiveError(null);
    receiveOrder.mutate({
      order,
      productMappings: buildReceiveMappings(order, receiveMappings),
      receiveOrderId: order.id,
      detailId: detailIdRef.current ?? order.id,
      sessionToken: receiveSessionRef.current,
      draftToken: receiveDraftRef.current,
    });
  };

  const askDispatch = (order: InternalTradeOrderDetail) => {
    // 只有「进行中」能发货；旧数据点到也要把原因说出来，别让按钮没反应。
    if (order.status !== '进行中') {
      setActionError(dispatchDisabledReason(order.status) ?? '只有「进行中」能发货');
      return;
    }
    setActionError(null);
    if (
      globalThis.confirm?.(
        `确认发货内部交易单 ${order.orderNo} 吗？发货后单据进入在途，批次在发出公司的可用量会被锁定，撤销发货才能释放。`,
      ) === false
    ) {
      return;
    }
    dispatchOrder.mutate(order);
  };

  const beginRevokeDispatch = (order: InternalTradeOrderDetail) => {
    const opened = openRevokeDispatch(order);
    if ('error' in opened) {
      setActionError(opened.error);
      return;
    }
    setActionError(null);
    setRevokeError(null);
    setRevokeReason('');
    setRevokingId(opened.orderId);
  };

  const submitRevokeDispatch = (order: InternalTradeOrderDetail) => {
    if (revokingId !== order.id) return;
    const confirmed = confirmRevokeDispatch(order, revokeReason);
    if ('error' in confirmed) {
      setRevokeError(confirmed.error);
      return;
    }
    setRevokeError(null);
    revokeDispatchOrder.mutate(confirmed.input);
  };

  const cancelRevokeDispatch = () => {
    setRevokingId(null);
    setRevokeReason('');
    setRevokeError(null);
  };

  const serverIssues = save.error instanceof ApiError ? extractIssues(save.error.details) : [];
  const rows = list.data?.items ?? [];
  const nextCursor = list.data?.nextCursor ?? null;
  /** 经手人筛的是「本页已加载的行」——后端没有该查询参数，别让人以为是服务端全量。 */
  const visibleRows = handlerFilter ? rows.filter((row) => row.handlerId === handlerFilter) : rows;
  /**
   * 列表四态（v0.13 `data-state`）：算一个字符串交给 DOM，渲染分支由 CSS 决定。
   * 判据用**实际画出来的行**：经手人筛到 0 行时要显示「没有符合条件的单据」，
   * 只看 `rows.length` 会渲染出「filled 但一行没有」的空白表。
   */
  const listState: ListState = resolveListState({
    isPending: list.isPending,
    hasError: list.error !== null,
    isEmpty: visibleRows.length === 0,
  });
  const detailOrder = detail.data;
  const receivingOrder =
    detailOrder && receivingId === detailOrder.id ? detailOrder : null;
  const meData = me.data;

  /**
   * 状态统计片（稿子 `orderTools()` L1612–1614 的 `div.chips`）。
   *
   * 片**恒列契约四档**（`INTERNAL_TRADE_STATES`：进行中 / 在途 / 已完成 / 已取消）+「全部」。
   * 稿子写的是「本批数据里出现过的状态」，但那是演示数据的副作用：滤掉某一档后其余档会从
   * 界面上消失，用户只能先点回「全部」才能切（D10）。
   *
   * `<b>` 里的数字**只在能算准时画**：N 单走游标分页（`PageQuerySchema` 只有 cursor/limit，
   * 响应没有 `total`、也没有分组计数），但「第一页 + `nextCursor === null`」等价于
   * 「一次装下了全部」，此时本页数就是全量数；按状态筛过之后也不画——计数只剩那一档、
   * 其余恒为 0，读起来像「一张都没有」。
   */
  const showCounts = status === '' && pageIndex === 0 && nextCursor === null;
  const countOf = (value: '' | InternalTradeOrderStatus) =>
    value === '' ? rows.length : rows.filter((row) => row.status === value).length;

  /** 经手人下拉的选项：本页出现过的经手人（去重、保序）。 */
  const handlerOptions = [
    ...new Set(rows.map((row) => row.handlerId).filter((id): id is string => Boolean(id))),
  ];

  /**
   * 空态分两套（稿子 `orderTable()` 的 `emptyOpts`）：
   * 筛过但没结果 → `filter` 图标 +「没有符合条件的单据」+ 清除筛选；
   * 真没数据 → `inbox` + 稿子 EMPTY 文案（`design/v3.0/index.html` L1150）。
   * 两种混成一句会让人以为单据丢了。
   */
  const hasFilter = keyword !== '' || status !== '' || scopeFilter === 'mine' || handlerFilter !== '';

  const clearFilters = () => {
    setKeyword('');
    setStatus('');
    setScopeFilter('');
    setHandlerFilter('');
    setCursors([null]);
    setPageIndex(0);
  };

  /** 整单金额 = 行金额合计。任一行为 null（无 `internal_trade.view_price`，D79）就整体遮罩。 */
  const amountOf = (order: InternalTradeOrder): string | null => {
    const amounts = order.lines.map((line) => line.amount);
    return amounts.some((value) => value === null)
      ? null
      : sumDecimal(amounts as readonly string[]);
  };

  return (
    <section className="page-body">
      {/* 页头照稿子 `head()`（L1556）：`div.ph` 一行大标题 + 一行说明 + `div.acts`。
          组装交给 `PageHeader`（与 A / B / E 同一份 DOM），按钮用 `PageAction` 带 `svg.ic`：
          稿子的「＋」是图标不是文本节点，手写 `" + 新建…"` 会多出一段文字、`ui:dom` 对不上。 */}
      <PageHeader
        title="内部交易单 N"
        subtitle={PAGE_DESCRIPTION}
        actions={
          <PageAction
            label="新建内部交易单"
            icon="plus"
            primary
            onClick={beginCreate}
            disabled={!can('create') || myCompanyIds.length === 0}
            title={
              !can('create')
                ? '需要 internal_trade.create 权限'
                : myCompanyIds.length === 0
                  ? '当前账号没有可调拨的公司，请联系管理员分配公司权限'
                  : '执行「新建内部交易单」· 需要 internal_trade.create 权限'
            }
          />
        }
      />

      {/*
        工具栏照稿子 `orderTools()`（`design/v3.0/index.html` L1612–1620）**逐节点搬**：
        `div#dyn[data-state]` → `div.tools`（`label.field` 搜索 → `div.chips` 统计片 →
        `div.grow` 撑开 → `div.seg` 范围 → `select.sel` 经手人）→ `div#tbl` → `div.card.list-card`。

        两层 wrapper 不是冗余：稿子拿它们当四态切块的宿主（`#dyn` / `#tbl`），
        `ui:dom` 比的是块序列，少一层就整体错位一条（A / B / E 三页都补过这一层）。

        发出 / 接收公司两个下拉仍然删掉（D4）：稿子工具栏里没有它们，公司归顶栏切换器。
      */}
      <div data-state={listState}>
        <div className="tools">
          <label className="field">
            <Icon name="search" />
            <input
              value={keyword}
              onChange={(event) => setKeyword(event.target.value)}
              placeholder="搜索单号、对接公司、商品…"
              aria-label="搜索单号、对接公司或商品"
              autoComplete="off"
            />
          </label>
          <div
            className="chips"
            title={
              showCounts
                ? '状态统计：一次装下了全部单据'
                : '条数未显示 —— 后端无分组计数，仅在「未按状态筛选且一页装下全部」时才画'
            }
          >
            <button
              type="button"
              className={status === '' ? 'chip on' : 'chip'}
              aria-pressed={status === ''}
              onClick={() => {
                setStatus('');
                setCursors([null]);
                setPageIndex(0);
              }}
            >
              全部
              {showCounts ? <b>{countOf('')}</b> : null}
            </button>
            {INTERNAL_TRADE_STATES.map((item) => (
              <button
                key={item}
                type="button"
                className={status === item ? 'chip on' : 'chip'}
                aria-pressed={status === item}
                title={INTERNAL_TRADE_STATE_HINT[item]}
                onClick={() => {
                  setStatus(item);
                  setCursors([null]);
                  setPageIndex(0);
                }}
              >
                {item}
                {showCounts ? <b>{countOf(item)}</b> : null}
              </button>
            ))}
          </div>
        <div className="grow" />
        {/*
          看谁的（D106）：有 `internal_trade.read_all` 才给开关；没有就直说「仅显示本人单据」，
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
                  setCursors([null]);
                  setPageIndex(0);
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
                  // 换「看谁的」等于换了一组数据，旧游标指向的位置在新集合里没有意义。
                  setCursors([null]);
                  setPageIndex(0);
                  // 「只看我的」时下拉跟着禁用，留着上次选的人会让人以为筛的是别人。
                  setHandlerFilter('');
                }}
              >
                只看我的
              </button>
            </div>
            <select
              className="sel"
              value={handlerFilter}
              onChange={(event) => setHandlerFilter(event.target.value)}
              disabled={scopeFilter === 'mine'}
              title="handlerId：经手人（本页内筛选，服务端暂无该参数）"
              aria-label="经手人"
            >
              <option value="">全部经手人</option>
              {handlerOptions.map((id) => (
                <option key={id} value={id}>
                  {employeeLabel(id)}
                </option>
              ))}
            </select>
          </>
        ) : (
          <span className="note">仅显示本人单据（无 read_all 权限）</span>
        )}
      </div>

      {formOpen ? (
        <OrderForm
          editing={editing}
          companies={companyOptions}
          products={sourceOptionProducts}
          productControls={
            canReadProducts ? (
              <CandidateControls
                keyword={sourceProducts.keyword}
                onKeywordChange={sourceProducts.setKeyword}
                placeholder="搜索发出公司商品（名称 / 别名）"
                ariaLabel="搜索发出公司商品"
                pageIndex={sourceProducts.pageIndex}
                hasPrev={sourceProducts.hasPrev}
                hasNext={sourceProducts.hasNext}
                onPrev={sourceProducts.onPrev}
                onNext={sourceProducts.onNext}
                state={sourceProducts.state}
                loadingText="正在加载发出公司商品…"
                emptyText="发出公司暂无商品"
                noResultText="无结果：没有匹配的发出公司商品"
              />
            ) : (
              <p className="alert alert-info">
                当前身份没有 product.read 权限，无法搜索发出公司商品。
              </p>
            )
          }
          batches={batches.data?.items ?? []}
          batchesError={batches.isError ? errorText(batches.error) : null}
          handlerName={
            editing
              ? editing.handlerId
                ? employeeLabel(editing.handlerId)
                : '—'
              : meData?.displayName ?? '当前登录人'
          }
          fromCompanyId={formFrom}
          toCompanyId={formTo}
          internalPrice={internalPrice}
          lines={lines}
          busy={save.isPending}
          errors={clientErrors}
          serverIssues={serverIssues}
          onFromCompanyChange={(value) => {
            setFormFrom(value);
            // 换发出公司 = 换批次归属，之前选的批次一律清掉（D22）。
            setLines((current) => current.map((line) => ({ ...line, batchIds: [] })));
            if (value === formTo) setFormTo('');
          }}
          onToCompanyChange={setFormTo}
          onInternalPriceChange={setInternalPrice}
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
          onSubmit={(event) => {
            event.preventDefault();
            if (staleConflict !== null || save.isPending) return;
            const errors = validateDraft({
              fromCompanyId: formFrom,
              toCompanyId: formTo,
              handlerId: meData?.employeeId ?? '',
              internalPrice,
              lines,
            });
            setClientErrors(errors);
            if (errors.length > 0) return;
            setActionError(null);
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
      ) : null}

      {staleNotice ? <p className="alert alert-warn">{staleNotice}</p> : null}
      {save.error && serverIssues.length === 0 && !isStaleVersionError(save.error) ? (
        <p className="alert alert-bad">{errorText(save.error)}</p>
      ) : null}
      {actionError ? <p className="alert alert-bad">{actionError}</p> : null}

      {/*
        列表（v3.0 `list-card`）。四态交给容器与 tbody 的 `data-state` 驱动，**不写 JSX 三元分支**：
        `app-v013.css` 按 `tbody[data-state=…] > tr.st-tr.st-*` 显隐，状态切换时表头宽度不变。
        数据行只带 `r-row`（**不带 `st-tr`**：`st-tr` 是状态行专用，默认 `display:none` 且 `td{padding:0}`）。

        表头照稿子（`orderTable()`）：单号 / 对接公司 / 商品 / 数量 / 金额 / 计价 / 状态 /
        负责人 / 日期，整行可点进详情、行内不放按钮。
        **表头不可排序**：`InternalTradeOrderListQuerySchema` 只有 cursor/limit，没有 sort 参数
        （D95 的页码 + 排序还没铺到本模块），不画一个点了没反应的箭头。
      */}
      {/* `div#tbl`：稿子用它包表格卡片，`ui:dom` 比块序列时这一层不能少。 */}
      <div>
      <div className="card list-card" data-state={listState}>
        <div className="tw">
          <table>
            <thead>
              <tr>
                <th>单号</th>
                <th>对接公司</th>
                <th>商品</th>
                <th className="r">数量</th>
                <th className="r">金额</th>
                <th className="r">计价</th>
                <th>状态</th>
                <th>负责人</th>
                <th>日期</th>
              </tr>
            </thead>
            <tbody data-state={listState}>
              {visibleRows.map((order: InternalTradeOrder, rowIndex) => (
                /*
                  整行可点进详情（稿子 `tr.r-row.click`）：编辑 / 取消 / 发货 / 到货确认都在
                  详情面板里，列表只负责「找到并打开」。键盘用户 Enter / 空格同效。
                */
                <tr
                  key={order.id}
                  className="r-row click"
                  /*
                    稿子给每行 `style="--i:${i}"`（`orderTable()` L1631），配合
                    `tbody tr { animation-delay: calc(var(--i, 0) * 28ms) }` 做逐行淡入；
                    不给的话整片一起淡进来。
                  */
                  style={{ '--i': rowIndex } as CSSProperties}
                  tabIndex={0}
                  onClick={() => selectDetail(order.id)}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter' || event.key === ' ') {
                      event.preventDefault();
                      selectDetail(order.id);
                    }
                  }}
                >
                  <td className="mono">
                    <b>{order.orderNo}</b>
                  </td>
                  {/*
                    稿子这列只写对方公司名（Demo 是一家公司视角）。本仓一张 N 单同时属于
                    两家公司，看的人是哪一边都可能，所以写「发出 → 接收」，不带方向歧义。
                  */}
                  <td>{tradeRouteText(order)}</td>
                  <td>
                    <ProductCell products={lookupProducts} lines={order.lines} />
                  </td>
                  <td className="r num">{formatQty(totalLineQty(order.lines))}</td>
                  {/* 列表口径照稿子 `money()`（D9 选项 B）：整数不补 .00，与合计行同一套 */}
                  <td className="r num">{formatMoneyCompact(amountOf(order))}</td>
                  {/*
                    稿子的「计价」列每行都是「内部价」：N 单只有这一种计价方式，系统不按成本价 /
                    加成算，内部价由制单人手填（D68①）。常量列的意义在口径，不在数值，
                    所以把 D68① 挂进 `title`，鼠标停一下能看到「为什么这里没有数字」。
                    写法也照稿子：右对齐的普通文字（`td.r`），不做成徽标——这一列跟左右两个数字列
                    连成一片，套个胶囊会把一列数字打断。
                  */}
                  <td className="r muted" title="内部价由制单人手填，系统不自动算（D68①）">
                    内部价
                  </td>
                  <td>
                    <StatusBadge status={order.status} />
                  </td>
                  <td>{order.handlerId ? employeeLabel(order.handlerId) : '—'}</td>
                  <td className="mono muted">{formatShanghaiDate(order.createdAt)}</td>
                </tr>
              ))}
              {/*
                三行状态行照稿子 `stateRows()`：**数据行之后**，顺序「空 → 加载 → 错误」。
                稿子 `orderTable()` 是 `pageRows.map(...) + stateRows(...)`；放在数据行之前时
                `ui:dom` 看到的第一行是 `st-empty`，而稿子那边是数据行，逐节点全部错位。
                三行常驻、靠 `data-state` 让 CSS 只显示其中一个，colSpan 必须等于表头列数。
              */}
              <tr className="st-tr st-empty">
                <td colSpan={9}>
                  {hasFilter ? (
                    <ListEmpty
                      icon="filter"
                      title="没有符合条件的单据"
                      hint="换个关键词，或清除筛选条件。"
                      actionLabel="清除筛选"
                      actionIcon={null}
                      actionPrimary={false}
                      onAction={clearFilters}
                    />
                  ) : (
                    <ListEmpty
                      title="还没有内部交易单"
                      hint="兄弟公司之间调货时，内部交易单会显示在这里，签收后才转司。"
                      actionLabel={
                        can('create') && myCompanyIds.length > 0 ? '新建内部交易单' : undefined
                      }
                      onAction={beginCreate}
                    />
                  )}
                </td>
              </tr>
              <tr className="st-tr st-loading">
                <td colSpan={9}>
                  <ListLoading label="正在加载内部交易单…" />
                </td>
              </tr>
              <tr className="st-tr st-error">
                <td colSpan={9}>
                  <ListError
                    title="内部交易单加载失败"
                    error={list.error}
                    onRetry={() => void list.refetch()}
                  />
                </td>
              </tr>
            </tbody>
          </table>
        </div>
        {/*
          游标分页。游标契约（`PageQuerySchema`）只有 cursor/limit、没有 `total`，
          所以只能「上一批 / 下一批」，**不画页码**——画了就是假的总页数（D95 还没铺到本模块）。
          也**不画合计**：本批 N 条的金额合计会被读成「全部筛选结果的合计」，
          与页码模式那边（A / E 有 `total` 时才给合计）同一口径。
          `.tf` 页脚在非 filled 态自动收起翻页，只留条数汇总。
        */}
        <div className="tf">
          {/*
            稿子写成**一整串模板串**「共 N 条 · 合计 」后面跟 `<b class="num">`。
            写成 `共 {n} 条` 的话 JSX 会切成「共」「N」「条」三个文本节点，`ui:dom` 比文本叶子时
            逐条对不上（A / E 两页就是这么改的）。N 单不给合计：游标分页没有 `total`。
          */}
          <span>{`共 ${rows.length} 条`}</span>
          {/*
            分页条**始终画**（照稿子）：原来只有「还有上一批 / 下一批」时才渲染，
            一页装得下的时候页脚右边就空着，跟稿子对不上；而且「这页是不是最后一批」
            没有出口可看。单个批次时两个箭头置灰，位置不动。
          */}
          <BatchPager
            batch={pageIndex + 1}
            hasPrev={pageIndex > 0}
            hasNext={nextCursor !== null}
            onPrev={() => setPageIndex((index) => Math.max(0, index - 1))}
            onNext={() => {
              if (!nextCursor) return;
              setCursors((items) => [...items.slice(0, pageIndex + 1), nextCursor]);
              setPageIndex((index) => index + 1);
            }}
            label="内部交易单分批翻页"
          />
        </div>
      </div>
      </div>{/* #tbl */}
      </div>{/* div[data-state]（#dyn） */}

      {detailId !== null ? (
        <>
          {detail.isPending ? <p className="alert alert-info">正在加载内部交易单详情…</p> : null}
          {detail.error ? <p className="alert alert-bad">{errorText(detail.error)}</p> : null}
          {detailOrder ? (
            <DetailPanel
              order={detailOrder}
              products={lookupProducts}
              batches={detailBatches.data?.items ?? []}
              canUpdate={can('update')}
              canCancel={can('delete')}
              canReceive={can('approve')}
              canShip={can('ship')}
              isOwnOrder={
                detailOrder.handlerId !== null &&
                detailOrder.handlerId === me.data?.employeeId
              }
              busy={cancelOrder.isPending}
              receiveBusy={
                receiveOrder.isPending && receiveOrder.variables?.order.id === detailOrder.id
              }
              dispatchBusy={dispatchOrder.isPending}
              revokeBusy={revokeDispatchOrder.isPending}
              revoking={revokingId === detailOrder.id}
              revokeReason={revokeReason}
              revokeError={revokeError}
              onClose={() => selectDetail(null)}
              onEdit={() => beginEdit(detailOrder)}
              onCancel={() => askCancel(detailOrder)}
              onReceive={() => askReceive(detailOrder)}
              onDispatch={() => askDispatch(detailOrder)}
              onStartRevoke={() => beginRevokeDispatch(detailOrder)}
              onRevokeReasonChange={setRevokeReason}
              onSubmitRevoke={() => submitRevokeDispatch(detailOrder)}
              onCancelRevoke={cancelRevokeDispatch}
            />
          ) : null}
          {receivingOrder ? (
            <section className="card detail" aria-label="到货商品对应">
              <h3>到货商品对应（接收公司：{receivingOrder.toCompanyName}）</h3>
              <p className="detail-why">
                到货确认必须为本单每个发出方商品显式选择接收公司的对应商品。系统不会按名称或编号自动合并，
                也不会自动新建商品；未确认映射前不会提交。
              </p>
              {canReadProducts ? (
                <CandidateControls
                  keyword={targetProducts.keyword}
                  onKeywordChange={targetProducts.setKeyword}
                  placeholder="搜索接收公司商品（名称 / 别名）"
                  ariaLabel="搜索接收公司商品"
                  pageIndex={targetProducts.pageIndex}
                  hasPrev={targetProducts.hasPrev}
                  hasNext={targetProducts.hasNext}
                  onPrev={targetProducts.onPrev}
                  onNext={targetProducts.onNext}
                  state={targetProducts.state}
                  loadingText="正在加载接收公司商品…"
                  emptyText="接收公司暂无商品"
                  noResultText="无结果：没有匹配的接收公司商品"
                />
              ) : null}
              {!canReadProducts ? (
                <p className="alert alert-bad">
                  当前身份没有 product.read 权限，无法读取接收公司商品；请先让有权限的人配置接收公司商品。
                </p>
              ) : targetProducts.state === 'loading' ? (
                <p className="alert alert-info">正在加载接收公司商品…</p>
              ) : targetProducts.error ? (
                <p className="alert alert-bad">
                  接收公司商品加载失败：{errorText(targetProducts.error)}
                </p>
              ) : null}
              {!canReadProducts || targetProducts.state === 'loading' || targetProducts.error ? null : (
                <>
                  {receiveSourceProductIds(receivingOrder).map((sourceProductId) => {
                    const sourceName = productNameOf(lookupProducts, sourceProductId);
                    const targetItems = targetOptionsFor(sourceProductId);
                    return (
                      <div key={sourceProductId} className="line-card">
                        <div className="fm lines">
                          <label>
                            <span>发出方商品</span>
                            <p className="fm-readonly">{sourceName}</p>
                          </label>
                          <label>
                            <span>接收公司对应商品</span>
                            <select
                              value={receiveMappings[sourceProductId] ?? ''}
                              aria-label={`接收公司对应商品（${sourceName}）`}
                              onChange={(event) => {
                                receiveDraftRef.current += 1;
                                setReceiveMappings((current) => ({
                                  ...current,
                                  [sourceProductId]: event.target.value,
                                }));
                              }}
                            >
                              <option value="">请选择接收公司商品</option>
                              {targetItems.map((product) => (
                                <option key={product.id} value={product.id}>
                                  {productOptionLabel(product)}
                                </option>
                              ))}
                            </select>
                          </label>
                          {canCreateProduct ? (
                            <button
                              type="button"
                              className="btn btn-ghost"
                              onClick={() => beginCreateTargetProduct(sourceProductId)}
                            >
                              新建接收公司商品
                            </button>
                          ) : (
                            <span className="detail-why">
                              当前身份没有 product.create 权限，不能新建商品，只能选择已有接收公司商品。
                            </span>
                          )}
                        </div>
                        {newProductFor === sourceProductId ? (
                          <div className="alert alert-warn">
                            <h4>确认新建接收公司商品</h4>
                            <p>
                              将在接收公司「{receivingOrder.toCompanyName}」新建商品；
                              不会自动合并同名或同编号商品。
                            </p>
                            <div className="fm lines">
                              <label>
                                <span>商品名称</span>
                                <input
                                  value={newProductName}
                                  onChange={(event) => {
                                    receiveDraftRef.current += 1;
                                    setNewProductName(event.target.value);
                                  }}
                                  maxLength={100}
                                />
                              </label>
                              <label>
                                <span>单位</span>
                                <input
                                  value={newProductUnit}
                                  onChange={(event) => {
                                    receiveDraftRef.current += 1;
                                    setNewProductUnit(event.target.value);
                                  }}
                                  maxLength={20}
                                />
                              </label>
                              <label>
                                <span>商品编号（可空）</span>
                                <input
                                  value={newProductNo}
                                  onChange={(event) => {
                                    receiveDraftRef.current += 1;
                                    setNewProductNo(event.target.value);
                                  }}
                                  maxLength={50}
                                />
                              </label>
                            </div>
                            <div className="detail-acts">
                              <button
                                type="button"
                                className="btn btn-primary"
                                disabled={createTargetProduct.isPending}
                                onClick={() => submitCreateTargetProduct(receivingOrder)}
                              >
                                {createTargetProduct.isPending ? '新建中…' : '确认新建并映射'}
                              </button>
                              <button
                                type="button"
                                className="btn btn-ghost"
                                disabled={createTargetProduct.isPending}
                                onClick={cancelNewProduct}
                              >
                                取消新建
                              </button>
                            </div>
                          </div>
                        ) : null}
                      </div>
                    );
                  })}
                </>
              )}
              {receiveError ? (
                <p className="alert alert-bad" role="alert">
                  {receiveError}
                </p>
              ) : null}
              <div className="detail-acts">
                <button
                  type="button"
                  className="btn btn-primary"
                  disabled={
                    receiveOrder.isPending ||
                    createTargetProduct.isPending ||
                    !canReadProducts ||
                    targetProducts.isFetching ||
                    targetProducts.state === 'loading'
                  }
                  onClick={() => submitReceive(receivingOrder)}
                >
                  {receiveOrder.isPending && receiveOrder.variables?.order.id === receivingOrder.id
                    ? '到货确认中…'
                    : '确认到货并转入接收公司'}
                </button>
                <button
                  type="button"
                  className="btn btn-ghost"
                  disabled={
                    receiveOrder.isPending && receiveOrder.variables?.order.id === receivingOrder.id
                  }
                  onClick={cancelReceive}
                >
                  取消到货确认
                </button>
              </div>
            </section>
          ) : null}
        </>
      ) : null}
    </section>
  );
}
