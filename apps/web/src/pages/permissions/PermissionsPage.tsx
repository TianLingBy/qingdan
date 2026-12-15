import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import type { Position } from '@qingdan/contracts';
import { platformAdminApi } from '../../api/platform-admin';
import { ApiError } from '../../api/client';
import { Icon } from '../../components/icons/Icon';
import { ACTION_WORDS, DOMAIN_WORDS } from '../employees/domain-words';
import { authApi, authKeys } from '../auth/auth-api';
import { allows } from '../../lib/access';
import { Actions, Alert, Button, LoadingState, PageHeader, Seg, StateBlock, StateCenter } from '../../ui';

/**
 * 权限设置页（22 页之第 17 页，#144；v3.0 重做 #434）。
 *
 * 照 `design/v3.0/index.html` PG.permissions（1776-1792）逐字搬 DOM：一张 25 域 × 11 动作矩阵
 * （`div.mtx > div.mtx-wrap > table.mtx`，单元格 `td.cellp > button.cell`，三态 `yes/no/inh`），
 * 顶部 `.seg` 切换岗位（岗位 = 一组默认授予的 scope 的预设，不是角色，D44）。
 *
 * - 数据源：`GET /api/v1/positions`，切换岗位 = 切矩阵数据源（该岗位 `position.actions`）。
 * - 保存：`PATCH /api/v1/positions/{id}`，强 ETag `If-Match: "<version>"`（D60③）。
 * - 权限：`permission.update` 才可点格；无权限只读。
 */

type MatrixSelection = Readonly<Record<string, ReadonlySet<string>>>;

/**
 * 表头读屏连读文本。稿子把每列表头写成「动作词 + 换行 + 动作键」两行
 * （`design/v3.0/index.html:1789`：`查<br><span class="mono">read</span>`），
 * 视觉上是两行，读屏会把它们读成两截；`aria-label` 给回稿子的连读文本（查read）。
 */
const ACTION_HEAD_LABEL: Readonly<Record<string, string>> = {
  read: '查read',
  read_all: '看全部read_all',
  create: '建create',
  update: '编update',
  approve: '审approve',
  ship: '出ship',
  delete: '删delete',
  merge: '合并主数据merge',
  view_price: '看价view_price',
  view_handler: '看经手人view_handler',
  export: '导export',
};

function selectionFromPosition(position: Position): MatrixSelection {
  const map: Record<string, Set<string>> = {};
  for (const entry of position.actions) {
    map[entry.domain] = new Set(entry.actions);
  }
  return map;
}

function actionsFromSelection(selection: MatrixSelection): { domain: string; actions: string[] }[] {
  return Object.entries(selection)
    .filter(([, actions]) => actions.size > 0)
    .map(([domain, actions]) => ({ domain, actions: [...actions] }));
}

/** 岗位显示名：presetKey 映射成稿子里的「经理 / 销售 / 仓库岗」等；自定义岗位用 name。 */
function positionTitle(position: Position): string {
  const PRESET_TITLES: Record<string, string> = {
    owner: '老板',
    manager: '经理',
    finance: '财务',
    sales: '销售',
    purchase: '采购',
    quality: '质检',
    picking: '拣货',
    warehouse: '仓库岗',
  };
  if (position.presetKey && PRESET_TITLES[position.presetKey]) {
    return PRESET_TITLES[position.presetKey] ?? position.name;
  }
  return position.name;
}

