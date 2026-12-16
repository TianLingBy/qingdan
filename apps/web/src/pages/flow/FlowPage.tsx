/**
 * 业务全流程图（`/flow`，22 页 IA 第 19 页，D7 / D19 / D44）。
 *
 * 版式：主线横排（A 采购 → 入库 → B 加工 → 产出 → E 销售 → C 结算），
 * 下面接一排辅助单据（N 调货 / R 客户退货 / S 供应商退货 / I 盘点），
 * 最后用一张表把「已经能做什么、还缺什么」摊开——图负责看懂关系，表负责核对事实。
 *
 * 三个和「画个漂亮图」不同的取舍：
 * - **缺口画成虚线框**，不画成箭头。原料入库、产出结转这两步没有接口，
 *   画成实线会让人以为 A 单的货能直接给 B 单用；
 * - 节点能不能点是**接口权限**决定的，不是页面上写死「老板可点」；
 * - 图对全员开放（D44），但没权限的人点不开入口——这时给一条说明，而不是假装图坏了。
 *
 * 视觉口径（2026-12-15）：主线用稿子 `PG.flow` 的 `.card.flow` + 四个 `.node`，
 * 辅助单据用 `.card` + `.chain` 行；断点 / 落地情况 / 怎么看三块是本页独有的说明卡，
 * 统一走 `.card` + `.card-h` + `.card-b`，不再自拼 Tailwind 卡片与配色。
 */

import type { ScopeMatrix } from '@qingdan/contracts';
import { useQuery } from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
import { allows, canAccessPage } from '../../lib/access';
import { isImplementedPage } from '../../router/implemented';
import { ROUTE_TABLE, type RouteEntry } from '../../router/routes';
import { Button, Card, CardHeader, FlowCode, PageHeader, Skeleton, Status } from '../../ui';
import { authApi, authKeys } from '../auth/auth-api';
import {
  FLOW_DOCS,
  MAIN_FLOW,
  MAIN_LINKS,
  MATURITY_TEXT,
  SIDE_FLOW,
  maturityOf,
  type FlowDocStep,
} from './flow-map';

/* ------------------------------ 状态映射 ------------------------------ */

/**
 * 成熟度 → 稿子的 `.st` 状态修饰符。
 *
 * 为什么不沿用旧的一组 Tailwind 色板（sky/violet/emerald…）：
 * v3.0 只有五种状态色（`--ok / --now / --transit / --bad / --cancel`），
 * 八种「色调」在稿子里并不存在，拼出来就是另一套视觉。
 */
const MATURITY_CLASS = {
  ready: 'ok',
  partial: 'now',
  blocked: 'bad',
} as const;

/* ------------------------------ 小组件 ------------------------------ */

/** 加载骨架：仍然占满 `.node` 的格子，避免图在加载完成时整体跳一下。 */
function SkeletonNode() {
  return (
    <div className="node" aria-hidden>
      <Skeleton width={34} height={34} radius={10} />
      <Skeleton width="55%" height={14} margin="16px 0 10px" />
      <Skeleton width="100%" margin="0 0 8px" />
      <Skeleton width="76%" />
    </div>
  );
}

export interface NodeCardProps {
  readonly node: FlowDocStep;
  /** 当前身份能否打开这张单（false 时卡片变灰且不可点）。 */
  readonly openable: boolean;
  readonly loading: boolean;
  readonly onOpen: (path: RouteEntry['path']) => void;
}

/** 一张单据卡：代号 + 名称 + 成熟度 + 做什么 + 对批次的影响 + 接口计数。 */
export function NodeCard({ node, openable, loading, onOpen }: NodeCardProps) {
  const maturity = maturityOf(node);
  const pageDone = isImplementedPage(node.routeId);

  if (loading) return <SkeletonNode />;

  return (
    <a
      href={openable ? pathOf(node) : undefined}
      aria-disabled={openable ? undefined : 'true'}
      tabIndex={openable ? undefined : -1}
      title={
        openable ? undefined : `没有「${node.name}」的读权限。图对全员开放（D44），入口按权限。`
      }
      onClick={(event) => {
        if (!openable) {
          event.preventDefault();
          return;
        }
        event.preventDefault();
        // 统一按路由表取路径，避免在数据里再写一份 path 与 routes.ts 漂移。
        onOpen(pathOf(node));
      }}
      className="node"
    >
      <FlowCode>{node.code}</FlowCode>
      <h4>{node.name}</h4>
      <p>{node.summary}</p>
      <p className="muted">批次 · {node.stock}</p>
      <div className="sts">
        <Status kind={MATURITY_CLASS[maturity]}>
          {MATURITY_TEXT[maturity]} · {node.done.length} 条接口
        </Status>
        {node.gaps.length > 0 ? <Status kind="bad">缺 {node.gaps.length} 项</Status> : null}
        {pageDone ? null : <Status>页面待做</Status>}
        {openable ? null : <Status>无权限</Status>}
      </div>
    </a>
  );
}

