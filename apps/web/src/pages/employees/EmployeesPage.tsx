import type { ScopeMatrix } from '@qingdan/contracts';
import { useQuery } from '@tanstack/react-query';
import { useMemo, useState } from 'react';
import { fetchEmployees, fetchMe, fetchPositions, type EmployeeSummary } from '../../api/platform';
import { describeListError } from '../../components/ListStates';
import { allows } from '../../lib/access';
import { resolveListState } from '../../lib/list-state';
import { Button, EmptyState, ErrorState, ListPage, Select, Status, Tag, type Column } from '../../ui';
import { PermissionOverridePanel } from './PermissionOverridePanel';

/**
 * 员工页（22 页之第 16 页，#6 / #432 五页重做之一；2026-12-03 改用 `ui/ListPage` 骨架）。
 *
 * 稿子 `PG.employees`（`design/v3.0/index.html` L1772）只有两行：`head()` + `tableCard()` ——
 * 六列（工号 / 姓名 / 手机号 / 公司 · 岗位 / 状态 / 操作），页脚「共 N 条」，
 * **没有 `tools()`**（无搜索框、无状态片），也没有右上按钮。
 *
 * 与稿子的四处差异（逐条登记在 `docs/ui/v3.0-redo/employees.md`）：
 * 1. **保留工具条**：稿子没有 `tools()`，但搜索 / 状态 / 公司三件套是这页既有的真功能
 *    （全为本地过滤，见下），删掉是功能回退，不是对齐；
 * 2. **操作列是「权限」不是「停用 / 恢复」**：稿子的 `data-act="emp"` 打的是
 *    `DELETE /employees/{id}`，前端 API 层尚未接线（D52.1 / D54⑥，停用要原因 + If-Match），
 *    画成可点就是假按钮；这页只放真入口 —— 个人权限覆盖面板（`PATCH /employees/{id}/permissions`）；
 * 3. **页脚单位是「人」**：`tableCard()` 是通用「共 N 条」，这页数的是人；
 * 4. **姓名列多一枚「老板」标签**：老板档案除本人外不可读（契约 `EmployeeSchema`），
 *    自己那行标出来，免得对着「只有一行」的列表发懵。
 *
 * 三条不能省的口径：
 * - 筛选一律**本地过滤**：`fetchEmployees()` 固定 `limit=100` 且不带查询参数，
 *   服务端是否支持 keyword / status / companyId 未证实（改稿清单 §六.5），不自造参数；
 * - 手机号是服务端脱敏值（D15），前端不做二次拼装；
 * - 权限三态：没 `employee.read` 时整页只剩提示（不画空表），没 `employee.update` 时
 *   「权限」按钮置灰并把缺的 scope 写进 `title`，不留假可点按钮。
 */

/** 状态分段（与契约 `EmployeeSummary.status` 取值一致）。 */
const STATUS_TABS = [
  { value: '', label: '全部状态' },
  { value: '在职', label: '在职' },
  { value: '停用', label: '停用' },
] as const;

export interface EmployeeFilter {
  readonly keyword?: string;
  readonly status?: string;
  readonly companyId?: string;
  /**
   * 当前登录人 id。`undefined` = `/auth/me` 还没回来 —— 此时**先不过滤**老板档案，
   * 否则首屏会把本人的那一行也闪掉（契约：老板除本人外不可读）。
   */
  readonly meEmployeeId?: string;
}

/**
 * 员工列表的本地筛选（纯函数，单测直接打这里）。
 *
 * 顺序有讲究：先按可见性（老板档案）剔人，再按状态 / 公司 / 关键词筛 ——
 * 可见性是**权限**层面的，不该被「关键词没命中」的提示盖住。
 */
export function filterEmployees(
  employees: readonly EmployeeSummary[],
  filter: EmployeeFilter,
): EmployeeSummary[] {
  const keyword = (filter.keyword ?? '').trim().toLowerCase();
  return employees.filter((employee) => {
    if (employee.isOwner && filter.meEmployeeId !== undefined && employee.id !== filter.meEmployeeId) {
      return false;
    }
    if (filter.status !== undefined && filter.status !== '' && employee.status !== filter.status) {
      return false;
    }
    if (
      filter.companyId !== undefined &&
      filter.companyId !== '' &&
      !employee.companies.some((company) => company.companyId === filter.companyId)
    ) {
      return false;
    }
    if (keyword === '') return true;
    return (
      employee.name.toLowerCase().includes(keyword) ||
      employee.employeeNo.toLowerCase().includes(keyword) ||
      employee.phoneMasked.toLowerCase().includes(keyword)
    );
  });
}

/** 员工绑定的「公司 · 岗位」串（多段用、分隔；没绑定就是 —）。 */
function describeBindings(employee: EmployeeSummary): string {
  return (
    employee.companies.map((binding) => `${binding.companyName} · ${binding.positionName}`).join('、') ||
    '—'
  );
}

