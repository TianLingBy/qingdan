import type { Product } from '@qingdan/contracts';
import { describe, expect, it, vi } from 'vitest';
import {
  INTERNAL_TRADE_STATES,
  buildReceiveMappings,
  canEdit,
  createInternalTradesApi,
  dispatchDisabledReason,
  internalPriceGap,
  lineAmountOf,
  linesTotal,
  productNameOf,
  productOptionLabel,
  receiveDisabledReason,
  receiveMappingError,
  receiveSourceProductIds,
  totalLineQty,
  tradeRouteText,
  updateInputOf,
  validateDraft,
  type InternalTradeLineDraft,
} from './internal-trades-api';

/**
 * N 单的口径测试（四态、内部价手填、明细引发出公司批次）。
 *
 * 这里只测「前端能自己判断的部分」：必填项、发出≠接收、内部价可 0 但要手填、
 * 金额定点运算。状态推进与批次归属一律以服务端为准，不在这里重算。
 */

const LINE: InternalTradeLineDraft = {
  productId: '00000000-0000-4000-8000-000000000101',
  batchIds: ['00000000-0000-4000-8000-000000000401'],
  qty: '10',
  unitPrice: '12.5',
};

const DRAFT = {
  fromCompanyId: '00000000-0000-4000-8000-000000000001',
  toCompanyId: '00000000-0000-4000-8000-000000000002',
  handlerId: '00000000-0000-4000-8000-000000000021',
  internalPrice: '125',
  lines: [LINE],
};

describe('N 单是独立四态，不是单据三态（D68②）', () => {
  it('四态里含「在途」，且顺序与契约一致', () => {
    expect(INTERNAL_TRADE_STATES).toEqual(['进行中', '在途', '已完成', '已取消']);
    expect(INTERNAL_TRADE_STATES).toContain('在途');
    expect(INTERNAL_TRADE_STATES).toHaveLength(4);
  });

  it('只有「进行中」能改单：在途的货已经锁走，改明细会跟锁定量对不上', () => {
    expect(canEdit('进行中')).toBe(true);
    expect(canEdit('在途')).toBe(false);
    expect(canEdit('已完成')).toBe(false);
    expect(canEdit('已取消')).toBe(false);
  });
});

describe('关联商品分页检索与可辨识标签', () => {
  it('商品列表按公司 / 关键词 / 游标 / limit 查询，不再固定只取 200 条', async () => {
    const get = vi.fn().mockResolvedValue({ items: [], nextCursor: null });
    const client = { get } as unknown as Parameters<typeof createInternalTradesApi>[0];
    const api = createInternalTradesApi(client);

    await api.listProducts('co-receive', { keyword: '合页', cursor: 'cursor-2', limit: 50 });
    expect(get).toHaveBeenLastCalledWith('/products', {
      query: { companyId: 'co-receive', keyword: '合页', cursor: 'cursor-2', limit: 50 },
    });

    await api.listProducts();
    expect(get).toHaveBeenLastCalledWith('/products', { query: { limit: 50 } });
  });

  it('商品详情可精确回填被订单引用但不在当前页的商品', async () => {
    const get = vi.fn().mockResolvedValue({ id: 'p-late' });
    const client = { get } as unknown as Parameters<typeof createInternalTradesApi>[0];
    const api = createInternalTradesApi(client);

    await api.getProduct('p-late');
    expect(get).toHaveBeenLastCalledWith('/products/p-late');
  });

  it('同名同编号商品标签带规格 / 单位 / 完整 ID，取不到时也不再用 8 位前缀猜', () => {
    const base: Product = {
      id: '00000000-0000-4000-8000-000000000201',
      tenantId: 't1',
      companyId: DRAFT.toCompanyId,
      productNo: 'P-SAME',
      name: '同名合页',
      aliases: [],
      specification: '50/箱',
      unit: '箱',
      defaultSalePrice: null,
      version: 1,
      createdAt: '2026-11-08T00:00:00.000Z',
      updatedAt: '2026-11-08T00:00:00.000Z',
    };
    const second: Product = {
      ...base,
      id: '00000000-0000-4000-8000-000000000202',
      specification: '20/包',
      unit: '包',
    };
    const firstLabel = productOptionLabel(base);
    const secondLabel = productOptionLabel(second);
    expect(firstLabel).toContain('同名合页');
    expect(firstLabel).toContain('P-SAME');
    expect(firstLabel).toContain('50/箱');
    expect(firstLabel).toContain('箱');
    expect(firstLabel).toContain(base.id);
    expect(secondLabel).toContain('20/包');
    expect(secondLabel).toContain(second.id);
    expect(firstLabel).not.toBe(secondLabel);

    const missing = productNameOf([], base.id);
    expect(missing).not.toBe(base.id.slice(0, 8));
    expect(missing).toContain('商品信息不可见');
    expect(missing).toContain(base.id);
  });
});

