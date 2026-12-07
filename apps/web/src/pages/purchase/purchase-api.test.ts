import { describe, expect, it } from 'vitest';
import { ApiClient } from '../../api/client';
import {
  MASKED_AMOUNT,
  buildSupplierDraft,
  cancelDisabledReason,
  createPurchaseApi,
  formatMoney,
  formatMoneyCompact,
  formatQty,
  isNegativeDecimal,
  isPositiveDecimal,
  multiplyDecimal,
  purchaseQueryKeys,
  sumDecimal,
} from './purchase-api';

function jsonResponse(body: unknown, status: number): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function headerOf(init: RequestInit, name: string): string | null {
  return new Headers(init.headers).get(name);
}

describe('采购单接口封装', () => {
  it('列表带上公司/供应商/状态/关键字/游标，走 GET /purchase-orders', async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    const api = createPurchaseApi(
      new ApiClient({
        baseUrl: '/api/v1',
        fetchImpl: async (input, init) => {
          calls.push({ url: String(input), init: init ?? {} });
          return jsonResponse({ items: [], nextCursor: null }, 200);
        },
      }),
    );

    await api.list({
      companyId: 'c1',
      supplierId: 's1',
      status: '进行中',
      keyword: '宁波',
      cursor: 'cursor-1',
      limit: 20,
    });

    expect(calls[0]?.init.method).toBe('GET');
    expect(calls[0]?.url).toBe(
      '/api/v1/purchase-orders?companyId=c1&supplierId=s1&status=%E8%BF%9B%E8%A1%8C%E4%B8%AD&keyword=%E5%AE%81%E6%B3%A2&cursor=cursor-1&limit=20',
    );
    // 会话是 HttpOnly Cookie（D59⑦）
    expect(calls[0]?.init.credentials).toBe('include');
  });

  it('页码模式带上 page / pageSize / sort / order，且不带 cursor（D95，两者互斥否则 422）', async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    const api = createPurchaseApi(
      new ApiClient({
        baseUrl: '/api/v1',
        fetchImpl: async (input, init) => {
          calls.push({ url: String(input), init: init ?? {} });
          return jsonResponse(
            { items: [], total: 0, page: 2, pageSize: 20, nextCursor: null },
            200,
          );
        },
      }),
    );

    await api.list({ page: 2, pageSize: 20, sort: 'totalAmount', order: 'asc' });

    const url = calls[0]?.url ?? '';
    expect(url).toBe(
      '/api/v1/purchase-orders?page=2&pageSize=20&sort=totalAmount&order=asc',
    );
    // cursor 与 page 同时发会被后端 422 —— 这里必须一个都不带
    expect(url).not.toContain('cursor');
  });

  it('创建不带单号（服务端生成 D16），PUT 语义用 POST', async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    const api = createPurchaseApi(
      new ApiClient({
        baseUrl: '/api/v1',
        fetchImpl: async (input, init) => {
          calls.push({ url: String(input), init: init ?? {} });
          return jsonResponse({ id: 'o1' }, 201);
        },
      }),
    );

    await api.create({
      companyId: 'c1',
      supplierId: 's1',
      handlerId: 'e1',
      lines: [{ productId: 'p1', qty: '500', unitPrice: '8.6', amount: '4300' }],
    });

    expect(calls[0]?.url).toBe('/api/v1/purchase-orders');
    expect(calls[0]?.init.method).toBe('POST');
    const body = JSON.parse(String(calls[0]?.init.body)) as Record<string, unknown>;
    expect(body.orderNo).toBeUndefined();
    expect(body.lines).toEqual([{ productId: 'p1', qty: '500', unitPrice: '8.6', amount: '4300' }]);
  });

  it('修改 / 取消都带强 ETag If-Match（D60），版本不一致由服务端 409', async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    const api = createPurchaseApi(
      new ApiClient({
        baseUrl: '/api/v1',
        fetchImpl: async (input, init) => {
          calls.push({ url: String(input), init: init ?? {} });
          return jsonResponse({ id: 'o1' }, 200);
        },
      }),
    );

    await api.update('o1', { supplierId: 's2' }, 7);
    await api.cancel('o1', 7);

    expect(calls[0]?.url).toBe('/api/v1/purchase-orders/o1');
    expect(calls[0]?.init.method).toBe('PATCH');
    expect(headerOf(calls[0]!.init, 'If-Match')).toBe('"7"');

    expect(calls[1]?.url).toBe('/api/v1/purchase-orders/o1/cancel');
    expect(calls[1]?.init.method).toBe('POST');
    expect(headerOf(calls[1]!.init, 'If-Match')).toBe('"7"');
    // 取消没有请求体：不能给服务端塞一个空对象
    expect(calls[1]?.init.body).toBeUndefined();
  });

  it('完成走 POST /purchase-orders/{id}/complete，带 If-Match 且无请求体', async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    const api = createPurchaseApi(
      new ApiClient({
        baseUrl: '/api/v1',
        fetchImpl: async (input, init) => {
          calls.push({ url: String(input), init: init ?? {} });
          return jsonResponse({ id: 'o1' }, 200);
        },
      }),
    );

    await api.complete('o1', 9);

    expect(calls[0]?.url).toBe('/api/v1/purchase-orders/o1/complete');
    expect(calls[0]?.init.method).toBe('POST');
    expect(headerOf(calls[0]!.init, 'If-Match')).toBe('"9"');
    // 完成端点 request: {}，前端不能自己加 body（reason 只约束 AI 调用）
    expect(calls[0]?.init.body).toBeUndefined();
  });

  it('查询键按筛选条件区分，避免不同筛选共用缓存', () => {
    expect(purchaseQueryKeys.list({ status: '进行中' })).not.toEqual(
      purchaseQueryKeys.list({ status: '已取消' }),
    );
    expect(purchaseQueryKeys.detail('o1')).toEqual(['purchase-orders', 'detail', 'o1']);
  });

  it('发货带 If-Match 与逐行去向（D94 ①），行号从 1 起', async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    const api = createPurchaseApi(
      new ApiClient({
        baseUrl: '/api/v1',
        fetchImpl: async (input, init) => {
          calls.push({ url: String(input), init: init ?? {} });
          return jsonResponse({ id: 'o1' }, 200);
        },
      }),
    );

    await api.ship(
      'o1',
      {
        lines: [
          { lineNo: 1, transitTo: 'warehouse' },
          { lineNo: 2, transitTo: 'processor', processorId: 'proc-1' },
        ],
      },
      5,
    );

    expect(calls[0]?.url).toBe('/api/v1/purchase-orders/o1/ship');
    expect(calls[0]?.init.method).toBe('POST');
    expect(headerOf(calls[0]!.init, 'If-Match')).toBe('"5"');
    expect(JSON.parse(String(calls[0]?.init.body))).toEqual({
      lines: [
        { lineNo: 1, transitTo: 'warehouse' },
        { lineNo: 2, transitTo: 'processor', processorId: 'proc-1' },
      ],
    });
  });

  it('撤销发货把原因放 X-Reason 头，不发 body（服务端读的是 auditReason）', async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    const api = createPurchaseApi(
      new ApiClient({
        baseUrl: '/api/v1',
        fetchImpl: async (input, init) => {
          calls.push({ url: String(input), init: init ?? {} });
          return jsonResponse({ id: 'o1' }, 200);
        },
      }),
    );

    await api.revokeShip('o1', 6, '供应商发错货');

    expect(calls[0]?.url).toBe('/api/v1/purchase-orders/o1/ship/revoke');
    expect(calls[0]?.init.method).toBe('POST');
    expect(headerOf(calls[0]!.init, 'If-Match')).toBe('"6"');
    // 中文原因由 ApiClient 统一 percent-encode（HTTP 头只吃 ByteString，见 client.test）
    expect(headerOf(calls[0]!.init, 'X-Reason')).toBe(encodeURIComponent('供应商发错货'));
    // 路由没有 body schema：塞一个 { reason } 会让人误以为那是契约
    expect(calls[0]?.init.body).toBeUndefined();
  });

  it('到货确认走 POST /purchase-orders/{id}/receive，带 If-Match 且无请求体', async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    const api = createPurchaseApi(
      new ApiClient({
        baseUrl: '/api/v1',
        fetchImpl: async (input, init) => {
          calls.push({ url: String(input), init: init ?? {} });
          return jsonResponse({ id: 'o1' }, 200);
        },
      }),
    );

    await api.receive('o1', 8);

    expect(calls[0]?.url).toBe('/api/v1/purchase-orders/o1/receive');
    expect(calls[0]?.init.method).toBe('POST');
    expect(headerOf(calls[0]!.init, 'If-Match')).toBe('"8"');
    expect(calls[0]?.init.body).toBeUndefined();
  });

  it('F1：导出 CSV 走 GET /purchase-orders/export，保留筛选与 scope，丢掉分页排序参数', async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    const api = createPurchaseApi(
      new ApiClient({
        baseUrl: '/api/v1',
        fetchImpl: async (input, init) => {
          calls.push({ url: String(input), init: init ?? {} });
          return new Response('\uFEFF单号\r\n', {
            status: 200,
            headers: {
              'content-type': 'text/csv; charset=utf-8',
              'content-disposition': "attachment; filename*=UTF-8''%E9%87%87%E8%B4%AD%E5%8D%95.csv",
            },
          });
        },
      }),
    );

    const exported = await api.exportCsv({
      companyId: 'c1',
      status: '已完成',
      scope: 'mine',
      pageSize: 20,
      page: 2,
      sort: 'orderNo',
    });

    expect(calls[0]?.init.method).toBe('GET');
    expect(calls[0]?.url).toBe(
      '/api/v1/purchase-orders/export?companyId=c1&status=%E5%B7%B2%E5%AE%8C%E6%88%90&scope=mine',
    );
    expect(new Headers(calls[0]?.init.headers).get('Accept')).toBe('*/*');
    expect(exported.filename).toBe('采购单.csv');
  });
});

