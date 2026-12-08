import type { Company } from '@qingdan/contracts';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useRef, useState } from 'react';
import { platformAdminApi } from '../../api/platform-admin';
import { describeListError } from '../../components/ListStates';
import { useActiveCompany } from '../../layouts/company-switcher';
import { allows, type ScopeAction } from '../../lib/access';
import { companyDirectoryQueryKey } from '../../lib/company-directory';
import { formatShanghaiDateTime } from '../../lib/date';
import { resolveListState } from '../../lib/list-state';
import { describeWriteError, isStaleVersionError } from '../../lib/write-error';
import { Alert, Button, EmptyState, ErrorState, FormModal, ListPage, ModalActs, Status, type Column } from '../../ui';
import { authApi, authKeys } from '../auth/auth-api';

/** 改名弹窗里正在编辑的那一行。 */
export type CompanyEdit = { id: string; code: string; name: string; version: number };

/**
 * 一次改名编辑会话：`session` 每次打开弹窗自增。
 *
 * 为什么非要有会话号：409 的处理是异步的（`refetch()` 回来才写 state）。这段时间里用户可能
 * 已经关掉 A 公司、打开 B 公司并开始输入 —— 把 A 的结果写进 B 的弹窗，比「不提示」糟得多
 * （2026-12-04 独立验收实测：A 的冲突提示串到了 B）。所以结果只认它发起时的会话号。
 */
export type CompanyEditSession = { readonly session: number; readonly draft: CompanyEdit };

/** 弹窗里的一条异步结果：版本冲突（带重试）或普通失败。 */
export type FormMessage = {
  readonly session: number;
  readonly kind: 'conflict' | 'error';
  readonly text: string;
  readonly detail: string | null;
};

/** 只有发起它的会话还开着，结果才允许显示；关了重开 / 换了公司都算另一个会话。 */
export function messageForSession(
  message: FormMessage | null,
  session: number | null,
): FormMessage | null {
  if (message === null || session === null) return null;
  return message.session === session ? message : null;
}

/**
 * 409/428 之后怎么接着改（#565）。
 *
 * 只把服务端最新的 `id/code/version` 并到**此刻的草稿**上，`name` 永远取草稿里的值：
 * 旧写法在请求发出时就把当时的草稿快照存下来，等 `refetch()` 返回才写回 state —— 用户在
 * 这段等待里继续敲的字会被那份旧快照盖掉（2026-12-04 验收实测到的正是这个）。
 * 所以合并必须发生在 `setEditing(current => …)` 里，用 current，而不是请求时的快照。
 */
export function mergeConflictIntoDraft(
  draft: CompanyEdit,
  latest: Pick<Company, 'id' | 'code' | 'name' | 'version'>,
): CompanyEdit {
  return { ...draft, id: latest.id, code: latest.code, version: latest.version };
}

/**
 * 409 的提示文案：把服务端现名、最新版本和**服务端实际返回的冲突信息**一起念出来，
 * 让用户自己判断要不要覆盖（#565 验收要求三样都在）。
 */
export function describeRenameConflict(
  submittedName: string,
  latest: Pick<Company, 'name' | 'version'>,
  serverMessage?: string | null,
): { readonly text: string; readonly detail: string | null } {
  const text =
    latest.name === submittedName.trim()
      ? `这家公司刚被别人改过，已取回最新版本（v${latest.version}）；核对后点「重试」再提交。`
      : `这家公司刚被别人改过，服务端现名「${latest.name}」，最新版本 v${latest.version}。你输入的名字保留着，确认后点「重试」再提交。`;
  const detail =
    serverMessage !== undefined && serverMessage !== null && serverMessage.trim() !== ''
      ? `服务端返回：${serverMessage.trim()}`
      : null;
  return { text, detail };
}

