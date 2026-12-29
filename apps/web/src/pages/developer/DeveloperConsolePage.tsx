import {
  DELEGATABLE_DEVELOPER_PERMISSIONS,
  type DelegatableDeveloperPermission,
  type DeveloperAccountPermissions,
} from '@qingdan/contracts';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import {
  adminAccountKeys,
  adminAccountsApi,
  type AdminAccount,
  type AdminAccountStatus,
} from '../../api/admin-accounts';
import { ApiError } from '../../api/client';
import { createDeveloperAuthApi } from '../../api/developer-auth';
import { developerOpsApi } from '../../api/developer-ops';
import { ListEmpty } from '../../components/ListStates';
import { formatShanghaiDateTime } from '../../lib/date';
import {
  canCreateAdminAccount,
  canEnterDeveloperConsole,
  canReadAccountPermissions,
  canViewAccountPermissions,
} from '../../lib/developer-access';
import {
  Alert,
  Button,
  Card,
  ErrorState,
  FormModal,
  ListPage,
  LoadingState,
  Modal,
  Status,
  type Column,
} from '../../ui';
import {
  hasErrors,
  maskPhone,
  normalizeAccountForm,
  validateAccountForm,
  type AccountFormErrors,
} from './account-rules';
import { DeveloperLogoutScreen, DeveloperNav } from './DeveloperNav';
import { useDeveloperLogout } from './developer-session';
import {
  accountRowChanged,
  canConfigureEmployeePasswordGrantRow,
  canEditAccountPermissionsRow,
  canToggleAdminAccountRow,
  canViewAccountPermissionsRow,
  isAccountSnapshotConsistent,
  isVersionConflictError,
  orderedPermissions,
  permissionLabel,
} from './developer-ops-rules';

/**
 * 开发者控制台 · 管理员账号（/developer）。
 *
 * 身份与鉴权口径：
 * - 使用**独立开发者会话**（`GET /developer/auth/me` 返回 `{ id, name, scopes }`），
 *   不读员工 `/auth/me`，也不要求员工登录；
 * - 管理员名册 read / create / update 沿用 api_integration 动作；
 * - 权限快照/修改、独立签发权开关、账号启停逐行按「真实 scope + 后端 capabilities」
 *   双门禁，缺失一律禁用；启用态只能看权限快照，停用态才可编辑；空集允许撤权但不能启用；
 * - 授权、签发权开关、启停各自独立确认、互不隐式联动；写操作强 If-Match，409/428 重新加载
 *   最新数据并提示核对，不自动重送；注销/401/403/切身份清空开发者敏感缓存，不动员工会话。
 */

const EMPTY_FORM = { open: false, name: '', phone: '' };
const developerAuthApi = createDeveloperAuthApi();

type PermissionModalKind = 'view' | 'edit' | 'grant';

interface PermissionModalState {
  readonly kind: PermissionModalKind;
  readonly account: AdminAccount;
  readonly operatorId: string;
  readonly loading: boolean;
  readonly error: string | null;
  readonly snapshot: DeveloperAccountPermissions | null;
  readonly selected: readonly DelegatableDeveloperPermission[];
}

interface ConfirmStatusState {
  readonly account: AdminAccount;
  readonly next: AdminAccountStatus;
  readonly version: number;
  readonly operatorId: string;
}

interface PermissionsMutationVars {
  readonly account: AdminAccount;
  readonly version: number;
  readonly permissions: DelegatableDeveloperPermission[];
  readonly operatorId: string;
}

interface GrantMutationVars {
  readonly account: AdminAccount;
  readonly version: number;
  readonly granted: boolean;
  readonly operatorId: string;
}

interface StatusMutationVars {
  readonly account: AdminAccount;
  readonly next: AdminAccountStatus;
  readonly version: number;
  readonly operatorId: string;
}

const STALE_ACCOUNT_MESSAGE =
  '账号状态、版本或权限能力已变化，已重新加载最新名册，请重新核对后再操作。';

class StaleAccountSnapshotError extends Error {
  constructor() {
    super('账号权限快照已过时');
    this.name = 'StaleAccountSnapshotError';
  }
}

function isUnauthorized(error: unknown): boolean {
  return error instanceof ApiError && error.status === 401;
}

function permissionsCacheKey(identityId: string, accountId: string, version: number): string {
  return `${identityId}|${accountId}|${version}`;
}

