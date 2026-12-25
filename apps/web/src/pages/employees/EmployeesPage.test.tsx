import { QueryClientProvider, type QueryClient } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { createQueryClient } from '../../api/query';
import { authKeys } from '../auth/auth-api';
import type { EmployeeSummary, MeResult } from '../../api/platform';
import { companyDirectoryQueryKey } from '../../lib/company-directory';
import {
  EmployeesPage,
  employeeCreateIdentityKey,
  shouldShowEmployeeCreateModal,
  visibleEmployees,
} from './EmployeesPage';

/**
 * 员工页（#6；2026-12-03 改 `ui/ListPage` 骨架）。
 *
 * 渲染走 SSR 静态标记（同 `CompaniesPage.test.tsx`），筛选逻辑走 `visibleEmployees` 纯函数 ——
 * 搜索 / 状态 / 公司 / 岗位是受控输入，SSR 点不动。
 *
 * 注意：**筛选本身在服务端**（#574），单测只预置「服务端已经筛好的结果」，
 * 本地纯函数只剩一条老板档案可见性守卫。
 */

const C1 = '00000000-0000-4000-8000-000000000001';
const C2 = '00000000-0000-4000-8000-000000000002';

const OWNER: EmployeeSummary = {
  id: 'e1',
  employeeNo: 'E-001',
  name: '张明',
  status: '在职',
  isOwner: true,
  phoneMasked: '138****0001',
  companies: [{ companyId: C1, companyName: '华南分公司', positionId: 'pos1', positionName: '老板' }],
};

const EMPLOYEE: EmployeeSummary = {
  id: 'e2',
  employeeNo: 'E-002',
  name: '李四',
  status: '在职',
  isOwner: false,
  phoneMasked: '138****0002',
  companies: [
    { companyId: C1, companyName: '华南分公司', positionId: 'pos1', positionName: '销售' },
    { companyId: C2, companyName: '华东分公司', positionId: 'pos2', positionName: '仓管' },
  ],
};

const STOPPED: EmployeeSummary = {
  id: 'e3',
  employeeNo: 'E-003',
  name: '王五',
  status: '停用',
  isOwner: false,
  phoneMasked: '137****0003',
  companies: [],
};

const READ: MeResult['scope'] = [
  { domain: 'employee', actions: ['read'] },
  { domain: 'permission', actions: ['update'] },
];

const READ_CREATE: MeResult['scope'] = [
  { domain: 'employee', actions: ['read', 'create'] },
  { domain: 'permission', actions: ['update'] },
];

function render(input: {
  readonly scope: MeResult['scope'];
  readonly companyIds?: readonly string[];
  /** `null` = 不预置列表数据，模拟首屏 pending。 */
  readonly employees?: readonly EmployeeSummary[] | null;
  readonly meState?: 'ok' | 'loading' | 'error';
}): string {
  const client = createQueryClient();
  const companyIds = input.companyIds ?? [C1, C2];
  if ((input.meState ?? 'ok') === 'ok') {
    client.setQueryData(authKeys.me, {
      employeeId: 'e1',
      tenantId: 't1',
      displayName: '张明',
      companyIds: [...companyIds],
      scope: input.scope,
    } satisfies MeResult);
  } else if (input.meState === 'error') {
    const query = client.getQueryCache().build(client, {
      queryKey: authKeys.me,
      queryFn: async () => {
        throw new Error('身份信息加载失败');
      },
    });
    query.setState({
      status: 'error',
      error: new Error('身份信息加载失败'),
      fetchStatus: 'idle',
    });
  }
  client.setQueryData(companyDirectoryQueryKey, {
    items: [
      { id: C1, name: '华南分公司', code: '0001' },
      { id: C2, name: '华东分公司', code: '0002' },
    ],
    nextCursor: null,
  });
  if (input.employees !== null) {
    client.setQueryData(
      ['employees', { keyword: '', statusFilter: '', companyFilter: '', positionFilter: '' }],
      { items: [...(input.employees ?? [OWNER, EMPLOYEE, STOPPED])], nextCursor: null },
    );
  }
  client.setQueryData(['positions'], { items: [], nextCursor: null });

  return renderWithClient(client);
}

function renderWithClient(client: QueryClient): string {
  return renderToStaticMarkup(
    <QueryClientProvider client={client}>
      <EmployeesPage />
    </QueryClientProvider>,
  );
}

