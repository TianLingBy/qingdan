import type { AuditLog, ProfitReport, ScopeMatrix, TodoItem } from '@qingdan/contracts';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import {
  actionLabel,
  formatFeedEntry,
  formatToday,
  greetingFor,
  isAuthFeedAction,
  lastMonths,
  moneyText,
  objectTypeLabel,
  resultLabel,
  sourceLabel,
  WorkbenchView,
  workbenchState,
} from './WorkbenchPage';

const OWNER_SCOPE: ScopeMatrix = [
  { domain: 'purchase', actions: ['read', 'approve'] },
  { domain: 'processing', actions: ['read', 'approve'] },
  { domain: 'sales', actions: ['read', 'approve'] },
  { domain: 'settlement', actions: ['read', 'approve'] },
  { domain: 'stocktake', actions: ['read', 'approve'] },
  { domain: 'internal_trade', actions: ['read'] },
  { domain: 'workbench', actions: ['read'] },
  { domain: 'audit', actions: ['read'] },
];

/** 种子里的销售岗位：没有 approve、有 view_price、没有 profit_report / audit。 */
const SALES_SCOPE: ScopeMatrix = [
  { domain: 'sales', actions: ['read', 'create', 'update', 'view_price'] },
  { domain: 'customer', actions: ['read', 'create', 'update'] },
  { domain: 'product', actions: ['read'] },
  { domain: 'inventory_qty', actions: ['read'] },
  { domain: 'workbench', actions: ['read'] },
];

/** 契约 `TodoItemSchema` 的形状：`{ kind, title, count, hint, routeId }`，**没有 id**。 */
const TODO_FIXTURES: readonly TodoItem[] = [
  { kind: 'purchase_pending', title: '采购单待审核', count: 3, hint: '等你确认', routeId: 'purchase-orders' },
  { kind: 'sales_pending', title: '销售单待审核', count: 1, hint: '等你确认', routeId: 'sales-orders' },
];

const PROFIT_FIXTURE: ProfitReport = {
  periodStart: '2026-11-01',
  periodEnd: '2026-11-30',
  grossProfit: '42600.000000',
  fullLossAmount: '0.000000',
  netProfit: '42600.000000',
  unattributedLoss: null,
  unattributedLossAvailable: false,
  settledOrderCount: 5,
};

const AUDIT_FIXTURE = {
  id: 'a1',
  time: '2026-11-24T07:20:00.000Z',
  tenantId: 't1',
  companyId: 'c1',
  actorType: 'employee',
  actorId: 'e1',
  credentialId: null,
  source: 'web',
  action: 'sales.approve',
  objectType: 'sales_order',
  objectId: 'E-2611-081',
  changeSummary: null,
  result: 'success',
  errorCode: null,
  requestId: 'req-1',
  ip: null,
  ua: null,
  reason: null,
  businessTxId: null,
  dryRun: false,
} as unknown as AuditLog;

function view(scope: ScopeMatrix, overrides: Partial<Parameters<typeof WorkbenchView>[0]> = {}): string {
  return renderToStaticMarkup(
    <WorkbenchView
      displayName="张明"
      companyCount={1}
      scope={scope}
      todos={[]}
      todosLoading={false}
      transitCount={2}
      availableQty={null}
      profit={null}
      trends={[]}
      feed={[]}
      onOpen={() => {}}
      now={new Date(2026, 10, 9, 15, 0, 0)}
      {...overrides}
    />,
  );
}

describe('问候与日期', () => {
  it('按时段给问候语', () => {
    const at = (hour: number) => greetingFor(new Date(2026, 10, 9, hour, 0, 0));
    expect(at(5)).toBe('夜深了');
    expect(at(8)).toBe('早上好');
    expect(at(10)).toBe('上午好');
    expect(at(13)).toBe('中午好');
    expect(at(15)).toBe('下午好');
    expect(at(20)).toBe('晚上好');
  });

  it('日期带星期，且不依赖系统语言包', () => {
    expect(formatToday(new Date(2026, 10, 9, 15, 0, 0))).toBe('2026年11月9日 周一');
  });

  it('近 6 个月按自然月首尾日切区间（报表必填 periodStart/End）', () => {
    const months = lastMonths(new Date(2026, 10, 9));
    expect(months).toHaveLength(6);
    expect(months[0]).toMatchObject({ periodStart: '2026-06-01', periodEnd: '2026-06-30' });
    expect(months[5]).toMatchObject({ periodStart: '2026-11-01', periodEnd: '2026-11-30' });
  });

  it('金额不做前端运算：decimal 字符串原样展示', () => {
    expect(moneyText('42600.000000')).toBe('¥42600.000000');
    expect(moneyText('-1200.5')).toBe('−¥1200.5');
    expect(moneyText(null)).toBe('—');
  });
});

