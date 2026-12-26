/**
 * 结算单 C 页面（`/settlements`，22 页 IA 第 7 页；D2③ / D5 / D19 / D29 / D33 / D36 / D78）。
 *
 * 原型里这一页把「提成」并进来（prototype-v0 §2），所以页面结构是
 * **结算凭证 + 提成块**：金额是服务端算好的毛利与净毛利，提成是结算时快照。
 *
 * 三个容易做错的地方，这里都按契约来：
 * - **没有「新建」按钮**：C 单草稿由 E / N 单「已完成」时系统自动生成（D19 / D29），
 *   页面上出现「新建结算单」才是错的；
 * - **一期一单一次结算**（D19）：没有部分结算、没有多次结算，也没有取消 / 冲正按钮——
 *   结算后错账走 R 退货（D2③），不是在这张单上改；
 * - **金额受看价权限管**（D78）：无 `settlement.view_price` 时全部金额显示 `—`，
 *   此时也不放开「确认结算」——看不到毛利就确认结算，等于闭眼签字。
 */

import type {
  SettlementOrder,
  SettlementOrderDetail,
  SettlementOrderStatus,
} from '@qingdan/contracts';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import { KpiStrip } from '../../components/KpiStrip';
import { BatchPager } from '../../components/ListPager';
import { ListEmpty, ListError, ListLoading } from '../../components/ListStates';
import { Icon } from '../../components/icons/Icon';
import { PageAction, PageHeader } from '../../components/PageHeader';
import { DetailHead, DetailMetaDot, DetailTrack, DocMeta, DocPill } from '../../components/OrderDetailUI';
import { allows, type ScopeAction } from '../../lib/access';
import { useOptionalActiveCompany } from '../../layouts/company-switcher';
import { formatShanghaiDateTime } from '../../lib/date';
import { MASKED_AMOUNT, formatMoney, formatMoneyCompact, formatQty, sumDecimal } from '../../lib/decimal';
import { useEmployeeLabel } from '../../lib/employee-directory';
import { resolveListState, type ListState } from '../../lib/list-state';
import { describeWriteError, recoverFromStaleVersion } from '../../lib/write-error';
import { authApi, authKeys } from '../auth/auth-api';
import { CommissionRatesPanel } from './CommissionRatesPanel';
import {
  SETTLEMENT_STATES,
  SETTLEMENT_STATE_HINT,
  SETTLEMENT_STATE_TONE,
  commissionNote,
  confirmBlockedText,
  fetchSourceDocNo,
  fetchSourceDocInfoMap,
  formatCommissionRate,
  formatRate,
  invalidateSettlementRelatedQueries,
  lossNote,
  settlementQueryKeys,
  settlementsApi,
  sourceDocShort,
  sourceDocText,
  type SourceDocInfo,
} from './settlements-api';

/** 状态轨道（稿子 `.track`）：C 单只有两站，没有中间态。 */
const SETTLEMENT_STEPS = ['待确认', '已结算'] as const;

function errorText(error: unknown): string {
  return describeWriteError(error);
}

/**
 * 切公司时要清掉的页面状态：游标回第一页、关详情、清掉旧公司的操作提示。
 * 单独抽成纯函数，方便测试「切公司首屏重置」的口径。
 */
export interface SettlementCompanySwitchState {
  readonly cursors: (string | null)[];
  readonly pageIndex: number;
  readonly detailId: string | null;
  readonly actionError: string | null;
  readonly staleNotice: string | null;
}

export function settlementCompanySwitchState(): SettlementCompanySwitchState {
  return {
    cursors: [null],
    pageIndex: 0,
    detailId: null,
    actionError: null,
    staleNotice: null,
  };
}

/**
 * 异步动作回来时是否仍属于当前选中的公司。
 *
 * 切公司后上一家公司慢回来的列表 / 详情 / 写操作回调一律丢弃：
 * 不能把旧公司的提示、详情或写结果写到新公司的页面上。
 */
export function isSameCompanyScope(actionCompanyId: string, currentCompanyId: string): boolean {
  return actionCompanyId === currentCompanyId;
}

/** 统一走 lib/date.ts：服务端给 UTC ISO，浏览器本地时区换算会偏移（非东八区差几小时）。 */
const formatDateTime = formatShanghaiDateTime;

/**
 * 列表用的日期：`2026-11-22`（到天）。
 *
 * 稿子的「日期」列只有年月日；原来这一列是 `11-19 08:57`。C 单是财务凭证，
 * 「哪天生成的」看日期就够，精确到分钟的时间留给详情页头。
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

/**
 * 两态 → v0.13 `.st` 色档（映射在 api 层，颜色规则在 `app-v013.css`）。
 *
 * `待确认` 用 `bad`（红）是照视觉稿 `结算单C.html`：它不是「出错」，是**等财务动手**——
 * 一张待确认的 C 单意味着钱还没落定，红一点才有人管。`已结算` 用 `ok`（绿）收尾。
 */