/* ------------------------------ 路径查询 ------------------------------ */

/**
 * `RouteEntry['path']` 与 routeId 的对应关系取自路由表本身。
 * 放成模块级常量只算一次；`routes.ts` 是纯数据，不会引入循环依赖。
 */
const PATH_BY_ID = new Map<string, RouteEntry['path']>(
  ROUTE_TABLE.map((entry) => [entry.id, entry.path]),
);

export function pathOf(node: FlowDocStep): RouteEntry['path'] {
  const path = PATH_BY_ID.get(node.routeId);
  if (!path) {
    // 编译期已由 `routeId: RouteEntry['id']` 收窄，这里只是运行时的兜底。
    throw new Error(`流程图节点 ${node.id} 指向了不存在的路由 ${node.routeId}`);
  }
  return path;
}

/** 断开的连接带（补上接口后，删掉对应 link 的 gap 就会自动从这里消失）。 */
const NAME_BY_ID = new Map(FLOW_DOCS.map((node) => [node.id, node.name]));

const BROKEN_LINKS = MAIN_LINKS.filter((link) => link.gap !== undefined).map((link) => ({
  link,
  fromName: NAME_BY_ID.get(link.from) ?? link.from,
  toName: NAME_BY_ID.get(link.to) ?? link.to,
}));

/* ------------------------------ 视图 ------------------------------ */

export interface FlowViewProps {
  readonly scope: ScopeMatrix | undefined;
  readonly loading: boolean;
  /** 身份读取失败时的提示；非空表示「能不能点」暂时判不了。 */
  readonly error: string | null;
  readonly onRetry: () => void;
  readonly onOpen: (path: RouteEntry['path']) => void;
}

function canOpenNode(scope: ScopeMatrix | undefined, node: FlowDocStep): boolean {
  if (!canAccessPage(scope, node.routeId)) return false;
  return node.domains.some((domain) => allows(scope, domain, 'read'));
}

