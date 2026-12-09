import { describe, expect, it } from 'vitest';
import {
  DEVELOPER_BUSINESS_ROUTES,
  DeveloperBusinessBatchDetailSchema,
  DeveloperBusinessBatchListSchema,
  DeveloperBusinessClearInputSchema,
  DeveloperBusinessClearResultSchema,
  DeveloperBusinessCompaniesQuerySchema,
  DeveloperBusinessCompanySelectInputSchema,
  DeveloperBusinessDetailQuerySchema,
  DeveloperBusinessListQuerySchema,
  DeveloperBusinessOptionSchema,
  DeveloperBusinessOptionsSchema,
  DeveloperBusinessOrderDetailSchema,
  DeveloperBusinessOrderListItemSchema,
  DeveloperBusinessOrderListSchema,
  DeveloperBusinessSelectionSchema,
  DeveloperBusinessTenantSelectInputSchema,
} from './developer-business-read.js';
import { BUSINESS_DOMAIN_KEYS, DEVELOPER_ONLY_DOMAIN_KEYS, DOMAIN_KEYS } from './domains.js';
import { validateRegistry } from './registry.js';
import { ROUTES } from './routes.js';

/**
 * #605 / #612 唯一开发者主账号业务只读契约（D111）。
 *
 * 锁三件事：11 条端点签名（方法 / 路径 / operationId / scope / 审计）、
 * 选户选公司参数只能改会话选择、以及白名单响应模型对敏感字段的严格拒绝。
 */

const TENANT_A = '11111111-1111-4111-8111-111111111111';
const TENANT_B = '22222222-2222-4222-8222-222222222222';
const COMPANY_A = '33333333-3333-4333-8333-333333333333';
const COMPANY_B = '44444444-4444-4444-8444-444444444444';
const SELECTION = '55555555-5555-4555-8555-555555555555';
const ORDER_ID = '66666666-6666-4666-8666-666666666666';
const BATCH_ID = '77777777-7777-4777-8777-777777777777';

const listBase = { tenantId: TENANT_A, companyId: COMPANY_A, selectionId: SELECTION };

const EXPECTED_ROUTES = [
  ['developer_business.tenants', 'GET', '/api/v1/developer/business/tenants'],
  ['developer_business.tenant', 'POST', '/api/v1/developer/business/tenant'],
  ['developer_business.companies', 'GET', '/api/v1/developer/business/companies'],
  ['developer_business.company', 'POST', '/api/v1/developer/business/company'],
  ['developer_business.clear', 'POST', '/api/v1/developer/business/clear'],
  ['developer_business.sales.list', 'GET', '/api/v1/developer/business/sales'],
  ['developer_business.sales.detail', 'GET', '/api/v1/developer/business/sales/{id}'],
  ['developer_business.purchase.list', 'GET', '/api/v1/developer/business/purchase'],
  ['developer_business.purchase.detail', 'GET', '/api/v1/developer/business/purchase/{id}'],
  ['developer_business.batches.list', 'GET', '/api/v1/developer/business/batches'],
  ['developer_business.batches.detail', 'GET', '/api/v1/developer/business/batches/{id}'],
] as const;

describe('开发者业务只读域：独立成域，不进员工授权面', () => {
  it('developer_business 已登记，且只在开发者专属列表里', () => {
    expect(DOMAIN_KEYS).toContain('developer_business');
    expect(DEVELOPER_ONLY_DOMAIN_KEYS).toContain('developer_business');
    // 老板全量 / 岗位模板 / 个人覆盖都复用 BUSINESS_DOMAIN_KEYS，这里必须排除。
    expect(BUSINESS_DOMAIN_KEYS).not.toContain('developer_business');
  });

  it('11 条端点只要求 developer_business.read，不借用员工业务域', () => {
    expect(DEVELOPER_BUSINESS_ROUTES).toHaveLength(11);
    for (const route of DEVELOPER_BUSINESS_ROUTES) {
      expect(route.module, route.operationId).toBe('developer');
      expect(route.domain, route.operationId).toBe('developer_business');
      expect(route.action, route.operationId).toBe('read');
      expect(route.scope, route.operationId).toBe('developer_business.read');
      expect(route.ai.policy, route.operationId).toBe('forbid');
    }
    const businessScopes = new Set(['sales', 'purchase', 'inventory_qty', 'inventory_flow']);
    for (const route of DEVELOPER_BUSINESS_ROUTES) {
      expect(businessScopes.has(route.domain), route.operationId).toBe(false);
    }
  });
});