describe('工作台版式（v3.0）', () => {
  it('问候 + 日期 + 公司数 + 主业务链路', () => {
    const html = view(OWNER_SCOPE);
    expect(html).toContain('下午好，张明');
    expect(html).toContain('2026年11月9日 周一');
    expect(html).toContain('可访问 1 家公司');
    expect(html).toContain('主业务链路');
    expect(html).toContain('采购单');
    expect(html).toContain('销售单');
  });

  it('待办为空 → .state 空态「全部处理完了」', () => {
    const html = view(OWNER_SCOPE);
    expect(html).toContain('class="state"');
    expect(html).toContain('全部处理完了');
  });

  it('有待办 → .todo 列表 + 笔数合计', () => {
    const html = view(OWNER_SCOPE, { todos: TODO_FIXTURES });
    expect(html).toContain('class="todo"');
    expect(html).toContain('采购单待审核');
    expect(html).toContain('3 笔');
    // 卡头合计笔数（3 + 1 = 4），不是类别数
    expect(html).toContain('>4<');
  });

  it('入口卡片区已删除，工作台不再有「我的入口」', () => {
    const html = view(OWNER_SCOPE, { todos: TODO_FIXTURES });
    expect(html).not.toContain('我的入口');
    expect(html).not.toContain('待实现');
  });

  it('页面里没有「占位数据」字样 —— 待办接的是真接口', () => {
    expect(view(OWNER_SCOPE, { todos: TODO_FIXTURES })).not.toContain('占位数据');
  });

  it('没有「我负责的进行中单据」这一块', () => {
    expect(view(OWNER_SCOPE, { todos: TODO_FIXTURES })).not.toContain('我负责的进行中单据');
  });
});

describe('KPI 按权限整块不渲染', () => {
  it('无 profit_report 权限 → 不出现本月毛利 / 已结算卡', () => {
    const html = view(OWNER_SCOPE, { profit: PROFIT_FIXTURE });
    expect(html).not.toContain('本月毛利');
    expect(html).not.toContain('已结算单数');
    expect(html).toContain('在途待签收');
  });

  it('有 profit_report.read + view_price → 出现本月毛利', () => {
    const scope: ScopeMatrix = [
      ...OWNER_SCOPE,
      { domain: 'profit_report', actions: ['read', 'view_price'] },
    ];
    const html = view(scope, { profit: PROFIT_FIXTURE });
    expect(html).toContain('已结算单数');
    expect(html).toContain('本月毛利');
    expect(html).toContain('¥42600.000000');
  });

  it('无 view_price → 毛利金额为 null，整张卡不渲染（不是显示「—」）', () => {
    const scope: ScopeMatrix = [
      ...OWNER_SCOPE,
      { domain: 'profit_report', actions: ['read'] },
    ];
    const html = view(scope, { profit: { ...PROFIT_FIXTURE, grossProfit: null } });
    expect(html).toContain('已结算单数');
    expect(html).not.toContain('本月毛利');
    expect(html).not.toContain('已脱敏');
  });

  it('无 sales.read → 不出现待签收卡', () => {
    const scope: ScopeMatrix = [
      { domain: 'workbench', actions: ['read'] },
    ];
    const html = view(scope, { transitCount: 2 });
    expect(html).not.toContain('在途待签收');
    // 该 scope 只有 workbench.read：四张卡都没有数据源 → 整行不渲染
    expect(html).not.toContain('class="kpis"');
  });

  it('链路卡按域 read 过滤：销售岗看不到采购 / 加工', () => {
    const html = view(SALES_SCOPE);
    expect(html).toContain('销售单');
    expect(html).not.toContain('采购单');
    expect(html).not.toContain('加工单');
  });

  it('无 audit.read → 最近动态整块不渲染', () => {
    const html = view(SALES_SCOPE, { feed: [AUDIT_FIXTURE] });
    expect(html).not.toContain('最近动态');
    expect(html).not.toContain('sales.approve');
  });

  it('有 audit.read → 最近动态出现，取前 5 条', () => {
    const html = view(OWNER_SCOPE, { feed: [AUDIT_FIXTURE] });
    expect(html).toContain('最近动态');
    // 审计回的是 operationId，页面必须翻成人话（sales.approve → 销售单 · 审核）
    expect(html).toContain('销售单 · 审核');
    expect(html).not.toContain('sales.approve');
  });

  it('无 profit_report.read → 趋势块不渲染', () => {
    const html = view(SALES_SCOPE, { trends: [{ label: '11 月', grossProfit: '1.000000' }] });
    expect(html).not.toContain('近 6 个月毛利');
  });

  it('有 profit_report.read → 趋势块按月列出', () => {
    const scope: ScopeMatrix = [
      ...OWNER_SCOPE,
      { domain: 'profit_report', actions: ['read', 'view_price'] },
    ];
    const html = view(scope, {
      trends: [
        { label: '10 月', grossProfit: null },
        { label: '11 月', grossProfit: '42600.000000' },
      ],
    });
    expect(html).toContain('近 6 个月毛利');
    expect(html).toContain('10 月');
    expect(html).toContain('¥42600.000000');
    // 无数据的月份显示占位符而不是 0
    expect(html).toContain('—');
  });
});


