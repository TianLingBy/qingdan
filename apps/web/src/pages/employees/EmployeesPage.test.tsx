import { QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { EmployeeSummary } from '../../api/platform';
import { createQueryClient } from '../../api/query';
import { EmployeesPage, filterEmployees } from './EmployeesPage';

/**
 * 员工页（#6；2026-12-03 改 `ui/ListPage` 骨架）。
 *
 * 渲染走 SSR 静态标记（同 `CompaniesPage.test.tsx`），筛选走 `filterEmployees` 纯函数 ——
 * 组件里的搜索 / 状态片是受控输入，SSR 点不动，所以逻辑抽成纯函数单独打。
 */

const OWNER: EmployeeSummary = {
  id: 'e1',
  employeeNo: 'E-001',
  name: '张明',
  status: '在职',
  isOwner: true,
  phoneMasked: '138****0001',
  companies: [{ companyId: 'c1', companyName: '总部', positionId: 'p1', positionName: '老板' }],
};

const CLERK: EmployeeSummary = {
  id: 'e2',
  employeeNo: 'E-002',
  name: '李四',
  status: '停用',
  isOwner: false,
  phoneMasked: '139****0002',
  companies: [
    { companyId: 'c1', companyName: '总部', positionId: 'p2', positionName: '销售' },
    { companyId: 'c2', companyName: '华南', positionId: 'p3', positionName: '仓管' },
  ],
};

const NO_BINDING: EmployeeSummary = {
  id: 'e3',
  employeeNo: 'E-003',
  name: '王五',
  status: '在职',
  isOwner: false,
  phoneMasked: '137****0003',
  companies: [],
};

function render(seed: (client: ReturnType<typeof createQueryClient>) => void): string {
  const client = createQueryClient();
  seed(client);
  return renderToStaticMarkup(
    <QueryClientProvider client={client}>
      <EmployeesPage />
    </QueryClientProvider>,
  );
}

const ME = {
  employeeId: 'e1',
  tenantId: 't1',
  displayName: '张明',
  companyIds: ['c1'],
  scope: [{ domain: 'employee', actions: ['read', 'update'] }],
};

describe('员工页：列表骨架', () => {
  it('六列表头逐字（稿子 PG.employees）+ 页脚人数', () => {
    const html = render((client) => {
      client.setQueryData(['employees'], { items: [OWNER, CLERK], nextCursor: null });
      client.setQueryData(['me'], ME);
    });

    expect(html).toContain('员工');
    ['工号', '姓名', '手机号', '公司 · 岗位', '状态', '操作'].forEach((title) => {
      expect(html).toContain(title);
    });
    expect(html).toContain('共 2 人');
    // 稿子的 `.card.list-card` 是表头粘性 / 首末列内边距的前提，不能只剩 `.card`
    expect(html).toContain('card list-card');
  });

  it('状态片：在职 st ok / 停用 st cancel（稿子原样，不换成红色 bad）', () => {
    const html = render((client) => {
      client.setQueryData(['employees'], { items: [OWNER, CLERK], nextCursor: null });
      client.setQueryData(['me'], ME);
    });

    expect(html).toContain('<span class="st ok">在职</span>');
    expect(html).toContain('<span class="st cancel">停用</span>');
    expect(html).not.toContain('st bad');
  });

  it('「公司 · 岗位」多段用、连接；没绑定画 —', () => {
    const html = render((client) => {
      client.setQueryData(['employees'], { items: [CLERK, NO_BINDING], nextCursor: null });
      client.setQueryData(['me'], ME);
    });

    expect(html).toContain('总部 · 销售、华南 · 仓管');
    expect(html).toContain('—');
  });

  it('老板档案只标在自己那行（稿子没有，本页多一枚 tag）', () => {
    const html = render((client) => {
      client.setQueryData(['employees'], { items: [OWNER, CLERK], nextCursor: null });
      client.setQueryData(['me'], ME);
    });
    expect(html).toContain('<span class="tag primary">老板</span>');
  });

  it('空列表：稿子 EMPTY.employees 两句原话', () => {
    const html = render((client) => {
      client.setQueryData(['employees'], { items: [], nextCursor: null });
      client.setQueryData(['me'], ME);
    });
    expect(html).toContain('还没有员工');
    expect(html).toContain('员工建档后按岗位分配权限，停用即断权。');
  });

  it('首屏未取数：data-state=loading 且不含数据行（#396）', () => {
    const html = render(() => {});
    expect(html).toContain('data-state="loading"');
    expect(html).not.toContain('r-row');
  });

  it('无 employee.read：不画空表，直接给权限提示', () => {
    const html = render((client) => {
      client.setQueryData(['employees'], { items: [CLERK], nextCursor: null });
      client.setQueryData(['me'], {
        ...ME,
        scope: [{ domain: 'employee', actions: ['update'] }],
      });
    });
    expect(html).toContain('没有员工管理权限');
    expect(html).toContain('employee.read');
    expect(html).not.toContain('r-row');
  });

  it('无 employee.update：「权限」置灰并写明缺哪个权限点', () => {
    const html = render((client) => {
      client.setQueryData(['employees'], { items: [CLERK], nextCursor: null });
      client.setQueryData(['me'], {
        ...ME,
        scope: [{ domain: 'employee', actions: ['read'] }],
      });
    });
    expect(html).toContain('权限');
    expect(html).toContain('需要 employee.update 才能改个人权限覆盖');
    expect(html).toContain('disabled');
  });
});

describe('filterEmployees：本地筛选', () => {
  const all = [OWNER, CLERK, NO_BINDING];

  it('老板档案除本人外不可读（me 未到先不过滤，避免首屏闪掉本人）', () => {
    expect(filterEmployees(all, { meEmployeeId: 'e2' }).map((e) => e.id)).toEqual(['e2', 'e3']);
    expect(filterEmployees(all, { meEmployeeId: 'e1' }).map((e) => e.id)).toEqual(['e1', 'e2', 'e3']);
    expect(filterEmployees(all, {}).map((e) => e.id)).toEqual(['e1', 'e2', 'e3']);
  });

  it('状态 / 公司筛选', () => {
    expect(filterEmployees(all, { status: '停用' }).map((e) => e.id)).toEqual(['e2']);
    expect(filterEmployees(all, { companyId: 'c2' }).map((e) => e.id)).toEqual(['e2']);
    expect(filterEmployees(all, { companyId: 'c1' }).map((e) => e.id)).toEqual(['e1', 'e2']);
  });

  it('关键词命中姓名 / 工号 / 手机号，且大小写与空白无关', () => {
    expect(filterEmployees(all, { keyword: ' 李四 ' }).map((e) => e.id)).toEqual(['e2']);
    expect(filterEmployees(all, { keyword: 'e-003' }).map((e) => e.id)).toEqual(['e3']);
    expect(filterEmployees(all, { keyword: '137' }).map((e) => e.id)).toEqual(['e3']);
    expect(filterEmployees(all, { keyword: '查无此人' })).toHaveLength(0);
  });
});
