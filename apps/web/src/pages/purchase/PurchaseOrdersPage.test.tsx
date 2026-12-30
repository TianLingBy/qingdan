import type {
  Product,
  PurchaseOrder,
  PurchaseOrderDetail,
  PurchaseOrderStatus,
} from '@qingdan/contracts';
import { QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { createQueryClient } from '../../api/query';
import { authKeys } from '../auth/auth-api';
import {
  DetailPanel,
  NewSupplierInlineForm,
  OrderForm,
  PurchaseOrdersPage,
  feeAmountOf,
  lineDraftFromDetail,
  linePayloadFromDraft,
  validateDraft,
} from './PurchaseOrdersPage';
import { CANDIDATE_PAGE_SIZE } from '../reversals/candidate-state';
import { MASKED_AMOUNT, purchaseQueryKeys } from './purchase-api';
import type { ProductCatalogView } from './PurchaseOrdersPage';

const COMPANY_ID = '00000000-0000-4000-8000-000000000001';
const PRODUCT_ID = '00000000-0000-4000-8000-000000000101';
const SUPPLIER_ID = '00000000-0000-4000-8000-000000000201';

const PRODUCT: Product = {
  id: PRODUCT_ID,
  tenantId: 't1',
  companyId: COMPANY_ID,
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

const ORDER: PurchaseOrder = {
  id: 'o1',
  tenantId: 't1',
  companyId: COMPANY_ID,
  orderNo: 'A-BJ01-20261108-0001',
  supplierId: SUPPLIER_ID,
  supplierName: '宁波塑料厂',
  status: '进行中',
  handlerId: 'e1',
  lines: [{ lineNo: 1, productId: PRODUCT_ID, qty: '500', unitPrice: '8.6', amount: '4300' }],
  fees: [{ feeName: '运费', qty: '1', unitPrice: '100', amount: '100', remark: null }],
  goodsAmount: '4300',
  feeAmount: '100',
  totalAmount: '4400',
  version: 3,
  createdAt: '2026-11-08T02:00:00.000Z',
  updatedAt: '2026-11-08T03:00:00.000Z',
};

const ME_WITH_PRICE = {
  employeeId: 'e1',
  tenantId: 't1',
  displayName: '张明',
  companyIds: [COMPANY_ID],
  scope: [
    { domain: 'purchase', actions: ['read', 'create', 'update', 'delete', 'view_price'] },
    { domain: 'product', actions: ['read', 'create'] },
  ],
};

function seedClient(input: {
  readonly me: typeof ME_WITH_PRICE;
  readonly orders: readonly PurchaseOrder[];
  /** 页码模式的总条数（D95）：不传就按本页行数算，即「只有一页」。 */
  readonly total?: number;
}): ReturnType<typeof createQueryClient> {
  const client = createQueryClient();
  client.setQueryData(authKeys.me, input.me);
  client.setQueryData(
    purchaseQueryKeys.productCandidates(COMPANY_ID, {
      keyword: '',
      cursor: null,
      limit: CANDIDATE_PAGE_SIZE,
    }),
    { items: [PRODUCT], nextCursor: null },
  );
  client.setQueryData(purchaseQueryKeys.suppliers, { items: [], nextCursor: null });
  client.setQueryData(
    purchaseQueryKeys.list({
      companyId: undefined,
      supplierId: undefined,
      status: undefined,
      keyword: undefined,
      page: 1,
      pageSize: 20,
      sort: 'createdAt',
      order: 'desc',
    }),
    {
      items: [...input.orders],
      total: input.total ?? input.orders.length,
      page: 1,
      pageSize: 20,
      nextCursor: null,
    },
  );
  return client;
}

function renderPage(client: ReturnType<typeof createQueryClient>): string {
  return renderToStaticMarkup(
    <QueryClientProvider client={client}>
      <PurchaseOrdersPage />
    </QueryClientProvider>,
  );
}

const DETAIL_BASE: PurchaseOrderDetail = {
  ...ORDER,
  cancelable: { allowed: true, reason: null },
};

interface DetailOpts {
  readonly status?: PurchaseOrderStatus;
  readonly canUpdate?: boolean;
  readonly canViewPrice?: boolean;
  /** 到货确认 / 完成：都是 `purchase.approve`。 */
  readonly canApprove?: boolean;
  /** 发货 / 撤销发货：`purchase.ship`。 */
  readonly canShip?: boolean;
  readonly canCancel?: boolean;
  readonly isOwnOrder?: boolean;
  readonly revoking?: boolean;
  readonly revokeError?: string | null;
  readonly cancelable?: PurchaseOrderDetail['cancelable'];
}

/** 详情面板的静态渲染（本仓 Web 测试不带 jsdom，只能断言 SSR HTML）。 */
function renderDetail(opts: DetailOpts = {}): string {
  return renderToStaticMarkup(
    <DetailPanel
      order={{
        ...DETAIL_BASE,
        status: opts.status ?? '进行中',
        cancelable: opts.cancelable ?? DETAIL_BASE.cancelable,
      }}
      products={[PRODUCT]}
      handlerLabel="张明"
      canCancel={opts.canCancel ?? true}
      isOwnOrder={opts.isOwnOrder ?? false}
      canceling={false}
      canComplete={opts.canApprove ?? true}
      completing={false}
      canUpdate={opts.canUpdate ?? true}
      canViewPrice={opts.canViewPrice ?? true}
      canShip={opts.canShip ?? true}
      canApprove={opts.canApprove ?? true}
      shipping={false}
      receiving={false}
      revoking={opts.revoking ?? false}
      revokeBusy={false}
      revokeReason=""
      revokeError={opts.revokeError ?? null}
      onClose={() => {}}
      onEdit={() => {}}
      onCancel={() => {}}
      onComplete={() => {}}
      onShip={() => {}}
      onReceive={() => {}}
      onStartRevoke={() => {}}
      onRevokeReasonChange={() => {}}
      onCancelRevoke={() => {}}
      onSubmitRevoke={() => {}}
    />,
  );
}

/** 取某个按钮的标签，用于断言它是否置灰（只能认 `disabled` 属性，class 里也有 `disabled:`）。 */
function buttonMarkup(html: string, label: string): string {
  return new RegExp(`<button[^>]*>${label}</button>`).exec(html)?.[0] ?? '';
}

describe('采购单 A 页面', () => {
  it('列表渲染单号、供应商、物料名、货款、状态与经手人', () => {
    const html = renderPage(seedClient({ me: ME_WITH_PRICE, orders: [ORDER] }));

    expect(html).toContain('采购单 A');
    expect(html).toContain('A-BJ01-20261108-0001');
    expect(html).toContain('宁波塑料厂');
    // 明细只有 productId：商品名靠主数据映射，映射不到才降级成短 id
    expect(html).toContain('不锈钢合页 4寸');
    // 列表口径照稿子 money()：整数金额不补 .00（稿子写 ¥8,600）
    expect(html).toContain('¥4,300');
    expect(html).not.toContain('¥4,300.00');
    expect(html).toContain('进行中');
    // 稿子列表是 8 列：单号 / 供应商 / 物料 / 数量 / 金额 / 状态 / 负责人 / 日期。
    // 经手人在列表里以「负责人」列出现（以前塞在详情里，少了这一列）。
    expect(html).toContain('<th>负责人</th>');
    expect(html).toContain('>日期</th>');
    // 页头两个按钮按稿子 `head()`（`design/v3.0/index.html` L1637）：导出在前、新建在后，
    // 新建是 `btn pri`，图标走 `<Icon />`（稿子是 `<svg class="ic"><use href="#i-plus">`）
    expect(html).toContain('导出 CSV');
    expect(html).toMatch(/class="btn pri"[\s\S]*?新建采购单/);
  });

  it('无 export 权限时「导出 CSV」禁用并写明需要 purchase.export（F1）', () => {
    const noExportHtml = renderPage(
      seedClient({
        me: { ...ME_WITH_PRICE, scope: [{ domain: 'purchase', actions: ['read'] }] },
        orders: [ORDER],
      }),
    );
    const noExportBtn = /<button[^>]*>[\s\S]*?导出 CSV<\/button>/.exec(noExportHtml)?.[0] ?? '';
    expect(noExportBtn).toContain('disabled');
    expect(noExportBtn).toContain('需要 purchase.export 权限');

    const withExportHtml = renderPage(
      seedClient({
        me: { ...ME_WITH_PRICE, scope: [{ domain: 'purchase', actions: ['read', 'export'] }] },
        orders: [ORDER],
      }),
    );
    const withExportBtn = /<button[^>]*>[\s\S]*?导出 CSV<\/button>/.exec(withExportHtml)?.[0] ?? '';
    expect(withExportBtn).not.toContain('disabled');
  });

  it('无看价权限时金额全遮罩，且不把 null 当 0（D79）', () => {
    const masked: PurchaseOrder = {
      ...ORDER,
      lines: ORDER.lines.map((line) => ({ ...line, unitPrice: null, amount: null })),
      fees: ORDER.fees.map((fee) => ({ ...fee, unitPrice: null, amount: null })),
      goodsAmount: null,
      feeAmount: null,
      totalAmount: null,
    };
    const html = renderPage(
      seedClient({
        me: {
          ...ME_WITH_PRICE,
          scope: [{ domain: 'purchase', actions: ['read'] }],
        },
        orders: [masked],
      }),
    );

    expect(html).toContain(MASKED_AMOUNT);
    expect(html).toContain('当前账号无看价权限');
    // 关键断言：遮罩页面里不能出现任何已格式化的金额
    expect(html).not.toContain('¥');
    expect(html).not.toContain('¥0.00');
  });

  it('无 create 权限时页面直说为什么不能建单，而不是画个灰按钮一了百了', () => {
    const html = renderPage(
      seedClient({
        me: { ...ME_WITH_PRICE, scope: [{ domain: 'purchase', actions: ['read'] }] },
        orders: [],
      }),
    );

    expect(html).toContain('需要 purchase.create');
    expect(html).toContain('还没有采购单');
  });

  it('空列表给出明确空态与下一步（文案取自稿子 EMPTY[\'purchase-orders\']）', () => {
    const html = renderPage(seedClient({ me: ME_WITH_PRICE, orders: [] }));
    expect(html).toContain('还没有采购单');
    expect(html).not.toContain('到货确认时自动建批次并锁价');
    // 空态的主行动照稿子 `emptyAction()`：`btn pri` + 「新建采购单」
    expect(html).toMatch(/class="btn pri"[\s\S]*?新建采购单/);
  });

  it('负责人是自己时缀「（我）」，别人的单不缀（稿子 who()）', () => {
    // 稿子 `who = h => h + (h === R().name ? '（我）' : '')`（design/v3.0/index.html L1018）。
    // 一张表里三个人名，不标「我」就得靠记 id 才知道哪张是自己的。
    // 种子没带员工目录，姓名回退成短 id（`shortIdLabel`），所以这里断言 id 形态。
    const mine = renderPage(seedClient({ me: ME_WITH_PRICE, orders: [ORDER] }));
    expect(mine).toMatch(/e1（我）/);

    const others = renderPage(
      seedClient({ me: ME_WITH_PRICE, orders: [{ ...ORDER, handlerId: 'e9' }] }),
    );
    expect(others).not.toContain('（我）');
  });

  it('数据行带 `--i` 递增索引（稿子的逐行淡入延迟）', () => {
    // `tbody tr { animation-delay: calc(var(--i, 0) * 28ms) }` 读的就是这个变量。
    // 少了它十行同时出现，入场是「整片闪一下」而不是稿子的阶梯淡入。
    const html = renderPage(
      seedClient({
        me: ME_WITH_PRICE,
        orders: [
          { ...ORDER, id: 'o1', orderNo: 'A-0001' },
          { ...ORDER, id: 'o2', orderNo: 'A-0002' },
        ],
      }),
    );
    expect(html).toContain('--i:0');
    expect(html).toContain('--i:1');
  });

  it('状态统计片恒列四档（D10）—— 筛过一档也不能让其余档从界面消失', () => {
    // 稿子按「数据里出现过哪些状态」裁剪，是因为它拿的是未筛选的整份数据；
    // 我们的 rows 是「当前查询结果的一页」，照搬裁剪会把别的档抹掉。
    const html = renderPage(seedClient({ me: ME_WITH_PRICE, orders: [ORDER] }));
    const chips = /<div class="chips"[^>]*>([\s\S]*?)<\/div>/.exec(html)?.[1] ?? '';
    for (const label of ['全部', '进行中', '在途', '已完成', '已取消']) {
      expect(chips).toContain(label);
    }
  });

  it('一页装下全部时才画条数（D10）；翻页态下不画，免得把本页当成全量', () => {
    const single = renderPage(seedClient({ me: ME_WITH_PRICE, orders: [ORDER], total: 1 }));
    expect(/<div class="chips"[^>]*>([\s\S]*?)<\/div>/.exec(single)?.[1]).toContain('<b>1</b>');

    // total 40 > 本页 1 行：还有别的页，任何「N 张」写法都会被读成全量。
    const paged = renderPage(seedClient({ me: ME_WITH_PRICE, orders: [ORDER], total: 40 }));
    const chips = /<div class="chips"[^>]*>([\s\S]*?)<\/div>/.exec(paged)?.[1] ?? '';
    expect(chips).not.toContain('<b>');
    expect(chips).toContain('已完成');
  });
});

describe('采购单详情「完成」入口（D94 起权限是 purchase.approve）', () => {
  it('进行中的单据渲染「完成采购单」按钮，且可点', () => {
    const html = renderDetail({ status: '进行中' });
    expect(html).toContain('完成采购单');
    expect(buttonMarkup(html, '完成采购单')).not.toContain('disabled=""');
  });

  it('已完成 / 已取消 / 在途的单据完成按钮置灰，不可点', () => {
    for (const status of ['已完成', '已取消', '在途'] as const) {
      expect(buttonMarkup(renderDetail({ status }), '完成采购单')).toContain('disabled=""');
    }
  });

  it('缺 purchase.approve：「完成」置灰并说清是审批动作，不再写 purchase.update', () => {
    // D94 把 `purchase.order.complete` 从 `update` 摘到了 `approve`：
    // 能改单不再自动能入库。提示必须跟着改，否则别人照着去配 `purchase.update`。
    const html = renderDetail({ canApprove: false, canUpdate: true });
    expect(buttonMarkup(html, '完成采购单')).toContain('disabled=""');
    expect(html).toContain('当前身份没有 purchase.approve 权限');
  });

  it('在途时「完成」给出下一步（去点到货确认），不是一句「状态不对」', () => {
    const html = renderDetail({ status: '在途' });
    expect(html).toContain('请点「到货确认」入库');
  });
});

describe('采购单详情「编辑」入口的三态（#261 同型缺陷）', () => {
  it('有 update + 看价 + 进行中：编辑可点，无置灰理由文案', () => {
    const html = renderDetail();
    expect(buttonMarkup(html, '编辑')).not.toContain('disabled=""');
    expect(html).not.toContain('purchase.update 权限');
  });

  it('缺 purchase.update：编辑置灰，并说明缺哪个权限点', () => {
    const html = renderDetail({ canUpdate: false });
    expect(buttonMarkup(html, '编辑')).toContain('disabled=""');
    expect(html).toContain('当前身份没有 purchase.update 权限');
  });

  it('有 update 但无看价：编辑置灰，并说明看不到单价没法改单', () => {
    const html = renderDetail({ canViewPrice: false });
    expect(buttonMarkup(html, '编辑')).toContain('disabled=""');
    expect(html).toContain('无看价权限');
    expect(html).toContain('purchase.view_price');
  });

  it('权限都够但单据已完成：编辑置灰，理由是状态而不是权限', () => {
    const html = renderDetail({ status: '已完成' });
    expect(buttonMarkup(html, '编辑')).toContain('disabled=""');
    expect(html).toContain('只有「进行中」的采购单能编辑，当前是「已完成」');
    expect(html).not.toContain('当前身份没有 purchase.update 权限');
  });

  it('D106 经手人本人：无任何权限点，进行中仍可编辑 / 发货 / 完成 / 取消', () => {
    const html = renderDetail({
      canUpdate: false,
      canApprove: false,
      canShip: false,
      canCancel: false,
      isOwnOrder: true,
    });
    expect(buttonMarkup(html, '编辑')).not.toContain('disabled=""');
    expect(buttonMarkup(html, '发货')).not.toContain('disabled=""');
    expect(buttonMarkup(html, '完成采购单')).not.toContain('disabled=""');
    expect(buttonMarkup(html, '取消采购单')).not.toContain('disabled=""');
    expect(html).not.toContain('当前身份没有 purchase.update 权限');
    expect(html).not.toContain('当前身份没有 purchase.ship 权限');
  });

  it('D106 非经手人且无权限点：编辑 / 发货 / 完成 / 取消仍全部禁用', () => {
    const html = renderDetail({
      canUpdate: false,
      canApprove: false,
      canShip: false,
      canCancel: false,
      isOwnOrder: false,
    });
    expect(buttonMarkup(html, '编辑')).toContain('disabled=""');
    expect(buttonMarkup(html, '发货')).toContain('disabled=""');
    expect(buttonMarkup(html, '完成采购单')).toContain('disabled=""');
    expect(buttonMarkup(html, '取消采购单')).toContain('disabled=""');
  });
});

describe('采购单详情 D94 在途三态（#332）', () => {
  it('进行中且无 purchase.ship：发货按钮置灰，文案与 title 都点名权限', () => {
    const html = renderDetail({ status: '进行中', canShip: false });
    const button = buttonMarkup(html, '发货');
    expect(button).toContain('disabled=""');
    expect(button).toContain('purchase.ship');
    expect(html).toContain('当前身份没有 purchase.ship 权限');
  });

  it('进行中且有 purchase.ship：发货可点，且此时没有到货确认 / 撤销发货', () => {
    const html = renderDetail({ status: '进行中', canShip: true });
    expect(buttonMarkup(html, '发货')).not.toContain('disabled=""');
    expect(html).not.toContain('到货确认');
    expect(html).not.toContain('撤销发货');
  });

  it('在途：发货消失，到货确认与撤销发货出现', () => {
    const html = renderDetail({ status: '在途' });
    expect(buttonMarkup(html, '发货')).toBe('');
    expect(html).toContain('到货确认');
    expect(html).toContain('撤销发货');
  });

  it('在途且无 purchase.approve：到货确认置灰，说清是审批动作', () => {
    const html = renderDetail({ status: '在途', canApprove: false });
    const button = buttonMarkup(html, '到货确认');
    expect(button).toContain('disabled=""');
    expect(button).toContain('purchase.approve');
    expect(html).toContain('到货确认是审批动作');
  });

  it('在途且无 purchase.ship：撤销发货置灰（与发货同权限点）', () => {
    const html = renderDetail({ status: '在途', canShip: false, canApprove: true });
    const button = buttonMarkup(html, '撤销发货');
    expect(button).toContain('disabled=""');
    expect(button).toContain('purchase.ship');
  });

  it('撤销输入区展开后：原因框在，且服务端没给原因前不发请求（提示文字在）', () => {
    const html = renderDetail({ status: '在途', revoking: true });
    expect(html).toContain('撤销原因（必填，会记审计）');
    expect(html).toContain('确认撤销');
  });

  it('撤销原因为空时的提示由 revokeReasonError 给出（纯函数，见 ship-flow 测试）', () => {
    const html = renderDetail({ status: '在途', revoking: true, revokeError: '撤销发货必须填写原因，本次未提交。' });
    expect(html).toContain('撤销发货必须填写原因');
  });
});

describe('采购单开单前校验', () => {
  const validLine = { productId: PRODUCT_ID, qty: '500', unitPrice: '8.6' };

  it('供应商、明细、数量单价都是硬门槛', () => {
    expect(validateDraft('', [], [])).toContain('请选择供应商');
    expect(validateDraft(SUPPLIER_ID, [], [])).toContain('采购单至少 1 行商品明细');
    expect(validateDraft(SUPPLIER_ID, [{ productId: '', qty: '', unitPrice: '' }], [])).toEqual(
      expect.arrayContaining([
        '第 1 行商品：请选择商品',
        '第 1 行商品：数量必须是非负数字（最多 6 位小数）',
        '第 1 行商品：单价必须是非负数字',
      ]),
    );
    expect(validateDraft(SUPPLIER_ID, [{ ...validLine, qty: '0' }], [])).toContain(
      '第 1 行商品：数量必须大于 0',
    );
  });

  it('费用金额不得为负，最低 0（D83：D39 的负数口径已作废）', () => {
    const negative = { feeName: '运费', qty: '1', unitPrice: '100', amount: '-100', remark: '' };
    expect(validateDraft(SUPPLIER_ID, [validLine], [negative])).toContain(
      '第 1 行费用：金额必须是非负数字（最多 6 位小数）',
    );
    // 填了备注也照样拒——负数费用没有合法场景。
    expect(
      validateDraft(SUPPLIER_ID, [validLine], [{ ...negative, remark: '供应商返利' }]),
    ).toContain('第 1 行费用：金额必须是非负数字（最多 6 位小数）');
    expect(
      validateDraft(SUPPLIER_ID, [validLine], [{ ...negative, amount: '0' }]),
    ).toHaveLength(0);
    expect(
      validateDraft(SUPPLIER_ID, [validLine], [{ ...negative, amount: '100' }]),
    ).toHaveLength(0);
  });

  it('合法单据零报错', () => {
    expect(validateDraft(SUPPLIER_ID, [validLine], [])).toHaveLength(0);
  });

  it('未选择/无效商品（含手填“1”）前置拦截并标出行，且不提交非法 productId', () => {
    for (const bad of ['1', 'p1', '   ']) {
      const errors = validateDraft(SUPPLIER_ID, [{ ...validLine, productId: bad }], []);
      expect(errors.some((message) => message.startsWith('第 1 行商品：'))).toBe(true);
    }
    expect(validateDraft(SUPPLIER_ID, [{ ...validLine, productId: '1' }], [])).toContain(
      '第 1 行商品：商品选择无效，请重新选择',
    );
    // 只允许当前公司的真实候选 / 编辑原行商品
    const allowed = new Set([PRODUCT_ID]);
    expect(validateDraft(SUPPLIER_ID, [validLine], [], null, allowed)).toHaveLength(0);
    expect(
      validateDraft(
        SUPPLIER_ID,
        [{ ...validLine, productId: '00000000-0000-4000-8000-000000000102' }],
        [],
        null,
        allowed,
      ),
    ).toContain('第 1 行商品：商品选择无效，请重新选择');
  });
});

describe('v3.0 版式（#431）', () => {
  it('列表落在 card list-card 上，三行状态行常驻、数据行只带 r-row', () => {
    const html = renderPage(seedClient({ me: ME_WITH_PRICE, orders: [ORDER] }));

    // list-card 是 v3.0 的列表卡：非 filled 态由它收起页脚分页
    expect(html).toContain('class="card list-card"');
    expect(html).toContain('data-state="filled"');
    expect(html).toContain('class="r-row click"');
    // 数据行带 st-tr 就会命中 `tbody > tr.st-tr{display:none}`，filled 态没有复原规则
    expect(html).not.toContain('st-tr r-row');
    for (const stateClass of ['st-tr st-loading', 'st-tr st-error', 'st-tr st-empty']) {
      expect(html).toContain(stateClass);
    }
    // 表格横向滚动容器用 v3.0 的 .tw（v0.13 靠 Tailwind 的 overflow-x-auto）
    expect(html).toContain('class="tw"');
  });

  it('页脚画「共 N 张」+ 首 / 上 / 页码 / 下 / 末 + 每页条数', () => {
    // 45 张、每页 20 → 3 页（最后一页 5 张）。总数必须是服务端 total，
    // 不是本页行数：按行数算永远只有 1 页，翻页按钮会一直是灰的。
    const html = renderPage(seedClient({ me: ME_WITH_PRICE, orders: [ORDER], total: 45 }));

    expect(html).toContain('class="tf"');
    expect(html).toContain('共 45 条');
    for (const label of ['第一页', '上一页', '下一页', '最后一页']) {
      expect(html).toContain(`aria-label="${label}"`);
    }
    // 3 页全画成数字按钮，当前页有 aria-current，末页按钮存在
    expect(html).toContain('aria-label="第 2 页"');
    expect(html).toContain('aria-label="第 3 页"');
    expect(html).toContain('aria-current="page"');
    expect(html).toContain('aria-label="每页条数"');
    expect(html).toContain('20 条/页');
    // 游标模式的措辞必须消失，否则用户会以为这是「分批加载」而不是分页
    expect(html).not.toContain('上一批');
    expect(html).not.toContain('下一批');
    expect(html).not.toContain('第 1 批');
  });

  it('合计只在「一页装得下全部」时给，翻页态不拿本页和冒充全量', () => {
    // 1 张、total 也是 1 → 全部都在这一页，合计可信
    const single = renderPage(seedClient({ me: ME_WITH_PRICE, orders: [ORDER], total: 1 }));
    expect(single).toContain('合计');
    // 合计同样是列表口径（稿子 `money(total)`），整数不带 .00
    expect(single).toContain('¥4,300');

    // 45 张但只拿到 1 行 → 后端没有「全量货款汇总」，宁可不写
    const paged = renderPage(seedClient({ me: ME_WITH_PRICE, orders: [ORDER], total: 45 }));
    expect(paged).not.toContain('· 合计');

    // 一张都没有：`0 >= 0` 也成立，少了 `rows.length > 0` 就会写出「共 0 条 · 合计 ¥0」
    // —— 库是空的却说合计是零，读起来像金额算错了
    const empty = renderPage(seedClient({ me: ME_WITH_PRICE, orders: [], total: 0 }));
    expect(empty).not.toContain('· 合计');
    expect(empty).not.toContain('¥0');
  });

  it('无看价权限时页脚不给合计（金额是 null，不是 0）', () => {
    const masked: PurchaseOrder = {
      ...ORDER,
      lines: ORDER.lines.map((line) => ({ ...line, unitPrice: null, amount: null })),
      fees: ORDER.fees.map((fee) => ({ ...fee, unitPrice: null, amount: null })),
      goodsAmount: null,
      feeAmount: null,
      totalAmount: null,
    };
    const html = renderPage(
      seedClient({
        me: { ...ME_WITH_PRICE, scope: [{ domain: 'purchase', actions: ['read'] }] },
        orders: [masked],
        total: 1,
      }),
    );

    // 遮罩态不能出现金额：合计要是算成 0 就等于把「没权限」画成「采购了 0 元」
    expect(html).not.toContain('· 合计');
    expect(html).not.toContain('¥');
  });

  it('只有排序白名单里的三列可点（单号 / 货款 / 开单时间），其余表头是纯文本', () => {
    const html = renderPage(seedClient({ me: ME_WITH_PRICE, orders: [ORDER] }));

    for (const label of ['单号', '金额', '日期']) {
      expect(html).toContain(`title="按${label}排序"`);
    }
    // 供应商 / 物料 / 数量 / 状态 后端没有排序白名单，点了只会 422 —— 不画箭头
    expect(html).not.toContain('title="按供应商排序"');
    expect(html).not.toContain('title="按数量排序"');
    expect(html).not.toContain('title="按状态排序"');
    // 默认按开单时间倒序（列表默认看最新的）
    expect(html).toContain('aria-sort="descending"');
    expect(html).not.toContain('aria-sort="ascending"');
  });

  it('在途在列表里是 transit（蓝）档，不与「进行中」同色（D94）', () => {
    const inTransit: PurchaseOrder = { ...ORDER, status: '在途' };
    const html = renderPage(seedClient({ me: ME_WITH_PRICE, orders: [inTransit] }));

    expect(html).toContain('class="st transit"');
    expect(html).not.toContain('class="st now"');
  });
});

/* ---------------------- 开单现场建档（D100 静默建档） ---------------------- */

describe('开单现场建档（D100）', () => {
  const LINE = { productId: PRODUCT_ID, qty: '2', unitPrice: '10' };

  it('给了草档就不再要求 supplierId，改要求名称', () => {
    expect(validateDraft('', [LINE], [], { name: '宏发五金' })).not.toContain('请选择供应商');
    expect(validateDraft('', [LINE], [], { name: '   ' })).toContain(
      '新建供应商：请填写供应商名称',
    );
    expect(validateDraft('', [LINE], [], { name: 'x'.repeat(65) })).toContain(
      '新建供应商：名称最多 64 字',
    );
  });

  it('内联表单三个输入齐全，且无建档提示', () => {
    const html = renderToStaticMarkup(
      <QueryClientProvider client={createQueryClient()}>
        <NewSupplierInlineForm
          fields={{ name: '宏发五金', contactName: '', contactPhone: '' }}
          onChange={() => undefined}
          companyId="01900000-0000-7000-8000-000000000002"
          onPickExisting={() => undefined}
        />
      </QueryClientProvider>,
    );
    for (const label of ['新建供应商名称', '新建供应商联系人', '新建供应商电话']) {
      expect(html).toContain(`aria-label="${label}"`);
    }
    expect(html).not.toContain('已建档');
    expect(html).not.toContain('待审核');
    expect(html).toContain('value="宏发五金"');
  });

  it('名称框下面挂了建档防重联想：命中已有档案可点回下拉（#431 必做点 7）', () => {
    // 组件与请求层早就有（`components/SuggestHint.tsx` + `masterdata-suggest-api.ts`），
    // 但页面一直只 import 没挂上 —— 打完名字什么提示也没有，用户很容易为一个已有档案
    // 再建一份（D99 防重就是为这个）。这条守「接上了」这件事本身。
    const companyId = '01900000-0000-7000-8000-000000000002';
    const client = createQueryClient();
    client.setQueryData(['masterdata', 'suggest', 'supplier', companyId, '宏发五金'], {
      candidates: [
        { id: 's1', name: '宏发五金制品厂', score: 0.92, reason: '名称高度相似' },
      ],
    });
    const html = renderToStaticMarkup(
      <QueryClientProvider client={client}>
        <NewSupplierInlineForm
          fields={{ name: '宏发五金', contactName: '', contactPhone: '' }}
          onChange={() => undefined}
          companyId={companyId}
          onPickExisting={() => undefined}
        />
      </QueryClientProvider>,
    );
    expect(html).toContain('已有相似档案');
    expect(html).toContain('宏发五金制品厂');
    // 提示条要通栏：` .fm > .w { grid-column: 1/-1 } `
    expect(html).toContain('class="w"');
  });
});

/**
 * 状态轨道（v3.0 稿子 `.track` / `.stp`，`design/v3.0/index.html:297–303`）。
 *
 * 组件本身的分支由 `components/OrderDetailUI.test.tsx` 管；这里只守「这一页接对了线」：
 * 站点串用采购单自己的三站，「已取消」不许被画成走到某一站。
 */
describe('采购单详情：状态轨道', () => {
  it('进行中：「进行中」是当前站，在途 / 已完成还没到', () => {
    const html = renderDetail({ status: '进行中' });

    expect(html).toContain('aria-label="单据流程"');
    expect(html).toContain('role="listitem" class="stp cur" aria-current="step">进行中');
    expect(html).toContain('>在途</div>');
    expect(html).toContain('>已完成</div>');
  });

  it('在途：前一站标 done', () => {
    const html = renderDetail({ status: '在途' });

    expect(html).toContain('role="listitem" class="stp done">进行中');
    expect(html).toContain('role="listitem" class="stp cur" aria-current="step">在途');
  });

  it('已取消：取消是支路终态，轨道整条不标当前站', () => {
    const html = renderDetail({ status: '已取消' });

    expect(html).toContain('aria-label="单据流程"');
    expect(html).not.toContain('stp cur');
    expect(html).not.toContain('aria-current');
  });
});

describe('采购单新建/编辑弹窗（脱离背景并模糊遮罩）', () => {
  const defaultProductCatalog = (overrides: Partial<ProductCatalogView> = {}): ProductCatalogView => ({
    companyId: COMPANY_ID,
    keyword: '',
    onKeywordChange: () => undefined,
    optionsFor: () => [PRODUCT],
    state: 'ready',
    itemCount: 1,
    onRetry: () => undefined,
    pageIndex: 0,
    hasPrev: false,
    hasNext: false,
    onPrev: () => undefined,
    onNext: () => undefined,
    canRead: true,
    canCreate: true,
    ...overrides,
  });

  const renderForm = (overrides: Partial<Parameters<typeof OrderForm>[0]> = {}) => {
    const client = seedClient({ me: ME_WITH_PRICE, orders: [] });
    return renderToStaticMarkup(
      <QueryClientProvider client={client}>
        <OrderForm
          editing={null}
          companyIds={[COMPANY_ID]}
          suppliers={[]}
          productCatalog={defaultProductCatalog()}
          lineKeys={['row-1']}
          handlerName="张明"
          lines={[{ productId: '', qty: '', unitPrice: '' }]}
          fees={[]}
          companyId={COMPANY_ID}
          supplierId=""
          newSupplierOpen={false}
          newSupplier={{ name: '', contactName: '', contactPhone: '' }}
          onNewSupplierToggle={() => {}}
          onNewSupplierChange={() => {}}
          onNewSupplierPick={() => {}}
          onCreateProduct={async () => PRODUCT}
          busy={false}
          errors={[]}
          serverIssues={[]}
          onCompanyChange={() => {}}
          onSupplierChange={() => {}}
          onLineChange={() => {}}
          onAddLine={() => {}}
          onRemoveLine={() => {}}
          onFeeChange={() => {}}
          onAddFee={() => {}}
          onRemoveFee={() => {}}
          onSubmit={() => {}}
          onCancel={() => {}}
          {...overrides}
        />
      </QueryClientProvider>,
    );
  };

  it('新建态渲染为带模糊遮罩的模态对话框', () => {
    const html = renderForm();
    expect(html).toContain('class="mask-scroll mask-blur"');
    expect(html).toContain('role="dialog"');
    expect(html).toContain('aria-modal="true"');
    expect(html).toContain('aria-label="新建采购单"');
    expect(html).toContain('class="sheet sheet-wide"');
    expect(html).toContain('class="sheet-close"');
    expect(html).toContain('>开单</button>');
  });

  it('编辑态标题/aria-label 带单号，保存按钮为保存修改', () => {
    const editing = { ...ORDER, version: 1 } as PurchaseOrderDetail;
    const html = renderForm({ editing });
    expect(html).toContain('aria-label="编辑采购单 A-BJ01-20261108-0001"');
    expect(html).toContain('>保存修改</button>');
  });

  it('busy 时关闭/取消/提交按钮均禁用（防误关）', () => {
    const html = renderForm({ busy: true });
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*class="sheet-close"/);
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>取消<\/button>/);
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>提交中…<\/button>/);
  });

  it('提交失败时错误提示显示在弹窗内（不是遮罩后的页面层）', () => {
    const html = renderForm({ submitError: '模拟保存失败' });
    expect(html).toContain('模拟保存失败');
  });

  it('#653 商品行只画下拉，彻底移除 UUID 手填口；选择无效时行会被标出', () => {
    const html = renderForm({
      productCatalog: defaultProductCatalog({
        state: 'no-read',
        canRead: false,
        canCreate: false,
        optionsFor: () => [],
        itemCount: 0,
      }),
      errors: ['第 1 行商品：请选择商品'],
    });
    expect(html).toContain('aria-label="第 1 行商品"');
    expect(html).toContain('data-product-invalid="true"');
    expect(html).toContain('aria-invalid="true"');
    expect(html).not.toContain('商品 id');
    expect(html).not.toContain('无 product.read 时手填');
    expect(html).not.toContain('>新增商品</button>');
    expect(html).toContain('第 1 行商品：请选择商品');
  });

  it('#653 无读权限但有 create：仍显示新增商品按钮，不显示商品搜索', () => {
    const html = renderForm({
      productCatalog: defaultProductCatalog({
        state: 'no-read',
        canRead: false,
        canCreate: true,
        optionsFor: () => [],
        itemCount: 0,
      }),
    });
    expect(html).toContain('新增商品');
    expect(html).toContain('没有 product.read');
    expect(html).not.toContain('aria-label="搜索商品"');
    expect(html).not.toContain('商品 id');
  });

  it('#653 有读权限但无 create：可选已有商品，但不给新增商品入口，也不显示商品搜索/翻页', () => {
    const html = renderForm({
      productCatalog: defaultProductCatalog({ canCreate: false }),
    });
    expect(html).toContain('aria-label="第 1 行商品"');
    expect(html).not.toContain('aria-label="搜索商品"');
    expect(html).not.toContain('上一页商品');
    expect(html).not.toContain('下一页商品');
    expect(html).not.toContain('单号由服务端生成');
    expect(html).not.toContain('当前页显示');
    expect(html).not.toContain('>新增商品</button>');
  });

  it('超过单页 50 条的合并商品候选可在下拉中直接选中，不渲染搜索/翻页控件', () => {
    const extraProduct = {
      ...PRODUCT,
      id: '01900000-0000-7000-8000-000000000951',
      name: '第 51 号商品',
      productNo: 'P-051',
    };
    const merged = Array.from({ length: 50 }, (_, idx) => ({
      ...PRODUCT,
      id: `01900000-0000-7000-8000-${String(idx + 1).padStart(12, '0')}`,
      name: `商品 ${idx + 1}`,
      productNo: `P-${idx + 1}`,
    }));
    merged.push(extraProduct);
    const html = renderForm({
      productCatalog: defaultProductCatalog({
        optionsFor: () => merged,
        itemCount: merged.length,
        hasNext: false,
      }),
    });
    expect(html).toContain(extraProduct.id);
    expect(html).toContain('第 51 号商品');
    expect(html).not.toContain('aria-label="搜索商品"');
    expect(html).not.toContain('上一页商品');
    expect(html).not.toContain('下一页商品');
  });

  it('#653 新增商品进行中（productBusy）同样防误关：关闭/取消/提交及公司选择均禁用', () => {
    const html = renderForm({ productBusy: true });
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*class="sheet-close"/);
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>取消<\/button>/);
    const submit = /<button[^>]*type="submit"[^>]*>[\s\S]*?<\/button>/.exec(html)?.[0] ?? '';
    expect(submit).toContain('disabled=""');
    const companyField = /<label><span>所属公司<\/span><select[^>]*>/.exec(html)?.[0] ?? '';
    expect(companyField).toContain('disabled=""');
  });

  it('费用金额中间态（1. / 非法字符）不抛错、保留原输入，恢复合法小数后可提交；表头不再写「可负」', () => {
    const fee = { feeName: '运费', qty: '1', unitPrice: '100', amount: '1.', remark: '' };
    const validLine = { productId: PRODUCT_ID, qty: '500', unitPrice: '8.6' };

    expect(() => feeAmountOf(fee)).not.toThrow();
    expect(feeAmountOf(fee)).toBe('0');
    expect(feeAmountOf({ ...fee, amount: 'abc' })).toBe('0');
    expect(feeAmountOf({ ...fee, amount: '1.5' })).toBe('1.5');
    expect(feeAmountOf({ ...fee, amount: '' })).toBe('100');
    expect(
      validateDraft(SUPPLIER_ID, [validLine], [fee]),
    ).toContain('第 1 行费用：金额必须是非负数字（最多 6 位小数）');

    expect(() => renderForm({ fees: [fee] })).not.toThrow();
    const html = renderForm({ fees: [fee] });
    expect(html).toContain('value="1."');
    expect(html).toContain('金额（非负，留空自动算）');
    expect(html).not.toContain('金额（可负）');
    expect(() => renderForm({ fees: [{ ...fee, amount: 'abc' }] })).not.toThrow();
    expect(validateDraft(SUPPLIER_ID, [validLine], [{ ...fee, amount: '1.5' }])).toHaveLength(0);
  });
});