export function FlowView({ scope, loading, error, onRetry, onOpen }: FlowViewProps) {
  // 身份没读到时不能断言「你没权限」，所以放行；真跳过去页面自己会 401 回登录。
  const judge = !loading && error === null;
  const openable = (node: FlowDocStep) => (judge ? canOpenNode(scope, node) : true);
  const noneOpenable = judge && FLOW_DOCS.every((node) => !canOpenNode(scope, node));

  return (
    <section className="page-body">
      <PageHeader
        title="业务全流程图"
        subtitle="主线：一张货的流向 —— 采购 A → 加工 B → 销售 E → 结算 C；辅助是内部交易 N、冲正 R / S / I。"
      />

      {error ? (
        <div className="alert alert-bad alert-sm">
          <div className="alert-row">
            <p>身份读取失败：{error}。下面的入口暂时无法判断可用性，点进去会被接口拦下。</p>
            <Button variant="sm" onClick={onRetry}>
              重试
            </Button>
          </div>
        </div>
      ) : null}

      {noneOpenable ? (
        <div className="alert alert-info alert-sm">
          当前身份没有任何单据权限，图仍然可以看（D44），但下面的入口都点不开。要录单请联系管理员调整岗位权限。
        </div>
      ) : null}

      <Card className="flow">
        {MAIN_FLOW.map((step) => (
          <NodeCard
            key={step.id}
            node={step}
            openable={openable(step)}
            loading={loading}
            onOpen={onOpen}
          />
        ))}
      </Card>

      <p className="muted text-xs leading-relaxed">
        批次是这条链上唯一的数量载体：可用量 = 入库量 − 已引用 − 在途 − 待执行超在途部分（D41 / D94）。
        采购/加工完成建批、销售出库（或跳过在途的签收）、内部交易收货拆批、供应商退货完成、客户退货退款与盘点审批都会改数量，统一走同一个库存写入服务（D67 / D70）。
      </p>

      <Card>
        <CardHeader
          title={`链路断点（${BROKEN_LINKS.length} 处）`}
          hint="断点不是单据，所以没有入口，也不能点"
        />
        {BROKEN_LINKS.length === 0 ? (
          <p className="card-b text-sm">
            主链已打通：A 完成生成入库批次（D5）、B 完成产出批次并结转损耗（F3）、E 完成自动生成 C 草稿。
          </p>
        ) : (
          <ul className="card-b grid grid-cols-1 gap-3 sm:grid-cols-2">
            {BROKEN_LINKS.map(({ link, fromName, toName }) => (
              <li key={`${link.from}-${link.to}`} className="notice notice-warn">
                <p>
                  <Status kind="bad">断点</Status> {fromName} → {toName}：{link.gap?.label}
                </p>
                <p className="detail-why">{link.gap?.detail}</p>
              </li>
            ))}
          </ul>
        )}
      </Card>

      <Card>
        <CardHeader
          title="辅助与冲正"
          hint="不接在主链上：N 走跨公司调货，R / S 只退钱，I 直接调批次数量"
        />
        <div className="chain">
          {SIDE_FLOW.map((node) => {
            const can = openable(node);
            return (
              <a
                key={node.id}
                href={can ? pathOf(node) : undefined}
                aria-disabled={can ? undefined : 'true'}
                tabIndex={can ? undefined : -1}
                title={can ? undefined : `没有「${node.name}」的读权限（D44）`}
                onClick={(event) => {
                  event.preventDefault();
                  if (can) onOpen(pathOf(node));
                }}
              >
                <span className="lt">{node.code}</span>
                <div>
                  <b>{node.name}</b>
                  <small>{node.summary}</small>
                </div>
                <span className="cnt">{node.done.length} 条接口</span>
              </a>
            );
          })}
        </div>
      </Card>

      <Card className="min-w-0">
        <CardHeader title="落地情况" hint="图的可读版：每条链路缺什么，以这张表为准" />

        <div className="tw">
          <table className="flowdoc-table">
            <thead>
              <tr>
                <th>单据</th>
                <th>已经能做什么</th>
                <th>还缺什么</th>
                <th>页面</th>
              </tr>
            </thead>
            <tbody>
              {FLOW_DOCS.map((node) => (
                <tr key={node.id}>
                  <td>
                    <b className="mono">{node.code}</b> {node.name}
                  </td>
                  <td>
                    {node.summary}
                    {node.limits?.length ? (
                      <span className="muted mt-1 block">
                        有意不做：{node.limits.join('；')}
                      </span>
                    ) : null}
                  </td>
                  <td>
                    {node.gaps.length === 0 ? (
                      <span className="muted">无</span>
                    ) : (
                      <ul>
                        {node.gaps.map((gap) => (
                          <li key={gap}>· {gap}</li>
                        ))}
                      </ul>
                    )}
                    {node.note ? <span className="muted mt-1 block">{node.note}</span> : null}
                  </td>
                  <td>
                    {isImplementedPage(node.routeId) ? (
                      <span>已上线</span>
                    ) : (
                      <span className="muted">占位页</span>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Card>

      <Card>
        <CardHeader title="怎么看这张图" />
        <ul className="card-b muted space-y-1 text-xs leading-relaxed">
          <li>· 本期只做业务全流程图（D7），实时看板与集团看板二期；图对全部登录员工开放（D44），节点能不能点取决于你的岗位权限。</li>
          <li>· 箭头只表示单据的业务先后，不代表系统会自动跑批；每一步都要有人开单或确认。</li>
          <li>· 「已通」= 这张单的核心动作接口都在；「缺动作」= 核心动作还缺（见卡片上的缺口说明）。</li>
          <li>· 灰色卡片是你没有权限进入的单据；图本身不拦人，接口会拦（D15 / D27）。</li>
          <li>· 金额一律以接口返回为准；图上不写示例数字，避免和真实账目混淆。</li>
        </ul>
      </Card>
    </section>
  );
}

/* ------------------------------ 页面 ------------------------------ */

export function FlowPage() {
  const navigate = useNavigate();
  const me = useQuery({ queryKey: authKeys.me, queryFn: () => authApi.me(), retry: false });

  return (
    <FlowView
      scope={me.data?.scope}
      loading={me.isPending}
      error={me.isError ? (me.error instanceof Error ? me.error.message : '未知错误') : null}
      onRetry={() => void me.refetch()}
      onOpen={(path) => void navigate({ to: path })}
    />
  );
}