describe('11 条端点签名', () => {
  it('方法、路径、operationId 与需求一一对应', () => {
    expect(
      DEVELOPER_BUSINESS_ROUTES.map((route) => [route.operationId, route.method, route.path]),
    ).toEqual(EXPECTED_ROUTES.map(([operationId, method, path]) => [operationId, method, path]));
  });

  it('全部登记进 ROUTES 且注册表自检通过', () => {
    for (const route of DEVELOPER_BUSINESS_ROUTES) {
      expect(ROUTES.find((item) => item.operationId === route.operationId)).toBe(route);
    }
    expect(validateRegistry(ROUTES)).toEqual([]);
  });

  it('GET 业务 / 选项是敏感读，POST 选户 / 选公司 / 清除是会话写', () => {
    for (const route of DEVELOPER_BUSINESS_ROUTES) {
      if (route.method === 'GET') {
        expect(route.audit, route.operationId).toEqual({ kind: 'sensitive-read', required: true });
      } else {
        expect(route.audit, route.operationId).toEqual({ kind: 'write', required: true });
      }
    }
  });

  it('每条端点都声明了严格请求 / 响应 schema', () => {
    for (const route of DEVELOPER_BUSINESS_ROUTES) {
      expect(route.response?.status, route.operationId).toBe(200);
      expect(route.response?.schema, route.operationId).toBeTruthy();
      expect(route.request?.body ?? route.request?.query, route.operationId).toBeTruthy();
    }
  });

  it('选客户 GET 登记严格空 query：不传参数通过，多传一个即拒绝', () => {
    const tenants = DEVELOPER_BUSINESS_ROUTES.find((route) => route.operationId === 'developer_business.tenants');
    expect(tenants?.request?.query).toBeTruthy();
    expect(tenants?.request?.query?.safeParse({}).success).toBe(true);
    expect(tenants?.request?.query?.safeParse({ tenantId: TENANT_A }).success).toBe(false);
  });
});

describe('选项 / 选择 / 清除的响应形状', () => {
  it('选项只回 id 与名称，且不分页', () => {
    const options = { items: [{ id: TENANT_A, name: '阿甲客户' }] };
    expect(DeveloperBusinessOptionsSchema.parse(options)).toEqual(options);
    expect(DeveloperBusinessOptionSchema.safeParse({ id: TENANT_A, name: '阿甲客户' }).success).toBe(true);
    expect(DeveloperBusinessOptionSchema.safeParse({ id: 'not-a-uuid', name: '阿甲客户' }).success).toBe(false);
    expect(DeveloperBusinessOptionSchema.safeParse({ id: TENANT_A, name: '' }).success).toBe(false);
    expect(DeveloperBusinessOptionSchema.safeParse({ id: TENANT_A, name: '阿甲客户', phone: '13800138000' }).success).toBe(false);
    // 不是分页列表：混入 nextCursor / limit 即失败。
    expect(DeveloperBusinessOptionsSchema.safeParse({ ...options, nextCursor: null }).success).toBe(false);
  });

  it('选择：选客户后 companyId 为 null，选公司后非空', () => {
    expect(
      DeveloperBusinessSelectionSchema.parse({ selectionId: SELECTION, tenantId: TENANT_A, companyId: null }),
    ).toEqual({ selectionId: SELECTION, tenantId: TENANT_A, companyId: null });
    expect(
      DeveloperBusinessSelectionSchema.parse({
        selectionId: SELECTION,
        tenantId: TENANT_A,
        companyId: COMPANY_A,
      }),
    ).toEqual({ selectionId: SELECTION, tenantId: TENANT_A, companyId: COMPANY_A });
    expect(
      DeveloperBusinessSelectionSchema.safeParse({ selectionId: SELECTION, tenantId: TENANT_A }).success,
    ).toBe(false);
    expect(
      DeveloperBusinessSelectionSchema.safeParse({
        selectionId: SELECTION,
        tenantId: TENANT_A,
        companyId: 'not-a-uuid',
      }).success,
    ).toBe(false);
  });

  it('清除只回 { ok: true }，不夹带旧选择', () => {
    expect(DeveloperBusinessClearResultSchema.parse({ ok: true })).toEqual({ ok: true });
    expect(DeveloperBusinessClearResultSchema.safeParse({ ok: false }).success).toBe(false);
    expect(
      DeveloperBusinessClearResultSchema.safeParse({ ok: true, tenantId: TENANT_A }).success,
    ).toBe(false);
  });
});