describe('到货确认（D31 / D68③）', () => {
  it('receive 打到 /internal-trade-orders/{id}/receive，body 必须带显式商品映射，带 If-Match', async () => {
    const post = vi.fn().mockResolvedValue({});
    const client = { post } as unknown as Parameters<typeof createInternalTradesApi>[0];
    const api = createInternalTradesApi(client);
    const mappings = [
      {
        sourceProductId: '00000000-0000-4000-8000-000000000101',
        targetProductId: '00000000-0000-4000-8000-000000000201',
      },
    ];

    await api.receive('n1', 2, mappings);

    expect(post).toHaveBeenCalledWith(
      '/internal-trade-orders/n1/receive',
      { confirm: true, productMappings: mappings },
      { headers: { 'If-Match': '"2"' } },
    );
  });

  it('只有「在途」能到货确认，其余三态给原因', () => {
    expect(receiveDisabledReason('在途')).toBeNull();
    expect(receiveDisabledReason('进行中')).toContain('还没发货');
    expect(receiveDisabledReason('已完成')).toContain('已到货确认');
    expect(receiveDisabledReason('已取消')).toContain('已作废');
  });

  it('到货映射：每个源商品都要显式选目标商品，且目标必须属于接收公司、不能多个源共用一个目标', () => {
    const order = {
      lines: [LINE, { ...LINE, batchIds: ['00000000-0000-4000-8000-000000000402'] }],
    };
    const sourceId = LINE.productId;
    const target: Product = {
      id: '00000000-0000-4000-8000-000000000201',
      tenantId: '00000000-0000-4000-8000-000000000010',
      companyId: DRAFT.toCompanyId,
      productNo: null,
      name: '接收方商品',
      aliases: [],
      specification: null,
      unit: '箱',
      defaultSalePrice: null,
      version: 1,
      createdAt: '2026-11-08T00:00:00.000Z',
      updatedAt: '2026-11-08T00:00:00.000Z',
    };
    expect(receiveSourceProductIds(order)).toEqual([sourceId]);
    expect(receiveMappingError(order, {}, [target])).toContain('每个发出方商品');
    expect(receiveMappingError(order, { [sourceId]: target.id }, [target])).toBeNull();
    expect(
      receiveMappingError(
        order,
        { [sourceId]: '00000000-0000-4000-8000-000000009999' },
        [target],
      ),
    ).toContain('不属于接收公司');
    expect(buildReceiveMappings(order, { [sourceId]: target.id })).toEqual([
      { sourceProductId: sourceId, targetProductId: target.id },
    ]);

    const twoSources = {
      lines: [LINE, { ...LINE, productId: '00000000-0000-4000-8000-000000000102' }],
    };
    expect(
      receiveMappingError(
        twoSources,
        {
          [LINE.productId]: target.id,
          '00000000-0000-4000-8000-000000000102': target.id,
        },
        [target],
      ),
    ).toContain('不能同时对应多个');
  });
});

describe('发货 / 撤销发货（权限点 internal_trade.ship，不是 update）', () => {
  it('dispatch 打到 /internal-trade-orders/{id}/dispatch，body 是 { confirm: true }，带 If-Match', async () => {
    const post = vi.fn().mockResolvedValue({});
    const client = { post } as unknown as Parameters<typeof createInternalTradesApi>[0];
    const api = createInternalTradesApi(client);

    await api.dispatch('n1', 3);

    expect(post).toHaveBeenCalledWith(
      '/internal-trade-orders/n1/dispatch',
      { confirm: true },
      { headers: { 'If-Match': '"3"' } },
    );
  });

  it('dispatchRevoke 打到 /internal-trade-orders/{id}/dispatch-revoke，body 带 reason，带 If-Match', async () => {
    const post = vi.fn().mockResolvedValue({});
    const client = { post } as unknown as Parameters<typeof createInternalTradesApi>[0];
    const api = createInternalTradesApi(client);

    await api.dispatchRevoke('n1', 4, '批次锁错了');

    expect(post).toHaveBeenCalledWith(
      '/internal-trade-orders/n1/dispatch-revoke',
      { confirm: true, reason: '批次锁错了' },
      { headers: { 'If-Match': '"4"' } },
    );
  });

  it('发货 / 撤销发货只在进行中与在途可用，两个终态给原因', () => {
    expect(dispatchDisabledReason('进行中')).toBeNull();
    expect(dispatchDisabledReason('在途')).toBeNull();
    expect(dispatchDisabledReason('已完成')).toContain('不能再发货或撤销发货');
    expect(dispatchDisabledReason('已取消')).toContain('不能发货或撤销发货');
  });
});

