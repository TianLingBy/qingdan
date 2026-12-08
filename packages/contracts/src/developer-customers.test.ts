import { describe, expect, it } from 'vitest';
import {
  DeveloperCustomerDirectoryPageSchema,
  DeveloperCustomerDirectoryQuerySchema,
  DeveloperCustomerEmployeeListQuerySchema,
  DeveloperCustomerEmployeePageSchema,
  DeveloperCustomerEmployeeSchema,
  DeveloperCustomerOwnerSchema,
} from './developer-customers.js';
import { MAX_PAGE_LIMIT } from './pagination.js';

/**
 * #600 B1：被管理对象是「开通轻单的客户（tenant）」，不是业务往来单位 customer。
 * 目录每项直接表示一个 tenant；员工列表不再带业务 customerId。
 */

const TENANT_A = '11111111-1111-4111-8111-111111111111';
const TENANT_B = '22222222-2222-4222-8222-222222222222';
const OWNER_1 = '55555555-5555-4555-8555-555555555555';
const OWNER_2 = '66666666-6666-4666-8666-666666666666';

const owner = (id: string, name: string) => ({
  id,
  name,
  phoneMasked: '138****8000',
  status: '在职' as const,
});

const tenantEntry = (tenantId: string, name: string, owners: ReturnType<typeof owner>[]) => ({
  tenantId,
  name,
  status: '启用' as const,
  version: 1,
  owners,
});

describe('目录每项直接表示一个 tenant，owners 全量保留', () => {
  it('零个与多个所有者都不丢失，多个租户各自独立', () => {
    const page = {
      items: [
        { ...tenantEntry(TENANT_A, '阿甲租户', [owner(OWNER_1, '张三'), owner(OWNER_2, '李四')]) },
        { ...tenantEntry(TENANT_B, '乙租户', []), status: '停用' as const, version: 4 },
      ],
      nextCursor: null,
    };
    const parsed = DeveloperCustomerDirectoryPageSchema.parse(page);
    expect(parsed).toEqual(page);
    expect(parsed.items.map((t) => t.tenantId)).toEqual([TENANT_A, TENANT_B]);
    expect(parsed.items[0]?.owners.map((o) => o.id)).toEqual([OWNER_1, OWNER_2]);
    expect(parsed.items[1]?.owners).toEqual([]);
    // 每项就是租户本身：不存在 tenants -> customers[] 的嵌套层级。
    expect(parsed.items[0]).not.toHaveProperty('customers');
  });

  it('旧的分组嵌套（tenant -> customers[]）被拒绝', () => {
    const legacy = {
      items: [{ tenantId: TENANT_A, customers: [{ id: '33333333-3333-4333-8333-333333333333', tenantId: TENANT_A, name: '旧客户', owners: [] }] }],
      nextCursor: null,
    };
    expect(DeveloperCustomerDirectoryPageSchema.safeParse(legacy).success).toBe(false);
  });

  it('顶层目录项混入业务客户字段即拒绝', () => {
    const base = tenantEntry(TENANT_A, '阿甲租户', []);
    const businessFields = [
      { customerId: '33333333-3333-4333-8333-333333333333' },
      { customerNo: 'C001' },
      { contactName: '张三' },
      { contactPhone: '13800138000' },
      { creditTermDays: 30 },
      { customers: [] },
      { orders: [] },
      { inventory: [] },
    ];
    for (const extra of businessFields) {
      expect(DeveloperCustomerDirectoryPageSchema.safeParse({
        items: [{ ...base, ...extra }], nextCursor: null,
      }).success).toBe(false);
    }
  });
});

