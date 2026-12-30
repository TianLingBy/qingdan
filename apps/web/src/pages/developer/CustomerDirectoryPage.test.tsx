import { QueryClientProvider } from '@tanstack/react-query';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { DeveloperCustomerEmployee, DeveloperEmployeeLoginStatus } from '@qingdan/contracts';
import { ApiError } from '../../api/client';
import { createQueryClient } from '../../api/query';
import type { DeveloperCustomersApi } from '../../api/developer-customers';
import {
  EmployeePasswordDeliveryDialog,
  EmployeePasswordIssueConfirmDialog,
} from './EmployeeOpsDialogs';
import {
  CustomerDirectoryPage,
  CustomerDirectoryStandalonePage,
  DEVELOPER_BUSINESS_PAGE_PATH,
  DEVELOPER_CUSTOMERS_PAGE_PATH,
  EMPTY_TENANT_DRAFT,
  TENANT_SUMMARY_ROOT,
  TenantCreateFormFields,
  allowsEmployeeCreate,
  allowsEmployeeStatusUpdate,
  allowsTenantCreate,
  allowsTenantUpdate,
  customerDirectoryKeys,
  describeCustomerCreateError,
  describeCustomerDirectoryError,
  describeEmployeeCreateError,
  describeEmployeeStatusChange,
  describeEmployeeStatusError,
  describeRenameError,
  describeTenantConfirmGate,
  describeTenantStatusChange,
  describeTenantStatusError,
  employeeDraftPayload,
  mergePage,
  renameTargetMatches,
  resolveTenantConfirm,
  tenantDraftPayload,
  tenantSubmitTargetMatches,
  tenantSummaryKey,
  toggleId,
  validateEmployeeDraft,
  validateRenameName,
  validateTenantDraft,
} from './CustomerDirectoryPage';

/**
 * #600 F2：轻单客户账号目录页面行为。
 * 真实组件渲染 + 预置查询缓存；API stub 一旦被调用就说明缓存失效（测试应报错）。
 * 合成名称/号码，不涉及真实账号。
 */

const T1 = '11111111-1111-4111-8111-111111111111';
const T2 = '22222222-2222-4222-8222-222222222222';

const DIRECTORY = {
  items: [
    {
      tenantId: T1,
      name: '合成甲客户',
      status: '启用' as const,
      version: 1,
      owners: [
        { id: 'o1', name: '甲老板', phoneMasked: '189****1001', status: '在职' as const },
        { id: 'o2', name: '乙老板', phoneMasked: '189****1002', status: '停用' as const },
      ],
    },
    { tenantId: T2, name: '合成乙客户', status: '停用' as const, version: 4, owners: [] },
  ],
  nextCursor: 'next-customers',
};

const EMPLOYEES_A = {
  items: [
    { id: 'e1', tenantId: T1, name: '甲员工王', phoneMasked: '189****2001', status: '在职' as const, isOwner: true, version: 1 },
    { id: 'e2', tenantId: T1, name: '甲员工李', phoneMasked: '189****2002', status: '停用' as const, isOwner: false, version: 2 },
  ],
  nextCursor: null,
};
const EMPLOYEES_B = {
  items: [
    { id: 'e3', tenantId: T2, name: '乙员工赵', phoneMasked: '189****3001', status: '在职' as const, isOwner: true, version: 1 },
  ],
  nextCursor: null,
};

const neverCalled: DeveloperCustomersApi = {
  getMe: () => {
    throw new Error('不应触发网络请求（测试使用预置缓存）');
  },
  listCustomers: () => {
    throw new Error('不应触发网络请求（测试使用预置缓存）');
  },
  listEmployees: () => {
    throw new Error('不应触发网络请求（测试使用预置缓存）');
  },
  setEmployeeStatus: () => {
    throw new Error('不应触发网络请求（测试使用预置缓存）');
  },
  getEmployeeOptions: () => {
    throw new Error('不应触发网络请求（测试使用预置缓存）');
  },
  createEmployee: () => {
    throw new Error('不应触发网络请求（测试使用预置缓存）');
  },
  createCustomer: () => {
    throw new Error('不应触发网络请求（测试使用预置缓存）');
  },
  getTenantSummary: () => {
    throw new Error('不应触发网络请求（测试使用预置缓存）');
  },
  setTenantStatus: () => {
    throw new Error('不应触发网络请求（测试使用预置缓存）');
  },
  logout: () => {
    throw new Error('不应触发网络请求（测试使用预置缓存）');
  },
  renameCustomer: () => {
    throw new Error('不应触发网络请求（测试使用预置缓存）');
  },
  renameEmployee: () => {
    throw new Error('不应触发网络请求（测试使用预置缓存）');
  },
};

const UPDATE_IDENTITY = { id: 'a1', name: '开发甲', scopes: ['developer_customer_accounts.update'] };
const READ_IDENTITY = { id: 'a1', name: '开发甲', scopes: ['developer_customer_accounts.read'] };

