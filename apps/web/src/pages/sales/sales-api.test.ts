import { describe, expect, it } from 'vitest';
import { ApiClient } from '../../api/client';
import {
  buildCustomerDraft,
  createSalesApi,
  feeAmountOf,
  lineAmountOf,
  orderTotalOf,
  receiptAmountText,
  salesQueryKeys,
  signedReceiptAmount,
  sumNullable,
  validateDraft,
} from './sales-api';

function jsonResponse(body: unknown, status: number): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function headerOf(init: RequestInit, name: string): string | null {
  return new Headers(init.headers).get(name);
}

function recorder() {
  const calls: { url: string; init: RequestInit }[] = [];
  const api = createSalesApi(
    new ApiClient({
      baseUrl: '/api/v1',
      fetchImpl: async (input, init) => {
        calls.push({ url: String(input), init: init ?? {} });
        return jsonResponse({ items: [], nextCursor: null }, 200);
      },
    }),
  );
  return { api, calls };
}

const LINE = {
  productId: 'p1',
  batchIds: ['b1', 'b2'],
  qty: '10',
  unitPrice: '12.5',
  amount: '125',
};

describe('销售单接口封装', () => {
  it('列表带上公司/客户/状态/关键字/游标，走 GET /sales-orders', async () => {
    const { api, calls } = recorder();

    await api.list({
      companyId: 'c1',
      customerId: 'cu1',
      status: '进行中',
      keyword: '王记',
      cursor: 'cursor-1',
      limit: 20,
    });

    expect(calls[0]?.init.method).toBe('GET');
    expect(calls[0]?.url).toBe(
      '/api/v1/sales-orders?companyId=c1&customerId=cu1&status=%E8%BF%9B%E8%A1%8C%E4%B8%AD&keyword=%E7%8E%8B%E8%AE%B0&cursor=cursor-1&limit=20',
    );
    // 会话是 HttpOnly Cookie（D59⑦）
    expect(calls[0]?.init.credentials).toBe('include');
  });

  it('开单不带单号（D16），商品行引用批次原样透传（D22）', async () => {
    const { api, calls } = recorder();

    await api.create({
      companyId: 'c1',
      customerId: 'cu1',
      handlerId: 'e1',
      lines: [LINE],
      fees: [{ feeName: '运费', qty: '1', unitPrice: '100', amount: '100', remark: null }],
    });

    expect(calls[0]?.url).toBe('/api/v1/sales-orders');
    expect(calls[0]?.init.method).toBe('POST');
    const body = JSON.parse(String(calls[0]?.init.body)) as Record<string, unknown>;
    expect(body.orderNo).toBeUndefined();
    expect(body.lines).toEqual([LINE]);
  });

  it('修改 / 出库 / 取消都带强 ETag If-Match（D60③），出库与取消没有请求体', async () => {
    const { api, calls } = recorder();

    await api.update('o1', { customerId: 'cu2' }, 3);
    await api.ship('o1', 3);
    await api.cancel('o1', 3);

    expect(calls[0]?.url).toBe('/api/v1/sales-orders/o1');
    expect(calls[0]?.init.method).toBe('PATCH');
    expect(headerOf(calls[0]!.init, 'If-Match')).toBe('"3"');

    expect(calls[1]?.url).toBe('/api/v1/sales-orders/o1/ship');
    expect(calls[1]?.init.method).toBe('POST');
    expect(headerOf(calls[1]!.init, 'If-Match')).toBe('"3"');
    expect(calls[1]?.init.body).toBeUndefined();

    expect(calls[2]?.url).toBe('/api/v1/sales-orders/o1/cancel');
    expect(calls[2]?.init.method).toBe('POST');
    expect(headerOf(calls[2]!.init, 'If-Match')).toBe('"3"');
  });

  it('追加收款走 /sales-orders/{id}/receipts，退款是负数行（D34 / D40）', async () => {
    const { api, calls } = recorder();

    await api.createReceipt('o1', {
      direction: '退款',
      amount: '-1200',
      method: '原路退款',
      occurredAt: '2026-11-08T10:00:00.000Z',
      remark: '客户退货',
    });

    expect(calls[0]?.url).toBe('/api/v1/sales-orders/o1/receipts');
    expect(calls[0]?.init.method).toBe('POST');
    const body = JSON.parse(String(calls[0]?.init.body)) as Record<string, unknown>;
    expect(body.direction).toBe('退款');
    expect(body.amount).toBe('-1200');
  });

  it('打印客户联走 prints 契约、导出 CSV 走原生下载（不带分页参数）', async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    const api = createSalesApi(
      new ApiClient({
        baseUrl: '/api/v1',
        fetchImpl: async (input, init) => {
          calls.push({ url: String(input), init: init ?? {} });
          return jsonResponse(
            { contentType: 'text/html', content: '<h1>客户联</h1>', filename: '销售单-E-1.html' },
            200,
          );
        },
      }),
    );

    await api.print('o1');
    await api.exportCsv({
      companyId: 'c1',
      status: '已完成',
      scope: 'mine',
      pageSize: 20,
      page: 2,
      sort: 'orderNo',
    });

    expect(calls[0]?.url).toBe('/api/v1/sales-orders/o1/print');
    // 导出不带 pagePageSize/cursor：后端 EXPORT_MAX_ROWS 一次取全量，带 pageSize 会被 422 拦
    // （`assertNoPagingParams`）；万一漏了它静默生效，CSV 只会剩当前页那几行。
    expect(calls[1]?.url).toBe(
      '/api/v1/sales-orders/export?companyId=c1&status=%E5%B7%B2%E5%AE%8C%E6%88%90&scope=mine',
    );
    // 导出要拿到原生字节流，Accept 不能写 application/json（反代会按它改写响应或直接 406）
    expect(new Headers(calls[1]?.init.headers).get('Accept')).toBe('*/*');
  });

  it('客户 / 批次走只读端点：客户按公司、批次按公司与商品（D15 / D22）', async () => {
    const { api, calls } = recorder();

    await api.listCustomers({ companyId: 'c1', limit: 200 });
    await api.listBatches({ companyId: 'c1', productId: 'p1', limit: 200 });

    expect(calls[0]?.url).toBe('/api/v1/customers?companyId=c1&limit=200');
    expect(calls[1]?.url).toBe(
      '/api/v1/inventory/batches?companyId=c1&productId=p1&limit=200',
    );
  });

  it('查询键按筛选条件区分，明细键带 id', () => {
    expect(salesQueryKeys.list({ status: '进行中' })).not.toEqual(
      salesQueryKeys.list({ status: '已取消' }),
    );
    expect(salesQueryKeys.detail('o1')).toEqual(['sales-orders', 'detail', 'o1']);
    // 客户 / 批次缓存键按公司区分，换公司不会读错数据
    expect(salesQueryKeys.customers('c1', '')).not.toEqual(salesQueryKeys.customers('c2', ''));
    expect(salesQueryKeys.batches('c1', 'p1')).not.toEqual(salesQueryKeys.batches('c1', 'p2'));
  });
});