/**
 * 公司管理页（组织 · 公司主体，#144；v3.0 重做 #434）。
 *
 * 稿子 `PG.companies`（`design/v3.0/index.html` L1794）只有一块：`tableCard()` 三列 ——
 * 公司码（`.mono` + `<b>`）/ 名称（当前那家后面挂 `.st.ok 当前`）/ 更新时间（`.mono.muted`），
 * 页脚「共 N 条」。骨架走 `ui/ListPage`，两个表单走 `ui/FormModal`。
 *
 * 与稿子的两处差异（都登记在 `docs/ui/v3.0-redo/companies.md`）：
 * 1. **多一列「操作」**：稿子没画改名入口，但 `PATCH /companies/{id}` 在冻结契约里、
 *    公司码又不可改（D16），没有入口等于这条端点上不了线；
 * 2. **页脚单位用「家」**：`tableCard()` 是通用「共 N 条」，这页数的是公司。
 *
 * 四条不能省的口径：
 * - 公司码只由服务端发（D16）：新建表单只收名称，创建成功后把服务端给的码念回去；
 * - 改名强 ETag（D60）：409/428 不是死胡同，取回最新 `version` 接上，让人核对后再点一次；
 * - 时间列走 `formatShanghaiDateTime`：后端给 UTC，`slice(0,19)` 画出来会比本地早 8 小时；
 * - 写成功要失效**三处**缓存（列表 / 公司目录 / `auth/me`）：改名不改这三处，
 *   顶栏公司下拉与各页的公司名会一直显示旧名（#579 F10）。
 */

/**
 * 公司写操作成功后要失效的查询（#579 F10）。
 *
 * 只失效 `['admin','companies']` 是不够的：顶栏 `CompanySwitcher` 读的是
 * `companyDirectoryQueryKey`，页面里的「当前公司」读的是 `auth/me` 里的 `companyIds`，
 * 三处不同步就会出现「列表已改名、顶栏还是旧名」。
 */
export function invalidateCompanyQueries(queryClient: ReturnType<typeof useQueryClient>) {
  return Promise.all([
    queryClient.invalidateQueries({ queryKey: ['admin', 'companies'] }),
    queryClient.invalidateQueries({ queryKey: companyDirectoryQueryKey }),
    queryClient.invalidateQueries({ queryKey: authKeys.me }),
  ]);
}

