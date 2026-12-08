import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import type { ScopeMatrix } from '@Qingdan/contracts';
import {
  adminAccountKeys,
  adminAccountsApi,
  type AdminAccount,
  type AdminAccountStatus,
} from '../../api/admin-accounts';
import { fetchMe } from '../../api/platform';
import { ListEmpty, ListError, ListLoading } from '../../components/ListStates';
import {
  canCreateAdminAccount,
  canEnterDeveloperConsole,
  canToggleAdminAccount,
} from '../../lib/developer-access';
import { resolveListState, type ListState } from '../../lib/list-state';
import {
  hasErrors,
  maskPhone,
  normalizeAccountForm,
  validateAccountForm,
  type AccountFormErrors,
} from './account-rules';

/**
 * 开发者控制台 · 管理员账号（docs/design-admin-accounts.md）。
 *
 * ⚠️ 前端先行：后端还没有账号端点，数据来自 `admin-accounts.mock.ts`（内存，刷新即丢）。
 * 权限：`api_integration.read` 看 / `.create` 新建 / `.update` 启停，见 lib/developer-access.ts。
 */

const EMPTY_FORM = { open: false, name: '', phone: '' };

export function DeveloperConsolePage() {
  const queryClient = useQueryClient();
  const meQuery = useQuery({ queryKey: ['me'], queryFn: fetchMe });
  const scope = meQuery.data?.scope as ScopeMatrix | undefined;
  const canRead = canEnterDeveloperConsole(scope);
  const canCreate = canCreateAdminAccount(scope);
  const canToggle = canToggleAdminAccount(scope);

  const listQuery = useQuery({
    queryKey: adminAccountKeys.list,
    queryFn: () => adminAccountsApi.list(),
    enabled: canRead,
  });
  const accounts = listQuery.data?.items ?? [];

  const [form, setForm] = useState(EMPTY_FORM);
  const [formErrors, setFormErrors] = useState<AccountFormErrors>({});
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const invalidate = () => queryClient.invalidateQueries({ queryKey: adminAccountKeys.list });

  const createMutation = useMutation({
    mutationFn: () => adminAccountsApi.create(normalizeAccountForm(form)),
    onSuccess: async (created) => {
      setForm(EMPTY_FORM);
      setError(null);
      setNotice(`已新建账号「${created.name}」`);
      await invalidate();
    },
    onError: (e) => setError(e instanceof Error ? e.message : '新建失败'),
  });

  const toggleMutation = useMutation({
    mutationFn: (input: { account: AdminAccount; status: AdminAccountStatus }) =>
      adminAccountsApi.setStatus(input.account.id, input.status, input.account.version),
    onSuccess: async (updated) => {
      setError(null);
      setNotice(`账号「${updated.name}」已${updated.status === 'active' ? '启用' : '停用'}`);
      await invalidate();
    },
    onError: async (e) => {
      setError(e instanceof Error ? e.message : '操作失败');
      await invalidate();
    },
  });

  const submit = () => {
    const errors = validateAccountForm(form, accounts);
    setFormErrors(errors);
    if (!hasErrors(errors)) createMutation.mutate();
  };

  if (meQuery.data && !canRead) {
    return (
      <section className="mx-auto max-w-6xl space-y-4">
        <h1>开发者控制台</h1>
        <p className="text-sm text-slate-500">进入开发者控制台需要 api_integration.read 权限，请联系有权限设置的人开通。</p>
      </section>
    );
  }

  const listState: ListState = resolveListState({
    isPending: meQuery.isPending || listQuery.isPending,
    hasError: listQuery.isError,
    isEmpty: accounts.length === 0,
  });

  return (
    <section className="mx-auto max-w-6xl space-y-4">
      <div className="p-head">
        <div>
          <div className="eyebrow">系统 · 开发者控制台</div>
          <h1>管理员账号</h1>
          <p className="sub">新建、启用、停用管理员账号。</p>
        </div>
        <div className="actions">
          <button
            type="button"
            disabled={!canCreate}
            onClick={() => {
              setForm({ ...EMPTY_FORM, open: true });
              setFormErrors({});
            }}
            className="btn btn-p"
            title={!canCreate ? '当前身份没有 api_integration.create 权限' : undefined}
          >
            + 新建账号
          </button>
        </div>
      </div>

      <p role="note" className="rounded bg-amber-50 px-3 py-2 text-sm text-amber-800">
        原型：后端还没有账号接口，本页数据只存在浏览器内存里，刷新即丢失。
      </p>

      {notice && <p className="rounded bg-emerald-50 px-3 py-2 text-sm text-emerald-700">{notice}</p>}
      {error && <p className="rounded bg-rose-50 px-3 py-2 text-sm text-rose-700">{error}</p>}

      <div className="card" data-state={listState}>
        <div className="overflow-x-auto">
          <table className="w-full min-w-[640px] text-left">
            <thead>
              <tr>
                <th>姓名</th>
                <th>手机号</th>
                <th>状态</th>
                <th>创建时间</th>
                <th className="text-right">操作</th>
              </tr>
            </thead>
            <tbody data-state={listState}>
              <tr className="st-tr st-loading">
                <td colSpan={5}>
                  <ListLoading label="账号列表加载中…" />
                </td>
              </tr>
              <tr className="st-tr st-error">
                <td colSpan={5}>
                  <ListError
                    title="账号列表加载失败"
                    error={listQuery.error ?? null}
                    onRetry={() => void listQuery.refetch()}
                  />
                </td>
              </tr>
              <tr className="st-tr st-empty">
                <td colSpan={5}>
                  <ListEmpty title="还没有管理员账号。" />
                </td>
              </tr>
              {accounts.map((account) => {
                const next: AdminAccountStatus = account.status === 'active' ? 'disabled' : 'active';
                return (
                  <tr key={account.id} className="r-row">
                    <td className="px-4 py-3">{account.name}</td>
                    <td className="px-4 py-3 font-mono text-xs text-slate-600">{maskPhone(account.phone)}</td>
                    <td className="px-4 py-3">
                      <span className={account.status === 'active' ? 'text-emerald-600' : 'text-slate-400'}>
                        {account.status === 'active' ? '启用中' : '已停用'}
                      </span>
                    </td>
                    <td className="px-4 py-3 font-mono text-xs text-slate-500">
                      {account.createdAt.slice(0, 19).replace('T', ' ')}
                    </td>
                    <td className="px-4 py-3 text-right">
                      <button
                        type="button"
                        disabled={!canToggle || toggleMutation.isPending}
                        onClick={() => toggleMutation.mutate({ account, status: next })}
                        className="btn btn-s"
                        title={!canToggle ? '当前身份没有 api_integration.update 权限' : undefined}
                      >
                        {next === 'active' ? '启用' : '停用'}
                      </button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </div>

      {form.open && (
        <div role="dialog" aria-label="新建账号" className="card space-y-3 p-4">
          <h2 className="text-base font-medium">新建账号</h2>
          <label className="block text-sm">
            姓名
            <input
              className="mt-1 block w-full rounded border border-slate-300 px-2 py-1.5"
              value={form.name}
              onChange={(e) => setForm({ ...form, name: e.target.value })}
            />
            {formErrors.name && <span className="text-xs text-rose-600">{formErrors.name}</span>}
          </label>
          <label className="block text-sm">
            手机号
            <input
              className="mt-1 block w-full rounded border border-slate-300 px-2 py-1.5"
              inputMode="numeric"
              value={form.phone}
              onChange={(e) => setForm({ ...form, phone: e.target.value })}
            />
            {formErrors.phone && <span className="text-xs text-rose-600">{formErrors.phone}</span>}
          </label>
          <div className="flex justify-end gap-2">
            <button
              type="button"
              onClick={() => setForm(EMPTY_FORM)}
              className="rounded border border-slate-300 px-3 py-1.5 text-sm hover:bg-slate-50"
            >
              取消
            </button>
            <button type="button" disabled={createMutation.isPending} onClick={submit} className="btn btn-p">
              保存
            </button>
          </div>
        </div>
      )}
    </section>
  );
}