function StatusBadge({ status }: { readonly status: SettlementOrderStatus }) {
  return (
    <DocPill
      label={status}
      tone={SETTLEMENT_STATE_TONE[status]}
      title={SETTLEMENT_STATE_HINT[status]}
    />
  );
}

/** 对接单位取不到时的占位：不拿 id 前 8 位冒充单位名。 */
const MISSING_PARTNER = '—';

/** 金额文本：无看价权限统一显示 `—`（D78），不用 0 顶替。 */
function moneyText(value: string | null, canView: boolean): string {
  return canView ? formatMoney(value) : MASKED_AMOUNT;
}

/** 金额单元格：无看价权限时统一显示 `—`（D78），不用 0 顶替。 */
function Money({ value, canView }: { readonly value: string | null; readonly canView: boolean }) {
  return <span className="num">{moneyText(value, canView)}</span>;
}

/* ------------------------------ 详情 ------------------------------ */

interface DetailPanelProps {
  readonly order: SettlementOrderDetail;
  readonly sourceDocNo: string | null;
  readonly canViewPrice: boolean;
  readonly canApprove: boolean;
  readonly busy: boolean;
  readonly onClose: () => void;
  readonly onConfirm: () => void;
  readonly onUnsettle: () => void;
}

export function DetailPanel({
  order,
  sourceDocNo,
  canViewPrice,
  canApprove,
  busy,
  onClose,
  onConfirm,
  onUnsettle,
}: DetailPanelProps) {
  const employeeLabel = useEmployeeLabel();
  const blocked = confirmBlockedText(order.confirmable.reason);
  const note = commissionNote(order.commissionRateSnapshot, order.commissionAmount);
  const loss = lossNote(order.grossProfit, order.relatedLossAmount);

  return (
    <section className="card detail">
      <DetailHead
        docLabel="结算单"
        orderNo={order.orderNo}
        pill={<StatusBadge status={order.status} />}
        meta={
          <>
            <span>{sourceDocText(order.sourceDocType, order.sourceDocId, sourceDocNo)}</span>
            <DetailMetaDot />
            <span>生成 {formatDateTime(order.createdAt)}</span>
            {order.status === '已结算' ? (
              <>
                <DetailMetaDot />
                <span>结算 {formatDateTime(order.updatedAt)}</span>
              </>
            ) : null}
          </>
        }
        actions={
          <>
            {/**
             * 撤销只在「已结算」出现：这是把已经落定的账翻回来，
             * 待确认的单没有可撤销的东西。
             */}
            {order.status === '已结算' ? (
              <button
                type="button"
                disabled={!canApprove || busy}
                onClick={onUnsettle}
                className="btn"
                title={canApprove ? '撤销后整单退回「待确认」，原因会记进审计' : '当前身份没有 settlement.approve 权限'}
              >
                撤销结算
              </button>
            ) : null}
            <button
              type="button"
              disabled={!canApprove || !order.confirmable.allowed || !canViewPrice || busy}
              onClick={onConfirm}
              className="btn btn-primary"
              title={canApprove ? undefined : '当前身份没有 settlement.approve 权限'}
            >
              {busy ? '确认中…' : '确认结算'}
            </button>
          </>
        }
        onClose={onClose}
      />

      {/* 稿子 `.track`：C 单只有两站，没有「进行中」这种中间态（D19 一期一单一次） */}
      <DetailTrack steps={SETTLEMENT_STEPS} current={order.status} />

      <DocMeta
        items={[
          { label: '总售价', value: moneyText(order.totalSaleAmount, canViewPrice), tone: 'money' },
          { label: '总成本', value: moneyText(order.totalCostAmount, canViewPrice), tone: 'money' },
          {
            label: '毛利',
            value: moneyText(order.grossProfit, canViewPrice),
            tone: 'money',
          },
          {
            label: '毛利率',
            value: canViewPrice ? formatRate(order.grossMarginRate) : MASKED_AMOUNT,
            mono: true,
          },
          {
            label: '本单相关损失',
            value: moneyText(order.relatedLossAmount, canViewPrice),
            mono: true,
          },
          {
            label: '净毛利',
            value: moneyText(order.netProfit, canViewPrice),
            tone: 'money',
          },
        ]}
      />

      {loss ? <p className="detail-why">{loss}</p> : null}

      <section className="form-sec">
        <div className="form-sec-h">
          <h3>提成</h3>
        </div>
        <div className="form-sec-b">
          <dl className="dl" data-cols="3">
            <div>
              <dt>提成比例快照</dt>
              <dd className="mono">{formatCommissionRate(order.commissionRateSnapshot)}</dd>
            </div>
            <div>
              <dt>提成金额</dt>
              <dd>
                <Money value={order.commissionAmount} canView={canViewPrice} />
              </dd>
            </div>
            <div>
              <dt>提成归属人</dt>
              <dd title={order.commissionOwnerId ?? undefined}>
                {employeeLabel(order.commissionOwnerId)}
              </dd>
            </div>
          </dl>
          {note ? <p className="detail-why">{note}</p> : null}
        </div>
      </section>

      {!canViewPrice ? (
        <p className="alert alert-warn">
          无看价权限：金额与提成均显示 {MASKED_AMOUNT}，不能确认结算。
        </p>
      ) : null}

      {blocked || (order.confirmable.allowed && !canApprove) ? (
        <p className="detail-why">
          {blocked ?? '确认结算需要 settlement.approve 权限。'}
        </p>
      ) : null}

    </section>
  );
}