export function CompaniesPage() {
  const queryClient = useQueryClient();
  const { companyId: activeCompanyId } = useActiveCompany();

  const me = useQuery({ queryKey: authKeys.me, queryFn: () => authApi.me(), retry: false });
  const canCreate = allows(me.data?.scope, 'company', 'create');
  const canUpdate = allows(me.data?.scope, 'company', 'update');

  const listQuery = useQuery({
    queryKey: ['admin', 'companies'],
    queryFn: () => platformAdminApi.listCompanies(),
  });

  const [creating, setCreating] = useState(false);
  const [newName, setNewName] = useState('');
  const [createError, setCreateError] = useState<string | null>(null);
  const [editing, setEditing] = useState<CompanyEditSession | null>(null);
  const [formMessage, setFormMessage] = useState<FormMessage | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const sessionSeq = useRef(0);

  /** 开新会话：会话号自增，旧会话的任何异步结果从此都不再显示。 */
  const openEdit = (company: Company) => {
    sessionSeq.current += 1;
    setFormMessage(null);
    setEditing({
      session: sessionSeq.current,
      draft: { id: company.id, code: company.code, name: company.name, version: company.version },
    });
  };

  const closeEdit = () => {
    setEditing(null);
    setFormMessage(null);
  };

  const invalidate = () => invalidateCompanyQueries(queryClient);

  const createMutation = useMutation({
    mutationFn: () => platformAdminApi.createCompany({ name: newName.trim() }),
    onSuccess: (company) => {
      setNewName('');
      setCreating(false);
      setCreateError(null);
      // 公司码是服务端发的（D16）：把服务端给的码原样念回来，用户才知道新公司叫什么码。
      setNotice(`已创建「${company.name}」，公司码 ${company.code}（服务端按 D16 自动发放）。`);
      void invalidate();
    },
    onError: (e) => setCreateError(describeWriteError(e, '创建失败')),
  });

  const updateMutation = useMutation({
    mutationFn: (submitted: CompanyEditSession) =>
      platformAdminApi.updateCompany(
        submitted.draft.id,
        { name: submitted.draft.name.trim() },
        submitted.draft.version,
      ),
    onSuccess: (company, submitted) => {
      // 成功也要认会话：请求在飞的时候用户可能已经关掉、换了另一家。
      setEditing((current) => (current && current.session === submitted.session ? null : current));
      setFormMessage((current) =>
        current && current.session === submitted.session ? null : current,
      );
      setNotice(`已改名「${company.name}」（公司码 ${company.code} 不变，D16）。`);
      void invalidate();
    },
    onError: async (e, submitted) => {
      // 409/428 = 手里这个 version 过期了。取回最新版本接上，让人核对后再点一次「重试」
      // 就能过（D60 强制 If-Match）；用户已输入的名字保留（#565）。
      if (isStaleVersionError(e)) {
        const fresh = await listQuery.refetch();
        const latest = fresh.data?.items.find((item) => item.id === submitted.draft.id);
        if (latest) {
          // 关键一：合并到「刷新返回这一刻」的草稿上。用 submitted.draft（请求时的快照）
          // 会让用户在等待期间敲的字被旧文本覆盖（2026-12-04 验收实测）。
          // 关键二：只有这个会话还开着才接版本号；用户已经换到别的公司就别动新弹窗。
          setEditing((current) =>
            current && current.session === submitted.session
              ? { ...current, draft: mergeConflictIntoDraft(current.draft, latest) }
              : current,
          );
          const described = describeRenameConflict(
            submitted.draft.name,
            latest,
            e instanceof Error ? e.message : null,
          );
          // 冲突提示也带会话号：渲染侧按会话过滤，旧会话的结果不会出现在新弹窗里。
          setFormMessage({
            session: submitted.session,
            kind: 'conflict',
            text: described.text,
            detail: described.detail,
          });
          return;
        }
      }
      setFormMessage({
        session: submitted.session,
        kind: 'error',
        text: describeWriteError(e, '改名失败'),
        detail: null,
      });
    },
  });

  const shownMessage = messageForSession(formMessage, editing?.session ?? null);

  const companies = listQuery.data?.items ?? [];
  const state = resolveListState({
    isPending: listQuery.isPending,
    hasError: listQuery.isError,
    isEmpty: companies.length === 0,
  });

  const columns: readonly Column<Company>[] = [
    {
      key: 'code',
      title: '公司码',
      mono: true,
      render: (company) => <b>{company.code}</b>,
    },
    {
      key: 'name',
      title: '名称',
      render: (company) => (
        <>
          {company.name}
          {company.id === activeCompanyId && (
            <>
              {' '}
              <Status kind="ok">当前</Status>
            </>
          )}
        </>
      ),
    },
    {
      key: 'updatedAt',
      title: '更新时间',
      mono: true,
      render: (company) => <span className="muted">{formatShanghaiDateTime(company.updatedAt)}</span>,
    },
    {
      key: 'acts',
      title: '操作',
      align: 'right',
      render: (company) => (
        <Button
          variant="sm"
          icon="pencil"
          disabled={!canUpdate}
          title={canUpdate ? '改名 · 需要 company.update 权限' : '需要 company.update 权限'}
          onClick={() => openEdit(company)}

        >
          改名
        </Button>
      ),
    },
  ];

  return (
    <>
      <ListPage<Company>
        title="公司管理"
        subtitle="登记子公司与公司码。数据按公司隔离，跨公司引用等同不存在（D15）。"
        actions={[
          {
            label: '新建子公司',
            variant: 'pri',
            icon: 'plus',
            need: 'company.create',
            title: canCreate ? '新建子公司 · 需要 company.create 权限' : '需要 company.create 权限',
            onClick: () => {
              setCreateError(null);
              setCreating(true);
            },
          },
        ]}
        allows={(need) => allows(me.data?.scope, 'company', need.split('.').pop() as ScopeAction)}
        columns={columns}
        rows={companies}
        rowKey={(company) => company.id}
        state={state}
        empty={
          <EmptyState
            icon="building"
            title="还没有子公司"
            desc="登记子公司与公司码后，数据按公司隔离（D15）。"
          />
        }
        error={
          <ErrorState
            title="公司列表加载失败"
            desc={describeListError('公司列表加载失败', listQuery.error)}
            onRetry={() => void listQuery.refetch()}
          />
        }
        onRetry={() => void listQuery.refetch()}
        // 稿子 `tableCard()` 的页脚是「共 N 条 · <foot>」：这里 N 是家数，foot 是这页的两条硬规矩。
        footerLeft={`共 ${companies.length} 家 · 公司码不可修改（D16）· 公司间数据隔离（D15），写操作必记审计（D51）`}
        beforeCard={notice ? <Alert kind="ok">{notice}</Alert> : undefined}
      />

      {creating && (
        <FormModal
          viewportModal
          title="新建子公司"
          subtitle="公司码（4 位）由服务端按 D16 自动发放，页面不提供填写入口。"
          fields={[
            {
              key: 'name',
              label: '公司名称',
              required: true,
              control: 'input',
              input: {
                name: 'company-name',
                value: newName,
                placeholder: '1-64 字',
                onChange: (value) => {
                  setNewName(value);
                  setCreateError(null);
                },
              },
              error: createError ?? undefined,
            },
          ]}
          submitLabel={createMutation.isPending ? '创建中…' : '创建'}
          submitting={createMutation.isPending}
          submitDisabled={newName.trim().length === 0}
          onSubmit={() => createMutation.mutate()}
          onCancel={() => {
            setCreating(false);
            setNewName('');
            setCreateError(null);
          }}
        />
      )}

      {editing && (
        <FormModal
          viewportModal
          title="公司改名"
          subtitle={`公司码 ${editing.draft.code} 不可修改（D16）；改名按版本号强校验（D60）。`}
          fields={[
            {
              key: 'name',
              label: '公司名称',
              required: true,
              control: 'input',
              input: {
                name: 'company-name',
                value: editing.draft.name,
                placeholder: '1-64 字',
                onChange: (value) => {
                  // 只在**同一个会话**里改草稿、清提示：换过公司就不该动新弹窗。
                  setEditing((current) =>
                    current && current.session === editing.session
                      ? { ...current, draft: { ...current.draft, name: value } }
                      : current,
                  );
                  setFormMessage((current) =>
                    current && current.session === editing.session ? null : current,
                  );
                },
              },
              // 版本冲突走下面的琥珀条（带「再想想 / 重试」），普通失败才挂在字段上。
              error: shownMessage?.kind === 'error' ? shownMessage.text : undefined,
            },
          ]}
          extra={
            shownMessage?.kind === 'conflict' ? (
              <Alert kind="warn">
                <div>{shownMessage.text}</div>
                {shownMessage.detail && <div className="muted">{shownMessage.detail}</div>}
                <ModalActs>
                  <Button variant="sm" onClick={() => setFormMessage(null)}>
                    再想想
                  </Button>
                  <Button
                    variant="pri"
                    disabled={updateMutation.isPending}
                    onClick={() => updateMutation.mutate(editing)}
                  >
                    重试
                  </Button>
                </ModalActs>
              </Alert>
            ) : undefined
          }
          submitLabel={updateMutation.isPending ? '保存中…' : '保存'}
          submitting={updateMutation.isPending}
          submitDisabled={editing.draft.name.trim().length === 0}
          onSubmit={() => updateMutation.mutate(editing)}
          onCancel={closeEdit}
        />
      )}
    </>
  );
}
