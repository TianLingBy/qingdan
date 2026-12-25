import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import type { Position } from '@qingdan/contracts';
import { platformAdminApi } from '../../api/platform-admin';
import { ApiError } from '../../api/client';
import { Icon } from '../../components/icons/Icon';
import { ACTION_WORDS, DOMAIN_WORDS } from '../employees/domain-words';
import { authApi, authKeys } from '../auth/auth-api';
import { allows } from '../../lib/access';
import {
  REQUEST_ORIGIN_REJECTION_MESSAGE,
  isMissingScopeError,
  isRequestOriginRejection,
} from '../../lib/write-error';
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

interface SavePositionDraft {
  readonly positionId: string;
  readonly name: string;
  readonly actions: readonly { domain: string; actions: string[] }[];
  readonly version: number;
  readonly draftRevision: number;
}

/** 开始编辑时绑定的目标与版本；后台列表刷新重排/更新版本也不得改写。 */
interface DraftBase {
  readonly positionId: string;
  readonly name: string;
  readonly version: number;
}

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

/** 提交给岗位模板写接口的动作：过滤只读历史看价（D4 写契约禁 view_price）与空域。 */
export function writableActionsFromSelection(
  selection: MatrixSelection,
): { domain: string; actions: string[] }[] {
  return Object.entries(selection)
    .map(([domain, actions]) => ({
      domain,
      actions: [...actions].filter((action) => action !== 'view_price').sort(),
    }))
    .filter((entry) => entry.actions.length > 0);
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
  // 草稿开始编辑时绑定的目标岗位与版本；刷新列表后仍用这份快照保存，不用新 version 搭旧草稿。
  const [draftBase, setDraftBase] = useState<DraftBase | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const selectedIdRef = useRef<string | null>(selectedId);
  selectedIdRef.current = selectedId;
  const draftRevisionRef = useRef(0);

  const positions = listQuery.data?.items ?? [];
  // selectedId 为空才默认展示第一个；用户已选中的岗位若刷新后不在列表，不能悄悄落到第一个岗位。
  const selected =
    selectedId === null
      ? (positions[0] ?? null)
      : (positions.find((p) => p.id === selectedId) ?? null);
  const selectedMissing =
    selectedId !== null && selected === null && !listQuery.isPending && !listQuery.isError;
  const displaySelection = selected ? (selection ?? selectionFromPosition(selected)) : {};
  const writableActions = writableActionsFromSelection(displaySelection);
  const hasWritableActions = writableActions.length > 0;
  const dirty = selection !== null && draftBase !== null && selected !== null;
  const missingWritableActions = dirty && canUpdate && !hasWritableActions;

  useEffect(() => {
    if (selectedMissing && selection !== null) {
      draftRevisionRef.current += 1;
      setSelection(null);
      setDraftBase(null);
    }
  }, [selectedMissing, selection]);

  const invalidate = () => queryClient.invalidateQueries({ queryKey: ['admin', 'positions'] });

  const updateMutation = useMutation({
    mutationFn: (draft: SavePositionDraft) =>
      platformAdminApi.updatePosition(
        draft.positionId,
        { name: draft.name, actions: [...draft.actions] },
        draft.version,
      ),
    onSuccess: (_saved, draft) => {
      // 异步完成时核对目标岗位 + 草稿快照：A 慢响应不能清掉已切到 B 后新编辑的草稿。
      if (
        selectedIdRef.current === draft.positionId &&
        draftRevisionRef.current === draft.draftRevision
      ) {
        draftRevisionRef.current += 1;
        setSelection(null);
        setDraftBase(null);
        setNotice('岗位模板已保存，生效权限立即按新模板计算。');
      } else {
        setNotice(`岗位「${draft.name}」已保存，生效权限立即按新模板计算。`);
      }
      setError(null);
      void invalidate();
    },
    onError: (e, draft) => {
      if (e instanceof ApiError && e.status === 409) {
        // 冲突时不得把旧草稿套到刷新后的新版本上；清掉当前同一草稿并明确提示重读最新后重编/重试。
        if (
          selectedIdRef.current === draft.positionId &&
          draftRevisionRef.current === draft.draftRevision
        ) {
          draftRevisionRef.current += 1;
          setSelection(null);
          setDraftBase(null);
        }
        setError(
          `岗位「${draft.name}」保存失败：版本冲突（别人已先改过），已拒绝用旧版本覆盖；正在重新读取最新模板，请核对后重新编辑并保存。`,
        );
        void invalidate();
        return;
      }
      setError(describeError(e, `岗位「${draft.name}」保存失败`));
    },
  });

  const toggle = (domain: string, action: string) => {
    if (!canUpdate || action === 'view_price' || !selected) return;
    // 首次编辑就把目标固定下来：默认首行/任意岗位都绑定具体 positionId 与开始编辑时的 version。
    const base: DraftBase =
      draftBase ?? { positionId: selected.id, name: selected.name, version: selected.version };
    if (selectedIdRef.current !== base.positionId) {
      selectedIdRef.current = base.positionId;
      setSelectedId(base.positionId);
    }
    if (draftBase === null) setDraftBase(base);
    const current = displaySelection[domain] ?? new Set<string>();
    const next = new Set(current);
    if (next.has(action)) next.delete(action);
    else next.add(action);
    const map: Record<string, ReadonlySet<string>> = { ...displaySelection };
    if (next.size === 0) delete map[domain];
    else map[domain] = next;
    draftRevisionRef.current += 1;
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
              selectedIdRef.current = key;
              draftRevisionRef.current += 1;
              setSelectedId(key);
              setSelection(null);
              setDraftBase(null);
              setNotice(null);
              setError(null);
            }}
          />
        }
      />

      {notice && <Alert kind="ok">{notice}</Alert>}
      {error && <Alert kind="bad">{error}</Alert>}
      {missingWritableActions && (
        <Alert kind="bad">
          岗位模板至少保留一项可写动作（看价不在模板写入范围，请到员工个人覆盖设置中调整）。
        </Alert>
      )}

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
                          const isReadOnlyPrice = action.key === 'view_price';
                          // yes=允许 / no=拒绝；inh=继承公司默认（岗位模板是默认层，无上层可继承，类名保留给员工覆盖矩阵）
                          const cellState = granted ? 'yes' : 'no';
                          return (
                            <td key={action.key} className="cellp">
                              <button
                                type="button"
                                className={`cell ${cellState}`}
                                data-cell={`${domain.key}|${action.key}`}
                                title={
                                  isReadOnlyPrice
                                    ? '看价只读：不在岗位模板写入范围，请在员工个人覆盖设置中加减'
                                    : `${domain.key}.${action.key} · ${granted ? '允许' : '拒绝'}${
                                        canUpdate ? '（点一下切换）' : ''
                                      }`
                                }
                                disabled={!canUpdate || isReadOnlyPrice}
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
              <p className="mt-2 text-xs">
                看价（view_price）为只读：不进岗位模板写入，请在员工个人覆盖设置中加减；保存时至少保留一项可写动作。
              </p>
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
                    disabled={updateMutation.isPending || !hasWritableActions}
                    title={
                      !hasWritableActions
                        ? '岗位模板至少保留一项可写动作（看价不在模板写入范围）'
                        : undefined
                    }
                    onClick={() => {
                      if (!selected || !draftBase) return;
                      if (!hasWritableActions) {
                        setError(
                          '岗位模板至少保留一项可写动作（看价不在模板写入范围，请到员工个人覆盖设置中调整）。',
                        );
                        return;
                      }
                      // 必须用开始编辑时绑定的岗位与版本；后台刷新后的 selected.version 不能搭旧草稿。
                      updateMutation.mutate({
                        positionId: draftBase.positionId,
                        name: draftBase.name,
                        actions: writableActions,
                        version: draftBase.version,
                        draftRevision: draftRevisionRef.current,
                      });
                    }}
                  >
                    {updateMutation.isPending ? '保存中…' : '保存'}
                  </Button>
                  <Button
                    onClick={() => {
                      draftRevisionRef.current += 1;
                      setSelection(null);
                      setDraftBase(null);
                    }}
                  >
                    撤销修改
                  </Button>
                </Actions>
              )}
            </div>
          ) : selectedMissing ? (
            <StateCenter
              icon="warn"
              tone="error"
              title="所选岗位不存在"
              desc="该岗位可能已停用或从列表移除，请重新选择岗位。"
            />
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

export function describeError(e: unknown, fallback: string): string {
  if (e instanceof ApiError) {
    if (e.status === 428) return `${fallback}：缺少 If-Match 版本头，请刷新后重试。`;
    const reason = (e.details as { reason?: string } | null)?.reason;
    if (e.code === 'STATE_CONFLICT') {
      if (reason === 'POSITION_IN_USE') {
        return `${fallback}：该岗位仍有员工占用，请先把员工改绑到其他岗位。`;
      }
      return `${fallback}：当前状态不允许该操作，请按提示调整后重试。`;
    }
    if (e.status === 409) return `${fallback}：版本冲突（别人已先改过）`;
    if (e.status === 403) {
      if (isRequestOriginRejection(e)) {
        return `${fallback}：${REQUEST_ORIGIN_REJECTION_MESSAGE}`;
      }
      if (isMissingScopeError(e, 'permission.update')) {
        return `${fallback}：缺少权限设置权限（permission.update），请联系老板开通。`;
      }
      return `${fallback}：服务端拒绝了本次操作（403），无法确认具体原因；请刷新页面后重试，仍失败请联系维护人员。`;
    }
    return `${fallback}：${e.message}（${e.code}）`;
  }
  return fallback;
}