describe('选户 / 选公司 / 清除入参', () => {
  it('选客户：tenantId 必填，selectionId 首次可省', () => {
    expect(DeveloperBusinessTenantSelectInputSchema.parse({ tenantId: TENANT_A })).toEqual({
      tenantId: TENANT_A,
    });
    expect(
      DeveloperBusinessTenantSelectInputSchema.safeParse({ tenantId: TENANT_A, selectionId: SELECTION }).success,
    ).toBe(true);
    expect(DeveloperBusinessTenantSelectInputSchema.safeParse({}).success).toBe(false);
    // 选客户不带公司：公司只能在上一步之后单独选。
    expect(
      DeveloperBusinessTenantSelectInputSchema.safeParse({ tenantId: TENANT_A, companyId: COMPANY_A }).success,
    ).toBe(false);
  });

  it('选公司：tenantId / companyId / selectionId 三者必填', () => {
    const input = { tenantId: TENANT_A, companyId: COMPANY_A, selectionId: SELECTION };
    expect(DeveloperBusinessCompanySelectInputSchema.parse(input)).toEqual(input);
    for (const missing of ['tenantId', 'companyId', 'selectionId'] as const) {
      const { [missing]: _omitted, ...rest } = input;
      expect(DeveloperBusinessCompanySelectInputSchema.safeParse(rest).success).toBe(false);
    }
    expect(
      DeveloperBusinessCompanySelectInputSchema.safeParse({ ...input, extra: true }).success,
    ).toBe(false);
  });

  it('清除：selectionId 必填', () => {
    expect(DeveloperBusinessClearInputSchema.parse({ selectionId: SELECTION })).toEqual({
      selectionId: SELECTION,
    });
    expect(DeveloperBusinessClearInputSchema.safeParse({}).success).toBe(false);
    expect(
      DeveloperBusinessClearInputSchema.safeParse({ selectionId: SELECTION, tenantId: TENANT_A }).success,
    ).toBe(false);
  });
});

describe('公司选项与业务查询参数', () => {
  it('公司选项：只能在已选客户内查，tenantId / selectionId 必填且不接收 companyId', () => {
    expect(
      DeveloperBusinessCompaniesQuerySchema.parse({ tenantId: TENANT_A, selectionId: SELECTION }),
    ).toEqual({ tenantId: TENANT_A, selectionId: SELECTION });
    expect(DeveloperBusinessCompaniesQuerySchema.safeParse({ tenantId: TENANT_A }).success).toBe(false);
    expect(
      DeveloperBusinessCompaniesQuerySchema.safeParse({
        tenantId: TENANT_A,
        selectionId: SELECTION,
        companyId: COMPANY_A,
      }).success,
    ).toBe(false);
  });

  it('列表：客户 / 公司 / 选择三者必填，after 为 uuid，limit 1..100', () => {
    expect(DeveloperBusinessListQuerySchema.parse(listBase)).toEqual(listBase);
    expect(
      DeveloperBusinessListQuerySchema.parse({ ...listBase, after: ORDER_ID, limit: '1' }),
    ).toEqual({ ...listBase, after: ORDER_ID, limit: 1 });
    expect(DeveloperBusinessListQuerySchema.parse({ ...listBase, limit: 100 }).limit).toBe(100);
    for (const limit of [0, 101, -1, 1.5]) {
      expect(DeveloperBusinessListQuerySchema.safeParse({ ...listBase, limit }).success).toBe(false);
    }
    expect(DeveloperBusinessListQuerySchema.safeParse({ ...listBase, after: 'last' }).success).toBe(false);
    for (const missing of ['tenantId', 'companyId', 'selectionId'] as const) {
      const { [missing]: _omitted, ...rest } = listBase;
      expect(DeveloperBusinessListQuerySchema.safeParse(rest).success).toBe(false);
    }
    // 不接受员工列表常见的页码 / 游标 / 关键字参数。
    expect(DeveloperBusinessListQuerySchema.safeParse({ ...listBase, page: 1 }).success).toBe(false);
    expect(DeveloperBusinessListQuerySchema.safeParse({ ...listBase, cursor: 'x' }).success).toBe(false);
    expect(DeveloperBusinessListQuerySchema.safeParse({ ...listBase, keyword: '张记' }).success).toBe(false);
  });

  it('详情：明确禁止 after / limit（不把详情当列表探针）', () => {
    expect(DeveloperBusinessDetailQuerySchema.parse(listBase)).toEqual(listBase);
    expect(
      DeveloperBusinessDetailQuerySchema.safeParse({ ...listBase, after: ORDER_ID }).success,
    ).toBe(false);
    expect(DeveloperBusinessDetailQuerySchema.safeParse({ ...listBase, limit: 10 }).success).toBe(false);
    expect(DeveloperBusinessDetailQuerySchema.safeParse({ tenantId: TENANT_A }).success).toBe(false);
  });
});

