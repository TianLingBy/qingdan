import { QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { createQueryClient } from '../../api/query';
import { authKeys } from '../auth/auth-api';
import type { EmployeeSummary, MeResult } from '../../api/platform';
import { companyDirectoryQueryKey } from '../../lib/company-directory';
import { EmployeesPage } from './EmployeesPage';

const C1 = '00000000-0000-4000-8000-000000000001';
const C2 = '00000000-0000-4000-8000-000000000002';

const EMPLOYEE: EmployeeSummary = {
  id: 'e2',
  employeeNo: 'E-002',
  name: '李四',
  status: '在职',
  isOwner: false,
  phoneMasked: '138****0002',
  companies: [
    {
      companyId: C1,
      companyName: '华南分公司',
      positionId: 'pos1',
      positionName: '销售',
    },
  ],
};

function renderEmployeesPage(input: {
  readonly scope: MeResult['scope'];
  readonly companyIds?: readonly string[];
  readonly employees?: readonly EmployeeSummary[];
}): string {
  const client = createQueryClient();
  const companyIds = input.companyIds ?? [C1, C2];
  client.setQueryData(authKeys.me, {
    employeeId: 'e1',
    tenantId: 't1',
    displayName: '张明',
    companyIds: [...companyIds],
    scope: input.scope,
  } satisfies MeResult);
  client.setQueryData(companyDirectoryQueryKey, {
    items: [
      { id: C1, name: '华南分公司', code: '0001' },
      { id: C2, name: '华东分公司', code: '0002' },
    ],
    nextCursor: null,
  });
  client.setQueryData(
    ['employees', { keyword: '', statusFilter: '', companyFilter: '', positionFilter: '' }],
    {
      items: [...(input.employees ?? [EMPLOYEE])],
      nextCursor: null,
    },
  );
  client.setQueryData(['positions'], { items: [], nextCursor: null });

  return renderToStaticMarkup(
    <QueryClientProvider client={client}>
      <EmployeesPage />
    </QueryClientProvider>,
  );
}

describe('员工页（F3 / F4）', () => {
  it('F3：有 employee.update 但无 permission.update 时「权限」按钮禁用并提示 permission.update', () => {
    const html = renderEmployeesPage({
      scope: [{ domain: 'employee', actions: ['read', 'update'] }],
    });

    const match = /<button[^>]*>权限<\/button>/.exec(html)?.[0] ?? '';
    expect(match).toContain('disabled');
    expect(match).toContain('需要 permission.update 才能改个人权限覆盖');
    expect(match).not.toContain('employee.update');
  });

  it('F3：有 permission.update 时「权限」按钮可点', () => {
    const html = renderEmployeesPage({
      scope: [
        { domain: 'employee', actions: ['read'] },
        { domain: 'permission', actions: ['update'] },
      ],
    });

    const match = /<button[^>]*>权限<\/button>/.exec(html)?.[0] ?? '';
    expect(match).not.toContain('disabled');
    expect(match).toContain('title="个人权限覆盖"');
  });

  it('F4：公司筛选下拉来自 me.companyIds + 公司目录，员工列表为空时也不卸载下拉', () => {
    const html = renderEmployeesPage({
      scope: [{ domain: 'employee', actions: ['read'] }],
      companyIds: [C1, C2],
      employees: [],
    });

    expect(html).toContain('aria-label="按公司筛选"');
    expect(html).toContain('华南分公司（0001）');
    expect(html).toContain('华东分公司（0002）');
  });
});
