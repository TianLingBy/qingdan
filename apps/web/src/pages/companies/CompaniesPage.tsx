import type { Company } from '@qingdan/contracts';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { platformAdminApi } from '../../api/platform-admin';
import { describeListError } from '../../components/ListStates';
import { useActiveCompany } from '../../layouts/company-switcher';
import { allows, type ScopeAction } from '../../lib/access';
import { companyDirectoryQueryKey } from '../../lib/company-directory';
import { formatShanghaiDateTime } from '../../lib/date';
import { resolveListState } from '../../lib/list-state';
import { describeWriteError, isStaleVersionError } from '../../lib/write-error';
import { Alert, Button, EmptyState, ErrorState, FormModal, ListPage, Status, type Column } from '../../ui';
import { authApi, authKeys } from '../auth/auth-api';

/** 改名弹窗里正在编辑的那一行。 */
export type CompanyEdit = { id: string; code: string; name: string; version: number };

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

/** 409 的提示文案：把服务端现名念出来，让用户自己判断要不要覆盖。 */
export function describeRenameConflict(
  submittedName: string,
  latest: Pick<Company, 'name' | 'version'>,
): string {
  return latest.name === submittedName.trim()
    ? `这家公司刚被别人改过，已取回最新版本（v${latest.version}），核对后再点保存。`
    : `这家公司刚被别人改过，服务端现名「${latest.name}」。已取回最新版本（v${latest.version}），你输入的名字保留着，确认后再点保存。`;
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
  const [editing, setEditing] = useState<CompanyEdit | null>(null);
  const [editError, setEditError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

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
    mutationFn: () =>
      platformAdminApi.updateCompany(editing!.id, { name: editing!.name.trim() }, editing!.version),
    onSuccess: (company) => {
      setEditing(null);
      setEditError(null);
      setNotice(`已改名「${company.name}」（公司码 ${company.code} 不变，D16）。`);
      void invalidate();
    },
    onError: async (e) => {
      // 409/428 = 手里这个 version 过期了。关掉重开还是同一个错，所以直接取回最新版本接上，
      // 让人「核对后再点一次保存」就能过（D60 强制 If-Match）；用户已输入的名字保留（#565）。
      const submitted = editing;
      if (isStaleVersionError(e) && submitted) {
        const fresh = await listQuery.refetch();
        const latest = fresh.data?.items.find((item) => item.id === submitted.id);
        if (latest) {
          // 关键：合并到「刷新返回这一刻」的草稿上。用 submitted（请求时的快照）会让
          // 用户在等待期间敲的字被旧文本覆盖（2026-12-04 验收实测）。
          setEditing((current) =>
            current && current.id === latest.id ? mergeConflictIntoDraft(current, latest) : current,
          );
          setEditError(describeRenameConflict(submitted.name, latest));
          return;
        }
      }
      setEditError(describeWriteError(e, '改名失败'));
    },
  });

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
          onClick={() => {
            setEditError(null);
            setEditing({ id: company.id, code: company.code, name: company.name, version: company.version });
          }}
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
        footerLeft={`共 ${companies.length} 家 · 公司间数据隔离（D15），写操作必记审计（D51）`}
        beforeCard={notice ? <Alert kind="ok">{notice}</Alert> : undefined}
      />

      {creating && (
        <FormModal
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
          title="公司改名"
          subtitle={`公司码 ${editing.code} 不可修改（D16）；改名按版本号强校验（D60）。`}
          fields={[
            {
              key: 'name',
              label: '公司名称',
              required: true,
              control: 'input',
              input: {
                name: 'company-name',
                value: editing.name,
                placeholder: '1-64 字',
                onChange: (value) => {
                  setEditing({ ...editing, name: value });
                  setEditError(null);
                },
              },
              error: editError ?? undefined,
            },
          ]}
          submitLabel={updateMutation.isPending ? '保存中…' : '保存'}
          submitting={updateMutation.isPending}
          submitDisabled={editing.name.trim().length === 0}
          onSubmit={() => updateMutation.mutate()}
          onCancel={() => {
            setEditing(null);
            setEditError(null);
          }}
        />
      )}
    </>
  );
}