describe('decimal 定点运算（D54 numeric(18,6)）', () => {
  it('数量 × 单价 不产生浮点误差', () => {
    expect(multiplyDecimal('2', '12.5')).toBe('25');
    expect(multiplyDecimal('3', '0.1')).toBe('0.3');
    expect(multiplyDecimal('500', '8.6')).toBe('4300');
    expect(multiplyDecimal('1.5', '2.25')).toBe('3.375');
  });

  it('合计支持带符号金额（费用行本身非负，D83）', () => {
    expect(sumDecimal(['4300', '120', '-200'])).toBe('4220');
    expect(sumDecimal(['0.1', '0.2'])).toBe('0.3');
    expect(sumDecimal([])).toBe('0');
    // 负号必须在拼小数位之前摘掉，否则 -1.5 会被算成 -0.5
    expect(sumDecimal(['-1.5', '0.5'])).toBe('-1');
  });

  it('合法性判定与前后端口径一致', () => {
    expect(isPositiveDecimal('12.5')).toBe(true);
    expect(isPositiveDecimal('12.1234567')).toBe(false);
    expect(isPositiveDecimal('-1')).toBe(false);
    expect(isPositiveDecimal('')).toBe(false);

    expect(isNegativeDecimal('-3')).toBe(true);
    expect(isNegativeDecimal('-0.00')).toBe(false);
    expect(isNegativeDecimal('3')).toBe(false);
  });
});