describe('金额与合计口径（D54 / D79）', () => {
  it('行金额 = 数量 × 单价，定点乘法不漂', () => {
    expect(lineAmountOf({ productId: 'p', batchIds: ['b'], qty: '0.1', unitPrice: '3' })).toBe('0.3');
    expect(lineAmountOf({ productId: 'p', batchIds: ['b'], qty: '10', unitPrice: '12.5' })).toBe('125');
  });

  it('单据合计 = 商品行 + 费用行；非法输入按 0 计，不产生 NaN', () => {
    const total = orderTotalOf(
      [{ productId: 'p', batchIds: ['b'], qty: '10', unitPrice: '12.5' }],
      [{ feeName: '运费', qty: '1', unitPrice: '100', amount: '', remark: '' }],
    );
    expect(total).toBe('225');
    expect(
      orderTotalOf([{ productId: '', batchIds: [], qty: '', unitPrice: '' }], []),
    ).toBe('0');
  });

  it('费用金额恒按数量 × 单价计算，手填 amount 不参与（与后端落库同口径）', () => {
    const fee = { feeName: '运费', qty: '2', unitPrice: '10', amount: '15', remark: '' };
    // 2 × 10 手填 15：预览 / 合计都必须是 20
    expect(feeAmountOf(fee)).toBe('20');
    expect(orderTotalOf([], [fee])).toBe('20');
    // 改数量立即按新值重算
    expect(feeAmountOf({ ...fee, qty: '3' })).toBe('30');
    expect(orderTotalOf([], [{ ...fee, qty: '3' }])).toBe('30');
    // 手填负数 / 垃圾文本不参与金额，也绕不过数量 × 单价
    expect(feeAmountOf({ ...fee, amount: '-50' })).toBe('20');
    expect(orderTotalOf([], [{ ...fee, amount: '-50' }])).toBe('20');
    // 数量或单价非法按 0（不产生 NaN）
    expect(feeAmountOf({ ...fee, qty: 'abc' })).toBe('0');
    expect(feeAmountOf({ ...fee, unitPrice: '-1' })).toBe('0');
  });

  it('单据合计含费用计算值：商品 125 + 费用 2×10 = 145（不是按手填 15 算的 140）', () => {
    const total = orderTotalOf(
      [{ productId: 'p', batchIds: ['b'], qty: '10', unitPrice: '12.5' }],
      [{ feeName: '运费', qty: '2', unitPrice: '10', amount: '15', remark: '' }],
    );
    expect(total).toBe('145');
  });

  it('无看价时金额全为 null，合计是 null 而不是 0（D79 不用 0 顶替）', () => {
    expect(sumNullable([null, null])).toBeNull();
    expect(sumNullable(['100', null])).toBe('100');
    expect(sumNullable(['0.1', '0.2'])).toBe('0.3');
  });
});

