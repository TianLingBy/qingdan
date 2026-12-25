import type { ScopeMatrix } from '@qingdan/contracts';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useMemo, useState } from 'react';
import {
  fetchEmployees,
  fetchMe,
  fetchPositions,
  type EmployeeSummary,
  type MeResult,
} from '../../api/platform';
import { describeListError, ListEmpty, ListError } from '../../components/ListStates';
import { authKeys } from '../auth/auth-api';
import { useCompanyDirectory } from '../../layouts/company-switcher';
import { allows } from '../../lib/access';
import { resolveListState } from '../../lib/list-state';
import { Alert, Button, ListPage, Select, Status, Tag, type Column } from '../../ui';
import { employeeCreateSuccessNotice } from './employee-create';
import { EmployeeCreateModal } from './EmployeeCreateModal';
import { PermissionOverridePanel } from './PermissionOverridePanel';

/**
 * 员工页（22 页之第 16 页，#6 / #432 五页重做之一；2026-12-03 改用 `ui/ListPage` 骨架）。
 *
 * 稿子 `PG.employees`（`design/v3.0/index.html` L1772）只有两行：`head()` + `tableCard()` ——
 * 六列（工号 / 姓名 / 手机号 / 公司 · 岗位 / 状态 / 操作），页脚「共 N 条」，
 * **没有 `tools()`**（无搜索框、无状态片）；右上「新增员工」仅在具备 employee.create 时出现。
 *
 * 与稿子的四处差异（逐条登记在 `docs/ui/v3.0-redo/employees.md`）：
 * 1. **保留工具条**：稿子没有 `tools()`，但搜索 / 状态 / 公司 / 岗位是这页既有的真功能
 *    （全部走**服务端筛选**，见下），删掉是功能回退，不是对齐；
 * 2. **操作列是「权限」不是「停用 / 恢复」**：稿子的 `data-act="emp"` 打的是
 *    `DELETE /employees/{id}`，前端 API 层尚未接线（D52.1 / D54⑥，停用要原因 + If-Match），
 *    画成可点就是假按钮；这页只放真入口 —— 个人权限覆盖面板（`PATCH /employees/{id}/permissions`）；
 * 3. **页脚单位是「人」**：`tableCard()` 是通用「共 N 条」，这页数的是人；
 * 4. **姓名列多一枚「老板」标签**：老板档案除本人外不可读（契约 `EmployeeSchema`），
 *    自己那行标出来，免得对着「只有一行」的列表发懵。
 *
 * 四条不能省的口径：
 * - **筛选走服务端**（#574 起）：`fetchEmployees()` 收 keyword / status / companyId / positionId，
 *   不再只过滤已加载的 100 条 —— 否则第 101 个员工永远搜不到。前端只剩两件事：
 *   ① 把控件状态拼进 queryKey（换筛选就换一次请求）；② 契约层可见性守卫（老板档案）。
 * - 手机号是服务端脱敏值（D15），前端不做二次拼装；
 * - 公司筛选项来自 `me.companyIds` + 公司目录（#574），**不随列表结果缩水而卸载** ——
 *   列表空了还得能换公司把数据找回来；
 * - 权限三态：没 `employee.read` 时整页只剩提示（不画空表），没 `permission.update` 时
 *   「权限」按钮置灰并把缺的 scope 写进 `title`，不留假可点按钮。
 */

/** 状态分段（与契约 `EmployeeSummary.status` 取值一致）。 */
const STATUS_TABS = [
  { value: '', label: '全部状态' },
  { value: '在职', label: '在职' },
  { value: '停用', label: '停用' },
] as const;

/**
 * 契约层的可见性守卫（纯函数，单测直接打这里）。
 *
 * 关键词 / 状态 / 公司 / 岗位已由服务端筛完，这里只剩一条**权限**规则：
 * 老板档案除本人外不可读（契约 `EmployeeSchema` 注释 / D15）。
 * `meEmployeeId` 为 `undefined` = `/auth/me` 还没回来 —— 此时**先不过滤**，
 * 否则首屏会把本人的那一行也闪掉。
 */
export function visibleEmployees(
  employees: readonly EmployeeSummary[],
  meEmployeeId?: string,
): EmployeeSummary[] {
  return employees.filter(
    (employee) => !(employee.isOwner && meEmployeeId !== undefined && employee.id !== meEmployeeId),
  );
}

/** 弹窗草稿的身份隔离键：租户或登录员工任一变化，都不沿用旧草稿。 */
export function employeeCreateIdentityKey(
  identity: Pick<MeResult, 'tenantId' | 'employeeId'>,
): string {
  return `${identity.tenantId}:${identity.employeeId}`;
}

