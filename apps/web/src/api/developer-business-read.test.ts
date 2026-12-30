import { describe, expect, it } from 'vitest';
import { ApiClient } from './client';
import { createDeveloperBusinessReadApi } from './developer-business-read';

const TENANT = '11111111-1111-4111-8111-111111111111';
const COMPANY = '22222222-2222-4222-8222-222222222222';
const ROW = '33333333-3333-4333-8333-333333333333';
const SELECTION = '44444444-4444-4444-8444-444444444444';

interface Call {
  url: string;
  method: string;
  headers: Headers;
  body: string | null;
}

function makeApi() {
  const calls: Call[] = [];
  const client = new ApiClient({
    baseUrl: '/api/v1',
    fetchImpl: async (input, init) => {
      calls.push({
        url: String(input),
        method: init?.method ?? 'GET',
        headers: new Headers(init?.headers),
        body: init?.body === undefined ? null : String(init.body),
      });
      return new Response(JSON.stringify({ items: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    },
  });
  return { api: createDeveloperBusinessReadApi(client), calls };
}

const query = { tenantId: TENANT, companyId: COMPANY, selectionId: SELECTION, limit: 20 };
const detail = { tenantId: TENANT, companyId: COMPANY, selectionId: SELECTION };

describe('developer-business-read 手动保活头', () => {
  it('11 条业务读取仅在显式 interaction=manual 时带请求头；默认调用不发送', async () => {
    const { api, calls } = makeApi();
    await api.listTenants();
    await api.listTenants({ interaction: 'manual' });
    await api.selectTenant({ tenantId: TENANT, selectionId: SELECTION }, { interaction: 'manual' });
    await api.listCompanies(
      { tenantId: TENANT, selectionId: SELECTION },
      { interaction: 'manual' },
    );
    await api.selectCompany(
      { tenantId: TENANT, companyId: COMPANY, selectionId: SELECTION },
      { interaction: 'manual' },
    );
    await api.clearSelection({ selectionId: SELECTION }, { interaction: 'manual' });
    await api.listSales(query, { interaction: 'manual' });
    await api.getSale(ROW, detail, { interaction: 'manual' });
    await api.listPurchase(query, { interaction: 'manual' });
    await api.getPurchase(ROW, detail, { interaction: 'manual' });
    await api.listBatches(query, { interaction: 'manual' });
    await api.getBatch(ROW, detail, { interaction: 'manual' });

    expect(calls).toHaveLength(12);
    expect(calls[0]!.headers.get('X-Developer-Interaction')).toBeNull();
    for (const call of calls.slice(1)) {
      expect(call.headers.get('X-Developer-Interaction')).toBe('manual');
      expect(call.headers.get('X-Developer-TOTP')).toBeNull();
      expect(call.headers.get('If-Match')).toBeNull();
      expect(call.url).not.toContain('manual');
      expect(call.body ?? '').not.toContain('manual');
    }
    expect(calls[1]!.method).toBe('GET');
    expect(calls[2]!.method).toBe('POST');
    expect(JSON.parse(calls[2]!.body!)).toEqual({ tenantId: TENANT, selectionId: SELECTION });
    expect(JSON.parse(calls[5]!.body!)).toEqual({ selectionId: SELECTION });
    // 再次默认调用不得继承上一次手动头。
    await api.listTenants();
    expect(calls[12]!.headers.get('X-Developer-Interaction')).toBeNull();
  });
});