describe('收款符号（§6 / D34）', () => {
  it('收款填正数、退款自动转负数行', () => {
    expect(signedReceiptAmount('收款', '1200')).toBe('1200');
    expect(signedReceiptAmount('退款', '1200')).toBe('-1200');
    // 用户误填负号也不叠加成 --1200
    expect(signedReceiptAmount('退款', '-1200')).toBe('-1200');
    expect(signedReceiptAmount('收款', '-1200')).toBe('1200');
  });

  it('展示时退款带负号，历史数据方向与符号不一致也按方向补齐', () => {
    expect(receiptAmountText('退款', '-1200')).toBe('-1200');
    expect(receiptAmountText('退款', '1200')).toBe('-1200');
    expect(receiptAmountText('收款', '1200')).toBe('1200');
    expect(receiptAmountText('收款', null)).toBe('—');
  });
});

describe('开单前校验', () => {
  const validLine = { productId: 'p1', batchIds: ['b1'], qty: '10', unitPrice: '12.5' };
  const validFee = { feeName: '运费', qty: '1', unitPrice: '100', amount: '100', remark: '' };

  it('客户与至少 1 行商品是硬门槛（§3.3）', () => {
    expect(validateDraft('', [], [])).toEqual(
      expect.arrayContaining(['请选择客户', '销售单至少 1 行商品明细（§3.3）']),
    );
  });

  it('商品行必须选商品、引用至少 1 个批次（D22）', () => {
    expect(validateDraft('cu1', [{ ...validLine, productId: '', batchIds: [] }], [])).toEqual(
      expect.arrayContaining([
        '第 1 行商品：请选择商品',
        '第 1 行商品：至少引用 1 个批次（D22 只能引用本公司批次）',
      ]),
    );
  });

  it('数量必须大于 0，单价必须是非负数字', () => {
    expect(validateDraft('cu1', [{ ...validLine, qty: '0' }], [])).toContain(
      '第 1 行商品：数量必须大于 0',
    );
    expect(validateDraft('cu1', [{ ...validLine, qty: '-1' }], [])).toContain(
      '第 1 行商品：数量必须是非负数字（最多 6 位小数）',
    );
    expect(validateDraft('cu1', [{ ...validLine, unitPrice: 'abc' }], [])).toContain(
      '第 1 行商品：单价必须是非负数字（最多 6 位小数）',
    );
  });

  it('D39：费用金额按数量 × 单价（非负），负数数量 / 单价被拒，旧手填 amount 不拦也不放行', () => {
    // 数量 / 单价为负 → 拒（即使旧手填 amount 填了正数，也不能放行）
    expect(
      validateDraft('cu1', [validLine], [{ ...validFee, qty: '-1', amount: '100' }]),
    ).toContain('第 1 行费用：数量必须是非负数字');
    expect(
      validateDraft('cu1', [validLine], [{ ...validFee, unitPrice: '-1', amount: '100' }]),
    ).toContain('第 1 行费用：单价必须是非负数字');
    // 2×10 计算为 20 合法；旧手填 amount 的负数 / 非数字文本不再参与校验
    expect(
      validateDraft('cu1', [validLine], [{ ...validFee, qty: '2', unitPrice: '10', amount: '15' }]),
    ).toHaveLength(0);
    expect(
      validateDraft('cu1', [validLine], [{ ...validFee, qty: '2', unitPrice: '10', amount: '-50' }]),
    ).toHaveLength(0);
    expect(
      validateDraft('cu1', [validLine], [{ ...validFee, qty: '2', unitPrice: '10', amount: 'abc' }]),
    ).toHaveLength(0);
    expect(feeAmountOf({ ...validFee, qty: '2', unitPrice: '10', amount: '15' })).toBe('20');
  });

  it('合法单据零报错（费用选填，一条都不填也能开）', () => {
    expect(validateDraft('cu1', [validLine], [])).toHaveLength(0);
    expect(validateDraft('cu1', [validLine], [validFee])).toHaveLength(0);
  });
});