function render(initialTenantId?: string, identity: typeof READ_IDENTITY = READ_IDENTITY): string {
  const client = createQueryClient();
  client.setQueryData(customerDirectoryKeys.identity, identity);
  client.setQueryData(customerDirectoryKeys.customers(''), {
    pages: [DIRECTORY],
    pageParams: [undefined],
  });
  client.setQueryData(customerDirectoryKeys.employees(T1, ''), { pages: [EMPLOYEES_A], pageParams: [undefined] });
  client.setQueryData(customerDirectoryKeys.employees(T2, ''), { pages: [EMPLOYEES_B], pageParams: [undefined] });
  return renderToStaticMarkup(
    <QueryClientProvider client={client}>
      <CustomerDirectoryPage api={neverCalled} initialTenantId={initialTenantId} />
    </QueryClientProvider>,
  );
}

describe('轻单客户账号目录页面', () => {
  it('标题/说明与主账号 0/多：多个全列，无则“未设置主账号”', () => {
    const html = render(T1);
    expect(html).toContain('轻单客户账号');
    expect(html).not.toContain('不是客户的往来单位');
    expect(html).toContain('甲老板');
    expect(html).toContain('乙老板');
    expect(html).toContain('189****1001');
    expect(html).toContain('未设置主账号');
    // 整户状态与个人状态都来自各自字段，不混用。
    expect(html).toContain('启用');
    expect(html).toContain('停用');
  });

  it('展开甲客户：只显示甲户员工，员工手机号只显示掩码', () => {
    const html = render(T1);
    expect(html).toContain('甲员工王');
    expect(html).toContain('189****2001');
    expect(html).not.toContain('乙员工赵');
    expect(html).toContain('共 2 人');
  });

  it('切换乙客户：不残留上一户员工', () => {
    const html = render(T2);
    expect(html).toContain('乙员工赵');
    expect(html).not.toContain('甲员工王');
    expect(html).not.toContain('甲员工李');
  });

  it('401/403 显示明确文案，且不回退展示缓存里的敏感内容', () => {
    expect(describeCustomerDirectoryError(new ApiError({ status: 401, code: 'UNAUTHENTICATED', message: 'x' }))).toMatchObject({
      title: '需要登录开发者后台',
      kind: 'login',
    });
    expect(describeCustomerDirectoryError(new ApiError({ status: 403, code: 'FORBIDDEN', message: 'x' }))).toMatchObject({
      title: '未获查看权限',
      kind: 'forbidden',
    });

    const client = createQueryClient();
    const key = customerDirectoryKeys.customers('');
    client.setQueryData(key, { pages: [DIRECTORY], pageParams: [undefined] });
    const query = client.getQueryCache().find({ queryKey: key })!;
    (query as unknown as { setState: (state: unknown) => void }).setState({
      status: 'error',
      error: new ApiError({ status: 403, code: 'FORBIDDEN', message: '未授予该开发者操作权限' }),
    });
    const html = renderToStaticMarkup(
      <QueryClientProvider client={client}>
        <CustomerDirectoryPage api={neverCalled} />
      </QueryClientProvider>,
    );
    expect(html).toContain('未获查看权限');
    expect(html).not.toContain('甲老板');
    expect(html).not.toContain('189****1001');

    // 401（未登录开发者后台）额外给出可达登录入口；403 不给。
    const loginClient = createQueryClient();
    loginClient.setQueryData(key, { pages: [DIRECTORY], pageParams: [undefined] });
    const loginQuery = loginClient.getQueryCache().find({ queryKey: key })!;
    (loginQuery as unknown as { setState: (state: unknown) => void }).setState({
      status: 'error',
      error: new ApiError({ status: 401, code: 'UNAUTHENTICATED', message: 'x' }),
    });
    const loginHtml = renderToStaticMarkup(
      <QueryClientProvider client={loginClient}>
        <CustomerDirectoryPage api={neverCalled} />
      </QueryClientProvider>,
    );
    expect(loginHtml).toContain('需要登录开发者后台');
    expect(loginHtml).toContain('去开发者登录');
    expect(html).not.toContain('去开发者登录');
  });

  it('公共页头：业务只读按真实 business.read 显示；无名册 read 与 403 安全态不显示业务数据', () => {
    // 独立登录成功后的落点固定，不改；业务只读是页头里的另一个站内入口。
    expect(DEVELOPER_CUSTOMERS_PAGE_PATH).toBe('/developer/customers');
    expect(DEVELOPER_BUSINESS_PAGE_PATH).toBe('/developer/business');

    // 具备 business.read、没有名册 read：业务只读入口可见且不请求业务数据。
    const noDirectoryRead = { id: 'a9', name: '开发乙', scopes: ['developer_business.read'] };
    const link = /<a [^>]*href="\/developer\/business"[^>]*>业务只读<\/a>/;
    const html = render(T1, noDirectoryRead);
    expect(html).toMatch(link);
    // 只是链接：不在这里渲染任何业务列表/详情字段。
    expect(html).not.toContain('销售单');
    expect(html).not.toContain('采购单');
    expect(html).not.toContain('库存批次');
    expect(html).not.toContain('/api/v1/developer/business');

    // 只有目录读、没有 business.read：不显示业务只读入口。
    const noBusinessHtml = render(T1, READ_IDENTITY);
    expect(noBusinessHtml).not.toMatch(link);

    // 名册 403 安全态：旧语义不变（仍是“未获查看权限”）；business.read 时入口仍可见。
    const client = createQueryClient();
    const key = customerDirectoryKeys.customers('');
    client.setQueryData(customerDirectoryKeys.identity, noDirectoryRead);
    client.setQueryData(key, { pages: [DIRECTORY], pageParams: [undefined] });
    const query = client.getQueryCache().find({ queryKey: key })!;
    (query as unknown as { setState: (state: unknown) => void }).setState({
      status: 'error',
      error: new ApiError({ status: 403, code: 'FORBIDDEN', message: '未授予该开发者操作权限' }),
    });
    const forbidden = renderToStaticMarkup(
      <QueryClientProvider client={client}>
        <CustomerDirectoryPage api={neverCalled} />
      </QueryClientProvider>,
    );
    expect(forbidden).toContain('未获查看权限');
    expect(forbidden).toMatch(link);
    // 403 下不展示、也不预取业务数据；名册旧内容同样不回来。
    expect(forbidden).not.toContain('甲老板');
    expect(forbidden).not.toContain('189****1001');
  });

  it('目录加载更多入口按 nextCursor 出现；合并去重不重复', () => {
    const html = render(T1);
    expect(html).toContain('下一页');
    expect(mergePage(DIRECTORY.items, [DIRECTORY.items[0]!, DIRECTORY.items[1]!], (t) => t.tenantId)).toHaveLength(2);
  });

  it('布局：桌面左右分栏、名册可选中，详情分“主账号”和“员工”两段', () => {
    const html = render(T1);
    expect(html).toContain('dev-cust__panes');
    expect(html).toContain('data-view="detail"');
    // 选中态落在当前客户行，且只落一行。
    expect(html.match(/aria-current="true"/g)).toHaveLength(1);
    expect(html).toContain('主账号</h4>');
    expect(html).toContain('员工</h4>');
    expect(html).toContain('返回客户列表');
    // 名册不用宽表：左栏（详情之前）不得出现 <table>，窄屏才不会横向拖动。
    const listMarkup = html.split('dev-cust__detail')[0]!;
    expect(listMarkup).not.toContain('<table');
    // 0 主账号写在名册摘要里，不伪造主账号。
    expect(listMarkup).toContain('未设置主账号');
    expect(listMarkup).toContain('主账号 2 人');
  });

  it('未选客户：桌面给出选择提示，手机停在列表视图', () => {
    const html = render();
    expect(html).toContain('data-view="list"');
    expect(html).toContain('选择客户查看员工');
    expect(html).not.toContain('aria-current="true"');
    expect(html).not.toContain('共 2 人');
  });

  it('布局回归：无侧栏模式不套 .app 两列 grid，纵向/横向滚动容器存在', () => {
    const client = createQueryClient();
    client.setQueryData(customerDirectoryKeys.customers(''), { pages: [DIRECTORY], pageParams: [undefined] });
    client.setQueryData(customerDirectoryKeys.employees(T1, ''), { pages: [EMPLOYEES_A], pageParams: [undefined] });
    const html = renderToStaticMarkup(
      <QueryClientProvider client={client}>
        <CustomerDirectoryStandalonePage api={neverCalled} initialTenantId={T1} />
      </QueryClientProvider>,
    );
    // 不得进入 .app 的 grid（248px 侧栏列会把无侧栏正文挤进第一列）。
    expect(html).not.toContain('class="app"');
    expect(html).toContain('class="main"');
    expect(html).toContain('class="scroll"');
    expect(html).toContain('class="page"');
    expect(html).toContain('class="tw"');

    const css = readFileSync(new URL('../../styles/app-v30.css', import.meta.url), 'utf8');
    expect(/\.main\s*\{[^}]*height:\s*100%[^}]*overflow:\s*hidden/.test(css)).toBe(true);
    expect(/\.scroll\s*\{[^}]*overflow-y:\s*auto/.test(css)).toBe(true);
    // 窄屏表格：列多时横向滚动而不是截断。
    expect(/\.tw\s*\{[^}]*overflow-x:\s*auto/.test(css)).toBe(true);
  });

  it('启停操作只认独立开发者会话的显式 update scope，默认不显示按钮', () => {
    // identity 未回 / 只有 read：不出现操作列，也不出现任何启停按钮。
    expect(allowsEmployeeStatusUpdate(undefined)).toBe(false);
    expect(allowsEmployeeStatusUpdate(['developer_customer_accounts.read'])).toBe(false);
    expect(allowsEmployeeStatusUpdate(['developer_customer_accounts.update'])).toBe(true);

    const readOnly = render(T1, READ_IDENTITY);
    expect(readOnly).not.toContain('>操作</th>');
    expect(readOnly).not.toContain('>停用</button>');
    expect(readOnly).not.toContain('>恢复</button>');

    const writable = render(T1, UPDATE_IDENTITY);
    expect(writable).toContain('>操作</th>');
    expect(writable).toContain('>停用</button>');
    expect(writable).toContain('>恢复</button>');
  });

  it('确认文案写清客户名 + 员工名 + 影响范围，停用与恢复分别说明会话后果', () => {
    const disable = describeEmployeeStatusChange({
      tenantName: '合成甲客户',
      employeeName: '甲员工王',
      currentStatus: '在职',
    });
    expect(disable.nextStatus).toBe('停用');
    expect(disable.title).toBe('停用员工账号');
    expect(disable.subtitle).toContain('合成甲客户');
    expect(disable.subtitle).toContain('甲员工王');
    expect(disable.impact).toContain('无法登录');
    expect(disable.impact).toContain('会话会退出');
    expect(disable.impact).toContain('只影响这一名员工');
    expect(disable.confirmLabel).toBe('确认停用');

    const restore = describeEmployeeStatusChange({
      tenantName: '合成甲客户',
      employeeName: '甲员工李',
      currentStatus: '停用',
    });
    expect(restore.nextStatus).toBe('在职');
    expect(restore.title).toBe('恢复员工账号');
    expect(restore.impact).toContain('重新登录');
    expect(restore.impact).toContain('只影响这一名员工');
  });

  it('写失败口径：409 提醒刷新，401/403 判为会话/权限问题（页面不再展示旧数据）', () => {
    expect(describeEmployeeStatusError(new ApiError({ status: 409, code: 'VERSION_CONFLICT', message: 'x' }))).toMatchObject({
      kind: 'conflict',
    });
    expect(describeEmployeeStatusError(new ApiError({ status: 428, code: 'PRECONDITION_REQUIRED', message: 'x' }))).toMatchObject({
      kind: 'conflict',
    });
    expect(describeEmployeeStatusError(new ApiError({ status: 401, code: 'UNAUTHENTICATED', message: 'x' }))).toMatchObject({
      kind: 'blocked',
      title: '需要登录开发者后台',
    });
    expect(describeEmployeeStatusError(new ApiError({ status: 403, code: 'FORBIDDEN', message: 'x' }))).toMatchObject({
      kind: 'blocked',
      title: '未获查看权限',
    });
    expect(describeEmployeeStatusError(new Error('boom'))).toMatchObject({ kind: 'generic' });
  });

  it('新建入口只认 create scope；有 create 不等于有 update', () => {
    expect(allowsEmployeeCreate(undefined)).toBe(false);
    expect(allowsEmployeeCreate(['developer_customer_accounts.read', 'developer_customer_accounts.update'])).toBe(false);
    expect(allowsEmployeeCreate(['developer_customer_accounts.create'])).toBe(true);

    expect(render(T1, READ_IDENTITY)).not.toContain('新建员工账号');
    const creator = { id: 'a1', name: '开发甲', scopes: ['developer_customer_accounts.create'] };
    const html = render(T1, creator);
    expect(html).toContain('新建员工账号');
    // 只有 create 时不得顺带给出启停按钮。
    expect(html).not.toContain('>停用</button>');
    expect(html).not.toContain('>恢复</button>');
  });

  it('新建草稿：姓名/手机号/公司/岗位都必填，payload 只有契约四字段', () => {
    const draft = { name: ' 新员工 ', phone: '18900002009', companyIds: [] as string[], positionIds: [] as string[] };
    expect(validateEmployeeDraft({ ...draft, name: '  ' })).toBe('请填写员工姓名');
    expect(validateEmployeeDraft({ ...draft, phone: '189' })).toContain('手机号应为 11 位');
    expect(validateEmployeeDraft(draft)).toBe('至少选择一家公司');
    expect(validateEmployeeDraft({ ...draft, companyIds: ['c1'] })).toBe('至少选择一个岗位');
    expect(
      validateEmployeeDraft({ ...draft, companyIds: ['c1'], positionIds: ['p1'] }),
    ).toBeNull();

    const payload = employeeDraftPayload({
      name: ' 新员工 ',
      phone: ' 18900002009 ',
      companyIds: ['c1'],
      positionIds: ['p1'],
    });
    expect(payload).toEqual({ name: '新员工', phone: '18900002009', companyIds: ['c1'], positionIds: ['p1'] });
    expect(Object.keys(payload)).toEqual(['name', 'phone', 'companyIds', 'positionIds']);
    expect(toggleId(['c1'], 'c1')).toEqual([]);
    expect(toggleId(['c1'], 'c2')).toEqual(['c1', 'c2']);
  });

  it('新建失败口径：候选失效要刷新，401/403 按会话/权限处理，其它不假成功', () => {
    expect(describeEmployeeCreateError(new ApiError({ status: 404, code: 'NOT_FOUND', message: 'x' }))).toMatchObject({
      kind: 'conflict',
      title: '候选已失效',
    });
    expect(describeEmployeeCreateError(new ApiError({ status: 401, code: 'UNAUTHENTICATED', message: 'x' }))).toMatchObject({
      kind: 'blocked',
      title: '需要登录开发者后台',
    });
    expect(describeEmployeeCreateError(new ApiError({ status: 403, code: 'FORBIDDEN', message: 'x' }))).toMatchObject({
      kind: 'blocked',
      title: '未获查看权限',
    });
    expect(describeEmployeeCreateError(new ApiError({ status: 422, code: 'VALIDATION_FAILED', message: 'x' }))).toMatchObject({
      kind: 'generic',
      title: '提交内容不合法',
    });
  });

  it('公司/岗位不得写死 UUID：页面本身不出现任何 UUID 字面量', () => {
    const source = readFileSync(new URL('./CustomerDirectoryPage.tsx', import.meta.url), 'utf8');
    expect(
      /[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}/i.test(source),
    ).toBe(false);
  });
});