describe('业务响应只回白名单字段', () => {
  it('销售 / 采购列表项只有 id、单号、状态', () => {
    const item = { id: ORDER_ID, number: 'E-0001-20261209-0001', status: '进行中' };
    expect(DeveloperBusinessOrderListSchema.parse({ items: [item] })).toEqual({ items: [item] });
    expect(DeveloperBusinessOrderListItemSchema.parse(item)).toEqual(item);
    for (const extra of [
      { totalAmount: '100.00' },
      { amount: '100.00' },
      { handlerId: '88888888-8888-4888-8888-888888888888' },
      { customerName: '张记建材' },
      { supplierName: '李记钢材' },
      { phone: '13800138000' },
      { nextCursor: null },
    ]) {
      expect(DeveloperBusinessOrderListItemSchema.safeParse({ ...item, ...extra }).success).toBe(false);
    }
  });

  it('销售 / 采购详情只有单号、状态与行号 / 数量', () => {
    const detail = {
      id: ORDER_ID,
      number: 'E-0001-20261209-0001',
      status: '已完成',
      lines: [
        { lineNo: 1, quantity: '12.500000' },
        { lineNo: 2, quantity: '3' },
      ],
    };
    expect(DeveloperBusinessOrderDetailSchema.parse(detail)).toEqual(detail);
    for (const extra of [
      { unitPrice: '10.00' },
      { amount: '125.00' },
      { productName: '螺纹钢' },
      { customerName: '张记建材' },
      { fees: [] },
      { receiptBalance: '0.00' },
      { handlerId: '88888888-8888-4888-8888-888888888888' },
    ]) {
      expect(
        DeveloperBusinessOrderDetailSchema.safeParse({
          ...detail,
          lines: [{ ...detail.lines[0], ...extra }],
        }).success,
      ).toBe(false);
    }
    expect(
      DeveloperBusinessOrderDetailSchema.safeParse({ ...detail, lines: [{ lineNo: 0, quantity: '1' }] }).success,
    ).toBe(false);
    expect(
      DeveloperBusinessOrderDetailSchema.safeParse({ ...detail, lines: [{ lineNo: 1, quantity: '-1' }] }).success,
    ).toBe(false);
    expect(
      DeveloperBusinessOrderDetailSchema.safeParse({ ...detail, lines: [{ lineNo: 1, quantity: '1.1234567' }] }).success,
    ).toBe(false);
    expect(DeveloperBusinessOrderDetailSchema.safeParse({ id: ORDER_ID, number: 'x', status: 'y' }).success).toBe(false);
  });

  it('库存批次列表只有 id、批次号、可用数量', () => {
    const item = { id: BATCH_ID, number: 'B-0001-20261209-0001', availableQty: '8.000000' };
    expect(DeveloperBusinessBatchListSchema.parse({ items: [item] })).toEqual({ items: [item] });
    for (const extra of [
      { lockedUnitCost: '12.00' },
      { cost: '12.00' },
      { productName: '螺纹钢' },
      { custodianId: '88888888-8888-4888-8888-888888888888' },
      { pendingOccupancies: [] },
    ]) {
      expect(DeveloperBusinessBatchDetailSchema.safeParse({ ...item, remainingQty: '8', ...extra }).success).toBe(false);
    }
  });

  it('库存批次详情只有可用量与剩余量', () => {
    const detail = { id: BATCH_ID, number: 'B-0001-20261209-0001', availableQty: '8', remainingQty: '10' };
    expect(DeveloperBusinessBatchDetailSchema.parse(detail)).toEqual(detail);
    expect(DeveloperBusinessBatchDetailSchema.safeParse({ ...detail, availableQty: 'lots' }).success).toBe(false);
    expect(DeveloperBusinessBatchDetailSchema.safeParse({ ...detail, remainingQty: '-1' }).success).toBe(false);
    expect(DeveloperBusinessBatchDetailSchema.safeParse({ ...detail, lockedUnitCost: '12' }).success).toBe(false);
  });
});