/* ---------------------- 开单现场建档（D100 静默建档） ---------------------- */

describe('开单现场建档（D100）', () => {
  const LINE = { productId: 'p1', batchIds: ['b1'], qty: '10', unitPrice: '12.5' };
  const EMPTY_FIELDS = {
    name: '张记建材',
    contactName: '',
    contactPhone: '',
    creditTermDays: '',
  };

  it('buildCustomerDraft：选填留空就不传，不传空串', () => {
    expect(buildCustomerDraft(EMPTY_FIELDS)).toEqual({ name: '张记建材' });
    expect(
      buildCustomerDraft({
        name: '  张记建材  ',
        contactName: '',
        contactPhone: '',
        creditTermDays: '',
      }),
    ).toEqual({ name: '张记建材' });
    expect(
      buildCustomerDraft({
        name: '张记建材',
        contactName: '张伟',
        contactPhone: '13800138000',
        creditTermDays: '30',
      }),
    ).toEqual({
      name: '张记建材',
      contactName: '张伟',
      contactPhone: '13800138000',
      creditTermDays: 30,
    });
  });

  it('buildCustomerDraft：账期空串不会被 Number() 变成 0（那会把账期悄悄改成现结）', () => {
    const draft = buildCustomerDraft({ ...EMPTY_FIELDS, creditTermDays: '' });
    expect(draft).not.toHaveProperty('creditTermDays');
  });

  it('validateDraft：开了新建就不再要求客户 id，改要求名称', () => {
    // 没有 customerId，但有草档 → 不该报「请选择客户」
    const withDraft = validateDraft('', [LINE], [], {
      name: '张记建材',
      creditTermDays: '',
    });
    expect(withDraft).not.toContain('请选择客户');

    // 草档名称为空 → 报新建客户的错
    const emptyName = validateDraft('', [LINE], [], { name: '   ', creditTermDays: '' });
    expect(emptyName).toContain('新建客户：请填写客户名称');
    expect(emptyName).not.toContain('请选择客户');
  });

  it('validateDraft：账期只认 0–365 的整数', () => {
    const bad = (days: string) =>
      validateDraft('', [LINE], [], { name: '张记建材', creditTermDays: days });
    expect(bad('30')).not.toContain('新建客户：账期填 0–365 的整数天数，留空表示现结');
    expect(bad('')).not.toContain('新建客户：账期填 0–365 的整数天数，留空表示现结');
    for (const days of ['30天', '-1', '366', '1.5']) {
      expect(bad(days)).toContain('新建客户：账期填 0–365 的整数天数，留空表示现结');
    }
  });
});