/* ------------------------------ 页面 ------------------------------ */

export function SettlementsPage() {
  // 顶栏公司切换器是全局筛选：选中哪家，列表就只看哪家（空串 = 全部公司）。
  const activeCompanyId = useOptionalActiveCompany()?.companyId ?? '';
  /** 异步回调判断「请求发出时的公司是否还是当前公司」用。 */
  const activeCompanyRef = useRef(activeCompanyId);
  activeCompanyRef.current = activeCompanyId;
  const queryClient = useQueryClient();
  /** 列表「负责人」列 = 提成归属人（`commissionOwnerId`），id 要换成姓名。 */
  const employeeLabel = useEmployeeLabel();
  const me = useQuery({ queryKey: authKeys.me, queryFn: () => authApi.me(), retry: false });

  const [status, setStatus] = useState<'' | SettlementOrderStatus>('');
  const [keyword, setKeyword] = useState('');
  const [cursors, setCursors] = useState<(string | null)[]>([null]);
  const [pageIndex, setPageIndex] = useState(0);
  const [detailId, setDetailId] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  /** 版本冲突后已刷新到最新状态时的提示（与红色报错互斥）。 */
  const [staleNotice, setStaleNotice] = useState<string | null>(null);
  /** 提成比例配置面板是否展开（入口按 commission.read 显隐，见下）。 */
  const [commissionOpen, setCommissionOpen] = useState(false);
  /** 当前状态已按哪家公司重置过；切换公司的那一帧先按「第一页 + 无详情」渲染，再落状态。 */
  const [syncedCompanyId, setSyncedCompanyId] = useState(activeCompanyId);

  const scope = me.data?.scope;
  const can = (action: ScopeAction) => allows(scope, 'settlement', action);
  const canViewPrice = can('view_price');
  /**
   * 提成域是独立的 scope（`commission.read/create/delete`，契约 `commission-rates.ts`）：
   * 只持 `settlement.read` 的财务能看结算单，但**看不到**这个入口——
   * 门禁仍以服务端为准，这里只决定显不显示（D4/D27）。
   */
  const canCommission = (action: ScopeAction) => allows(scope, 'commission', action);

  useEffect(() => {
    setCursors([null]);
    setPageIndex(0);
  }, [status, keyword]);

  const companySynced = syncedCompanyId === activeCompanyId;
  /** 切公司那一帧先按新公司的第一页、无详情渲染，避免旧游标 / 旧详情闪一下。 */
  const viewCursors = companySynced ? cursors : [null];
  const viewPageIndex = companySynced ? pageIndex : 0;
  const viewDetailId = companySynced ? detailId : null;

  const filters = useMemo(
    () => ({
      status: status || undefined,
      keyword: keyword.trim() || undefined,
      cursor: viewCursors[viewPageIndex] ?? null,
      companyId: activeCompanyId || undefined,
    }),
    [status, keyword, viewCursors, viewPageIndex, activeCompanyId],
  );

  const list = useQuery({
    queryKey: settlementQueryKeys.list(filters),
    queryFn: () => settlementsApi.list(filters),
  });

  const detail = useQuery({
    queryKey: settlementQueryKeys.detail(viewDetailId),
    queryFn: () => settlementsApi.detail(viewDetailId!),
    enabled: viewDetailId !== null,
  });
  /** 详情只认当前批次视角里的单，切公司后旧公司的详情立刻不再渲染。 */
  const detailOrder = viewDetailId !== null ? detail.data : undefined;

  /**
   * 来源单单号（契约缺口补齐）：C 单只回 `sourceDocId`，没有单号。
   * 只在详情打开时换一次；拿不到（无来源单读权限 / 来源单不存在）就回 id 前 8 位，
   * 不让详情面板整体报错——`fetchSourceDocNo` 内部已吞错。
   */
  const sourceDocNo = useQuery({
    queryKey: settlementQueryKeys.sourceDoc(
      detailOrder?.sourceDocType ?? null,
      detailOrder?.sourceDocId ?? null,
    ),
    queryFn: () => fetchSourceDocNo(detailOrder!.sourceDocType, detailOrder!.sourceDocId),
    enabled: detailOrder !== undefined,
    retry: false,
    staleTime: 60_000,
  });

  const confirm = useMutation({
    mutationFn: (input: { readonly order: SettlementOrderDetail; readonly companyId: string }) =>
      settlementsApi.confirm(input.order.id, input.order.version),
    onSuccess: async (_data, input) => {
      if (!isSameCompanyScope(input.companyId, activeCompanyRef.current)) return;
      await invalidateSettlementRelatedQueries(queryClient);
      if (!isSameCompanyScope(input.companyId, activeCompanyRef.current)) return;
      setActionError(null);
      setStaleNotice(null);
    },
    /**
     * 版本冲突（极小概率：刚取的详情到点确认之间被人抢先）→ 刷新到最新状态再让用户判断。
     * 确认结算是一次性动作，刷新后 `confirmable` 会由服务端重新给出（D19），不自己猜。
     */
    onError: async (error, input) => {
      if (!isSameCompanyScope(input.companyId, activeCompanyRef.current)) return;
      const fresh = await recoverFromStaleVersion(error, input.order.id, settlementsApi.detail);
      if (!isSameCompanyScope(input.companyId, activeCompanyRef.current)) return;
      if (!fresh) {
        setActionError(describeWriteError(error, '确认结算失败，请稍后重试'));
        return;
      }
      await invalidateSettlementRelatedQueries(queryClient);
      if (!isSameCompanyScope(input.companyId, activeCompanyRef.current)) return;
      setStaleNotice(
        fresh.status === '已结算'
          ? `这张结算单已被别人先结算了（v${fresh.version}）：一期一单只结算一次（D19），不能重复确认。`
          : `这张结算单刚被别人改过，已刷新到最新状态（v${fresh.version}）；请核对后重新确认。`,
      );
    },
  });

  /**
   * 撤销结算（D88 / #288）：已结算 → 待确认，整单退回。
   *
   * 与 confirm 完全对称：强 ETag、冲突时刷到最新再让用户判断。
   * 差别只有一处——撤销是「把已经落定的账再翻回来」，所以原因必填且落审计。
   */
  const unsettle = useMutation({
    mutationFn: (input: {
      readonly order: SettlementOrderDetail;
      readonly reason: string;
      readonly companyId: string;
    }) => settlementsApi.unsettle(input.order.id, input.order.version, input.reason),
    onSuccess: async (_data, input) => {
      if (!isSameCompanyScope(input.companyId, activeCompanyRef.current)) return;
      await invalidateSettlementRelatedQueries(queryClient);
      if (!isSameCompanyScope(input.companyId, activeCompanyRef.current)) return;
      setActionError(null);
      setStaleNotice(null);
    },
    onError: async (error, input) => {
      if (!isSameCompanyScope(input.companyId, activeCompanyRef.current)) return;
      const fresh = await recoverFromStaleVersion(error, input.order.id, settlementsApi.detail);
      if (!isSameCompanyScope(input.companyId, activeCompanyRef.current)) return;
      if (!fresh) {
        setActionError(describeWriteError(error, '撤销结算失败，请稍后重试'));
        return;
      }
      await invalidateSettlementRelatedQueries(queryClient);
      if (!isSameCompanyScope(input.companyId, activeCompanyRef.current)) return;
      setStaleNotice(
        fresh.status === '待确认'
          ? `这张结算单已经回到「待确认」了（v${fresh.version}）：别人先撤过，不用重复撤。`
          : `这张结算单刚被别人改过，已刷新到最新状态（v${fresh.version}）；请核对后重新撤销。`,
      );
    },
  });

  /**
   * 切公司：首屏游标回第一页、关详情、清提示，并丢弃旧公司还没回来的操作上下文。
   * 列表 / 详情 key 本来就带 companyId，慢回来的旧响应只会写进旧 key，不会顶掉新公司行。
   */
  useEffect(() => {
    const reset = settlementCompanySwitchState();
    setCursors(reset.cursors);
    setPageIndex(reset.pageIndex);
    setDetailId(reset.detailId);
    setActionError(reset.actionError);
    setStaleNotice(reset.staleNotice);
    setSyncedCompanyId(activeCompanyId);
    confirm.reset();
    unsettle.reset();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 只在公司切换时清一次，reset 函数引用无需触发
  }, [activeCompanyId]);

  /**
   * 撤销前先取最新详情——理由同 `askConfirm`：列表是旧快照，拿它的 version 会 409（D60）。
   * 状态判定也只看服务端给出的 `status`，不从列表行自己推。
   */
  const askUnsettle = async (orderId: string) => {
    const companyAtStart = activeCompanyRef.current;
    setActionError(null);
    setStaleNotice(null);
    try {
      const fresh = await settlementsApi.detail(orderId);
      if (!isSameCompanyScope(companyAtStart, activeCompanyRef.current)) return;
      setDetailId(orderId);
      if (fresh.status !== '已结算') {
        setActionError(`这张单当前是「${fresh.status}」，只有已结算的单能撤销。`);
        return;
      }
      /**
       * 原因走 prompt 而不是自建弹窗：这里只为一个字段开一个模态，
       * 代价（焦点陷阱、Esc、点遮罩关闭、移动端键盘遮挡）比收益大。
       */
      const reason = globalThis.prompt?.(
        `撤销结算 ${fresh.orderNo} 的原因（1–200 字，会记进审计）：`,
      );
      if (reason === null || reason === undefined) return;
      const trimmed = reason.trim();
      if (trimmed.length === 0) {
        setActionError('必须填写撤销原因：财务事后要能答「谁为什么把结算撤了」。');
        return;
      }
      if (trimmed.length > 200) {
        setActionError(`原因最多 200 字，当前 ${trimmed.length} 字。`);
        return;
      }
      if (
        globalThis.confirm?.(
          `确认撤销 ${fresh.orderNo} 的结算吗？\n\n撤销后：\n· 状态退回「待确认」\n· 提成快照作废，需重新确认\n· 会在审计里留下这条原因`
        ) === false
      ) {
        return;
      }
      if (!isSameCompanyScope(companyAtStart, activeCompanyRef.current)) return;
      unsettle.mutate({ order: fresh, reason: trimmed, companyId: companyAtStart });
    } catch (error) {
      if (!isSameCompanyScope(companyAtStart, activeCompanyRef.current)) return;
      setActionError(describeWriteError(error, '读取结算单失败，请稍后重试'));
    }
  };

  /**
   * 确认前先取最新详情：列表里的是旧版本，直接拿它的 version 会 409（D60）；
   * 而且 `confirmable` 只认服务端结论（D19），不拿列表状态自己推。
   */
  const askConfirm = async (orderId: string) => {
    const companyAtStart = activeCompanyRef.current;
    setActionError(null);
    setStaleNotice(null);
    try {
      const fresh = await settlementsApi.detail(orderId);
      if (!isSameCompanyScope(companyAtStart, activeCompanyRef.current)) return;
      setDetailId(orderId);
      /**
       * 列表可能是旧快照（别人刚结算完），服务端 `confirmable` 会拒绝。
       * 以前这里静默 return，用户点了「确认结算」毫无反应；把原因摆出来。
       */
      if (!fresh.confirmable.allowed) {
        setActionError(
          confirmBlockedText(fresh.confirmable.reason) ?? '当前状态不可确认结算',
        );
        return;
      }
      setActionError(null);
      if (
        globalThis.confirm?.(
          `确认结算 ${fresh.orderNo} 吗？\n\n确认后：\n· 状态变为「已结算」，一期一单只结算一次（D19）\n· 提成按当前比例快照落定（D36）\n· 不可冲正、不可取消，错账走 R 退货（D2③）`,
        ) === false
      ) {
        return;
      }
      if (!isSameCompanyScope(companyAtStart, activeCompanyRef.current)) return;
      confirm.mutate({ order: fresh, companyId: companyAtStart });
    } catch (error) {
      if (!isSameCompanyScope(companyAtStart, activeCompanyRef.current)) return;
      setActionError(describeWriteError(error, '读取结算单失败，请稍后重试'));
    }
  };

  const rows = list.data?.items ?? [];
  const nextCursor = list.data?.nextCursor ?? null;
  /** 列表四态（v0.13 `data-state`）：算一个字符串交给 DOM，渲染分支交给 CSS。 */
  const listState: ListState = resolveListState({
    isPending: list.isPending,
    hasError: list.error !== null,
    isEmpty: rows.length === 0,
  });
  const detailBusy =
    (confirm.isPending && confirm.variables?.companyId === activeCompanyId) ||
    (unsettle.isPending && unsettle.variables?.companyId === activeCompanyId);

  /**
   * 状态统计片（稿子 `orderTools()` L1612–1614 的 `div.chips`）。
   *
   * 片**恒列契约两档**（`SETTLEMENT_STATES`：待确认 / 已结算）+「全部」——稿子那边只画
   * 「演示数据里出现过的状态」，照搬裁剪会让滤掉的那档从界面消失（D10）。
   *
   * `<b>` 里的数字**只在能算准时画**：C 单走游标分页（`SettlementOrderListQuerySchema`
   * 只有 cursor / limit），响应没有 `total`、也没有分组计数，但「第一页 + `nextCursor === null`」
   * 等价于「一次装下了全部」；按状态筛过之后也不画——计数只剩那一档、另一档恒为 0。
   */
  const showCounts = status === '' && viewPageIndex === 0 && nextCursor === null;
  const countOf = (value: '' | SettlementOrderStatus) =>
    value === '' ? rows.length : rows.filter((row) => row.status === value).length;

  /**
   * 空态分两套（稿子 `orderTable()` 的 `emptyOpts`）：筛空 → `filter` + 清除筛选；
   * 真没数据 → `inbox` + 稿子 EMPTY 文案（`design/v3.0/index.html` L1151）。
   * C 单不手工新建，所以真空态的行动按钮退回「清筛」，不给一个开不出来的「新建」。
   */
  const hasFilter = keyword !== '' || status !== '';

  const clearFilters = () => {
    setKeyword('');
    setStatus('');
    setCursors([null]);
    setPageIndex(0);
  };

  /**
   * 来源单号批量映射（契约缺口补齐）：列表逐行发详情不划算，按类型各拉一页来源单建映射。
   * 只在当前页真出现该类型时才查；失败 / 无来源单读权限 → 空表 → 退回 id 前 8 位。
   */
  const hasE = rows.some((order) => order.sourceDocType === 'E');
  const hasN = rows.some((order) => order.sourceDocType === 'N');
  const eDocs = useQuery({
    queryKey: settlementQueryKeys.sourceDocMap('E'),
    queryFn: () => fetchSourceDocInfoMap('E'),
    enabled: hasE,
    retry: false,
    staleTime: 60_000,
  });
  const nDocs = useQuery({
    queryKey: settlementQueryKeys.sourceDocMap('N'),
    queryFn: () => fetchSourceDocInfoMap('N'),
    enabled: hasN,
    retry: false,
    staleTime: 60_000,
  });
  const docInfoOf = (order: SettlementOrder): SourceDocInfo | undefined => {
    const map = order.sourceDocType === 'E' ? eDocs.data : nDocs.data;
    return map?.get(order.sourceDocId);
  };

  /**
   * 状态统计片：片恒列契约两档 + 全部，条数只在能算准时画（D10，见上方 `showCounts`）。
   * 这里不再按「这一批出现过的状态」裁剪。
   */

  return (
    <section className="page-body">
      {/* 页头照稿子 `head()`（L1556）：`.ph` 一行标题 + 一行说明 + `div.acts`。
          稿子这一页**右上没有按钮**（C 单不手工开、也没有导出端点），唯一留下的是
          「提成比例配置」——它是提成域（`commission.*`）唯一入口，删了就没地方配比例，
          所以留在右侧，列为有意差异（D5）。空心 `.acts` 也画，稿子无按钮时照样输出它。 */}
      <PageHeader
        title="结算单 C"
        actions={
          canCommission('read') ? (
            <PageAction
              label={commissionOpen ? '收起提成比例配置' : '提成比例配置'}
              onClick={() => setCommissionOpen((open) => !open)}
              title="提成比例按公司 + 生效日配置，确认结算时快照（D36）"
            />
          ) : null
        }
      />

      {commissionOpen && canCommission('read') ? (
        <CommissionRatesPanel
          companyIds={me.data?.companyIds ?? []}
          canCreate={canCommission('create')}
          canDelete={canCommission('delete')}
        />
      ) : null}

      {/*
        看价提示放在 `.ph` 与四态块之间，**不进** `div[data-state]`：稿子的 `#dyn` 里只有
        `div.tools` + `div#tbl` 两个孩子，多塞一个节点会让 `ui:dom` 的块序列整体错位。
        这一页尤其不能留在工具栏里 —— 稿子 C 页没有 `dual`，工具栏右侧本来就是空的。
      */}
      {listState === 'filled' ? (() => {
        const pendingRows = rows.filter((r) => r.status === '待确认');
        const settledRows = rows.filter((r) => r.status === '已结算');
        const pendingAmounts = pendingRows.map((r) => r.totalSaleAmount);
        const pendingTotal = canViewPrice && pendingAmounts.every((amount) => amount !== null)
          ? sumDecimal(pendingAmounts)
          : null;
        return (
          <KpiStrip
            label="结算单摘要"
            items={[
              {
                key: 'pending',
                label: '待确认',
                value: showCounts ? countOf('待确认') : pendingRows.length,
                sub: showCounts ? '笔' : '本批',
                tone: 'bad',
                active: status === '待确认',
                onClick: () => {
                  setStatus('待确认');
                  setCursors([null]);
                  setPageIndex(0);
                },
              },
              {
                key: 'amount',
                label: '待确认总额',
                value: formatMoneyCompact(pendingTotal),
                sub: showCounts ? '全部待核销' : '本批小计',
                active: status === '',
                onClick: () => {
                  setStatus('');
                  setCursors([null]);
                  setPageIndex(0);
                },
              },
              {
                key: 'settled',
                label: '已结算',
                value: showCounts ? countOf('已结算') : settledRows.length,
                sub: showCounts ? '笔' : '本批',
                tone: 'ok',
                active: status === '已结算',
                onClick: () => {
                  setStatus('已结算');
                  setCursors([null]);
                  setPageIndex(0);
                },
              },
            ]}
          />
        );
      })() : null}

      {me.data && !canViewPrice ? (
        <p className="note">
          当前账号无看价权限，金额已隐藏
        </p>
      ) : null}

      {/*
        工具栏照稿子 `orderTools()`（L1612–1620）逐节点搬：
        `div#dyn[data-state]` → `div.tools`（`label.field` 搜索 → `div.chips` 统计片 →
        `div.grow` 撑开）→ `div#tbl` → `div.card.list-card`。
        C 单没有 `dual`，所以稿子这边**既没有 `div.seg` 也没有 `select.sel`**，右侧止于 `.grow`。
        「来源单据类型」下拉仍删掉：稿子没有这一档，来源类型在「关联单据」列的 E / N 前缀上就能看出来。
      */}
      <div data-state={listState}>
        <div className="tools">
          <label className="field">
            <Icon name="search" />
            <input
              value={keyword}
              onChange={(event) => setKeyword(event.target.value)}
              /* 占位符不照抄稿子的「搜索单号、对接单位、关联单据…」：服务端 keyword 只匹配
                 `order_no`（`apps/api/src/modules/settlement/repo.ts:237`），写上单位名会让人
                 以为能按客户搜。 */
              placeholder="搜索单号…"
              aria-label="搜索单号"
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
            {SETTLEMENT_STATES.map((item) => (
              <button
                key={item}
                type="button"
                className={status === item ? 'chip on' : 'chip'}
                aria-pressed={status === item}
                title={SETTLEMENT_STATE_HINT[item]}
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
        </div>

      {staleNotice ? <p className="alert alert-warn">{staleNotice}</p> : null}
      {actionError ? <p className="alert alert-bad">{actionError}</p> : null}

      {/*
        列表（v3.0 `list-card`）：四态由 `data-state` 驱动，`tbody` 里三个状态行常驻。
        表头照稿子（`orderTable()`）：单号 / 对接单位 / 关联单据 / 数量 / 总售价 / 毛利率 /
        状态 / 负责人 / 日期，整行可点进详情、行内不放按钮。
        「总成本 / 毛利 / 提成」三列按稿子移到详情——列表只回答「哪张凭证、跟谁、多少钱、
        毛利几个点、结算没结算」，要看构成点进去。
        **表头不可排序**：`SettlementOrderListQuerySchema` 只有 cursor / limit，没有 sort 参数。
      */}
      {/* `div#tbl`：稿子用它包表格卡片，`ui:dom` 比块序列时这一层不能少。 */}
      <div>
      <div className="card list-card" data-state={listState}>
        <div className="tw">
          <table>
            <thead>
              <tr>
                <th>单号</th>
                <th>对接单位</th>
                <th>关联单据</th>
                <th className="r">数量</th>
                <th className="r">总售价</th>
                <th className="r">毛利率</th>
                <th>状态</th>
                <th>负责人</th>
                <th>日期</th>
              </tr>
            </thead>
            <tbody data-state={listState}>
              {rows.map((order: SettlementOrder, rowIndex) => {
                const info = docInfoOf(order);
                return (
                  /*
                    整行可点进详情（稿子 `tr.r-row.click`）：确认结算 / 撤销结算都在详情面板里
                    ——看不到毛利就确认结算等于闭眼签字，所以那两个按钮必须在能看到构成的地方。
                  */
                  <tr
                    key={order.id}
                    className="r-row click"
                    /* 稿子给每行 `style="--i:${i}"`（`orderTable()` L1631），配合
                       `tbody tr { animation-delay: calc(var(--i, 0) * 28ms) }` 做逐行淡入 */
                    style={{ '--i': rowIndex } as CSSProperties}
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
                    {/*
                      对接单位来自来源单（C 单自己不存客户 / 公司名）：E 单取客户名，
                      N 单取接收公司名。拿不到（无来源单读权限 / 超过 200 张）就写「—」，
                      不拿 id 前 8 位冒充单位名。
                    */}
                    <td>{info?.partner ?? MISSING_PARTNER}</td>
                    {/*
                      照稿子写成「关联 E-…」：这一列值本身是另一张单的单号，
                      卡片上单号列的那张才是本单，带个「关联」才不会读混。
                      来源单号取不到时退回 `E · <id 前 8 位>`（仍是同一句话，不冒充单号）。
                    */}
                    <td className="mono muted">
                      {`关联 ${sourceDocShort(order.sourceDocType, order.sourceDocId, info?.orderNo)}`}
                    </td>
                    <td className="r num">{info ? formatQty(info.qty) : '—'}</td>
                    {/*
                      列表口径照稿子 `money()`（D9 选项 B）：整数不补 `.00`。
                      遮罩判定仍走 `canViewPrice` —— 无看价权限时服务端给的本来就是 null，
                      这里再兜一道，避免遮罩页面里冒出真金额（D78）。
                    */}
                    <td className="r num">
                      {canViewPrice ? formatMoneyCompact(order.totalSaleAmount) : MASKED_AMOUNT}
                    </td>
                    <td className="r num">
                      {canViewPrice ? formatRate(order.grossMarginRate) : MASKED_AMOUNT}
                    </td>
                    <td>
                      <StatusBadge status={order.status} />
                    </td>
                    {/*
                      负责人 = 提成归属人（`commissionOwnerId`，D77 ②），结算时按它快照比例。
                      C 单没有「经手人」这个字段，稿子这一列对 C 单就是提成归属人。
                    */}
                    <td>{order.commissionOwnerId ? employeeLabel(order.commissionOwnerId) : '—'}</td>
                    <td className="mono muted">{formatDateOnly(order.createdAt)}</td>
                  </tr>
                );
              })}
              {/*
                三行状态行照稿子 `stateRows()`：**数据行之后**，顺序「空 → 加载 → 错误」。
                稿子 `orderTable()` 是 `pageRows.map(...) + stateRows(...)`；放在数据行之前时
                `ui:dom` 看到的第一行是 `st-empty`，而稿子那边是数据行，逐节点全部错位。
              */}
              <tr className="st-tr st-empty">
                <td colSpan={9}>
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
                      title="还没有结算单"
                    />
                  )}
                </td>
              </tr>
              <tr className="st-tr st-loading">
                <td colSpan={9}>
                  <ListLoading label="正在加载结算单…" />
                </td>
              </tr>
              <tr className="st-tr st-error">
                <td colSpan={9}>
                  <ListError
                    title="结算单加载失败"
                    error={list.error}
                    onRetry={() => void list.refetch()}
                  />
                </td>
              </tr>
            </tbody>
          </table>
        </div>
        {/*
          游标分页：只有「上一批 / 下一批」，不画页码（`SettlementOrderListQuerySchema`
          没有 page/pageSize）。`.tf` 页脚在非 filled 态自动收起翻页，只留条数汇总。
        */}
        <div className="tf">
          {/*
            稿子写成**一整串模板串**「共 N 条 · 合计 」后面跟 `<b class="num">`。
            写成 `共 {n} 条` 的话 JSX 会把它切成「共」「N」「条」三个文本节点，
            `ui:dom` 比文本叶子时逐条对不上（A / E 两页就是这么改的）。
            C 单不给「合计」：游标分页没有 `total`，本批条数之和会被读成全量。
          */}
          <span>{`共 ${rows.length} 条`}</span>
          {/* 分页条始终画（照稿子），单个批次时两个箭头置灰、位置不动；理由同 N 页 */}
          <BatchPager
            batch={viewPageIndex + 1}
            hasPrev={viewPageIndex > 0}
            hasNext={nextCursor !== null}
            onPrev={() => setPageIndex((index) => Math.max(0, index - 1))}
            onNext={() => {
              if (!nextCursor) return;
              setCursors((items) => [...items.slice(0, viewPageIndex + 1), nextCursor]);
              setPageIndex((index) => index + 1);
            }}
            label="结算单分批翻页"
          />
        </div>
      </div>
      </div>{/* #tbl */}
      </div>{/* div[data-state]（#dyn） */}

      {viewDetailId !== null ? (
        <>
          {detail.isPending ? (
            <p className="alert alert-info">正在加载结算单详情…</p>
          ) : null}
          {detail.error ? <p className="alert alert-bad">{errorText(detail.error)}</p> : null}
          {detailOrder ? (
            <DetailPanel
              order={detailOrder}
              sourceDocNo={sourceDocNo.data ?? null}
              canViewPrice={canViewPrice}
              canApprove={can('approve')}
              busy={detailBusy}
              onClose={() => setDetailId(null)}
              onConfirm={() => void askConfirm(detailOrder.id)}
              onUnsettle={() => void askUnsettle(detailOrder.id)}
            />
          ) : null}
        </>
      ) : null}
    </section>
  );
}