describe('整户开户与整户状态（前端规则）', () => {
  it('整户授权与员工授权互不派生；整户草稿校验/确认文案用后端计数', () => {
    expect(allowsTenantCreate(['developer_tenants.create'])).toBe(true);
    expect(allowsTenantCreate(['developer_customer_accounts.create'])).toBe(false);
    expect(allowsTenantUpdate(['developer_tenants.update'])).toBe(true);
    expect(allowsTenantUpdate(['developer_customer_accounts.update'])).toBe(false);
    expect(allowsEmployeeCreate(['developer_tenants.create'])).toBe(false);
    expect(allowsEmployeeStatusUpdate(['developer_tenants.update'])).toBe(false);

    expect(validateTenantDraft(EMPTY_TENANT_DRAFT)).toBe('请填写客户姓名');
    const valid = { name: '合成客户', companyName: '合成公司', phone: '18900001234' };
    expect(validateTenantDraft(valid)).toBeNull();
    // 只有一个姓名输入：去空白后同值传给 name 与 ownerName，公司名独立。
    expect(tenantDraftPayload({ name: ' 合成客户 ', companyName: ' 合成公司 ', phone: '18900001234' })).toEqual({
      name: '合成客户',
      ownerName: '合成客户',
      companyName: '合成公司',
      phone: '18900001234',
    });
    expect(validateTenantDraft({ ...valid, name: '长'.repeat(65) })).toBe('客户姓名不能超过 64 个字');
    expect(validateTenantDraft({ ...valid, name: '  ' })).toBe('请填写客户姓名');
    expect(validateTenantDraft({ ...valid, companyName: '' })).toBe('请填写公司名称');

    const fields = renderToStaticMarkup(
      <TenantCreateFormFields draft={valid} onChange={() => undefined} />,
    );
    expect(fields.match(/<input/g)?.length).toBe(3);
    expect(fields).toContain('客户姓名');
    expect(fields).toContain('公司名称');
    expect(fields).toContain('手机号');
    expect(fields).not.toContain('主账号姓名');

    const change = describeTenantStatusChange('合成客户', '启用', {
      totalEmployees: 5,
      activeEmployees: 3,
      disabledEmployees: 2,
    } as never);
    expect(change.nextStatus).toBe('停用');
    expect(change.subtitle).toContain('总 5 人');
    expect(change.subtitle).toContain('在职 3');
    expect(change.subtitle).toContain('原已单停 2');
    expect(change.impact).toContain('个人状态');
  });

  it('整户错误映射：409 刷新、401/403 安全态、NOT_IMPLEMENTED 明示未配置', () => {
    expect(describeTenantStatusError(new ApiError({ status: 409, code: 'VERSION_CONFLICT', message: 'x' })).kind).toBe(
      'conflict',
    );
    expect(describeTenantStatusError(new ApiError({ status: 403, code: 'FORBIDDEN', message: 'x' })).kind).toBe('blocked');
    expect(
      describeTenantStatusError(new ApiError({ status: 501, code: 'NOT_IMPLEMENTED', message: 'x' })).title,
    ).toContain('未配置');
    expect(describeCustomerCreateError(new ApiError({ status: 409, code: 'STATE_CONFLICT', message: 'x' })).title).toContain(
      '手机号',
    );
  });

  it('本户统计失效覆盖两户缓存；写后/确认前的加载态禁止提交', async () => {
    const client = createQueryClient();
    const summaryA = { tenantId: T1, version: 1, totalEmployees: 1, activeEmployees: 1, disabledEmployees: 0 };
    const summaryB = { tenantId: T2, version: 1, totalEmployees: 5, activeEmployees: 4, disabledEmployees: 1 };
    client.setQueryData(tenantSummaryKey(T1), summaryA);
    client.setQueryData(tenantSummaryKey(T2), summaryB);
    await client.resetQueries({ queryKey: TENANT_SUMMARY_ROOT });
    expect(client.getQueryData(tenantSummaryKey(T1))).toBeUndefined();
    expect(client.getQueryData(tenantSummaryKey(T2))).toBeUndefined();
    expect(tenantSummaryKey(T1)).not.toEqual(tenantSummaryKey(T2));

    expect(describeTenantConfirmGate({ summaryStatus: 'loading', opening: false, mutationPending: false })).toMatchObject({
      disabled: true,
      label: '读取人数…',
    });
    expect(describeTenantConfirmGate({ summaryStatus: 'success', opening: true, mutationPending: false }).disabled).toBe(true);
    expect(
      describeTenantConfirmGate({ summaryStatus: 'success', opening: false, mutationPending: true }).label,
    ).toBe('提交中…');
    expect(describeTenantConfirmGate({ summaryStatus: 'error', opening: false, mutationPending: false })).toMatchObject({
      disabled: true,
      reason: expect.stringContaining('人数读取失败'),
    });
    expect(describeTenantConfirmGate({ summaryStatus: 'success', opening: false, mutationPending: false })).toEqual({
      disabled: false,
      label: '整户状态',
      reason: null,
    });
  });

  it('用户文案不含 tenant/一次事务/版本等术语', () => {
    const source = readFileSync(new URL('./CustomerDirectoryPage.tsx', import.meta.url), 'utf8');
    expect(source).not.toContain('客户（tenant）');
    expect(source).not.toContain('一次事务创建');
    expect(describeTenantStatusChange('合成客户', '启用', {
      totalEmployees: 1,
      activeEmployees: 1,
      disabledEmployees: 0,
    } as never).impact).not.toContain('版本');
  });

  it('延迟响应切换客户：作废旧户确认，不把甲户操作弹到乙页', () => {
    const summaryA = { tenantId: T1, version: 1, totalEmployees: 1, activeEmployees: 1, disabledEmployees: 0 };
    const summaryB = { tenantId: T2, version: 2, totalEmployees: 3, activeEmployees: 3, disabledEmployees: 0 };

    // 等待 A 的响应期间切到 B：即使响应成功且数据是 A，也必须静默作废。
    expect(
      resolveTenantConfirm({
        clickedTenantId: T1,
        currentTenantId: T2,
        result: { isSuccess: true, error: null, data: summaryA },
      }),
    ).toEqual({ ok: false, problem: null, summary: null });

    // 返回列表（无选中）同样作废。
    expect(
      resolveTenantConfirm({
        clickedTenantId: T1,
        currentTenantId: null,
        result: { isSuccess: true, error: null, data: summaryA },
      }).ok,
    ).toBe(false);

    // 响应失败但缓存里仍有旧 data：isSuccess=false 必须视为失败，不打开确认框。
    expect(
      resolveTenantConfirm({
        clickedTenantId: T1,
        currentTenantId: T1,
        result: { isSuccess: false, error: new ApiError({ status: 500, code: 'INTERNAL_ERROR', message: 'x' }), data: summaryA },
      }).ok,
    ).toBe(false);

    // 返回的 tenantId 不是点击目标：拒绝。
    expect(
      resolveTenantConfirm({
        clickedTenantId: T1,
        currentTenantId: T1,
        result: { isSuccess: true, error: null, data: summaryB },
      }),
    ).toMatchObject({ ok: false, summary: null, problem: { kind: 'conflict' } });

    // 正常路径：同一户、成功、无 error、数据同户 → 允许。
    expect(
      resolveTenantConfirm({
        clickedTenantId: T1,
        currentTenantId: T1,
        result: { isSuccess: true, error: null, data: summaryA },
      }),
    ).toEqual({ ok: true, problem: null, summary: summaryA });

    // 提交前再核对：切户后 pending 不再匹配。
    expect(tenantSubmitTargetMatches(T1, T1, T1)).toBe(true);
    expect(tenantSubmitTargetMatches(T1, T2, T1)).toBe(false);
    expect(tenantSubmitTargetMatches(T1, T1, T2)).toBe(false);
  });

  it('改名：同名校验、409/404/403 口径、跨户目标守卫，owner 行没有个人改名入口', () => {
    expect(validateRenameName('  ')).toBe('请填写姓名');
    expect(validateRenameName('名'.repeat(65))).toBe('姓名不能超过 64 个字');
    expect(validateRenameName('新名字')).toBeNull();
    expect(describeRenameError(new ApiError({ status: 409, code: 'VERSION_CONFLICT', message: 'x' })).kind).toBe('conflict');
    expect(describeRenameError(new ApiError({ status: 404, code: 'NOT_FOUND', message: 'x' })).title).toContain('不存在');
    expect(describeRenameError(new ApiError({ status: 403, code: 'FORBIDDEN', message: 'x' })).kind).toBe('blocked');
    expect(renameTargetMatches(T1, T1)).toBe(true);
    expect(renameTargetMatches(T2, T1)).toBe(false);
    expect(renameTargetMatches(null, T1)).toBe(false);

    const html = render(T1, {
      ...UPDATE_IDENTITY,
      scopes: [...UPDATE_IDENTITY.scopes, 'developer_tenants.update'],
    });
    expect(html).toContain('修改客户姓名');
    // 员工表里只有非 owner 行出现「改名」；owner 行不展示个人改名入口。
    expect((html.match(/>改名</g) ?? []).length).toBe(1);
    expect(html).not.toContain('修改员工姓名');

    const readHtml = render(T1, READ_IDENTITY);
    expect(readHtml).not.toContain('修改客户姓名');
    expect((readHtml.match(/>改名</g) ?? []).length).toBe(0);
  });

  it('改名：STATE_CONFLICT 的首位主账号证据缺失不当作版本冲突，不提示刷新', () => {
    for (const reason of ['PRIMARY_OWNER_MISSING', 'PRIMARY_OWNER_CHANGED', 'PRIMARY_OWNER_AMBIGUOUS']) {
      const view = describeRenameError(
        new ApiError({ status: 409, code: 'STATE_CONFLICT', message: 'x', details: { reason } }),
      );
      expect(view.kind).toBe('generic');
      expect(view.title).toContain('首位主账号');
      expect(view.desc).toContain('未修改');
      expect(view.desc).toContain('运维');
      expect(view.desc).not.toContain('刷新');
    }
    expect(
      describeRenameError(new ApiError({ status: 409, code: 'VERSION_CONFLICT', message: 'x' })).kind,
    ).toBe('conflict');
  });
});