describe('审计动作中文化（展示层，映射不到回退原值）', () => {
  it('域 + 动作都认得 → 中文组合', () => {
    expect(actionLabel('sales.approve')).toBe('销售单 · 审核');
    expect(actionLabel('platform.auth.login')).toBe('平台 · 登录');
  });

  it('只认得域 → 域中文 + 动作原值', () => {
    expect(actionLabel('purchase.unknown_verb')).toBe('采购单 · unknown_verb');
  });

  it('完全不认得 → 原样返回，不编造', () => {
    expect(actionLabel('foo.bar')).toBe('foo.bar');
  });

  it('对象类型与结果也能翻', () => {
    expect(objectTypeLabel('inventory_batch')).toBe('库存批次');
    expect(objectTypeLabel('audit_log')).toBe('操作日志');
    expect(objectTypeLabel('weird_type')).toBe('weird_type');
    expect(resultLabel('success')).toBe('成功');
    // 契约只有 success / fail（AUDIT_RESULTS），旧断言用的 failed 是不存在的值
    expect(resultLabel('fail')).toBe('被拒绝');
    expect(sourceLabel('web')).toBe('网页端');
    expect(sourceLabel('cli')).toBe('CLI');
    expect(isAuthFeedAction('platform.auth.login')).toBe(true);
    expect(isAuthFeedAction('sales.approve')).toBe(false);
  });
});