export function PermissionsPage() {
  const queryClient = useQueryClient();
  const me = useQuery({ queryKey: authKeys.me, queryFn: () => authApi.me(), retry: false });
  const scope = me.data?.scope;
  const canUpdate = allows(scope, 'permission', 'update');

  const listQuery = useQuery({
    queryKey: ['admin', 'positions'],
    queryFn: platformAdminApi.listPositions,
  });

  const [selectedId, setSelectedId] = useState<string | null>(null);
  // 脏编辑（改了还没保存）；null = 没改过，直接显示岗位当前 actions。
  const [selection, setSelection] = useState<MatrixSelection | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const positions = listQuery.data?.items ?? [];
  const selected = positions.find((p) => p.id === selectedId) ?? positions[0] ?? null;
  const displaySelection = selection ?? (selected ? selectionFromPosition(selected) : {});
  const dirty = selection !== null;

  const invalidate = () => queryClient.invalidateQueries({ queryKey: ['admin', 'positions'] });

  const updateMutation = useMutation({
    mutationFn: () =>
      platformAdminApi.updatePosition(
        selected!.id,
        { name: selected!.name, actions: actionsFromSelection(displaySelection) },
        selected!.version,
      ),
    onSuccess: () => {
      setSelection(null);
      setError(null);
      setNotice('岗位模板已保存，生效权限立即按新模板计算。');
      void invalidate();
    },
    onError: (e) => setError(describeError(e, '保存失败')),
  });

  const toggle = (domain: string, action: string) => {
    if (!canUpdate) return;
    const current = displaySelection[domain] ?? new Set<string>();
    const next = new Set(current);
    if (next.has(action)) next.delete(action);
    else next.add(action);
    const map: Record<string, ReadonlySet<string>> = { ...displaySelection };
    if (next.size === 0) delete map[domain];
    else map[domain] = next;
    setSelection(map);
  };

  const state = listQuery.isPending ? 'loading' : listQuery.isError ? 'error' : 'filled';

  return (
    <section className="page-body">
      <PageHeader
        title="权限设置"
        subtitle="25 域 × 11 动作（`packages/contracts/src/domains.ts`）。每格三态：允许 / 拒绝 / 继承公司默认。权限由服务端判定（D27），这里只是配置视图，改完立即写审计。"
        aside={
          <Seg
            title="选择要查看的岗位"
            options={positions.map((position) => ({
              value: position.id,
              label: positionTitle(position),
            }))}
            value={selected?.id ?? ''}
            onChange={(key) => {
              setSelectedId(key);
              setSelection(null);
            }}
          />
        }
      />

      {notice && <Alert kind="ok">{notice}</Alert>}
      {error && <Alert kind="bad">{error}</Alert>}

      <StateBlock
        state={state}
        filled={
          selected ? (
            <div className="mtx">
              <div className="mtx-wrap">
                <table>
                  <thead>
                    <tr>
                      <th className="dm">域 / 动作</th>
                      {/* 稿子 `PG.permissions`（index.html:1789）：动作词一行、动作键一行（`.mono` 小字）。 */}
                      {ACTION_WORDS.map((action) => (
                        <th
                          key={action.key}
                          className={action.key === 'read' ? 'onact' : ''}
                          data-mxact={action.key}
                          title={`动作 ${action.key}`}
                          aria-label={ACTION_HEAD_LABEL[action.key]}
                        >
                          {action.label}
                          <br />
                          <span className="mono">{action.key}</span>
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {DOMAIN_WORDS.map((domain) => (
                      <tr key={domain.key}>
                        <td className="dm">
                          <b>{domain.label}</b>
                          <small>{domain.key}</small>
                        </td>
                        {ACTION_WORDS.map((action) => {
                          const granted = displaySelection[domain.key]?.has(action.key) ?? false;
                          // yes=允许 / no=拒绝；inh=继承公司默认（岗位模板是默认层，无上层可继承，类名保留给员工覆盖矩阵）
                          const cellState = granted ? 'yes' : 'no';
                          return (
                            <td key={action.key} className="cellp">
                              <button
                                type="button"
                                className={`cell ${cellState}`}
                                data-cell={`${domain.key}|${action.key}`}
                                title={`${domain.key}.${action.key} · ${granted ? '允许' : '拒绝'}${
                                  canUpdate ? '（点一下切换）' : ''
                                }`}
                                disabled={!canUpdate}
                                onClick={() => toggle(domain.key, action.key)}
                              >
                                <Icon name={granted ? 'check' : 'x'} />
                              </button>
                            </td>
                          );
                        })}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <div className="legend">
                <span>
                  <i style={{ background: 'var(--ok)' }} />
                  允许
                </span>
                <span>
                  <i style={{ background: 'var(--ink-3)' }} />
                  拒绝
                </span>
                <span>
                  <i
                    style={{
                      background:
                        'repeating-linear-gradient(135deg,var(--transit) 0 3px,transparent 3px 6px)',
                    }}
                  />
                  继承公司默认
                </span>
                <span className="grow" />
                {/* 稿子（index.html:1791）的尾注是一整句文本节点，拆成多个 JSX 表达式会让
                    `ui:dom` 的文本逐节点比对错位，所以拼成一个模板字符串。 */}
                <span>
                  当前查看：<b>{positionTitle(selected)}</b>
                  {` · ${DOMAIN_WORDS.length} 域 × ${ACTION_WORDS.length} 动作`}
                </span>
              </div>
              {dirty && canUpdate && (
                <Actions>
                  <Button
                    variant="pri"
                    disabled={updateMutation.isPending}
                    onClick={() => updateMutation.mutate()}
                  >
                    {updateMutation.isPending ? '保存中…' : '保存'}
                  </Button>
                  <Button onClick={() => setSelection(null)}>撤销修改</Button>
                </Actions>
              )}
            </div>
          ) : null
        }
        loading={<LoadingState />}
        error={
          <StateCenter
            icon="warn"
            tone="error"
            title="岗位列表加载失败"
            desc={
              listQuery.error instanceof ApiError && listQuery.error.status === 403
                ? '你没有权限设置权限（permission.read），请联系老板开通。'
                : '请确认本地 API 已启动后重试。'
            }
            actions={
              <Button variant="pri" icon="refresh" onClick={() => void listQuery.refetch()}>
                重试
              </Button>
            }
          />
        }
      />
    </section>
  );
}

function describeError(e: unknown, fallback: string): string {
  if (e instanceof ApiError) {
    if (e.status === 428) return `${fallback}：缺少 If-Match 版本头，请刷新后重试。`;
    const reason = (e.details as { reason?: string } | null)?.reason;
    if (e.code === 'STATE_CONFLICT') {
      if (reason === 'POSITION_IN_USE') {
        return `${fallback}：该岗位仍有员工占用，请先把员工改绑到其他岗位。`;
      }
      return `${fallback}：当前状态不允许该操作，请按提示调整后重试。`;
    }
    if (e.status === 409) return `${fallback}：版本冲突（别人已先改过），请刷新后重试。`;
    if (e.status === 403) return `${fallback}：缺少权限设置权限（permission.update），请联系老板开通。`;
    return `${fallback}：${e.message}（${e.code}）`;
  }
  return fallback;
}