describe('提交前校验', () => {
  it('完整草稿通过', () => {
    expect(validateDraft(DRAFT)).toEqual([]);
  });

  it('发出公司与接收公司相同直接拦下', () => {
    const errors = validateDraft({ ...DRAFT, toCompanyId: DRAFT.fromCompanyId });
    expect(errors.some((item) => item.includes('不能相同'))).toBe(true);
  });

  it('内部价必须手工填，不能留空（D68①）', () => {
    const errors = validateDraft({ ...DRAFT, internalPrice: '  ' });
    expect(errors.some((item) => item.includes('内部价必须手工填写'))).toBe(true);
  });

  it('内部价允许 0（内部调拨不收钱），但不接受负数', () => {
    expect(validateDraft({ ...DRAFT, internalPrice: '0' })).toEqual([]);
    const errors = validateDraft({ ...DRAFT, internalPrice: '-1' });
    expect(errors.some((item) => item.includes('非负数字'))).toBe(true);
  });

  it('明细至少 1 行，每行必须引发出公司批次（D22）', () => {
    expect(validateDraft({ ...DRAFT, lines: [] })).toContain('内部交易单至少 1 行商品明细');
    const errors = validateDraft({ ...DRAFT, lines: [{ ...LINE, batchIds: [] }] });
    expect(errors.some((item) => item.includes('至少引用 1 个发出公司批次'))).toBe(true);
  });

  it('数量必须大于 0，单价可以是非负', () => {
    const errors = validateDraft({
      ...DRAFT,
      lines: [{ ...LINE, qty: '0', unitPrice: '0' }],
    });
    expect(errors.some((item) => item.includes('数量必须大于 0'))).toBe(true);
    expect(errors.some((item) => item.includes('单价'))).toBe(false);
  });
});

describe('金额与数量（定点，不用浮点）', () => {
  it('0.1 × 3 = 0.3，不是 0.30000000000000004', () => {
    expect(lineAmountOf({ ...LINE, qty: '0.1', unitPrice: '3' })).toBe('0.3');
  });

  it('明细合计与总数量', () => {
    expect(linesTotal([LINE, { ...LINE, qty: '2' }])).toBe('150');
    expect(totalLineQty([LINE, { ...LINE, qty: '2.5' }])).toBe('12.5');
  });

  it('非法数量 / 单价按 0 计，不抛错也不显示 NaN', () => {
    expect(lineAmountOf({ ...LINE, qty: '', unitPrice: '12' })).toBe('0');
  });
});

describe('内部价与明细合计的关系（D68①）', () => {
  it('一致时不给提示', () => {
    expect(internalPriceGap('125', [LINE])).toBeNull();
  });

  it('不一致时只如实说明允许手填，不自己「纠正」', () => {
    const text = internalPriceGap('150', [LINE]);
    expect(text).toContain('不一致');
    expect(text).toContain('D68①');
  });

  it('内部价还没填完时不下结论', () => {
    expect(internalPriceGap('', [LINE])).toBeNull();
  });
});

describe('改单入参只带契约允许的字段，且默认不漂移经手人（D106）', () => {
  it('不含发出 / 接收公司（本批不开放变更）', () => {
    const input = updateInputOf([LINE], '125');
    expect(Object.keys(input).sort()).toEqual(['internalPrice', 'lines']);
    expect(input.lines?.[0]?.amount).toBe('125');
  });

  it('未明确变更经手人时不带 handlerId（后端保留原经手人与结算归属）', () => {
    const input = updateInputOf([LINE], '125');
    expect(input).not.toHaveProperty('handlerId');
  });

  it('明确变更经手人时才发送新 handlerId', () => {
    const newHandler = '00000000-0000-4000-8000-000000000022';
    const input = updateInputOf([LINE], '125', newHandler);
    expect(Object.keys(input).sort()).toEqual(['handlerId', 'internalPrice', 'lines']);
    expect(input.handlerId).toBe(newHandler);
  });

  it('开单仍按契约带当前经手人 handlerId；改单省略 handlerId 时请求体不带该字段', async () => {
    const post = vi.fn().mockResolvedValue({});
    const patch = vi.fn().mockResolvedValue({});
    const client = { post, patch } as unknown as Parameters<typeof createInternalTradesApi>[0];
    const api = createInternalTradesApi(client);

    await api.create({
      fromCompanyId: DRAFT.fromCompanyId,
      toCompanyId: DRAFT.toCompanyId,
      handlerId: DRAFT.handlerId,
      lines: [
        {
          productId: LINE.productId,
          batchIds: LINE.batchIds,
          qty: LINE.qty,
          unitPrice: LINE.unitPrice,
          amount: '125',
        },
      ],
      internalPrice: DRAFT.internalPrice,
    });
    expect(post).toHaveBeenCalledWith(
      '/internal-trade-orders',
      expect.objectContaining({ handlerId: DRAFT.handlerId }),
    );

    await api.update('n1', updateInputOf([LINE], '125'), 2);
    expect(patch).toHaveBeenCalledWith(
      '/internal-trade-orders/n1',
      expect.not.objectContaining({ handlerId: expect.anything() }),
      { headers: { 'If-Match': '"2"' } },
    );
  });
});

describe('展示口径', () => {
  it('方向一列讲清「从哪到哪」', () => {
    expect(tradeRouteText({ fromCompanyName: '演示公司', toCompanyName: '二公司' })).toBe(
      '演示公司 → 二公司',
    );
  });
});