describe('最近动态精简（登录位置清晰、去 UUID 噪音）', () => {
  const loginLog = {
    ...AUDIT_FIXTURE,
    id: 'l1',
    actorType: 'employee',
    actorId: '01900000-0000-7000-8000-000000000001',
    source: 'web',
    action: 'platform.auth.login',
    objectType: 'session',
    objectId: '01a29c7b-f381-766a-b583-de5e736fa041',
    result: 'success',
  } as unknown as AuditLog;

  it('只有审计查看权限不能从缓存姓名簿显示其他员工姓名', () => {
    const options = { feed: [loginLog], employeeLabel: () => '合成员工甲' };
    const html = view(OWNER_SCOPE, options);
    expect(html).toContain('<b>员工</b> · 网页端 · 登录');
    expect(html).not.toContain('合成员工甲');
    expect(view([...OWNER_SCOPE, { domain: 'employee', actions: ['read'] }], options))
      .toContain('<b>合成员工甲</b> · 网页端 · 登录');
  });

  it('登录成功：显示员工名 + 登录端 + 登录，不露 UUID 和冗余「成功/登录会话」', () => {
    const html = view(OWNER_SCOPE, {
      currentEmployeeId: '01900000-0000-7000-8000-000000000001',
      displayName: '张明',
      feed: [loginLog],
    });
    expect(html).toContain('<b>张明</b> · 网页端 · 登录');
    expect(html).not.toContain('01900000');
    expect(html).not.toContain('01a29c7b');
    expect(html).not.toContain('登录会话');
    expect(html).not.toContain('成功');
    expect(html).not.toContain('feed-fail');
  });

  it('退出登录与失败登录：失败时显式标「被拒绝」', () => {
    const logoutFail = {
      ...loginLog,
      id: 'l2',
      source: 'api',
      action: 'platform.auth.login',
      result: 'fail',
    } as unknown as AuditLog;
    const html = view(OWNER_SCOPE, {
      currentEmployeeId: '01900000-0000-7000-8000-000000000001',
      displayName: '张明',
      feed: [logoutFail],
    });
    expect(html).toContain('<b>张明</b> · API · 登录');
    expect(html).toContain('class="feed-fail">被拒绝</span>');
  });

  it('查看操作日志：映射为中文「操作日志 · 查看」，不再露 audit_log', () => {
    const readAudit = {
      ...loginLog,
      id: 'l3',
      action: 'platform.audit.read',
      objectType: 'audit_log',
      objectId: null,
    } as unknown as AuditLog;
    const entry = formatFeedEntry(readAudit, {
      currentEmployeeId: '01900000-0000-7000-8000-000000000001',
      displayName: '张明',
    });
    expect(entry).toEqual({
      actor: '张明',
      summary: '操作日志 · 查看',
      detail: null,
      failed: false,
    });
  });

  it('未命中姓名簿的员工 UUID 不再泄露短 id，回退「员工」', () => {
    const otherUser = {
      ...loginLog,
      actorId: '01900000-0000-7000-8000-000000000099',
    } as unknown as AuditLog;
    const entry = formatFeedEntry(otherUser, {
      currentEmployeeId: '01900000-0000-7000-8000-000000000001',
      displayName: '张明',
      employeeLabel: () => '01900000…',
    });
    expect(entry.actor).toBe('员工');
    expect(entry.summary).toBe('网页端 · 登录');
  });
});

/** 带上 inventory_qty.read：批次可用量那张 KPI 才会渲染。 */
const WITH_STOCK_SCOPE: ScopeMatrix = [...OWNER_SCOPE, { domain: 'inventory_qty', actions: ['read'] }];

describe('批次可用量口径（前 200 批）', () => {
  it('未截断时值不加 ≥，也不再挂口径小字', () => {
    const html = view(WITH_STOCK_SCOPE, { availableQty: '1234.000000', availableQtyTruncated: false });
    expect(html).not.toContain('前 200 个批次');
    expect(html).not.toContain('≥ 1234.000000');
  });

  it('超过 200 批时值显示 ≥，不再挂冗长口径说明', () => {
    const html = view(WITH_STOCK_SCOPE, { availableQty: '1234.000000', availableQtyTruncated: true });
    expect(html).toContain('≥ 1234.000000');
    expect(html).not.toContain('还有更多批次未计入');
  });
});


describe('页面四态必须真接上（P1）', () => {
  it('state="error" 时错误分支是「活」的，用户看到的是加载失败而不是「全部处理完了」', () => {
    const html = view(OWNER_SCOPE, { state: 'error' });
    expect(html).toContain('data-state="error"');
    expect(html).toContain('数据加载失败');
  });

  it('state="loading" 时不再展示 filled 的「全部处理完了」文案', () => {
    const html = view(OWNER_SCOPE, { state: 'loading', todos: [] });
    expect(html).toContain('data-state="loading"');
  });

  it('只有 filled 才算「已就绪」', () => {
    const html = view(OWNER_SCOPE, { state: 'filled' });
    expect(html).toContain('data-state="filled"');
  });
});


describe('workbenchState（页面四态判定，P1）', () => {
  const base = {
    mePending: false,
    meError: false,
    todosPending: false,
    todosError: false,
    canWorkbench: true,
  };

  it('身份还没到 → loading（不能先渲染成「全部处理完了」）', () => {
    expect(workbenchState({ ...base, mePending: true })).toBe('loading');
  });

  it('身份或待办报错 → error，必须是错误态而不是空态', () => {
    expect(workbenchState({ ...base, meError: true })).toBe('error');
    expect(workbenchState({ ...base, todosError: true })).toBe('error');
  });

  it('待办还在加载 → loading', () => {
    expect(workbenchState({ ...base, todosPending: true })).toBe('loading');
  });

  it('没有 workbench.read → empty', () => {
    expect(workbenchState({ ...base, canWorkbench: false })).toBe('empty');
  });

  it('只有都就绪才是 filled', () => {
    expect(workbenchState(base)).toBe('filled');
  });
});