describe('采购单编辑保留逐行直发加工厂去向（D94 / 修复 v1.0）', () => {
  const PROCESSOR_A = '00000000-0000-4000-8000-000000000301';
  const DETAIL: PurchaseOrderDetail = {
    ...DETAIL_BASE,
    lines: [
      {
        lineNo: 1,
        productId: PRODUCT_ID,
        qty: '500',
        unitPrice: '8.6',
        amount: '4300',
        transitTo: 'warehouse',
      },
      {
        lineNo: 2,
        productId: '00000000-0000-4000-8000-000000000102',
        qty: '200',
        unitPrice: '3.2',
        amount: '640',
        transitTo: 'processor',
        processorId: PROCESSOR_A,
      },
    ],
  };

  it('回填草稿逐行保留 transitTo / processorId，不串到其他行也不给新行带默认去向', () => {
    const drafts = DETAIL.lines.map(lineDraftFromDetail);
    expect(drafts[0]).toEqual({
      productId: PRODUCT_ID,
      qty: '500',
      unitPrice: '8.6',
      transitTo: 'warehouse',
    });
    expect(drafts[1]).toEqual({
      productId: '00000000-0000-4000-8000-000000000102',
      qty: '200',
      unitPrice: '3.2',
      transitTo: 'processor',
      processorId: PROCESSOR_A,
    });
    expect(Object.keys(drafts[1]!)).not.toContain('lineNo');
    expect(Object.keys(drafts[1]!)).not.toContain('amount');

    // 仅改第 2 行数量：第 2 行仍直发甲厂，第 1 行仍是回仓库，不串行。
    const edited = drafts.map((line, index) =>
      index === 1 ? { ...line, qty: '250' } : line,
    );
    const payloads = edited.map(linePayloadFromDraft);
    expect(payloads[0]).toEqual({
      productId: PRODUCT_ID,
      qty: '500',
      unitPrice: '8.6',
      amount: '4300',
      transitTo: 'warehouse',
    });
    expect(payloads[1]).toEqual({
      productId: '00000000-0000-4000-8000-000000000102',
      qty: '250',
      unitPrice: '3.2',
      amount: '800',
      transitTo: 'processor',
      processorId: PROCESSOR_A,
    });

    // 删除第 1 行、追加新行：原第 2 行的去向跟着自己的草稿走，新行不带任何去向字段。
    const withNew = [...edited.slice(1), { productId: PRODUCT_ID, qty: '1', unitPrice: '2' }];
    const after = withNew.map(linePayloadFromDraft);
    expect(after[0]).toMatchObject({ transitTo: 'processor', processorId: PROCESSOR_A });
    expect(after[1]).toEqual({ productId: PRODUCT_ID, qty: '1', unitPrice: '2', amount: '2' });
    expect(Object.keys(after[1]!)).not.toContain('transitTo');
    expect(Object.keys(after[1]!)).not.toContain('processorId');
  });

  it('无去向的普通行回环不凭空增加 transitTo / processorId（只允许字段回环）', () => {
    const line = { lineNo: 1, productId: PRODUCT_ID, qty: '500', unitPrice: '8.6', amount: '4300' };
    const draft = lineDraftFromDetail(line);
    expect(Object.keys(draft)).toEqual(['productId', 'qty', 'unitPrice']);
    const payload = linePayloadFromDraft(draft);
    expect(Object.keys(payload)).toEqual(['productId', 'qty', 'unitPrice', 'amount']);
    expect(payload).toEqual({
      productId: PRODUCT_ID,
      qty: '500',
      unitPrice: '8.6',
      amount: '4300',
    });
  });
});