describe('所有者手机号只收掩码、状态对齐迁移', () => {
  it('掩码通过，明文或残缺掩码拒绝', () => {
    expect(DeveloperCustomerOwnerSchema.safeParse(owner(OWNER_1, '张三')).success).toBe(true);
    for (const phoneMasked of ['13800138000', '138****800', '***8000', '138****80000']) {
      expect(DeveloperCustomerOwnerSchema.safeParse({ ...owner(OWNER_1, '张三'), phoneMasked }).success).toBe(false);
    }
  });

  it('个人状态只接受员工表的 在职 / 停用，租户状态值不能混用', () => {
    for (const status of ['在职', '停用'] as const) {
      expect(DeveloperCustomerOwnerSchema.safeParse({ ...owner(OWNER_1, '张三'), status }).success).toBe(true);
    }
    for (const status of ['启用', 'active', 'pending']) {
      expect(DeveloperCustomerOwnerSchema.safeParse({ ...owner(OWNER_1, '张三'), status }).success).toBe(false);
    }
  });

  it('整户状态只接受租户表的 启用 / 停用', () => {
    const base = tenantEntry(TENANT_A, '阿甲租户', []);
    expect(DeveloperCustomerDirectoryPageSchema.safeParse({
      items: [{ ...base, status: '停用' }], nextCursor: null,
    }).success).toBe(true);
    for (const status of ['在职', 'active', 'pending']) {
      expect(DeveloperCustomerDirectoryPageSchema.safeParse({
        items: [{ ...base, status }], nextCursor: null,
      }).success).toBe(false);
    }
  });
});

describe('搜索与有界分页', () => {
  it('limit 上限是 MAX_PAGE_LIMIT，越界/零/负数一律拒绝', () => {
    expect(DeveloperCustomerEmployeeListQuerySchema.safeParse({ limit: MAX_PAGE_LIMIT }).success).toBe(true);
    expect(DeveloperCustomerEmployeeListQuerySchema.safeParse({ limit: MAX_PAGE_LIMIT + 1 }).success).toBe(false);
    expect(DeveloperCustomerDirectoryQuerySchema.safeParse({ limit: MAX_PAGE_LIMIT + 1 }).success).toBe(false);
    for (const limit of [0, -1, 1.5]) {
      expect(DeveloperCustomerEmployeeListQuerySchema.safeParse({ limit }).success).toBe(false);
    }
  });

  it('关键字去除首尾空白后必须非空，且不接收未知查询参数', () => {
    expect(DeveloperCustomerEmployeeListQuerySchema.parse({ keyword: ' 张三 ', limit: 20 }).keyword).toBe('张三');
    expect(DeveloperCustomerEmployeeListQuerySchema.safeParse({ keyword: '   ' }).success).toBe(false);
    expect(DeveloperCustomerEmployeeListQuerySchema.safeParse({ q: '张三' }).success).toBe(false);
  });
});

describe('租户内员工列表保留归属、isOwner、个人状态与版本', () => {
  const employee = {
    id: '88888888-8888-4888-8888-888888888888',
    tenantId: TENANT_A,
    name: '王五',
    phoneMasked: '139****0001',
    status: '停用' as const,
    isOwner: true,
    version: 3,
  };

  it('完整元数据原样返回，业务 customerId 不是归属字段', () => {
    const parsed = DeveloperCustomerEmployeePageSchema.parse({ items: [employee], nextCursor: null });
    expect(parsed.items[0]).toEqual(employee);
    expect(parsed.items[0]?.isOwner).toBe(true);
    expect(parsed.items[0]?.tenantId).toBe(TENANT_A);
    expect(parsed.items[0]).not.toHaveProperty('customerId');
  });

  it('多余的 customerId 与业务客户字段、明文号码被拒绝', () => {
    for (const extra of [
      { customerId: '33333333-3333-4333-8333-333333333333' },
      { customerNo: 'C001' },
      { phone: '13900000001' },
      { orders: [] },
      { inventory: [] },
    ]) {
      expect(DeveloperCustomerEmployeeSchema.safeParse({ ...employee, ...extra }).success).toBe(false);
      expect(DeveloperCustomerEmployeePageSchema.safeParse({ items: [{ ...employee, ...extra }], nextCursor: null }).success).toBe(false);
    }
  });

  it('必须带 isOwner 与 version（对齐 employee 表的 NOT NULL 列）', () => {
    for (const missing of ['isOwner', 'version'] as const) {
      const { [missing]: _omitted, ...rest } = employee;
      expect(DeveloperCustomerEmployeeSchema.safeParse(rest).success).toBe(false);
    }
    expect(DeveloperCustomerEmployeeSchema.safeParse({ ...employee, isOwner: false }).success).toBe(true);
  });
});