export function EmployeesPage() {
  const employeesQuery = useQuery({
    queryKey: ['employees'],
    queryFn: fetchEmployees,
  });
  const meQuery = useQuery({
    queryKey: ['me'],
    queryFn: fetchMe,
  });
  // 岗位模板只给覆盖面板做基线对照；端点未上线（501）时降级为无基线。
  const positionsQuery = useQuery({
    queryKey: ['positions'],
    queryFn: fetchPositions,
    retry: false,
  });

  const [panel, setPanel] = useState<{ open: boolean; employeeId: string | null }>({
    open: false,
    employeeId: null,
  });
  const [keyword, setKeyword] = useState('');
  const [statusFilter, setStatusFilter] = useState('');
  const [companyFilter, setCompanyFilter] = useState('');

  const employees = employeesQuery.data?.items ?? [];
  /**
   * `/auth/me` 的 `scope` 在 `api/platform.ts` 里还是宽类型（`{ domain: string }[]`），
   * 与服务端实际返回的 `ScopeMatrix` 一致，这里窄化一次再交给 `allows()`；
   * 宽类型收敛进契约另开 issue，页面不自己放宽判定。
   */
  const scope = meQuery.data?.scope as ScopeMatrix | undefined;
  const canRead = meQuery.data === undefined || allows(scope, 'employee', 'read');
  const canUpdate = meQuery.data === undefined || allows(scope, 'employee', 'update');

  const filtered = useMemo(
    () =>
      filterEmployees(employees, {
        keyword,
        status: statusFilter,
        companyId: companyFilter,
        meEmployeeId: meQuery.data?.employeeId,
      }),
    [employees, keyword, statusFilter, companyFilter, meQuery.data?.employeeId],
  );

  /** 公司筛选项：从员工档案里的 companies 聚合（不额外打组织接口）。 */
  const companyOptions = useMemo(() => {
    const map = new Map<string, string>();
    employees.forEach((employee) =>
      employee.companies.forEach((company) => map.set(company.companyId, company.companyName)),
    );
    return [...map.entries()];
  }, [employees]);

  const panelTitle = !canUpdate
    ? '需要 employee.update 才能改个人权限覆盖'
    : meQuery.data === undefined
      ? '身份信息加载中'
      : '个人权限覆盖';

  /** 四态：没读权限时不画空表，直接给权限提示（#432 第 2 关「权限态」）。 */
  const state = canRead
    ? resolveListState({
        isPending: employeesQuery.isPending,
        hasError: employeesQuery.isError,
        isEmpty: filtered.length === 0,
      })
    : 'empty';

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
          disabled={meQuery.data === undefined || !canUpdate}
          title={panelTitle}
          onClick={() => setPanel({ open: true, employeeId: employee.id })}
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
        search={{
          placeholder: '搜索姓名 / 工号 / 手机号…',
          value: keyword,
          onChange: setKeyword,
        }}
        seg={{ options: STATUS_TABS, value: statusFilter, onChange: setStatusFilter }}
        extra={
          companyOptions.length > 1 ? (
            <Select
              value={companyFilter}
              onChange={setCompanyFilter}
              options={[
                { value: '', label: '全部公司' },
                ...companyOptions.map(([id, name]) => ({ value: id, label: name })),
              ]}
            />
          ) : undefined
        }
        columns={columns}
        rows={filtered}
        rowKey={(employee) => employee.id}
        state={state}
        empty={
          canRead ? (
            <EmptyState
              icon="employees"
              title={employees.length === 0 ? '还没有员工' : '没有匹配的员工'}
              desc={
                employees.length === 0
                  ? '员工建档后按岗位分配权限，停用即断权。'
                  : '换个关键词，或把状态 / 公司筛选清回「全部」。'
              }
            />
          ) : (
            <EmptyState
              icon="shield"
              title="没有员工管理权限"
              desc="缺 employee.read 权限点，列表不会返回数据；请联系老板开通。"
            />
          )
        }
        error={
          <ErrorState
            title="员工列表加载失败"
            desc={describeListError('员工列表加载失败', employeesQuery.error)}
            onRetry={() => void employeesQuery.refetch()}
          />
        }
        onRetry={() => void employeesQuery.refetch()}
        // 稿子 `tableCard()` 的页脚是「共 N 条」；这页数人，脱敏口径随页脚一起念一遍。
        footerLeft={
          canRead ? `共 ${filtered.length} 人 · 手机号为服务端脱敏值（D15），可见范围由服务端判定` : undefined
        }
      />

      {panel.open &&
        meQuery.data &&
        (() => {
          const target = employees.find((employee) => employee.id === panel.employeeId);
          if (!target) return null;
          return (
            <PermissionOverridePanel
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
