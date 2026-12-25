import type { InternalTradeOrder, InternalTradeOrderDetail, Product } from '@qingdan/contracts';
import { QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { createQueryClient } from '../../api/query';
import { employeeDirectoryKey } from '../../lib/employee-directory';
import { authKeys } from '../auth/auth-api';
import {
  DetailPanel,
  InternalTradeOrdersPage,
  confirmRevokeDispatch,
  openRevokeDispatch,
  revokeReasonError,
} from './InternalTradeOrdersPage';
import { createInternalTradesApi, internalTradeQueryKeys } from './internal-trades-api';

const FROM = '00000000-0000-4000-8000-000000000001';
const TO = '00000000-0000-4000-8000-000000000002';
const PRODUCT_ID = '00000000-0000-4000-8000-000000000101';
const BATCH_ID = '00000000-0000-4000-8000-000000000401';

const PRODUCT: Product = {
  id: PRODUCT_ID,
  tenantId: 't1',
  companyId: FROM,
  productNo: 'P-1001',
  name: '不锈钢合页 4寸',
  aliases: [],
  specification: '50/箱',
  unit: '箱',
  defaultSalePrice: '15.5',
  version: 1,
  createdAt: '2026-11-08T00:00:00.000Z',
  updatedAt: '2026-11-08T00:00:00.000Z',
};

const ORDER: InternalTradeOrder = {
  id: 'n1',
  tenantId: 't1',
  fromCompanyId: FROM,
  fromCompanyName: '演示公司',
  toCompanyId: TO,
  toCompanyName: '二公司',
  orderNo: 'N-0001-20261108-0001',
  status: '在途',
  handlerId: '01900000-0000-7000-8000-000000000021',
  lines: [
    {
      productId: PRODUCT_ID,
      batchIds: [BATCH_ID],
      qty: '10',
      unitPrice: '12.5',
      amount: '125',
    },
  ],
  internalPrice: '125',
  inTransitQty: '10',
  version: 2,
  createdAt: '2026-11-08T02:00:00.000Z',
  updatedAt: '2026-11-08T03:00:00.000Z',
};

interface TestMe {
  readonly employeeId: string;
  readonly tenantId: string;
  readonly displayName: string;
  readonly companyIds: readonly string[];
  readonly scope: readonly {
    readonly domain: 'internal_trade';
    readonly actions: readonly ('read' | 'create' | 'update' | 'delete' | 'ship' | 'approve')[];
  }[];
}

const OWNER: TestMe = {
  employeeId: 'e1',
  tenantId: 't1',
  displayName: '张明',
  companyIds: [FROM, TO],
  scope: [{ domain: 'internal_trade', actions: ['read', 'create', 'update', 'delete', 'ship', 'approve'] }],
};

/** 造不同权限的身份，避免把 `readonly ['read']` 这种字面量元组塞进上面的窄类型。 */
function meWith(
  actions: readonly ('read' | 'create' | 'update' | 'delete' | 'ship' | 'approve')[],
): TestMe {
  return { ...OWNER, scope: [{ domain: 'internal_trade', actions }] };
}

function seedClient(input: {
  readonly me: TestMe;
  readonly orders: readonly InternalTradeOrder[];
}): ReturnType<typeof createQueryClient> {
  const client = createQueryClient();
  client.setQueryData(authKeys.me, input.me);
  client.setQueryData(internalTradeQueryKeys.companies, {
    items: [
      { id: FROM, name: '演示公司', code: '0001' },
      { id: TO, name: '二公司', code: '0002' },
    ],
    nextCursor: null,
  });
  for (const companyId of [undefined, FROM, TO]) {
    client.setQueryData(internalTradeQueryKeys.products(companyId), {
      items: [PRODUCT],
      nextCursor: null,
    });
  }
  client.setQueryData(internalTradeQueryKeys.batches(''), { items: [], nextCursor: null });
  client.setQueryData(
    internalTradeQueryKeys.list({
      status: undefined,
      keyword: undefined,
      cursor: null,
      scope: undefined,
    }),
    { items: [...input.orders], nextCursor: null },
  );
  return client;
}

function renderPage(client: ReturnType<typeof createQueryClient>): string {
  return renderToStaticMarkup(
    <QueryClientProvider client={client}>
      <InternalTradeOrdersPage />
    </QueryClientProvider>,
  );
}

const DETAIL: InternalTradeOrderDetail = {
  ...ORDER,
  cancelable: { allowed: true, reason: null },
};

interface RenderDetailOptions {
  readonly canUpdate?: boolean;
  readonly canCancel?: boolean;
  readonly canReceive?: boolean;
  readonly canShip?: boolean;
  readonly isOwnOrder?: boolean;
  readonly revoking?: boolean;
  readonly revokeReason?: string;
  readonly revokeError?: string | null;
}

function buttonOf(html: string, label: string): string {
  const match = html.match(new RegExp(`<button[^>]*>${label}</button>`));
  if (!match) throw new Error(`未渲染按钮：${label}`);
  return match[0];
}

function renderDetail(order: InternalTradeOrderDetail, options: RenderDetailOptions = {}): string {
  const client = createQueryClient();
  // 姓名簿空表：详情面板回显经手人走 id 前缀兜底，不触发网络。
  client.setQueryData(employeeDirectoryKey, []);
  return renderToStaticMarkup(
    <QueryClientProvider client={client}>
      <DetailPanel
        order={order}
        products={[PRODUCT]}
        batches={[]}
        canUpdate={options.canUpdate ?? true}
        canCancel={options.canCancel ?? true}
        canReceive={options.canReceive ?? true}
        canShip={options.canShip ?? true}
        isOwnOrder={options.isOwnOrder ?? false}
        busy={false}
        receiveBusy={false}
        dispatchBusy={false}
        revokeBusy={false}
        revoking={options.revoking ?? false}
        revokeReason={options.revokeReason ?? ''}
        revokeError={options.revokeError ?? null}
        onClose={() => {}}
        onEdit={() => {}}
        onCancel={() => {}}
        onReceive={() => {}}
        onDispatch={() => {}}
        onStartRevoke={() => {}}
        onRevokeReasonChange={() => {}}
        onSubmitRevoke={() => {}}
        onCancelRevoke={() => {}}
      />
    </QueryClientProvider>,
  );
}

describe('内部交易单 N 页面', () => {
  it('列表渲染单号、对接公司、商品、金额、计价与状态', () => {
    const html = renderPage(seedClient({ me: OWNER, orders: [ORDER] }));

    expect(html).toContain('内部交易单 N');
    expect(html).toContain('N-0001-20261108-0001');
    expect(html).toContain('演示公司 → 二公司');
    // 「商品」列：明细只回 productId，靠商品簿换成名字（视觉稿也有这一列）。
    expect(html).toContain('不锈钢合页 4寸');
    // 「金额」= 行金额合计（10 × 12.5），不是内部价单价。
    // 列表口径照稿子 `money()`（D9 选项 B）：整数不补 .00，所以是 ¥125 不是 ¥125.00。
    expect(html).toContain('¥125');
    expect(html).not.toContain('¥125.00');
    // 「计价」是常量列：N 单只有内部价一种口径（D68① 手填，系统不算）。
    expect(html).toContain('>内部价<');
    expect(html).toContain('在途');
    // 「+」是 `svg.ic` 图标不是文本，按钮文案本身不带加号（照稿子 `head()`）
    expect(html).toContain('新建内部交易单');
    expect(html).toContain('class="btn pri"');
  });

  it('列表「商品」列：同一商品拆两行仍是一种货，不写「等 2 种」', () => {
    // 拆行是很常见的（一批一个批次），按行数算会把一单一种货说成两种。
    const split: InternalTradeOrder = {
      ...ORDER,
      lines: [ORDER.lines[0]!, { ...ORDER.lines[0]!, qty: '5', amount: '62.5' }],
    };
    const html = renderPage(seedClient({ me: OWNER, orders: [split] }));

    expect(html).toContain('不锈钢合页 4寸');
    expect(html).not.toContain('等 2 种');
    // 数量仍按行合计（10 + 5）。
    expect(html).toContain('>15<');
  });

  it('列表的日期列到天、分隔符是连字符（稿子这一列只写日期）', () => {
    const html = renderPage(seedClient({ me: OWNER, orders: [ORDER] }));

    expect(html).toContain('2026-11-08');
    expect(html).not.toContain('11-08 10:00');
    // 在途量已从列表移到详情：列表里「在途」状态已经说明货在路上，具体锁多少在详情看。
    expect(html).not.toContain('>在途量<');
  });

  it('「在途」单据渲染「到货确认」按钮，已完成 / 已取消不渲染（#211 口径变更）', () => {
    // #211 起契约补充了 internal_trade.order.receive 端点（D31 / D68③），
    // 前端从「故意不画到货确认按钮」改为「仅在途可点」。发货 / 撤销发货接入后，
    // 在途显示的是「撤销发货」，仍然不显示「发货」。
    const inTransit = renderDetail(DETAIL);
    expect(inTransit).toContain('>到货确认<');
    expect(inTransit).not.toContain('>发货<');

    const completed = renderDetail({ ...DETAIL, status: '已完成' });
    expect(completed).not.toContain('>到货确认<');

    const cancelled = renderDetail({ ...DETAIL, status: '已取消' });
    expect(cancelled).not.toContain('>到货确认<');
  });

  it('「进行中」渲染「发货」，「在途」渲染「撤销发货」且不渲染「发货」', () => {
    const inProgress = renderDetail({ ...DETAIL, status: '进行中' });
    expect(inProgress).toContain('>发货<');
    expect(inProgress).not.toContain('>撤销发货<');

    const inTransit = renderDetail(DETAIL);
    expect(inTransit).toContain('>撤销发货<');
    expect(inTransit).not.toContain('>发货<');
  });

  it('「已完成」「已取消」两个发货按钮都不渲染，并给一句状态原因', () => {
    const completed = renderDetail({ ...DETAIL, status: '已完成' });
    expect(completed).not.toContain('>发货<');
    expect(completed).not.toContain('>撤销发货<');
    expect(completed).toContain('不能再发货或撤销发货');

    const cancelled = renderDetail({ ...DETAIL, status: '已取消' });
    expect(cancelled).not.toContain('>发货<');
    expect(cancelled).not.toContain('>撤销发货<');
    expect(cancelled).toContain('不能发货或撤销发货');
  });

  it('没有 internal_trade.approve 时「到货确认」禁用并写明缺哪个权限点（D86）', () => {
    // 到货确认会把批次转司并生成结算草稿，按 D86 走 approve，不再借用 update：
    // 能改单不等于能把货收进自己公司。
    const html = renderDetail(DETAIL, { canReceive: false });
    expect(html).toContain('>到货确认<');
    expect(html).toContain('当前身份没有 internal_trade.approve 权限');
    expect(html).toContain('disabled');

    const allowed = renderDetail(DETAIL);
    expect(allowed).not.toContain('当前身份没有 internal_trade.approve 权限');
  });
  it('没有 internal_trade.ship 时不渲染「发货」/「撤销发货」（权限断言）', () => {
    const inProgress = renderDetail({ ...DETAIL, status: '进行中' }, { canShip: false });
    expect(inProgress).not.toContain('>发货<');

    const inTransit = renderDetail(DETAIL, { canShip: false });
    expect(inTransit).not.toContain('>撤销发货<');
  });

  it('D106 经手人本人：无 update/delete/approve/ship 权限点，进行中仍可改单、发货、取消', () => {
    const html = renderDetail(
      { ...DETAIL, handlerId: 'e1', status: '进行中' },
      {
        canUpdate: false,
        canCancel: false,
        canReceive: false,
        canShip: false,
        isOwnOrder: true,
      },
    );

    expect(buttonOf(html, '修改')).not.toContain('disabled');
    expect(buttonOf(html, '发货')).not.toContain('disabled');
    expect(buttonOf(html, '取消单据')).not.toContain('disabled');
    expect(html).not.toContain('>撤销发货<');
  });

  it('D106 经手人本人：无 approve/ship 权限点，在途仍可到货确认与撤销发货，但改单仍被状态挡住', () => {
    const html = renderDetail(
      { ...DETAIL, handlerId: 'e1', status: '在途' },
      {
        canUpdate: false,
        canCancel: false,
        canReceive: false,
        canShip: false,
        isOwnOrder: true,
      },
    );

    expect(buttonOf(html, '修改')).toContain('disabled');
    expect(buttonOf(html, '到货确认')).not.toContain('disabled');
    expect(buttonOf(html, '撤销发货')).not.toContain('disabled');
    expect(html).not.toContain('>发货<');
  });

  it('非经手人且无任何权限点：所有动作禁用或不渲染', () => {
    const html = renderDetail(
      { ...DETAIL, handlerId: 'someone-else', status: '进行中' },
      {
        canUpdate: false,
        canCancel: false,
        canReceive: false,
        canShip: false,
        isOwnOrder: false,
      },
    );

    expect(buttonOf(html, '修改')).toContain('disabled');
    expect(buttonOf(html, '取消单据')).toContain('disabled');
    expect(html).not.toContain('>发货<');
    expect(html).not.toContain('>撤销发货<');

    const inTransit = renderDetail(
      { ...DETAIL, handlerId: 'someone-else', status: '在途' },
      {
        canUpdate: false,
        canCancel: false,
        canReceive: false,
        canShip: false,
        isOwnOrder: false,
      },
    );
    expect(buttonOf(inTransit, '到货确认')).toContain('disabled');
    expect(inTransit).not.toContain('>撤销发货<');
  });

  it('发货不能借 update：仅有 update scope 的非经手人看不到「发货」', () => {
    const html = renderDetail(
      { ...DETAIL, handlerId: 'someone-else', status: '进行中' },
      { canUpdate: true, canShip: false, isOwnOrder: false },
    );

    expect(buttonOf(html, '修改')).not.toContain('disabled');
    expect(html).not.toContain('>发货<');
    expect(html).not.toContain('>撤销发货<');
  });

  it('状态边界仍生效：已完成即使本人且四权限点齐全也不可改/发/收/取消', () => {
    const html = renderDetail(
      {
        ...DETAIL,
        handlerId: 'e1',
        status: '已完成',
        cancelable: { allowed: false, reason: 'already_completed' },
      },
      { isOwnOrder: true },
    );

    expect(buttonOf(html, '修改')).toContain('disabled');
    expect(buttonOf(html, '取消单据')).toContain('disabled');
    expect(html).not.toContain('>发货<');
    expect(html).not.toContain('>撤销发货<');
    expect(html).not.toContain('>到货确认<');
  });

  it('点开「撤销发货」只展开原因输入区（不发请求），确认按钮才提交', () => {
    const closed = renderDetail(DETAIL);
    expect(closed).toContain('>撤销发货<');
    expect(closed).not.toContain('撤销原因（必填）');
    expect(closed).not.toContain('>确认撤销<');

    // 第一步只把单号写进草稿，不产生任何请求。
    expect(openRevokeDispatch(DETAIL)).toEqual({ orderId: DETAIL.id });

    const opened = renderDetail(DETAIL, { revoking: true });
    expect(opened).toContain('撤销原因（必填）');
    expect(opened).toContain('>确认撤销<');
    expect(opened).toContain('不转司');
  });

  it('撤销原因为空 / 全是空白时提交被拦下，不发请求', () => {
    expect(revokeReasonError('')).toContain('必须填写原因');
    expect(revokeReasonError('   ')).toContain('必须填写原因');
    expect(revokeReasonError('x'.repeat(201))).toContain('不能超过 200 字');
    expect(confirmRevokeDispatch(DETAIL, '   ')).toEqual({
      error: '撤销发货必须填写原因，本次未提交。',
    });

    // 校验失败时页面只把 revokeError 显示在输入区，不会走到 mutation。
    const opened = renderDetail(DETAIL, { revoking: true, revokeError: revokeReasonError('') });
    expect(opened).toContain('撤销发货必须填写原因');
  });

  it('填了原因提交时以 { confirm: true, reason } 与 If-Match 调 /dispatch-revoke', async () => {
    const post = vi.fn().mockResolvedValue({});
    const client = { post } as unknown as Parameters<typeof createInternalTradesApi>[0];
    const api = createInternalTradesApi(client);

    const confirmed = confirmRevokeDispatch(DETAIL, '  批次锁错  ');
    if (!('input' in confirmed)) throw new Error('期望校验通过');
    expect(confirmed.input.reason).toBe('批次锁错');

    await api.dispatchRevoke(
      confirmed.input.order.id,
      confirmed.input.order.version,
      confirmed.input.reason,
    );

    expect(post).toHaveBeenCalledWith(
      '/internal-trade-orders/n1/dispatch-revoke',
      { confirm: true, reason: '批次锁错' },
      { headers: { 'If-Match': '"2"' } },
    );
  });

  it('列表行不再挂按钮：整行点进详情，动作都在详情面板里（稿子 tr.r-row.click）', () => {
    const html = renderPage(seedClient({ me: OWNER, orders: [ORDER] }));

    expect(html).toContain('class="r-row click"');
    expect(html).toContain('tabindex="0"');
    for (const label of ['编辑', '取消', '发货', '到货确认']) {
      expect(html).not.toContain(`>${label}</button>`);
    }
    // 「在途」单的编辑与取消在详情里禁用（D68②：只有进行中能改单）。
    const detail = renderDetail(DETAIL);
    expect(detail).toContain('>修改<');
    expect(detail).toContain('disabled');
  });

  it('无 create 权限时说清缺哪个 scope，空列表给下一步', () => {
    const html = renderPage(
      seedClient({
        me: meWith(['read']),
        orders: [],
      }),
    );

    expect(html).toContain('需要 internal_trade.create');
    expect(html).toContain('还没有内部交易单');
  });

  it('新建按钮仍只认 internal_trade.create：其它动作权限再多也不能开单', () => {
    const html = renderPage(
      seedClient({
        me: meWith(['read', 'update', 'delete', 'ship', 'approve']),
        orders: [ORDER],
      }),
    );

    expect(html).toContain('disabled="" title="需要 internal_trade.create 权限"');
  });

  it('「计价」列说明内部价是手填的，系统不自动算（D68①）', () => {
    const html = renderPage(seedClient({ me: OWNER, orders: [ORDER] }));

    // 常量列没有数值可看，口径只能挂在 title 上——鼠标停一下就知道为什么这里不写钱数。
    expect(html).toContain('内部价由制单人手填，系统不自动算（D68①）');
    expect(html).toContain('D68①');
  });

  it('状态统计片恒列四档（D10），一次装下全部时把条数画进 <b>', () => {
    // 只来一张「在途」的单：片**不跟着数据裁剪**——滤掉某一档后其余档若从界面消失，
    // 用户只能先点回「全部」才能切，而且看着像「这类单一张都没有」（D10）。
    const html = renderPage(seedClient({ me: OWNER, orders: [ORDER] }));

    expect(html).toContain('在途<b>1</b>');
    for (const state of ['进行中', '已完成', '已取消']) {
      expect(html).toContain(`${state}<b>0</b>`);
    }
    expect(html).toContain('全部<b>1</b>');
    // N 单没有「已结算」这种单据框架里不存在的状态
    expect(html).not.toContain('已结算<');
  });

  /**
   * 四态（#337 v0.13）：DOM 里三个状态行**常驻**，靠 `data-state` 让 CSS 决定谁显示。
   * 这条测试盯着「别改回 `{rows.length === 0 ? … : …}`」——那样列数会塌、样式也拿不到。
   */
  it('有数据时容器与 tbody 都是 filled，三个状态行仍常驻（交给 CSS 显隐）', () => {
    const html = renderPage(seedClient({ me: OWNER, orders: [ORDER] }));

    expect(html).toContain('data-state="filled"');
    expect(html).toContain('st-tr st-loading');
    expect(html).toContain('st-tr st-error');
    expect(html).toContain('st-tr st-empty');
    // 数据行只带 r-row：带上 st-tr 会被 `tbody > tr.st-tr{display:none}` 整行吃掉（只有表头可见）
    expect(html).toContain('class="r-row click"');
    expect(html).not.toContain('st-tr r-row');
  });

  it('空列表时 data-state 切到 empty，状态行 colSpan 等于表头列数（9 列不塌）', () => {
    const html = renderPage(seedClient({ me: OWNER, orders: [] }));

    expect(html).toContain('data-state="empty"');
    expect(html).toContain('colSpan="9"');
    expect(html).toContain('还没有内部交易单');
  });

  /** 游标分页没有总页数：只给「上一批 / 下一批」，不许画页码（D95 的例外情况）。 */
  it('单批数据也画分页条，两个箭头置灰（照稿子：页脚右边不空着）', () => {
    const html = renderPage(seedClient({ me: OWNER, orders: [ORDER] }));

    // 稿子的 `.tf` 一直有分页条；游标模式没有页码，只写「第 N 批」+ 两个箭头
    expect(html).toContain('第 1 批');
    expect(html).toContain('aria-label="上一批" title="上一批" disabled=""');
    expect(html).toContain('aria-label="下一批" title="下一批" disabled=""');
    // 仍然是游标分页：不画页码
    expect(html).not.toContain('页</span>');
  });

  it('列表卡是 v3.0 的 card list-card + .tw/.tf（页脚在非 filled 态自动收起翻页）', () => {
    const html = renderPage(seedClient({ me: OWNER, orders: [ORDER] }));

    expect(html).toContain('class="card list-card"');
    expect(html).toContain('class="tw"');
    expect(html).toContain('class="tf"');
    // 单批：写条数 + 置灰的分页条；非 filled 态由 CSS 只藏分页那一块（`.tf .pager`）
    expect(html).toContain('共 1 条');
    expect(html).toContain('aria-label="下一批"');
  });

  it('详情面板用单据信息网格 + 明细表 tfoot 合计（v0.13 单据详情版式）', () => {
    const html = renderDetail(DETAIL);

    expect(html).toContain('内部交易单');
    expect(html).toContain('内部价');
    expect(html).toContain('在途量');
    expect(html).toContain('共 1 行 · 数量合计 10');
    expect(html).toContain('¥125.00');
    // 状态徽标走 v0.13 的 `.st` 语义档，「在途」是 transit
    expect(html).toContain('st transit');
  });
});

/** 状态轨道：组件分支见 `components/OrderDetailUI.test.tsx`，这里只守接线。 */
describe('内部交易单详情：状态轨道', () => {
  it('在途：前一站标 done，当前站是「在途」', () => {
    const html = renderDetail({ ...DETAIL, status: '在途' });

    expect(html).toContain('aria-label="单据流程"');
    expect(html).toContain('role="listitem" class="stp done">进行中');
    expect(html).toContain('role="listitem" class="stp cur" aria-current="step">在途');
    expect(html).toContain('>已完成</div>');
  });

  it('已取消：取消是支路终态，轨道整条不标当前站', () => {
    const html = renderDetail({ ...DETAIL, status: '已取消' });

    expect(html).toContain('aria-label="单据流程"');
    expect(html).not.toContain('stp cur');
    expect(html).not.toContain('aria-current');
  });
});