describe('员工登录状态与单人临时密码签发（页面渲染门禁）', () => {
  const OPS_TENANT = T1;
  const DISABLED_TENANT = T2;
  const LOGIN_IDENTITY = {
    id: 'a-ops-login',
    name: '合成登录读者',
    scopes: ['developer_customer_accounts.read', 'developer_employee_login.read'],
  };
  const ISSUE_IDENTITY = {
    id: 'a-ops-issue',
    name: '合成签发者',
    scopes: ['developer_customer_accounts.read', 'developer_employee_password.update'],
  };
  const NORMAL = {
    id: 'eo1',
    tenantId: OPS_TENANT,
    name: '合成可签员工',
    phoneMasked: '189****2001',
    status: '在职' as const,
    isOwner: false,
    version: 7,
  };
  const OWNER = {
    id: 'eo2',
    tenantId: OPS_TENANT,
    name: '合成主账号',
    phoneMasked: '189****2002',
    status: '在职' as const,
    isOwner: true,
    version: 2,
  };
  const DISABLED = {
    id: 'eo3',
    tenantId: OPS_TENANT,
    name: '合成停用员工',
    phoneMasked: '189****2003',
    status: '停用' as const,
    isOwner: false,
    version: 3,
  };
  const MISSING_OWNER = {
    id: 'eo4',
    tenantId: OPS_TENANT,
    name: '合成缺归属员工',
    phoneMasked: '189****2004',
    status: '在职' as const,
    version: 4,
  } as unknown as DeveloperCustomerEmployee;
  const NONBOOL_OWNER = {
    id: 'eo5',
    tenantId: OPS_TENANT,
    name: '合成非布尔归属员工',
    phoneMasked: '189****2005',
    status: '在职' as const,
    isOwner: 'false' as unknown as boolean,
    version: 5,
  };
  const OPS_EMPLOYEES: readonly DeveloperCustomerEmployee[] = [
    NORMAL,
    OWNER,
    DISABLED,
    MISSING_OWNER,
    NONBOOL_OWNER,
  ];
  const STATUS_ROWS: readonly DeveloperEmployeeLoginStatus[] = [
    {
      id: NORMAL.id,
      tenantId: OPS_TENANT,
      name: NORMAL.name,
      phoneMasked: NORMAL.phoneMasked,
      status: '在职',
      isOwner: false,
      version: 7,
      passwordState: 'temporary_pending_change',
      passwordExpiresAt: '2026-12-31T04:00:00.000Z',
      hasSuccessfulLogin: true,
      lastSuccessfulLoginAt: '2026-12-29T01:02:03.000Z',
      lastSeenAt: '2026-12-29T02:03:04.000Z',
    },
    {
      id: OWNER.id,
      tenantId: OPS_TENANT,
      name: OWNER.name,
      phoneMasked: OWNER.phoneMasked,
      status: '在职',
      isOwner: true,
      version: 2,
      passwordState: 'changed',
      passwordExpiresAt: null,
      hasSuccessfulLogin: false,
      lastSuccessfulLoginAt: null,
      lastSeenAt: null,
    },
    {
      id: DISABLED.id,
      tenantId: OPS_TENANT,
      name: DISABLED.name,
      phoneMasked: DISABLED.phoneMasked,
      status: '停用',
      isOwner: false,
      version: 3,
      passwordState: 'temporary_expired',
      passwordExpiresAt: '2026-12-28T16:00:00.000Z',
      hasSuccessfulLogin: true,
      lastSuccessfulLoginAt: '2026-12-27T01:02:03.000Z',
      lastSeenAt: null,
    },
    {
      id: MISSING_OWNER.id,
      tenantId: OPS_TENANT,
      name: MISSING_OWNER.name,
      phoneMasked: MISSING_OWNER.phoneMasked,
      status: '在职',
      isOwner: false,
      version: 4,
      passwordState: 'not_set',
      passwordExpiresAt: null,
      hasSuccessfulLogin: false,
      lastSuccessfulLoginAt: null,
      lastSeenAt: null,
    },
  ];

  function rowMarkup(html: string, name: string): string {
    return html.split('<tr').find((part) => part.includes(`>${name}<`)) ?? '';
  }

  function renderOps(
    identity: typeof LOGIN_IDENTITY | typeof ISSUE_IDENTITY,
    employees: readonly DeveloperCustomerEmployee[],
    statuses: readonly DeveloperEmployeeLoginStatus[],
    tenantId: string = OPS_TENANT,
  ): string {
    const client = createQueryClient();
    client.setQueryData(customerDirectoryKeys.identity, identity);
    client.setQueryData(customerDirectoryKeys.customers(''), {
      pages: [DIRECTORY],
      pageParams: [undefined],
    });
    client.setQueryData(customerDirectoryKeys.employees(tenantId, ''), {
      pages: [{ items: employees, nextCursor: null }],
      pageParams: [undefined],
    });
    if (statuses.length > 0) {
      client.setQueryData(customerDirectoryKeys.employeeLoginStatuses(identity.id, tenantId, ''), {
        pages: [{ items: statuses, nextCursor: null }],
        pageParams: [undefined],
      });
    }
    return renderToStaticMarkup(
      <QueryClientProvider client={client}>
        <CustomerDirectoryPage api={neverCalled} initialTenantId={tenantId} />
      </QueryClientProvider>,
    );
  }

  it('仅登录读：展示密码状态/到期/成功登录/上海时间与历史入口，不出现签发按钮', () => {
    const html = renderOps(LOGIN_IDENTITY, OPS_EMPLOYEES, STATUS_ROWS);
    for (const header of ['密码状态', '到期时间', '成功登录', '最近成功登录', '最近实际访问']) {
      expect(html.includes(`>${header}</th>`)).toBe(true);
    }
    expect(html.includes('最近实际访问不是实时在线')).toBe(true);
    const normalRow = rowMarkup(html, NORMAL.name);
    expect(normalRow.includes('临时待改')).toBe(true);
    expect(normalRow.includes('2026-12-31 12:00:00')).toBe(true);
    expect(normalRow.includes('2026-12-29 09:02:03')).toBe(true);
    expect(normalRow.includes('2026-12-29 10:03:04')).toBe(true);
    expect(normalRow.includes('登录记录')).toBe(true);
    expect(normalRow.includes('签发临时密码')).toBe(false);
    const ownerRow = rowMarkup(html, OWNER.name);
    expect(ownerRow.includes('已改密')).toBe(true);
    expect(ownerRow.includes('无成功登录')).toBe(true);
    expect(ownerRow.includes('无成功登录记录')).toBe(true);
    expect(ownerRow.includes('无访问记录')).toBe(true);
    const disabledRow = rowMarkup(html, DISABLED.name);
    expect(disabledRow.includes('临时已过期')).toBe(true);
    expect(disabledRow.includes('2026-12-29 00:00:00')).toBe(true);
    const missingRow = rowMarkup(html, MISSING_OWNER.name);
    expect(missingRow.includes('未知')).toBe(true);
    expect(missingRow.includes('未设置')).toBe(false);
    expect(html.includes('签发临时密码')).toBe(false);
  });

  it('仅签发无登录读：不显示登录列与历史入口，仅在职普通员工且明确 isOwner=false 有签发入口', () => {
    const html = renderOps(ISSUE_IDENTITY, OPS_EMPLOYEES, []);
    expect(html.includes('>密码状态</th>')).toBe(false);
    expect(html.includes('登录记录')).toBe(false);
    expect(rowMarkup(html, NORMAL.name).includes('签发临时密码')).toBe(true);
    expect(rowMarkup(html, OWNER.name).includes('签发临时密码')).toBe(false);
    expect(rowMarkup(html, DISABLED.name).includes('签发临时密码')).toBe(false);
    expect(rowMarkup(html, MISSING_OWNER.name).includes('签发临时密码')).toBe(false);
    expect(rowMarkup(html, NONBOOL_OWNER.name).includes('签发临时密码')).toBe(false);
  });

  it('停用租户的在职普通员工也不出现签发入口', () => {
    const employee = {
      id: 'eo-disabled-tenant',
      tenantId: DISABLED_TENANT,
      name: '停用户可签员工',
      phoneMasked: '189****2101',
      status: '在职' as const,
      isOwner: false,
      version: 1,
    };
    const html = renderOps(ISSUE_IDENTITY, [employee], [], DISABLED_TENANT);
    expect(html.includes('停用户可签员工')).toBe(true);
    expect(html.includes('签发临时密码')).toBe(false);
  });

  it('确认与交付弹窗：确认框仅含通用 6 位动态码输入，交付组件无输入控件且明文只展示一次', () => {
    const secret = `合成临时-${randomBytes(9).toString('base64url')}`;
    const target = {
      identityId: ISSUE_IDENTITY.id,
      tenantId: OPS_TENANT,
      tenantName: '合成客户甲',
      employeeId: NORMAL.id,
      employeeName: NORMAL.name,
      phoneMasked: NORMAL.phoneMasked,
      version: 7,
    };
    const confirm = renderToStaticMarkup(
      <EmployeePasswordIssueConfirmDialog
        target={target}
        pending={false}
        stepUpCode=""
        onStepUpCodeChange={() => undefined}
        stepUpError={null}
        onCancel={() => undefined}
        onConfirm={() => undefined}
      />,
    );
    expect(confirm.match(/<input/g)?.length).toBe(1);
    expect(confirm).toContain('name="step-up-code"');
    expect(confirm).toContain('身份验证器 6 位动态码');
    expect(confirm).not.toContain('<textarea');
    expect(confirm).not.toContain('<select');
    expect(confirm).toContain('disabled=""');
    for (const text of [
      '合成客户甲',
      NORMAL.name,
      NORMAL.phoneMasked,
      '旧密码',
      '旧业务会话',
      '24 小时',
      '首次登录',
      '强制修改密码',
      '本次交付弹窗展示一次',
    ]) {
      expect(confirm.includes(text)).toBe(true);
    }
    const confirmWithCode = renderToStaticMarkup(
      <EmployeePasswordIssueConfirmDialog
        target={target}
        pending={false}
        stepUpCode="000123"
        onStepUpCodeChange={() => undefined}
        stepUpError={null}
        onCancel={() => undefined}
        onConfirm={() => undefined}
      />,
    );
    expect(confirmWithCode).toContain('value="000123"');
    expect(confirmWithCode).toContain('确认签发临时密码');
    const delivery = renderToStaticMarkup(
      <EmployeePasswordDeliveryDialog
        delivery={{
          ...target,
          version: 8,
          temporaryPassword: secret,
          expiresAt: '2026-12-31T04:00:00.000Z',
        }}
        onClose={() => undefined}
      />,
    );
    expect(delivery.includes('<input') || delivery.includes('<textarea') || delivery.includes('<select')).toBe(false);
    expect(delivery.includes(secret)).toBe(true);
    expect(delivery.includes('2026-12-31 12:00:00')).toBe(true);
    expect(delivery.includes('仅本次展示一次')).toBe(true);
    expect(delivery.includes('v8')).toBe(true);
  });
});