export function DeveloperConsolePage() {
  const queryClient = useQueryClient();
  const {
    status: logoutStatus,
    errorMessage: logoutError,
    logout,
    retryLogout,
  } = useDeveloperLogout();

  const meQuery = useQuery({
    queryKey: adminAccountKeys.me,
    queryFn: () => developerAuthApi.me(),
    enabled: logoutStatus === 'idle',
    retry: false,
    staleTime: 0,
    gcTime: 0,
  });
  const identity = meQuery.isSuccess ? meQuery.data : null;
  const identityId = identity?.id ?? 'none';
  const scopes = identity?.scopes;
  const canRead = identity !== null && canEnterDeveloperConsole(scopes);
  const canCreate = canCreateAdminAccount(scopes);

  const [form, setForm] = useState(EMPTY_FORM);
  const [formErrors, setFormErrors] = useState<AccountFormErrors>({});
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [accessDenied, setAccessDenied] = useState<{ title: string; desc: string } | null>(null);
  const [modal, setModal] = useState<PermissionModalState | null>(null);
  const [confirmStatus, setConfirmStatus] = useState<ConfirmStatusState | null>(null);
  const [confirmError, setConfirmError] = useState<string | null>(null);
  const [precheckAccountId, setPrecheckAccountId] = useState<string | null>(null);

  const permissionsCacheRef = useRef(new Map<string, DeveloperAccountPermissions>());
  const identityIdRef = useRef(identityId);
  identityIdRef.current = identityId;
  const accountsRef = useRef<readonly AdminAccount[]>([]);
  const modalTokenRef = useRef(0);
  const statusTokenRef = useRef(0);

  useEffect(() => {
    permissionsCacheRef.current.clear();
    modalTokenRef.current += 1;
    statusTokenRef.current += 1;
    setModal(null);
    setConfirmStatus(null);
    setConfirmError(null);
    setPrecheckAccountId(null);
    setAccessDenied(null);
    setForm(EMPTY_FORM);
    setFormErrors({});
    setError(null);
    setNotice(null);
  }, [identityId]);

  const listKey = ['developer', 'admin-accounts', identityId, 'list'] as const;
  const listQuery = useQuery({
    queryKey: listKey,
    queryFn: () => adminAccountsApi.list({ limit: 100 }),
    enabled: canRead && accessDenied === null && logoutStatus === 'idle',
    retry: false,
    staleTime: 0,
    gcTime: 0,
  });
  const accounts =
    canRead && accessDenied === null && listQuery.isSuccess && !listQuery.isError
      ? listQuery.data.items
      : [];
  const hasMore = listQuery.isSuccess && !listQuery.isError ? (listQuery.data.nextCursor ?? null) !== null : false;
  accountsRef.current = accounts;

  useEffect(() => {
    if (accessDenied === null) return;
    const currentKey = ['developer', 'admin-accounts', identityIdRef.current, 'list'] as const;
    void queryClient.cancelQueries({ queryKey: currentKey });
    queryClient.removeQueries({ queryKey: currentKey });
  }, [accessDenied, queryClient]);

  useEffect(() => {
    if (!listQuery.isError) return;
    modalTokenRef.current += 1;
    statusTokenRef.current += 1;
    setModal(null);
    setConfirmStatus(null);
    setConfirmError(null);
    setPrecheckAccountId(null);
    setForm(EMPTY_FORM);
    setFormErrors({});
    setNotice(null);
    setError(null);
    permissionsCacheRef.current.clear();
  }, [listQuery.isError, listQuery.error]);

  useEffect(() => {
    if (isUnauthorized(meQuery.error) || isUnauthorized(listQuery.error)) {
      if (typeof window !== 'undefined') window.location.assign('/developer/login');
    }
  }, [meQuery.error, listQuery.error]);

  const refreshAccounts = () =>
    queryClient.invalidateQueries({ queryKey: ['developer', 'admin-accounts', identityIdRef.current, 'list'] });

  const abandonStaleAccount = async (options: { readonly reload?: boolean } = {}) => {
    modalTokenRef.current += 1;
    statusTokenRef.current += 1;
    setModal(null);
    setConfirmStatus(null);
    setConfirmError(null);
    setPrecheckAccountId(null);
    setForm(EMPTY_FORM);
    setFormErrors({});
    setNotice(null);
    setError(STALE_ACCOUNT_MESSAGE);
    permissionsCacheRef.current.clear();
    if (options.reload !== false) {
      await refreshAccounts();
    }
  };

  const rememberPermissions = (snapshot: DeveloperAccountPermissions) => {
    permissionsCacheRef.current.set(
      permissionsCacheKey(identityIdRef.current, snapshot.accountId, snapshot.version),
      snapshot,
    );
  };

  const snapshotConsistentWithLatestRow = (
    snapshot: DeveloperAccountPermissions,
    account: AdminAccount,
    operatorId: string,
  ): boolean => {
    if (identityIdRef.current !== operatorId) return false;
    const row = accountsRef.current.find((item) => item.id === account.id);
    if (!row || accountRowChanged(account, row)) return false;
    return (
      isAccountSnapshotConsistent(snapshot, row, operatorId, identityIdRef.current) &&
      isAccountSnapshotConsistent(snapshot, account, operatorId, identityIdRef.current)
    );
  };

  const loadPermissions = async (
    account: AdminAccount,
    options: { readonly force?: boolean } = {},
  ): Promise<DeveloperAccountPermissions> => {
    const currentIdentityId = identityIdRef.current;
    const key = permissionsCacheKey(currentIdentityId, account.id, account.version);
    if (!options.force) {
      const cached = permissionsCacheRef.current.get(key);
      if (cached) {
        if (snapshotConsistentWithLatestRow(cached, account, currentIdentityId)) return cached;
        permissionsCacheRef.current.delete(key);
        throw new StaleAccountSnapshotError();
      }
    }
    const snapshot = await developerOpsApi.getAccountPermissions(account.id);
    if (identityIdRef.current !== currentIdentityId) {
      throw new StaleAccountSnapshotError();
    }
    if (!snapshotConsistentWithLatestRow(snapshot, account, currentIdentityId)) {
      permissionsCacheRef.current.clear();
      throw new StaleAccountSnapshotError();
    }
    permissionsCacheRef.current.set(key, snapshot);
    return snapshot;
  };

  // 列表刷新交付新名册（版本/状态/能力位变化）或身份变化时，已打开弹窗/确认一律关停；
  // 清空旧权限缓存、创建表单与提示，并提示重新核对，禁止把旧意图套到新版本上。
  useEffect(() => {
    if (!listQuery.isSuccess || listQuery.isError) return;
    const latest = listQuery.data.items;
    const operatorId = identity?.id;
    let stale = false;
    if (modal !== null) {
      const row = latest.find((item) => item.id === modal.account.id);
      if (
        !row ||
        accountRowChanged(modal.account, row) ||
        modal.operatorId !== operatorId ||
        (modal.snapshot !== null &&
          !isAccountSnapshotConsistent(modal.snapshot, row, modal.operatorId, operatorId))
      ) {
        stale = true;
      }
    }
    if (confirmStatus !== null) {
      const row = latest.find((item) => item.id === confirmStatus.account.id);
      if (
        !row ||
        accountRowChanged(confirmStatus.account, row) ||
        confirmStatus.operatorId !== operatorId ||
        row.version !== confirmStatus.version ||
        row.status !== confirmStatus.account.status
      ) {
        stale = true;
      }
    }
    if (!stale) return;
    void abandonStaleAccount({ reload: false });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [listQuery.data, listQuery.isSuccess, listQuery.isError, modal, confirmStatus, identity?.id]);

  const handleAuthFailure = (e: unknown): boolean => {
    if (e instanceof ApiError && e.status === 401) {
      if (typeof window !== 'undefined') window.location.assign('/developer/login');
      return true;
    }
    if (e instanceof ApiError && e.status === 403) {
      modalTokenRef.current += 1;
      statusTokenRef.current += 1;
      setModal(null);
      setConfirmStatus(null);
      setConfirmError(null);
      setPrecheckAccountId(null);
      setForm(EMPTY_FORM);
      setFormErrors({});
      permissionsCacheRef.current.clear();
      setAccessDenied({
        title: '未获操作权限',
        desc: e.message.length > 0 ? e.message : '当前开发者账号没有执行该操作的权限。',
      });
      setNotice(null);
      setError(null);
      return true;
    }
    return false;
  };

  const handleWriteFailure = async (
    e: unknown,
    onModalError?: (message: string) => void,
  ): Promise<void> => {
    if (handleAuthFailure(e)) return;
    const message = e instanceof Error && e.message.length > 0 ? e.message : '操作失败';
    if (isVersionConflictError(e)) {
      modalTokenRef.current += 1;
      statusTokenRef.current += 1;
      setModal(null);
      setConfirmStatus(null);
      setConfirmError(null);
      permissionsCacheRef.current.clear();
      setNotice(null);
      setError('账号版本已变化，已重新加载最新账号状态，请核对后再操作（不会自动重送）。');
      await refreshAccounts();
      return;
    }
    setNotice(null);
    if (onModalError) onModalError(message);
    else setError(message);
  };

  const createMutation = useMutation({
    mutationFn: () => adminAccountsApi.create(normalizeAccountForm(form)),
    retry: false,
    onSuccess: async (created) => {
      setForm(EMPTY_FORM);
      setError(null);
      setNotice(`已新建账号「${created.name}」`);
      await refreshAccounts();
    },
    onError: (e) => {
      if (handleAuthFailure(e)) return;
      setError(e instanceof Error ? e.message : '新建失败');
    },
  });

  const statusMutation = useMutation({
    mutationFn: (vars: StatusMutationVars) =>
      adminAccountsApi.setStatus(vars.account.id, vars.next, vars.version),
    retry: false,
    onSuccess: async (updated, vars) => {
      if (identityIdRef.current !== vars.operatorId) return;
      setConfirmStatus(null);
      setConfirmError(null);
      setError(null);
      setNotice(`账号「${vars.account.name}」已${updated.status === 'active' ? '启用' : '停用'}，版本与能力已刷新。`);
      await refreshAccounts();
    },
    onError: async (e, vars) => {
      if (identityIdRef.current !== vars.operatorId) return;
      if (handleAuthFailure(e)) return;
      if (isVersionConflictError(e)) {
        await handleWriteFailure(e);
        return;
      }
      setConfirmError(e instanceof Error && e.message.length > 0 ? e.message : '状态更新失败');
    },
  });

  const permissionsMutation = useMutation({
    mutationFn: (vars: PermissionsMutationVars) =>
      developerOpsApi.updateAccountPermissions(
        vars.account.id,
        { permissions: vars.permissions },
        vars.version,
      ),
    retry: false,
    onSuccess: async (updated, vars) => {
      if (identityIdRef.current !== vars.operatorId) return;
      modalTokenRef.current += 1;
      setModal(null);
      setError(null);
      setNotice(`已保存账号「${vars.account.name}」的七项权限，版本与能力已刷新。`);
      rememberPermissions(updated);
      await refreshAccounts();
    },
    onError: async (e, vars) => {
      if (identityIdRef.current !== vars.operatorId) return;
      await handleWriteFailure(e, (message) => {
        setModal((current) =>
          current && (current.kind === 'edit' || current.kind === 'grant')
            ? { ...current, error: message }
            : current,
        );
      });
    },
  });

  const grantMutation = useMutation({
    mutationFn: (vars: GrantMutationVars) =>
      developerOpsApi.setEmployeePasswordGrant(
        vars.account.id,
        { granted: vars.granted },
        vars.version,
      ),
    retry: false,
    onSuccess: async (updated, vars) => {
      if (identityIdRef.current !== vars.operatorId) return;
      modalTokenRef.current += 1;
      setModal(null);
      setError(null);
      setNotice(
        `已${updated.canIssueEmployeePassword ? '开启' : '关闭'}账号「${vars.account.name}」的员工临时密码签发权，版本与能力已刷新。`,
      );
      rememberPermissions(updated);
      await refreshAccounts();
    },
    onError: async (e, vars) => {
      if (identityIdRef.current !== vars.operatorId) return;
      await handleWriteFailure(e, (message) => {
        setModal((current) =>
          current && current.kind === 'grant' ? { ...current, error: message } : current,
        );
      });
    },
  });

  const writeBusy =
    createMutation.isPending ||
    statusMutation.isPending ||
    permissionsMutation.isPending ||
    grantMutation.isPending ||
    precheckAccountId !== null;
  const modalSaving = permissionsMutation.isPending || grantMutation.isPending;
  const rowActionsLocked = writeBusy || modal !== null || confirmStatus !== null;

  const closeModal = () => {
    if (modalSaving) return;
    modalTokenRef.current += 1;
    setModal(null);
  };

  const openPermissionsModal = async (
    account: AdminAccount,
    kind: PermissionModalKind,
    options: { readonly retry?: boolean } = {},
  ) => {
    if (!identity || writeBusy) return;
    if (!options.retry && (modal !== null || confirmStatus !== null)) return;
    const latestRow = accountsRef.current.find((item) => item.id === account.id);
    if (!latestRow || accountRowChanged(account, latestRow)) {
      await abandonStaleAccount();
      return;
    }
    if (kind !== 'view' && latestRow.status !== 'disabled') {
      await abandonStaleAccount();
      return;
    }
    if (kind === 'view' && !canViewAccountPermissionsRow(latestRow, scopes)) return;
    if (kind === 'edit' && !canEditAccountPermissionsRow(latestRow, scopes)) return;
    if (kind === 'grant' && !canConfigureEmployeePasswordGrantRow(latestRow, scopes)) return;

    setError(null);
    setNotice(null);
    const token = ++modalTokenRef.current;
    const operatorId = identity.id;
    setModal({
      kind,
      account: latestRow,
      operatorId,
      loading: true,
      error: null,
      snapshot: null,
      selected: [],
    });
    try {
      const snapshot = await loadPermissions(latestRow, { force: true });
      if (token !== modalTokenRef.current || identityIdRef.current !== operatorId) return;
      const row = accountsRef.current.find((item) => item.id === latestRow.id);
      if (
        !row ||
        accountRowChanged(latestRow, row) ||
        !isAccountSnapshotConsistent(snapshot, row, operatorId, identityIdRef.current) ||
        (kind !== 'view' &&
          (row.status !== 'disabled' ||
            latestRow.status !== 'disabled' ||
            snapshot.status !== 'disabled'))
      ) {
        await abandonStaleAccount();
        return;
      }
      setModal({
        kind,
        account: row,
        operatorId,
        loading: false,
        error: null,
        snapshot,
        selected: snapshot.permissions,
      });
    } catch (e) {
      if (token !== modalTokenRef.current || identityIdRef.current !== operatorId) return;
      if (e instanceof StaleAccountSnapshotError) {
        await abandonStaleAccount();
        return;
      }
      if (handleAuthFailure(e)) return;
      setModal((current) =>
        current
          ? {
              ...current,
              loading: false,
              error: e instanceof Error && e.message.length > 0 ? e.message : '权限快照加载失败',
            }
          : current,
      );
    }
  };

  const togglePermission = (permission: DelegatableDeveloperPermission) => {
    if (modalSaving) return;
    setModal((current) => {
      if (!current || current.kind !== 'edit') return current;
      const has = current.selected.includes(permission);
      return {
        ...current,
        selected: has
          ? current.selected.filter((item) => item !== permission)
          : [...current.selected, permission],
      };
    });
  };

  const savePermissions = async () => {
    if (!modal || modal.kind !== 'edit' || !modal.snapshot || writeBusy) return;
    if (!identity || modal.operatorId !== identity.id) {
      await abandonStaleAccount();
      return;
    }
    const row = accountsRef.current.find((item) => item.id === modal.account.id);
    if (
      !row ||
      accountRowChanged(modal.account, row) ||
      row.status !== 'disabled' ||
      modal.account.status !== 'disabled' ||
      modal.snapshot.status !== 'disabled' ||
      !isAccountSnapshotConsistent(modal.snapshot, row, modal.operatorId, identity.id) ||
      !canEditAccountPermissionsRow(row, scopes)
    ) {
      await abandonStaleAccount();
      return;
    }
    permissionsMutation.mutate({
      account: row,
      version: modal.snapshot.version,
      permissions: orderedPermissions(modal.selected),
      operatorId: identity.id,
    });
  };

  const confirmGrant = async () => {
    if (!modal || modal.kind !== 'grant' || !modal.snapshot || writeBusy) return;
    if (!identity || modal.operatorId !== identity.id) {
      await abandonStaleAccount();
      return;
    }
    const row = accountsRef.current.find((item) => item.id === modal.account.id);
    if (
      !row ||
      accountRowChanged(modal.account, row) ||
      row.status !== 'disabled' ||
      modal.account.status !== 'disabled' ||
      modal.snapshot.status !== 'disabled' ||
      !isAccountSnapshotConsistent(modal.snapshot, row, modal.operatorId, identity.id) ||
      !canConfigureEmployeePasswordGrantRow(row, scopes)
    ) {
      await abandonStaleAccount();
      return;
    }
    grantMutation.mutate({
      account: row,
      version: modal.snapshot.version,
      granted: !modal.snapshot.canIssueEmployeePassword,
      operatorId: identity.id,
    });
  };

  const beginStatusChange = async (account: AdminAccount, next: AdminAccountStatus) => {
    if (!identity || rowActionsLocked) return;
    const latestRow = accountsRef.current.find((item) => item.id === account.id);
    if (
      !latestRow ||
      accountRowChanged(account, latestRow) ||
      !canToggleAdminAccountRow(latestRow, scopes)
    ) {
      await abandonStaleAccount();
      return;
    }
    setError(null);
    setNotice(null);

    if (next === 'active' && canViewAccountPermissions(latestRow)) {
      if (!canReadAccountPermissions(scopes)) {
        setError('无法确认该预置子账号的权限集，暂不能启用。');
        return;
      }
      const token = ++statusTokenRef.current;
      const operatorId = identity.id;
      setPrecheckAccountId(latestRow.id);
      try {
        const snapshot = await loadPermissions(latestRow, { force: true });
        if (token !== statusTokenRef.current || identityIdRef.current !== operatorId) return;
        const row = accountsRef.current.find((item) => item.id === latestRow.id);
        if (
          !row ||
          accountRowChanged(latestRow, row) ||
          row.status !== 'disabled' ||
          latestRow.status !== 'disabled' ||
          snapshot.status !== 'disabled' ||
          !isAccountSnapshotConsistent(snapshot, row, operatorId, identityIdRef.current)
        ) {
          await abandonStaleAccount();
          return;
        }
        if (snapshot.permissions.length === 0) {
          setError(`账号「${row.name}」当前权限集为空，允许撤权但不能启用；请先编辑权限并保存非空权限集。`);
          return;
        }
        setConfirmError(null);
        setConfirmStatus({ account: row, next, version: snapshot.version, operatorId });
      } catch (e) {
        if (token !== statusTokenRef.current || identityIdRef.current !== operatorId) return;
        if (e instanceof StaleAccountSnapshotError) {
          await abandonStaleAccount();
          return;
        }
        await handleWriteFailure(e, (message) => setError(message));
      } finally {
        if (token === statusTokenRef.current) setPrecheckAccountId(null);
      }
      return;
    }

    setConfirmError(null);
    setConfirmStatus({
      account: latestRow,
      next,
      version: latestRow.version,
      operatorId: identity.id,
    });
  };

  const submitStatusChange = async () => {
    if (!confirmStatus || writeBusy) return;
    if (!identity || confirmStatus.operatorId !== identity.id) {
      await abandonStaleAccount();
      return;
    }
    const row = accountsRef.current.find((item) => item.id === confirmStatus.account.id);
    if (
      !row ||
      accountRowChanged(confirmStatus.account, row) ||
      row.version !== confirmStatus.version ||
      row.status !== confirmStatus.account.status ||
      !canToggleAdminAccountRow(row, scopes)
    ) {
      await abandonStaleAccount();
      return;
    }
    if (confirmStatus.next === 'active' && canViewAccountPermissions(row)) {
      const snapshot = permissionsCacheRef.current.get(
        permissionsCacheKey(identity.id, row.id, row.version),
      );
      if (
        !snapshot ||
        snapshot.status !== 'disabled' ||
        !isAccountSnapshotConsistent(snapshot, row, confirmStatus.operatorId, identity.id)
      ) {
        await abandonStaleAccount();
        return;
      }
      if (snapshot.permissions.length === 0) {
        setConfirmStatus(null);
        setError(`账号「${row.name}」当前权限集为空，允许撤权但不能启用；请先编辑权限并保存非空权限集。`);
        return;
      }
    }
    statusMutation.mutate({
      account: row,
      next: confirmStatus.next,
      version: confirmStatus.version,
      operatorId: identity.id,
    });
  };

  const submitCreate = () => {
    if (writeBusy) return;
    const errors = validateAccountForm(form, accounts);
    setFormErrors(errors);
    if (!hasErrors(errors)) createMutation.mutate();
  };

  const state =
    meQuery.isPending || (canRead && listQuery.isPending)
      ? 'loading'
      : meQuery.isError || (canRead && listQuery.isError)
        ? 'error'
        : !canRead || accounts.length === 0
          ? 'empty'
          : 'filled';

  const renderRowActions = (account: AdminAccount): ReactNode => {
    if (!identity) return <span className="dev-ops__muted">只读</span>;
    const actions: ReactNode[] = [];
    if (canViewAccountPermissionsRow(account, scopes)) {
      actions.push(
        <Button
          key="view"
          variant="sm"
          disabled={rowActionsLocked}
          onClick={() => void openPermissionsModal(account, 'view')}
        >
          查看权限
        </Button>,
      );
    }
    if (canEditAccountPermissionsRow(account, scopes)) {
      actions.push(
        <Button
          key="edit"
          variant="sm"
          disabled={rowActionsLocked}
          onClick={() => void openPermissionsModal(account, 'edit')}
        >
          编辑权限
        </Button>,
      );
    }
    if (canConfigureEmployeePasswordGrantRow(account, scopes)) {
      actions.push(
        <Button
          key="grant"
          variant="sm"
          disabled={rowActionsLocked}
          onClick={() => void openPermissionsModal(account, 'grant')}
        >
          配置签发权
        </Button>,
      );
    }
    if (canToggleAdminAccountRow(account, scopes)) {
      const next: AdminAccountStatus = account.status === 'active' ? 'disabled' : 'active';
      actions.push(
        <Button
          key="toggle"
          variant="sm"
          disabled={rowActionsLocked}
          onClick={() => void beginStatusChange(account, next)}
        >
          {next === 'active' ? '启用' : '停用'}
        </Button>,
      );
    }
    if (actions.length === 0) return <span className="dev-ops__muted">只读</span>;
    return <div className="dev-ops__actions-cell">{actions}</div>;
  };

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
      render: (account) => renderRowActions(account),
    },
  ];

  const listError = meQuery.isError ? (
    isUnauthorized(meQuery.error) ? (
      <ErrorState title="需要登录开发者后台" desc="当前开发者会话无效或已过期，请重新登录开发者后台。" />
    ) : (
      <ErrorState
        title="开发者身份读取失败"
        desc="请稍后重试，或重新登录开发者后台。"
        onRetry={() => void meQuery.refetch()}
      />
    )
  ) : listQuery.isError ? (
    listQuery.error instanceof ApiError && listQuery.error.status === 403 ? (
      <ErrorState
        title="未获查看权限"
        desc="当前开发者账号没有查看管理员名册的权限（需要 api_integration.read）。"
      />
    ) : (
      <ErrorState
        title="账号列表加载失败"
        desc={listQuery.error instanceof Error ? listQuery.error.message : '请稍后重试。'}
        onRetry={() => void listQuery.refetch()}
      />
    )
  ) : undefined;

  const beginLogout = () => {
    if (logoutStatus === 'pending') return;
    modalTokenRef.current += 1;
    statusTokenRef.current += 1;
    setModal(null);
    setConfirmStatus(null);
    setConfirmError(null);
    setPrecheckAccountId(null);
    setForm(EMPTY_FORM);
    setFormErrors({});
    setNotice(null);
    setError(null);
    permissionsCacheRef.current.clear();
    logout();
  };

  if (logoutStatus !== 'idle') {
    return (
      <DeveloperLogoutScreen
        status={logoutStatus}
        message={logoutError}
        onRetry={retryLogout}
      />
    );
  }

  return (
    <div className="main">
      <div className="scroll">
        <main className="page">
          <DeveloperNav
            identity={identity}
            current="accounts"
            onLogout={beginLogout}
            loggingOut={false}
          />

          {notice && <Alert kind="ok">{notice}</Alert>}
          {error && <Alert kind="bad">{error}</Alert>}

          {accessDenied ? (
            <Card>
              <ErrorState title={accessDenied.title} desc={accessDenied.desc} />
            </Card>
          ) : (
            <ListPage<AdminAccount>
              title="管理员账号"
              subtitle="账号操作按当前会话 scope 与服务端能力位逐行双门禁；启用态仅可查看权限快照，停用态才可编辑。"
              actions={
                canRead && !listQuery.isError && !meQuery.isError
                  ? [
                      {
                        label: '新建账号',
                        variant: 'pri',
                        icon: 'plus',
                        need: 'api_integration.create',
                        title: canCreate ? '新建账号' : '需要 api_integration.create 权限',
                        disabled: writeBusy,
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
                  <ListEmpty icon="employees" title="还没有管理员账号" />
                ) : (
                  <ListEmpty
                    icon="shield"
                    title="没有开发者控制台权限"
                    hint="请先登录开发者后台，并确认具备 api_integration.read 权限。"
                  />
                )
              }
              error={listError}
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
          )}

          {form.open && (
            <FormModal
              viewportModal
              title="新建账号"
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
              onSubmit={submitCreate}
              onCancel={() => setForm(EMPTY_FORM)}
            />
          )}

          {modal && (
            <Modal
              title={
                modal.kind === 'view'
                  ? '权限快照'
                  : modal.kind === 'edit'
                    ? '编辑账号权限'
                    : '配置员工临时密码签发权'
              }
              subtitle={`账号：${modal.account.name}（${maskPhone(modal.account.phone)}）`}
              onViewportCancel={() => {
                if (!modalSaving) closeModal();
              }}
              actions={
                modal.loading ? (
                  <Button onClick={closeModal}>取消</Button>
                ) : modal.error && !modal.snapshot ? (
                  <>
                    <Button onClick={closeModal}>关闭</Button>
                    <Button
                      onClick={() => void openPermissionsModal(modal.account, modal.kind, { retry: true })}
                    >
                      重新读取
                    </Button>
                  </>
                ) : modal.kind === 'view' ? (
                  <Button onClick={closeModal}>关闭</Button>
                ) : modal.kind === 'edit' ? (
                  <>
                    <Button onClick={closeModal} disabled={modalSaving}>取消</Button>
                    {modal.error && (
                      <Button
                        onClick={() => void openPermissionsModal(modal.account, 'edit', { retry: true })}
                        disabled={modalSaving}
                      >
                        重新读取
                      </Button>
                    )}
                    <Button
                      variant="pri"
                      disabled={modalSaving || !modal.snapshot}
                      onClick={() => void savePermissions()}
                    >
                      {permissionsMutation.isPending ? '保存中…' : '确认保存权限'}
                    </Button>
                  </>
                ) : (
                  <>
                    <Button onClick={closeModal} disabled={modalSaving}>取消</Button>
                    {modal.error && (
                      <Button
                        onClick={() => void openPermissionsModal(modal.account, 'grant', { retry: true })}
                        disabled={modalSaving}
                      >
                        重新读取
                      </Button>
                    )}
                    <Button
                      variant="pri"
                      disabled={modalSaving || !modal.snapshot}
                      onClick={() => void confirmGrant()}
                    >
                      {grantMutation.isPending
                        ? '提交中…'
                        : modal.snapshot?.canIssueEmployeePassword
                          ? '确认关闭签发权'
                          : '确认开启签发权'}
                    </Button>
                  </>
                )
              }
            >
              {modal.loading ? (
                <LoadingState rows={4} />
              ) : modal.error && !modal.snapshot ? (
                <Alert kind="bad">{modal.error}</Alert>
              ) : modal.snapshot ? (
                modal.kind === 'grant' ? (
                  <div>
                    <p className="dev-ops__dialog-note">
                      当前签发权：
                      <Status kind={modal.snapshot.canIssueEmployeePassword ? 'ok' : 'idle'}>
                        {modal.snapshot.canIssueEmployeePassword ? '已开启' : '未开启'}
                      </Status>
                    </p>
                    <p className="dev-ops__dialog-note">
                      只修改该已停用预置子账号的独立员工临时密码签发开关；不会改变七项可委派权限，
                      也不会改变账号启停状态。
                    </p>
                    <p className="dev-ops__dialog-note">
                      确认后将{modal.snapshot.canIssueEmployeePassword ? '关闭' : '开启'}签发权
                      （强版本 v{modal.snapshot.version}）。
                    </p>
                    {modal.error && <Alert kind="bad">{modal.error}</Alert>}
                  </div>
                ) : (
                  <>
                    <p className="dev-ops__dialog-note">
                      {modal.kind === 'view'
                        ? '当前为只读快照；启用态只能查看，停用态才可编辑权限。'
                        : '完整选择七项可委派权限；保存不会自动启用账号，也不会改变独立签发权开关。'}
                    </p>
                    <div className="dev-ops__perm-list">
                      {DELEGATABLE_DEVELOPER_PERMISSIONS.map((permission) => {
                        const checked = modal.selected.includes(permission);
                        const readOnly = modal.kind !== 'edit';
                        return (
                          <label
                            key={permission}
                            className={
                              readOnly ? 'dev-ops__perm-item is-readonly' : 'dev-ops__perm-item'
                            }
                          >
                            <input
                              type="checkbox"
                              checked={checked}
                              disabled={readOnly || modalSaving}
                              onChange={() => togglePermission(permission)}
                            />
                            <span>{permissionLabel(permission)}</span>
                            <code className="dev-ops__perm-code">{permission}</code>
                          </label>
                        );
                      })}
                    </div>
                    {modal.kind === 'edit' && modal.selected.length === 0 && (
                      <Alert kind="warn">
                        当前权限集为空：允许保存撤权，但保存后该子账号不能被启用。
                      </Alert>
                    )}
                    <p className="dev-ops__dialog-note">
                      独立签发权：
                      {modal.snapshot.canIssueEmployeePassword ? '已开启' : '未开启'}
                      （不随七项权限保存联动，需单独使用「配置签发权」）。
                    </p>
                    {modal.error && <Alert kind="bad">{modal.error}</Alert>}
                  </>
                )
              ) : (
                <Alert kind="bad">{modal.error ?? '权限快照不可用'}</Alert>
              )}
            </Modal>
          )}

          {confirmStatus && (
            <Modal
              title={confirmStatus.next === 'active' ? '启用账号' : '停用账号'}
              subtitle={`账号：${confirmStatus.account.name}（${maskPhone(confirmStatus.account.phone)}）`}
              onViewportCancel={() => {
                if (!statusMutation.isPending) {
                  setConfirmStatus(null);
                  setConfirmError(null);
                }
              }}
              actions={
                <>
                  <Button
                    onClick={() => {
                      if (statusMutation.isPending) return;
                      setConfirmStatus(null);
                      setConfirmError(null);
                    }}
                    disabled={statusMutation.isPending}
                  >
                    取消
                  </Button>
                  <Button
                    variant="pri"
                    disabled={statusMutation.isPending}
                    onClick={() => void submitStatusChange()}
                  >
                    {statusMutation.isPending
                      ? '提交中…'
                      : confirmStatus.next === 'active'
                        ? '确认启用'
                        : '确认停用'}
                  </Button>
                </>
              }
            >
              <p className="dev-ops__dialog-note">
                {confirmStatus.next === 'active'
                  ? '启用后可重新登录开发者后台；不会自动修改七项权限或签发权开关。'
                  : '停用后该账号已有开发者会话会被撤销；只影响该管理员账号，不影响员工会话。'}
              </p>
              <p className="dev-ops__dialog-note">
                提交版本：v{confirmStatus.version}（强 If-Match）；与其他授权动作互不隐式联动。
              </p>
              {confirmError && <Alert kind="bad">{confirmError}</Alert>}
            </Modal>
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