describe('金额展示（D79 遮罩）', () => {
  it('null 显示破折号，绝不用 0 顶替', () => {
    expect(formatMoney(null)).toBe(MASKED_AMOUNT);
    expect(formatMoney(null)).not.toContain('0');
  });

  it('保留两位小数与千分位，负数符号在币种前', () => {
    expect(formatMoney('4300')).toBe('¥4,300.00');
    expect(formatMoney('1234.5')).toBe('¥1,234.50');
    expect(formatMoney('-100')).toBe('-¥100.00');
    expect(formatMoney('0')).toBe('¥0.00');
  });

  it('数量去尾零，整数不显示小数点', () => {
    expect(formatQty('500.000000')).toBe('500');
    expect(formatQty('1.500000')).toBe('1.5');
  });

  it('列表口径不补 .00 —— 稿子写 ¥8,600，不是 ¥8,600.00', () => {
    expect(formatMoneyCompact('8600')).toBe('¥8,600');
    expect(formatMoneyCompact('8600.00')).toBe('¥8,600');
    expect(formatMoneyCompact('0')).toBe('¥0');
  });

  it('列表口径有小数才出小数点，分位尾零去掉', () => {
    expect(formatMoneyCompact('1234.5')).toBe('¥1,234.5');
    expect(formatMoneyCompact('12.50')).toBe('¥12.5');
    expect(formatMoneyCompact('0.05')).toBe('¥0.05');
    expect(formatMoneyCompact('1.239')).toBe('¥1.23');
    expect(formatMoneyCompact('-100')).toBe('-¥100');
  });

  it('列表口径 null 仍是破折号，不用 0 顶替（D79）', () => {
    expect(formatMoneyCompact(null)).toBe(MASKED_AMOUNT);
    expect(formatMoneyCompact(null)).not.toContain('0');
  });

  it('不可取消的原因是给人看的话，不是错误码', () => {
    expect(cancelDisabledReason('already_completed')).toContain('已完成');
    expect(cancelDisabledReason('has_downstream')).toContain('下游');
    expect(cancelDisabledReason(null)).toBeNull();
    expect(cancelDisabledReason('whatever')).toContain('不可取消');
  });
});

/* ---------------------- 开单现场建档（D100 静默建档） ---------------------- */

describe('buildSupplierDraft（D100）', () => {
  it('空串变「不传」，名称 trim，不带 companyId', () => {
    expect(
      buildSupplierDraft({ name: '  宏发五金  ', contactName: '', contactPhone: '' }),
    ).toEqual({ name: '宏发五金' });
    expect(
      buildSupplierDraft({ name: '宏发五金', contactName: '王宏', contactPhone: '13900000000' }),
    ).toEqual({ name: '宏发五金', contactName: '王宏', contactPhone: '13900000000' });
    expect(
      buildSupplierDraft({ name: '宏发五金', contactName: '', contactPhone: '' }),
    ).not.toHaveProperty('companyId');
  });
});
