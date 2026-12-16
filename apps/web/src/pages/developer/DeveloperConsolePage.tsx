import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import {
  adminAccountKeys,
  adminAccountsApi,
  type AdminAccount,
  type AdminAccountStatus,
} from '../../api/admin-accounts';
import { ApiError } from '../../api/client';
import { createDeveloperAuthApi } from '../../api/developer-auth';
import { describeListError, ListEmpty, ListError } from '../../components/ListStates';
import { formatShanghaiDateTime } from '../../lib/date';
import {
  canCreateAdminAccount,
  canEnterDeveloperConsole,
  canToggleAdminAccount,
} from '../../lib/developer-access';
import { Alert, Button, FormModal, ListPage, Status, type Column } from '../../ui';
import {
  hasErrors,
  maskPhone,
  normalizeAccountForm,
  validateAccountForm,
  type AccountFormErrors,
} from './account-rules';
import './CustomerDirectoryPage.css';

/**
 * 开发者控制台 · 管理员账号。
 *
 * 身份与鉴权口径：
 * - 使用**独立开发者会话**（`GET /developer/auth/me` 返回 `{ id, name, scopes }`），
 *   不读员工 `/auth/me`，也不要求员工登录；
 * - `api_integration.read` 看列表 / `.create` 新建 / `.update` 启停；
 * - 三条账号端点已由后端实现（`packages/contracts/src/admin-accounts.ts`），
 *   手机号由服务端脱敏返回，启停带强 ETag（`If-Match: "<version>"`）。
 */

const EMPTY_FORM = { open: false, name: '', phone: '' };
const developerAuthApi = createDeveloperAuthApi();

function isUnauthorized(error: unknown): boolean {
  return error instanceof ApiError && error.status === 401;
}

export function DeveloperConsolePage() {
  const queryClient = useQueryClient();
  const meQuery = useQuery({
    queryKey: adminAccountKeys.me,
    queryFn: () => developerAuthApi.me(),
    retry: false,
  });
  const scopes = meQuery.data?.scopes;
  const canRead = meQuery.data !== undefined && canEnterDeveloperConsole(scopes);
  const canCreate = canCreateAdminAccount(scopes);
  const canToggle = canToggleAdminAccount(scopes);

  const listQuery = useQuery({
    queryKey: adminAccountKeys.list,
    queryFn: () => adminAccountsApi.list({ limit: 100 }),
    enabled: canRead,
  });
  const accounts = listQuery.data?.items ?? [];
  const hasMore = (listQuery.data?.nextCursor ?? null) !== null;

  const [form, setForm] = useState(EMPTY_FORM);
  const [formErrors, setFormErrors] = useState<AccountFormErrors>({});
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (isUnauthorized(meQuery.error) || isUnauthorized(listQuery.error)) {
      if (typeof window !== 'undefined') window.location.assign('/developer/login');
    }
  }, [meQuery.error, listQuery.error]);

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
      // 409 多半是版本过期：刷新列表拿到最新 version，用户再决定是否重试。
      await invalidate();
    },
  });

  const submit = () => {
    const errors = validateAccountForm(form, accounts);
    setFormErrors(errors);
    if (!hasErrors(errors)) createMutation.mutate();
  };

  const state = meQuery.isPending || (canRead && listQuery.isPending)
    ? 'loading'
    : meQuery.isError || (canRead && listQuery.isError)
      ? 'error'
      : !canRead || accounts.length === 0
        ? 'empty'
        : 'filled';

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
            title={canToggle ? undefined : '当前开发者会话没有 api_integration.update 权限'}
            onClick={() => toggleMutation.mutate({ account, status: next })}
          >
            {next === 'active' ? '启用' : '停用'}
          </Button>
        );
      },
    },
  ];

  return (
    <div className="main">
      <div className="scroll">
        <main className="page">
          {notice && <Alert kind="ok">{notice}</Alert>}
          {error && <Alert kind="bad">{error}</Alert>}

          <ListPage<AdminAccount>
            title="管理员账号"
            subtitle="开发者控制台：查看、新建、启用或停用平台开发者管理员账号。"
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
            allows={(need) => scopes?.includes(need) ?? false}
            columns={columns}
            rows={accounts}
            rowKey={(account) => account.id}
            state={state}
            empty={
              canRead ? (
                <ListEmpty icon="employees" title="还没有管理员账号" hint="点右上角「新建账号」添加。" />
              ) : (
                <ListEmpty
                  icon="shield"
                  title="没有开发者控制台权限"
                  hint="请先在 /developer/login 用开发者手机号登录，并确认该账号被授予 api_integration.read。"
                />
              )
            }
            error={
              meQuery.isError ? (
                <ListError
                  title="开发者身份读取失败"
                  message={describeListError('开发者身份读取失败', meQuery.error)}
                  onRetry={() => void meQuery.refetch()}
                />
              ) : (
                <ListError
                  title="账号列表加载失败"
                  message={describeListError('账号列表加载失败', listQuery.error)}
                  onRetry={() => void listQuery.refetch()}
                />
              )
            }
            onRetry={() => {
              if (meQuery.isError || !canRead) void meQuery.refetch();
              else void listQuery.refetch();
            }}
            footerLeft={
              canRead
                ? hasMore
                  ? `已加载 ${accounts.length} 个账号（还有更多）`
                  : `共 ${accounts.length} 个账号`
                : undefined
            }
          />

          {form.open && (
            <FormModal
              viewportModal
              title="新建账号"
              subtitle="姓名 + 11 位手机号；新账号默认只读，后续由其他维护者按需授权。"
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
        </main>
      </div>
    </div>
  );
}

/** 路由入口：独立开发者会话页面，不套员工 AppLayout。 */
export function DeveloperConsoleStandalonePage() {
  return <DeveloperConsolePage />;
}