/**
 * 取出「权限」那一枚按钮的标签。
 *
 * `ui/Button` 会把图标画在文字前面（稿子 `<button class="btn sm">${ic('trash')}停用</button>`
 * 也是这个形状），所以不能直接 `/(<button[^>]*>)权限(<\/button>)/` —— 中间隔着 svg。
 */
function permissionButtonTag(html: string): string {
  return (html.match(/<button[^>]*>[\s\S]*?<\/button>/g) ?? []).find((tag) =>
    tag.trimEnd().endsWith('权限</button>'),
  ) ?? '';
}

function createEmployeeButtonTag(html: string): string {
  return (html.match(/<button[^>]*>[\s\S]*?<\/button>/g) ?? []).find((tag) =>
    tag.trimEnd().endsWith('新增员工</button>'),
  ) ?? '';
}

describe('员工页：列表骨架', () => {
  it('六列表头逐字（稿子 PG.employees）+ 页脚人数 + list-card', () => {
    const html = render({ scope: READ });

    ['工号', '姓名', '手机号', '公司 · 岗位', '状态', '操作'].forEach((title) => {
      expect(html).toContain(title);
    });
    expect(html).toContain('共 3 人');
    // 稿子的 `.card.list-card` 是表头粘性 / 首末列内边距的前提，不能只剩 `.card`
    expect(html).toContain('card list-card');
  });

  it('状态片：在职 st ok / 停用 st cancel（稿子原样，不换成红色 bad）', () => {
    const html = render({ scope: READ });

    expect(html).toContain('<span class="st ok">在职</span>');
    expect(html).toContain('<span class="st cancel">停用</span>');
    expect(html).not.toContain('st bad');
  });

  it('「公司 · 岗位」多段用、连接；没绑定画 —', () => {
    const html = render({ scope: READ });

    expect(html).toContain('华南分公司 · 销售、华东分公司 · 仓管');
    expect(html).toContain('—');
  });

  it('老板档案只标在自己那行（稿子没有，本页多一枚 tag）', () => {
    const html = render({ scope: READ });

    expect(html).toContain('<span class="tag primary">老板</span>');
  });

  it('空列表且没筛选：稿子 EMPTY.employees 两句原话', () => {
    const html = render({ scope: READ, employees: [] });

    expect(html).toContain('还没有员工');
    expect(html).toContain('员工建档后按岗位分配权限，停用即断权。');
  });

  it('首屏未取数：data-state=loading 且不含数据行（#396）', () => {
    const html = render({ scope: READ, employees: null });

    expect(html).toContain('<tbody data-state="loading"');
    expect(html).toContain('st-tr st-loading');
    expect(html).not.toContain('r-row');
  });

  it('无 employee.read：不画空表，直接给权限提示', () => {
    const html = render({
      scope: [{ domain: 'employee', actions: ['update'] }],
    });

    expect(html).toContain('没有员工管理权限');
    expect(html).toContain('employee.read');
    // 四态是 tbody 里常驻的三行 `tr.st-tr.st-*`，`data-state="empty"` 时数据行被 CSS 隐藏
    // （`app-v30.css:554`），所以「不画空表」改成断言宿主状态 + 权限提示上屏。
    expect(html).toContain('<tbody data-state="empty"');
  });
});

