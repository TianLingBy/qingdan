import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { authKeys } from '../auth/auth-api';
import { useState } from 'react';
import type { ScopeMatrix } from '@qingdan/contracts';
import {
  adminAccountKeys,
  adminAccountsApi,
  type AdminAccount,
  type AdminAccountStatus,
} from '../../api/admin-accounts';
import { fetchMe } from '../../api/platform';
import { describeListError } from '../../components/ListStates';
import { allows, type ScopeAction } from '../../lib/access';
import { formatShanghaiDateTime } from '../../lib/date';
import {
  canCreateAdminAccount,
  canEnterDeveloperConsole,
  canToggleAdminAccount,
} from '../../lib/developer-access';
import { resolveListState } from '../../lib/list-state';
import { Alert, Button, EmptyState, ErrorState, FormModal, ListPage, Status, type Column } from '../../ui';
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
 * 页面只用 `ui/` 组件（ui-parity component-only 关），不手写设计稿零件类名与颜色。
 */

const EMPTY_FORM = { open: false, name: '', phone: '' };

export function DeveloperConsolePage() {
  const queryClient = useQueryClient();
  const meQuery = useQuery({ queryKey: authKeys.me, queryFn: fetchMe });
  const scope = meQuery.data?.scope as ScopeMatrix | undefined;
  // `/auth/me` 还没回来时先不判无权，免得首屏闪一下「没有权限」。
  const canRead = meQuery.data === undefined || canEnterDeveloperConsole(scope);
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

  const state = canRead
    ? resolveListState({
        isPending: meQuery.isPending || listQuery.isPending,
        hasError: listQuery.isError,
        isEmpty: accounts.length === 0,
      })
    : 'empty';

  const columns: readonly Column<AdminAccount>[] = [
    { key: 'name', title: '姓名', render: (account) => <b>{account.name}</b> },
    { key: 'phone', title: '手机号', mono: true, render: (account) => maskPhone(account.phone) },
    {
      key: 'status',
      title: '状态',
      render: (account) => (
        <Status kind={account.status === 'active' ? 'ok' : 'cancel'}>
          {account.status === 'active' ? '启用中' : '已停用'}
        </Status>
      ),
    },
    {
      key: 'createdAt',
      title: '创建时间',
      mono: true,
      render: (account) => formatShanghaiDateTime(account.createdAt),
    },
    {
      key: 'acts',
      title: '操作',
      align: 'right',
      render: (account) => {
        const next: AdminAccountStatus = account.status === 'active' ? 'disabled' : 'active';
        return (
          <Button
            variant="sm"
            disabled={!canToggle || toggleMutation.isPending}
            title={canToggle ? undefined : '当前身份没有 api_integration.update 权限'}
            onClick={() => toggleMutation.mutate({ account, status: next })}
          >
            {next === 'active' ? '启用' : '停用'}
          </Button>
        );
      },
    },
  ];

  return (
    <>
      <Alert kind="warn">原型：后端还没有账号接口，本页数据只存在浏览器内存里，刷新即丢失。</Alert>
      {notice && <Alert kind="ok">{notice}</Alert>}
      {error && <Alert kind="bad">{error}</Alert>}

      <p>
        <Button
          variant="pri"
          onClick={() => {
            if (typeof window !== 'undefined') window.location.assign('/developer/customers');
          }}
        >
          进入真实客户目录
        </Button>{' '}
        <Button
          variant="pri"
          onClick={() => {
            if (typeof window !== 'undefined') window.location.assign('/developer/business');
          }}
        >
          进入业务只读
        </Button>{' '}
        <Button
          variant="sm"
          onClick={() => {
            if (typeof window !== 'undefined') window.location.assign('/developer/login');
          }}
        >
          开发者登录
        </Button>
      </p>

      <ListPage<AdminAccount>
        title="管理员账号"
        subtitle="开发者控制台：新建、启用、停用管理员账号。"
        actions={
          canRead
            ? [
                {
                  label: '新建账号',
                  variant: 'pri',
                  icon: 'plus',
                  need: 'api_integration.create',
                  title: canCreate ? '新建账号' : '需要 api_integration.create 权限',
                  onClick: () => {
                    setForm({ ...EMPTY_FORM, open: true });
                    setFormErrors({});
                  },
                },
              ]
            : []
        }
        allows={(need) => allows(scope, 'api_integration', need.split('.').pop() as ScopeAction)}
        columns={columns}
        rows={accounts}
        rowKey={(account) => account.id}
        state={state}
        empty={
          canRead ? (
            <EmptyState icon="employees" title="还没有管理员账号" desc="点右上角「新建账号」添加。" />
          ) : (
            <EmptyState
              icon="shield"
              title="没有开发者控制台权限"
              desc="缺 api_integration.read 权限点；请联系有权限设置的人开通。"
            />
          )
        }
        error={
          <ErrorState
            title="账号列表加载失败"
            desc={describeListError('账号列表加载失败', listQuery.error)}
            onRetry={() => void listQuery.refetch()}
          />
        }
        onRetry={() => void listQuery.refetch()}
        footerLeft={canRead ? `共 ${accounts.length} 个账号` : undefined}
      />

      {form.open && (
        <FormModal
          viewportModal
          title="新建账号"
          subtitle="姓名 + 11 位手机号；手机号不能与已有账号重复。"
          fields={[
            {
              key: 'name',
              label: '姓名',
              required: true,
              control: 'input',
              input: {
                name: 'account-name',
                value: form.name,
                placeholder: '最多 20 字',
                onChange: (value) => setForm({ ...form, name: value }),
              },
              error: formErrors.name,
            },
            {
              key: 'phone',
              label: '手机号',
              required: true,
              control: 'input',
              input: {
                name: 'account-phone',
                value: form.phone,
                placeholder: '11 位数字',
                onChange: (value) => setForm({ ...form, phone: value }),
              },
              error: formErrors.phone,
            },
          ]}
          submitLabel={createMutation.isPending ? '保存中…' : '保存'}
          submitting={createMutation.isPending}
          onSubmit={submit}
          onCancel={() => setForm(EMPTY_FORM)}
        />
      )}
    </>
  );
}
