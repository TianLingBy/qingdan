import type { SettlementOrder, SettlementOrderDetail } from '@qingdan/contracts';
import { QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { createQueryClient } from '../../api/query';
import { MASKED_AMOUNT } from '../../lib/decimal';
import { authKeys } from '../auth/auth-api';
import { DetailPanel, SettlementsPage, isSameCompanyScope, settlementCompanySwitchState } from './SettlementsPage';
import { settlementQueryKeys } from './settlements-api';

const COMPANY_ID = '00000000-0000-4000-8000-000000000001';
const SOURCE_ID = '01a1bf69-545e-7265-b209-ff4f133e169e';

const ORDER: SettlementOrder = {
  id: 'c1',
  tenantId: 't1',
  companyId: COMPANY_ID,
  orderNo: 'C-0001-20261108-0001',
  sourceDocType: 'E',
  sourceDocId: SOURCE_ID,
  status: '待确认',
  totalSaleAmount: '200',
  totalCostAmount: '100',
  grossProfit: '100',
  grossMarginRate: '0.5',
  relatedLossAmount: '0',
  netProfit: '100',
  commissionRateSnapshot: '0.05',
  commissionAmount: '10',
  commissionOwnerId: '01900000-0000-7000-8000-000000000021',
  version: 1,
  createdAt: '2026-11-08T02:00:00.000Z',
  updatedAt: '2026-11-08T02:00:00.000Z',
};

interface TestMe {
  readonly employeeId: string;
  readonly tenantId: string;
  readonly displayName: string;
  readonly companyIds: readonly string[];
  readonly scope: readonly (
    | {
        readonly domain: 'settlement';
        readonly actions: readonly ('read' | 'approve' | 'view_price')[];
      }
    | {
        readonly domain: 'commission';
        readonly actions: readonly ('read' | 'create' | 'delete')[];
      }
  )[];
}

const FULL: TestMe = {
  employeeId: 'e1',
  tenantId: 't1',
  displayName: '张明',
  companyIds: [COMPANY_ID],
  scope: [{ domain: 'settlement', actions: ['read', 'approve', 'view_price'] }],
};

function meWith(actions: readonly ('read' | 'approve' | 'view_price')[]): TestMe {
  return { ...FULL, scope: [{ domain: 'settlement', actions }] };
}

/** 提成域是独立 scope（commission.read/create/delete）；这里用来验入口显隐。 */
function meWithCommission(
  actions: readonly ('read' | 'create' | 'delete')[],
): TestMe {
  return {
    ...FULL,
    scope: [
      { domain: 'settlement', actions: ['read', 'approve', 'view_price'] },
      { domain: 'commission', actions },
    ],
  };
}

function seedClient(input: {
  readonly me: TestMe;
  readonly orders: readonly SettlementOrder[];
}): ReturnType<typeof createQueryClient> {
  const client = createQueryClient();
  client.setQueryData(authKeys.me, input.me);
  client.setQueryData(
    settlementQueryKeys.list({
      status: undefined,
      sourceDocType: undefined,
      keyword: undefined,
      cursor: null,
    }),
    { items: [...input.orders], nextCursor: null },
  );
  return client;
}

function renderPage(client: ReturnType<typeof createQueryClient>): string {
  return renderToStaticMarkup(
    <QueryClientProvider client={client}>
      <SettlementsPage />
    </QueryClientProvider>,
  );
}


const DETAIL: SettlementOrderDetail = {
  ...ORDER,
  confirmable: { allowed: true, reason: null },
};

/** 详情面板（确认 / 撤销结算都在这里；列表行不再挂按钮）。 */
function renderDetail(status: SettlementOrder['status'] = DETAIL.status): string {
  const client = createQueryClient();
  // 姓名簿空表：负责人回显走 id 前缀兜底，不触发网络。
  return renderToStaticMarkup(
    <QueryClientProvider client={client}>
      <DetailPanel
        order={{ ...DETAIL, status }}
        sourceDocNo="E-0001-20261108-0001"
        canViewPrice
        canApprove
        busy={false}
        onClose={() => undefined}
        onConfirm={() => undefined}
        onUnsettle={() => undefined}
      />
    </QueryClientProvider>,
  );
}

describe('结算单 C 页面', () => {
  it('列表渲染单号、对接单位、关联单据、数量、总售价、毛利率与状态（照稿子 9 列）', () => {
    const html = renderPage(seedClient({ me: FULL, orders: [ORDER] }));

    expect(html).toContain('结算单 C');
    expect(html).toContain('C-0001-20261108-0001');
    // 关联单据照稿子写成「关联 E-…」：值本身是另一张单的单号，取不到单号时退回 `E · <id 前 8 位>`
    expect(html).toContain('关联 E · 01a1bf69');
    expect(html).not.toContain('销售单 E · 01a1bf69');
    // 列表口径照稿子 `money()`（D9-B）：整数不补 .00，所以是 ¥200 不是 ¥200.00
    expect(html).toContain('¥200');
    expect(html).not.toContain('¥200.00');
    // 毛利率是比例 0.5 → 50.00%，不是 0.50%
    expect(html).toContain('50.00%');
    expect(html).toContain('待确认');
    // 「总成本 / 毛利 / 提成」按稿子移进详情，列表不再有这三列
    expect(html).not.toContain('>总成本<');
    expect(html).not.toContain('>提成<');
  });

  it('摘要先按精确小数合计待确认金额，再按列表金额格式展示', () => {
    const html = renderPage(seedClient({ me: FULL, orders: [
      { ...ORDER, totalSaleAmount: '100000000000.110000' },
      { ...ORDER, id: SOURCE_ID, totalSaleAmount: '0.009999' },
    ] }));
    expect(html).toContain('¥100,000,000,000.11<');
    expect(html).not.toContain('¥100,000,000,000.12<');
  });

  it('对接单位与数量来自来源单：C 单自己不存客户名与数量', () => {
    const client = seedClient({ me: FULL, orders: [ORDER] });
    client.setQueryData(settlementQueryKeys.sourceDocMap('E'), new Map([
      [SOURCE_ID, { orderNo: 'E-0001-20261108-0001', partner: '王记五金', qty: '15' }],
    ]));
    const html = renderPage(client);

    expect(html).toContain('王记五金');
    expect(html).toContain('>15<');
    expect(html).toContain('关联 E-0001-20261108-0001');
  });

  it('来源单解不出来时对接单位写「—」，不拿 id 前 8 位冒充单位名', () => {
    // 没种来源单映射 = 无来源单读权限 / 超过 200 张 → 两份都取不到
    const html = renderPage(seedClient({ me: FULL, orders: [ORDER] }));

    expect(html).toContain('<td>—</td>');
  });

  it('页面上没有「新建」按钮：C 单草稿由 E / N 完成时自动生成（D19 / D29）', () => {
    const html = renderPage(seedClient({ me: FULL, orders: [ORDER] }));

    expect(html).not.toContain('新建结算单');
    expect(html).not.toContain('无需手工新建（D29）');
  });

  it('无看价权限时金额与提成全部遮罩，且页面不出现已格式化金额（D78）', () => {
    const html = renderPage(seedClient({ me: meWith(['read']), orders: [ORDER] }));

    expect(html).toContain(MASKED_AMOUNT);
    expect(html).toContain('无看价权限');
    expect(html).not.toContain('¥');
    // 毛利率也不该露出 50.00%
    expect(html).not.toContain('50.00%');
  });

  it('列表行不再挂「确认结算」：整行点进详情，确认 / 撤销都在详情面板里', () => {
    const html = renderPage(seedClient({ me: FULL, orders: [ORDER] }));

    expect(html).toContain('class="r-row click"');
    expect(html).toContain('tabindex="0"');
    // 看不到毛利就确认结算等于闭眼签字，所以那个按钮必须在能看到构成的地方
    expect(html).not.toContain('>确认结算</button>');
  });

  it('空列表说明「别手工开单」的下一步，而不是只给一句暂无', () => {
    const html = renderPage(seedClient({ me: FULL, orders: [] }));

    expect(html).toContain('还没有结算单');
    expect(html).not.toContain('结算单会自动生成，无需手工新建');
    // C 单不手工新建：真空态也不给「新建」按钮，那会把人带到不存在的流程
    expect(html).not.toContain('>新建结算单<');
  });

  it('详情写明结算后可撤销、但不可冲正，错账走 R 退货（D2③ / D88）', () => {
    // 这句话原来挂在列表下方的说明里；重做后列表只留稿子的内容，口径落到详情面板
    //（真正发生确认 / 撤销的地方）。
    const pending = renderDetail();
    expect(pending).toContain('确认结算');
    expect(pending).not.toContain('不能冲正');
    expect(pending).not.toContain('D2③');

    // 撤销只在「已结算」才给（D88）
    const settled = renderDetail('已结算');
    expect(settled).toContain('撤销结算');
  });

  it('只持 settlement 权限时看不到提成比例配置入口（域不同，别拿结算权限冒充提成权限）', () => {
    const html = renderPage(seedClient({ me: meWith(['read', 'approve', 'view_price']), orders: [ORDER] }));

    expect(html).not.toContain('提成比例配置');
  });

  it('持 commission.read 时出现提成比例配置入口（入口默认收起，不抢结算单的位置）', () => {
    const html = renderPage(
      seedClient({ me: meWithCommission(['read']), orders: [ORDER] }),
    );

    expect(html).toContain('提成比例配置');
    // 收起态不该把面板内容渲染出来
    expect(html).not.toContain('一期只按人');
  });

  /** 四态（#337 v0.13）：三个状态行常驻，靠 `data-state` 让 CSS 决定谁显示。 */
  it('有数据时容器与 tbody 都是 filled，三个状态行仍常驻（交给 CSS 显隐）', () => {
    const html = renderPage(seedClient({ me: FULL, orders: [ORDER] }));

    expect(html).toContain('data-state="filled"');
    expect(html).toContain('st-tr st-loading');
    expect(html).toContain('st-tr st-error');
    expect(html).toContain('st-tr st-empty');
    // 数据行只带 r-row：带上 st-tr 会被 `tbody > tr.st-tr{display:none}` 整行吃掉（只有表头可见）
    expect(html).toContain('class="r-row click"');
    expect(html).not.toContain('st-tr r-row');
  });

  it('空列表时 data-state 切到 empty，状态行 colSpan 等于表头列数（10 列不塌）', () => {
    const html = renderPage(seedClient({ me: FULL, orders: [] }));

    expect(html).toContain('data-state="empty"');
    expect(html).toContain('colSpan="9"');
  });

  it('列表有「日期」列：财务要看这张凭证哪天生成的（到天，时分在详情）', () => {
    const html = renderPage(seedClient({ me: FULL, orders: [ORDER] }));

    expect(html).toContain('>日期<');
    expect(html).toContain('2026-11-08');
    expect(html).not.toContain('11-08 10:00');
  });

  it('状态徽标走 v0.13 语义档：待确认=bad、已结算=ok，不再是各页自拼的 Tailwind 底色', () => {
    const pending = renderPage(seedClient({ me: FULL, orders: [ORDER] }));
    const settled = renderPage(
      seedClient({ me: FULL, orders: [{ ...ORDER, status: '已结算' }] }),
    );

    expect(pending).toContain('st bad');
    expect(settled).toContain('st ok');
  });

  it('游标分页只给「上一批 / 下一批」，不画页码（C 单 ListQuery 没有 page/sort）', () => {
    const html = renderPage(seedClient({ me: FULL, orders: [ORDER] }));

    // 分页条始终画（照稿子），单批时两个箭头置灰；契约没有 page / sort，所以不画页码与排序
    expect(html).toContain('第 1 批');
    expect(html).toContain('aria-label="下一批" title="下一批" disabled=""');
    expect(html).not.toContain('data-sort');
  });

  it('列表卡是 v3.0 的 card list-card + .tw/.tf，页脚写「共 N 条」', () => {
    const html = renderPage(seedClient({ me: FULL, orders: [ORDER] }));

    expect(html).toContain('class="card list-card"');
    // `.tight`：C 单 10 列，常规内边距会把「操作」列顶出卡片（实测 1119 > 1135−padding）
    expect(html).toContain('class="tw"');
    expect(html).toContain('class="tf"');
    expect(html).toContain('共 1 条');
  });

  /**
   * 撤销结算（D88）的按钮在详情面板里，而详情面板只在 `detailId` 非空时渲染——
   * `renderToStaticMarkup` 的首屏里没有它，**这里测不到**。
   *
   * 所以本文件只留一条「文案别说反」的断言（结算后可撤销、但不能冲正），
   * 请求形状（`confirm: true` + `reason` + 强 `If-Match`）由
   * `settlements-api.test.ts` 的 `撤销结算（D88 / #288）` 覆盖。
   */
  it('详情写「可撤销但不能冲正」，不再说「不可取消」（D88 之后那半句过期了）', () => {
    const html = renderDetail('已结算');

    expect(html).toContain('撤销结算');
    expect(html).not.toContain('不能冲正');
    expect(html).not.toContain('不可冲正、不可取消');
  });
});

/**
 * 状态轨道：组件分支见 `components/OrderDetailUI.test.tsx`，这里只守接线。
 *
 * 结算单只有两站（`待确认 / 已结算`，D19），别照抄单据框架的三站流程。
 */
describe('结算单详情：状态轨道', () => {
  it('待确认：两站，当前站是「待确认」', () => {
    const html = renderDetail('待确认');

    expect(html).toContain('aria-label="单据流程"');
    expect(html).toContain('role="listitem" class="stp cur" aria-current="step">待确认');
    expect(html).toContain('>已结算</div>');
    expect(html.match(/role="listitem"/g)).toHaveLength(2);
  });

  it('已结算：前一站标 done，当前站是「已结算」', () => {
    const html = renderDetail('已结算');

    expect(html).toContain('role="listitem" class="stp done">待确认');
    expect(html).toContain('role="listitem" class="stp cur" aria-current="step">已结算');
  });
});

/**
 * 切公司（⑧）：上一家公司的游标 / 详情 / 提示 / 操作结果不能带到新公司。
 * SSR 测试不跑 effect，这里直接测切公司首屏重置的纯口径与异步回调守卫。
 */
describe('切公司首屏重置与异步作用域守卫', () => {
  it('切公司重置：游标回第一页、关详情、清 actionError 与 staleNotice', () => {
    const reset = settlementCompanySwitchState();

    expect(reset.cursors).toEqual([null]);
    expect(reset.pageIndex).toBe(0);
    expect(reset.detailId).toBeNull();
    expect(reset.actionError).toBeNull();
    expect(reset.staleNotice).toBeNull();
  });

  it('每次重置都给出新的游标数组，不共享可变引用', () => {
    const a = settlementCompanySwitchState();
    const b = settlementCompanySwitchState();

    expect(a.cursors).not.toBe(b.cursors);
    expect(a).not.toBe(b);
  });

  it('异步动作只在请求发出时的公司仍是当前公司时才允许落到 UI 上', () => {
    expect(isSameCompanyScope(COMPANY_ID, COMPANY_ID)).toBe(true);
    // 切到另一家公司：旧公司慢回来的详情 / 写操作回调必须丢弃
    expect(isSameCompanyScope(COMPANY_ID, '00000000-0000-4000-8000-000000000002')).toBe(false);
    // 从「某公司」切到「全部公司」：作用域也变了，同样丢弃旧回调
    expect(isSameCompanyScope(COMPANY_ID, '')).toBe(false);
    expect(isSameCompanyScope('', '')).toBe(true);
  });
});