export interface EmployeeCreateModalVisibility {
  readonly meReady: boolean;
  readonly canCreate: boolean;
  readonly creating: boolean;
  readonly openedIdentity: string | null;
  readonly currentIdentity: string | null;
}

/** 弹窗必须同时满足：身份就绪、实时 canCreate、用户已打开、且打开后身份未变化。 */
export function shouldShowEmployeeCreateModal(input: EmployeeCreateModalVisibility): boolean {
  return (
    input.meReady &&
    input.canCreate &&
    input.creating &&
    input.openedIdentity !== null &&
    input.currentIdentity !== null &&
    input.openedIdentity === input.currentIdentity
  );
}

/** 员工绑定的「公司 · 岗位」串（多段用、分隔；没绑定就是 —）。 */
function describeBindings(employee: EmployeeSummary): string {
  return (
    employee.companies.map((binding) => `${binding.companyName} · ${binding.positionName}`).join('、') ||
    '—'
  );
}

export function EmployeesPage() {
  const queryClient = useQueryClient();
  const [keyword, setKeyword] = useState('');
  const [statusFilter, setStatusFilter] = useState('');
  const [companyFilter, setCompanyFilter] = useState('');
  const [positionFilter, setPositionFilter] = useState('');
  const [creating, setCreating] = useState(false);
  const [openedCreateIdentity, setOpenedCreateIdentity] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [panel, setPanel] = useState<{ open: boolean; employeeId: string | null }>({
    open: false,
    employeeId: null,
  });

  /**
   * `/auth/me` 的 `scope` 在 `api/platform.ts` 里还是宽类型（`{ domain: string }[]`），
   * 与服务端实际返回的 `ScopeMatrix` 一致，这里窄化一次再交给 `allows()`；
   * 宽类型收敛进契约另开 issue，页面不自己放宽判定。
   */
  const meQuery = useQuery({
    queryKey: authKeys.me,
    queryFn: fetchMe,
  });
  const scope = meQuery.data?.scope as ScopeMatrix | undefined;
  const meReady = meQuery.isSuccess;
  const canRead = meReady && allows(scope, 'employee', 'read');
  const canCreate = meReady && allows(scope, 'employee', 'create');
  const canReadPermission = meReady && allows(scope, 'permission', 'read');
  const canUpdatePermission = meReady && allows(scope, 'permission', 'update');
  const canOpenOverrides = canRead && (canReadPermission || canUpdatePermission);
  const currentIdentity =
    meReady && meQuery.data ? employeeCreateIdentityKey(meQuery.data) : null;
  const showCreateModal = shouldShowEmployeeCreateModal({
    meReady,
    canCreate,
    creating,
    openedIdentity: openedCreateIdentity,
    currentIdentity,
  });

  // 撤权或身份变化：立刻收起弹窗并清空打开状态，下次打开重新挂载新草稿。
  useEffect(() => {
    if (creating && !showCreateModal) {
      setCreating(false);
      setOpenedCreateIdentity(null);
    }
  }, [creating, showCreateModal]);

  /**
   * 筛选参数进 queryKey：换一次筛选就换一次请求。
   * key 的形状与 `EmployeesPage.test.tsx` 一致，别随手改名 —— 单测靠它预置数据。
   * `me` 未就绪 / 失败 / 无 employee.read 时不发员工列表请求，避免把失败当成空列表。
   */
  const employeesQuery = useQuery({
    queryKey: ['employees', { keyword, statusFilter, companyFilter, positionFilter }],
    queryFn: () =>
      fetchEmployees({
        keyword: keyword.trim() || undefined,
        status: statusFilter === '' ? undefined : (statusFilter as '在职' | '停用'),
        companyId: companyFilter || undefined,
        positionId: positionFilter || undefined,
      }),
    enabled: meReady && canRead,
  });
  // 岗位目录（已上线）：既用于覆盖面板的基线列，也用于工具条上的岗位筛选。
  const positionsQuery = useQuery({
    queryKey: ['positions'],
    queryFn: fetchPositions,
    retry: false,
  });

  const employees = employeesQuery.data?.items ?? [];
  /** 游标分页：还有下一批时页脚不能说「共 N 人」（`PageQuerySchema` 没有 total）。 */
  const hasMore = (employeesQuery.data?.nextCursor ?? null) !== null;

  /**
   * 权限入口：查看个人覆盖要 permission.read（GET），修改要 permission.update（PATCH），
   * 两者独立；只读身份可查看不可写，只有 update 的身份保留原写入语义。
   * `me` 未返回/失败不能先放行入口或把页面误报为空。
   */
  const panelTitle = !meReady
    ? meQuery.isError
      ? '身份信息加载失败，无法确认权限'
      : '身份信息加载中'
    : !canRead
      ? '需要 employee.read 才能查看员工'
      : !canReadPermission && !canUpdatePermission
        ? '需要 permission.read 查看或 permission.update 修改个人权限覆盖'
        : !canReadPermission
          ? '缺少 permission.read：无法读取当前覆盖，但仍可凭 permission.update 写入'
          : !canUpdatePermission
            ? '只读查看个人权限覆盖（缺少 permission.update，不能修改）'
            : '个人权限覆盖';

  const filtered = useMemo(
    () => visibleEmployees(employees, meQuery.data?.employeeId),
    [employees, meQuery.data?.employeeId],
  );

  /** 公司筛选项：`me.companyIds` + 公司目录（不随列表结果缩水而卸载）。 */
  const directory = useCompanyDirectory();
  const accessibleCompanyIds = meQuery.data?.companyIds;
  const companyOptions = useMemo(
    () => (accessibleCompanyIds ?? []).map((id) => [id, directory.label(id)] as const),
    [accessibleCompanyIds, directory.label],
  );

  /**
   * 岗位筛选项：来自岗位目录（`GET /positions`）。
   * 选了公司就只列该公司的岗位 —— 岗位是按公司建的（#564）。
   */
  const positionOptions = useMemo(() => {
    const list = positionsQuery.data?.items ?? [];
    return list
      .filter((position) => {
        if (companyFilter === '') return true;
        const owner = (position as { companyId?: string | null }).companyId;
        return owner === undefined || owner === null || owner === companyFilter;
      })
      .map((position) => [position.id, position.name] as const);
  }, [positionsQuery.data?.items, companyFilter]);

  const hasFilter =
    keyword.trim() !== '' || statusFilter !== '' || companyFilter !== '' || positionFilter !== '';

  /** 四态：身份加载中/失败优先于空态；没 employee.read 才给权限提示；空态再分「没数据 / 筛没了」。 */
  const state = meQuery.isPending
    ? 'loading'
    : meQuery.isError
      ? 'error'
      : !canRead
        ? 'empty'
        : resolveListState({
            isPending: employeesQuery.isPending,
            hasError: employeesQuery.isError,
            isEmpty: filtered.length === 0,
          });
  const identityFailed = meQuery.isError;

  const columns: readonly Column<EmployeeSummary>[] = [
    {
      key: 'employeeNo',
      title: '工号',
      mono: true,
      render: (employee) => employee.employeeNo,
    },
    {
      key: 'name',
      title: '姓名',
      render: (employee) => (
        <>
          <b>{employee.name}</b>
          {employee.isOwner && (
            <>
              {' '}
              <Tag tone="primary">老板</Tag>
            </>
          )}
        </>
      ),
    },
    {
      key: 'phone',
      title: '手机号',
      mono: true,
      render: (employee) => employee.phoneMasked,
    },
    {
      key: 'bindings',
      title: '公司 · 岗位',
      render: describeBindings,
    },
    {
      key: 'status',
      title: '状态',
      // 稿子：`st ok`（在职）/ `st cancel`（停用）。v3 样式表里没有 `.st.cancel` 规则，
      // 视觉等同默认灰 —— 类名照稿子原样输出，不自己换成红色（停用不是错误）。
      render: (employee) => (
        <Status kind={employee.status === '在职' ? 'ok' : 'cancel'}>{employee.status}</Status>
      ),
    },
    {
      key: 'acts',
      title: '操作',
      align: 'right',
      render: (employee) => (
        <Button
          variant="sm"
          icon="shield"
          disabled={!canOpenOverrides}
          title={panelTitle}
          onClick={() => {
            if (!canOpenOverrides) return;
            setPanel({ open: true, employeeId: employee.id });
          }}
        >
          权限
        </Button>
      ),
    },
  ];

  return (
    <>
      <ListPage<EmployeeSummary>
        title="员工"
        subtitle="工号 / 手机号（脱敏）/ 公司 · 岗位。停用即断权。"
        actions={
          canCreate
            ? [
                {
                  label: '新增员工',
                  variant: 'pri',
                  onClick: () => {
                    if (!canCreate || currentIdentity === null) return;
                    setNotice(null);
                    setOpenedCreateIdentity(currentIdentity);
                    setCreating(true);
                  },
                },
              ]
            : undefined
        }
        beforeCard={notice ? <Alert kind="ok">{notice}</Alert> : undefined}
        search={{
          placeholder: '搜索姓名 / 工号…',
          value: keyword,
          onChange: setKeyword,
        }}
        seg={{ options: STATUS_TABS, value: statusFilter, onChange: setStatusFilter }}
        extra={
          <>
            {(companyOptions.length > 1 || companyFilter !== '') && (
              <Select
                ariaLabel="按公司筛选"
                value={companyFilter}
                onChange={setCompanyFilter}
                options={[
                  { value: '', label: '全部公司' },
                  ...companyOptions.map(([id, name]) => ({ value: id, label: name })),
                ]}
              />
            )}
            {positionOptions.length > 0 && (
              <Select
                ariaLabel="按岗位筛选"
                value={positionFilter}
                onChange={setPositionFilter}
                options={[
                  { value: '', label: '全部岗位' },
                  ...positionOptions.map(([id, name]) => ({ value: id, label: name })),
                ]}
              />
            )}
          </>
        }
        columns={columns}
        rows={canRead ? filtered : []}
        rowKey={(employee) => employee.id}
        state={state}
        empty={
          canRead ? (
            <ListEmpty
              icon="employees"
              title={hasFilter ? '没有匹配的员工' : '还没有员工'}
              hint={
                hasFilter
                  ? '换个关键词，或把状态 / 公司 / 岗位筛选清回「全部」。'
                  : '员工建档后按岗位分配权限，停用即断权。'
              }
            />
          ) : (
            <ListEmpty
              icon="shield"
              title="没有员工管理权限"
              hint="缺 employee.read 权限点，列表不会返回数据；请联系老板开通。"
            />
          )
        }
        error={
          identityFailed ? (
            <ListError
              title="身份信息加载失败"
              message={describeListError('身份信息加载失败', meQuery.error)}
              onRetry={() => void meQuery.refetch()}
            />
          ) : (
            <ListError
              title="员工列表加载失败"
              message={describeListError('员工列表加载失败', employeesQuery.error)}
              onRetry={() => void employeesQuery.refetch()}
            />
          )
        }
        onRetry={() => (identityFailed ? void meQuery.refetch() : void employeesQuery.refetch())}
        /*
         * 稿子 `tableCard()` 的页脚是「共 N 条」。这页数人；而且接口是游标分页
         * （`PageQuerySchema` 只有 `items` + `nextCursor`），只有 `nextCursor === null`
         * 才敢写「共 N 人」—— 还有下一批时写「共」就是谎报。
         */
        footerLeft={
          canRead
            ? hasMore
              ? `已加载 ${filtered.length} 人，还有更早的未加载`
              : `共 ${filtered.length} 人`
            : undefined
        }
        children={
          canRead ? (
            <p className="detail-why">
              手机号为服务端脱敏值（前 3 + **** + 后 4）；数据可见范围由服务端判定（D15），前端隐藏不算数。
              新建员工需 employee.create（无权限时不显示入口）。
            </p>
          ) : undefined
        }
      />

      {showCreateModal && meQuery.isSuccess && openedCreateIdentity !== null && (
        <EmployeeCreateModal
          key={openedCreateIdentity}
          tenantId={meQuery.data.tenantId}
          employeeId={meQuery.data.employeeId}
          authorizedCompanyIds={meQuery.data.companyIds}
          onClose={() => {
            setCreating(false);
            setOpenedCreateIdentity(null);
          }}
          onCreated={(employee) => {
            setCreating(false);
            setOpenedCreateIdentity(null);
            setNotice(employeeCreateSuccessNotice(employee));
            // 保留当前关键词 / 状态 / 公司 / 岗位筛选，只让当前员工列表按同一 queryKey 重新取数。
            void queryClient.invalidateQueries({ queryKey: ['employees'] });
          }}
        />
      )}

      {panel.open &&
        meQuery.isSuccess &&
        (() => {
          const target = employees.find((employee) => employee.id === panel.employeeId);
          if (!target) return null;
          return (
            <PermissionOverridePanel
              // 员工 / 公司筛选 / 登录身份切换时整块重挂载，旧请求与旧状态不得串到新目标。
              key={`${target.id}:${companyFilter}:${meQuery.data.employeeId}`}
              employee={target}
              me={meQuery.data}
              positions={positionsQuery.data?.items ?? null}
              positionsUnavailable={positionsQuery.isError}
              onClose={() => setPanel({ open: false, employeeId: null })}
            />
          );
        })()}
    </>
  );
}
