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
      <PageHeader title="业务全流程图" />

      {error ? (
        <div className="alert alert-bad alert-sm">
          <div className="alert-row">
            <p>身份读取失败：{error}</p>
            <Button variant="sm" onClick={onRetry}>
              重试
            </Button>
          </div>
        </div>
      ) : null}

      {noneOpenable ? (
        <div className="alert alert-info alert-sm">
          当前身份没有任何单据权限，入口暂不可用；请联系管理员调整岗位权限。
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

      {BROKEN_LINKS.length === 0 ? (
        <div className="flow-status-strip is-ok">
          <span className="flow-status-main">
            <Status kind="ok">主链已打通</Status>
            <span>{`链路断点（${BROKEN_LINKS.length} 处）`}</span>
          </span>
          <span className="flow-status-meta">
            {`主链 ${MAIN_FLOW.length} 单 · 辅助 ${SIDE_FLOW.length} 单 · 共 ${FLOW_DOCS.reduce((sum, node) => sum + node.done.length, 0)} 条接口`}
          </span>
        </div>
      ) : (
        <Card>
          <CardHeader title={`链路断点（${BROKEN_LINKS.length} 处）`} />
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
        </Card>
      )}

      <Card className="flow-aux-card">
        <CardHeader title="辅助与冲正" />
        <div className="chain flow-aux-grid">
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
                </div>
                <span className="cnt">{node.done.length} 条接口</span>
              </a>
            );
          })}
        </div>
      </Card>

      <Card className="min-w-0">
        <CardHeader title="落地情况" />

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