describe('员工页：权限三态（F3 / F4）', () => {
  it('无 permission.read/update 时「权限」按钮禁用并提示读或写权限', () => {
    const html = render({
      scope: [{ domain: 'employee', actions: ['read', 'update'] }],
    });

    const match = permissionButtonTag(html);
    expect(match).toContain('disabled');
    expect(match).toContain('需要 permission.read 查看或 permission.update 修改个人权限覆盖');
    expect(match).not.toContain('employee.update');
  });

  it('只有 permission.update（无 read）：按钮可点，保留独立写授权并提示读覆盖不可用', () => {
    const html = render({
      scope: [
        { domain: 'employee', actions: ['read'] },
        { domain: 'permission', actions: ['update'] },
      ],
    });

    const match = permissionButtonTag(html);
    expect(match).not.toContain('disabled');
    expect(match).toContain('缺少 permission.read：无法读取当前覆盖，但仍可凭 permission.update 写入');
  });

  it('有 employee.read + permission.read 但无 update：按钮可点，只读查看不能写', () => {
    const html = render({
      scope: [
        { domain: 'employee', actions: ['read'] },
        { domain: 'permission', actions: ['read'] },
      ],
    });

    const match = permissionButtonTag(html);
    expect(match).not.toContain('disabled');
    expect(match).toContain('只读查看个人权限覆盖（缺少 permission.update，不能修改）');
  });

  it('只有 employee.read（无 permission.read/update）时按钮禁用，不能点开当空覆盖', () => {
    const html = render({
      scope: [{ domain: 'employee', actions: ['read'] }],
    });

    const match = permissionButtonTag(html);
    expect(match).toContain('disabled');
    expect(match).toContain('permission.read');
  });

  it('me 加载中：显示 loading（不是空态），不显示列表旧数据或人数', () => {
    const html = render({ scope: READ, meState: 'loading' });
    expect(html).toContain('data-state="loading"');
    expect(html).not.toContain('data-state="empty"');
    expect(html).not.toContain('李四');
    expect(html).not.toContain('共 3 人');
  });

  it('有 employee.create：显示「新增员工」入口', () => {
    const html = render({ scope: READ_CREATE });

    const match = createEmployeeButtonTag(html);
    expect(match).not.toBe('');
    expect(match).not.toContain('disabled');
  });

  it('无 employee.create：不提供新增员工操作（隐藏而不是置灰）', () => {
    const html = render({ scope: READ });

    expect(createEmployeeButtonTag(html)).toBe('');
    expect(html).not.toContain('新增员工</button>');
  });

  it('me 未就绪或失败：不凭旧状态提前显示新增员工', () => {
    for (const meState of ['loading', 'error'] as const) {
      const html = render({ scope: READ_CREATE, meState });
      expect(createEmployeeButtonTag(html)).toBe('');
    }
  });

  it('新增员工弹窗受实时 canCreate 与身份一致约束：撤权/换身份/未就绪都不残留表单', () => {
    const base = {
      meReady: true,
      canCreate: true,
      creating: true,
      openedIdentity: 't1:e1',
      currentIdentity: 't1:e1',
    };
    expect(shouldShowEmployeeCreateModal(base)).toBe(true);
    expect(shouldShowEmployeeCreateModal({ ...base, canCreate: false })).toBe(false);
    expect(shouldShowEmployeeCreateModal({ ...base, meReady: false })).toBe(false);
    expect(shouldShowEmployeeCreateModal({ ...base, creating: false })).toBe(false);
    expect(shouldShowEmployeeCreateModal({ ...base, currentIdentity: 't1:e2' })).toBe(false);
    expect(shouldShowEmployeeCreateModal({ ...base, currentIdentity: 't2:e1' })).toBe(false);
    expect(shouldShowEmployeeCreateModal({ ...base, openedIdentity: null })).toBe(false);
  });

  it('身份 key 同时区分租户与员工：任一变化都不复用同一份弹窗草稿', () => {
    expect(employeeCreateIdentityKey({ tenantId: 't1', employeeId: 'e1' })).not.toBe(
      employeeCreateIdentityKey({ tenantId: 't1', employeeId: 'e2' }),
    );
    expect(employeeCreateIdentityKey({ tenantId: 't1', employeeId: 'e1' })).not.toBe(
      employeeCreateIdentityKey({ tenantId: 't2', employeeId: 'e1' }),
    );
  });

  it('页面说明不再引用不存在的 employee.disable 契约', () => {
    const html = render({ scope: READ_CREATE });
    expect(html).not.toContain('employee.disable');
    expect(html).not.toContain('停用需 employee');
  });

  it('F4：公司筛选下拉来自 me.companyIds + 公司目录，员工列表为空时也不卸载下拉', () => {
    const html = render({
      scope: [{ domain: 'employee', actions: ['read'] }],
      companyIds: [C1, C2],
      employees: [],
    });

    expect(html).toContain('aria-label="按公司筛选"');
    expect(html).toContain('华南分公司（0001）');
    expect(html).toContain('华东分公司（0002）');
  });
});

describe('visibleEmployees：契约层可见性守卫', () => {
  const all = [OWNER, EMPLOYEE, STOPPED];

  it('老板档案除本人外不可读；me 未到先不过滤（避免首屏闪掉本人）', () => {
    expect(visibleEmployees(all, 'e2').map((e) => e.id)).toEqual(['e2', 'e3']);
    expect(visibleEmployees(all, 'e1').map((e) => e.id)).toEqual(['e1', 'e2', 'e3']);
    expect(visibleEmployees(all).map((e) => e.id)).toEqual(['e1', 'e2', 'e3']);
  });
});
