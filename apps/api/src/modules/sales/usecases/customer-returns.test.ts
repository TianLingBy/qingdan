import { registerServices, resetServices } from '../../../platform/services/registry.js';
import { inventoryServices } from '../../inventory/services/ports.js';
import {
  AppError,
  type CustomerReturn,
  type SalesOrder,
  type ScopeMatrix,
} from '@qingdan/contracts';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Principal } from '../../../platform/auth/principal.js';
import { computeAuthz } from '../../../platform/authz/service.js';
import { DEMO_IDS, seed } from '../../../platform/db/seed.js';
import {
  createTestDatabase,
  type TestDatabase,
} from '../../../testing/pglite.js';
import {
  completeCustomerReturn,
  createCustomerReturn,
  getCustomerReturn,
  listCustomerReturns,
} from './customer-returns.js';
import {
  completeSalesOrder,
  createSalesOrder,
  shipSalesOrder,
} from './sales-orders.js';

const CUSTOMER_ID = '01900000-0000-7000-8000-000000006101';
const PRODUCT_ID = '01900000-0000-7000-8000-000000006111';
const BATCH_ID = '01900000-0000-7000-8000-000000006121';
const OTHER_COMPANY_ID = '01900000-0000-7000-8000-000000006131';
/** 自定义岗位（preset_key IS NULL）员工：权限只来自岗位授权。 */
const CUSTOM_POSITION_ID = '01900000-0000-7000-8000-000000006141';
const CUSTOM_EMPLOYEE_ID = '01900000-0000-7000-8000-000000006151';
/** 分到「老板」预设岗位、但个人覆盖撤销 customer_return.create 的员工。 */
const OWNER_POSITION_EMPLOYEE_ID = '01900000-0000-7000-8000-000000006152';

const SALES_SCOPE: ScopeMatrix = [
  {
    domain: 'sales',
    actions: ['read', 'create', 'update', 'delete', 'view_price', 'ship', 'approve'],
  },
];
const RETURN_WRITE_SCOPE: ScopeMatrix = [
  { domain: 'customer_return', actions: ['read', 'create', 'approve'] },
];
const RETURN_READ_SCOPE: ScopeMatrix = [
  { domain: 'customer_return', actions: ['read'] },
];

interface FakeRequestInput {
  readonly principal: Principal;
  readonly params?: Record<string, unknown>;
  readonly query?: Record<string, unknown>;
  readonly headers?: Record<string, string>;
  readonly body?: unknown;
  readonly auditReason?: string | null;
}

function makeRequest(input: FakeRequestInput): FastifyRequest {
  return {
    principal: input.principal,
    params: input.params ?? {},
    query: input.query ?? {},
    body: input.body,
    headers: input.headers ?? {},
    ip: '127.0.0.1',
    auditSource: 'web',
    auditReason: input.auditReason ?? null,
  } as unknown as FastifyRequest;
}

function makeReply(): {
  reply: FastifyReply;
  state: { statusCode: number };
} {
  const state = { statusCode: 200 };
  const reply = {
    status(code: number) {
      state.statusCode = code;
      return reply;
    },
    header() {
      return reply;
    },
  };
  return { reply: reply as unknown as FastifyReply, state };
}

function principal(overrides: Partial<Principal> = {}): Principal {
  return {
    actorType: 'employee',
    actorId: DEMO_IDS.ownerEmployeeId,
    tenantId: DEMO_IDS.tenantId,
    employeeId: DEMO_IDS.ownerEmployeeId,
    credentialId: 'customer-return-session-test',
    companyIds: [DEMO_IDS.companyId],
    scope: RETURN_WRITE_SCOPE,
    source: 'web',
    credentialType: 'session',
    sessionRenewed: false,
    ...overrides,
  };
}

function managerPrincipal(
  overrides: Partial<Principal> = {},
): Principal {
  return principal({
    actorId: DEMO_IDS.managerEmployeeId,
    employeeId: DEMO_IDS.managerEmployeeId,
    credentialId: 'manager-return-session-test',
    ...overrides,
  });
}

async function expectAppError(
  promise: Promise<unknown>,
  code: string,
): Promise<void> {
  await expect(promise).rejects.toBeInstanceOf(AppError);
  await expect(promise).rejects.toMatchObject({ code });
}

describe('sales R 客户退货用例（PGlite + seed 演示租户）', () => {
  let test: TestDatabase;

  function readCtx(
    overrides: Partial<Principal> = {},
    parts: Partial<FakeRequestInput> = {},
  ) {
    return {
      database: test.database,
      request: makeRequest({ principal: principal(overrides), ...parts }),
    };
  }

  function writeCtx(
    body: unknown,
    overrides: Partial<Principal> = {},
    auditReason: string | null = null,
  ) {
    const { reply, state } = makeReply();
    return {
      ctx: {
        database: test.database,
        request: makeRequest({
          principal: principal(overrides),
          body,
          auditReason,
        }),
        reply,
      },
      state,
    };
  }

  async function createOrderWithLines(
    lines: readonly {
      readonly batchIds: readonly string[];
      readonly qty: string;
      readonly unitPrice?: string;
      readonly productId?: string;
    }[],
    status: '已完成' | '进行中' = '已完成',
  ): Promise<SalesOrder> {
    const { reply } = makeReply();
    const order = await createSalesOrder({
      database: test.database,
      request: makeRequest({
        principal: principal({ scope: SALES_SCOPE }),
        body: {
          companyId: DEMO_IDS.companyId,
          customerId: CUSTOMER_ID,
          handlerId: DEMO_IDS.ownerEmployeeId,
          lines: lines.map((line) => ({
            productId: line.productId ?? PRODUCT_ID,
            batchIds: line.batchIds,
            qty: line.qty,
            unitPrice: line.unitPrice ?? '15',
            amount: '999',
          })),
          fees: [],
        },
      }),
      reply,
    });
    if (status === '已完成') {
      // 走真实出库 + 签收链路，生成 E 出库库存流水（客户退货按批次核验实际出库）。
      const salesPrincipal = principal({ scope: SALES_SCOPE });
      const shipped = await shipSalesOrder({
        database: test.database,
        request: makeRequest({
          principal: salesPrincipal,
          params: { id: order.id },
          headers: { 'if-match': `"${order.version}"` },
        }),
        reply: makeReply().reply,
      });
      return completeSalesOrder({
        database: test.database,
        request: makeRequest({
          principal: salesPrincipal,
          params: { id: order.id },
          headers: { 'if-match': `"${shipped.version}"` },
        }),
        reply: makeReply().reply,
      });
    }
    return order;
  }

  async function createOrder(status: '已完成' | '进行中' = '已完成'): Promise<SalesOrder> {
    return createOrderWithLines([{ batchIds: [BATCH_ID], qty: '2' }], status);
  }

  async function insertBatch(id: string, batchNo: string, inboundQty = '1000') {
    await test.database.query(
      `INSERT INTO inventory_batch
         (id, tenant_id, company_id, product_id, batch_no, locked_unit_cost,
          inbound_qty, referenced_qty, in_transit_qty, pending_execution_qty, custodian_id)
       VALUES ($1, $2, $3, $4, $5, '10', $6, '0', '0', '0', $7)
       ON CONFLICT (id) DO NOTHING`,
      [
        id,
        DEMO_IDS.tenantId,
        DEMO_IDS.companyId,
        PRODUCT_ID,
        batchNo,
        inboundQty,
        DEMO_IDS.ownerEmployeeId,
      ],
    );
  }

  async function createReturn(
    originalSalesOrderId: string,
    payload: Record<string, unknown> = {},
    overrides: Partial<Principal> = {},
  ): Promise<{ customerReturn: CustomerReturn; statusCode: number }> {
    const { ctx, state } = writeCtx(
      {
        companyId: DEMO_IDS.companyId,
        originalSalesOrderId,
        returnType: '退货退款',
        refundMode: '原路退款',
        lines: [
          {
            productId: PRODUCT_ID,
            batchIds: [BATCH_ID],
            qty: '2',
            unitPrice: '12.5',
            amount: '999',
          },
        ],
        refundAmount: '25',
        ...payload,
      },
      overrides,
    );
    const customerReturn = await createCustomerReturn(ctx);
    return { customerReturn, statusCode: state.statusCode };
  }

  beforeAll(async () => {
    test = await createTestDatabase();
    await seed(test.database);
    registerServices({
      ...inventoryServices,
      settlementDraft: {
        createDraft: async () => ({
          id: '01900000-0000-7000-8000-0000000061a1',
          orderNo: 'C-RETURN-TEST-0001',
          version: 1,
          auditId: '01900000-0000-7000-8000-0000000061a2',
        }),
      },
    });
    await test.database.query(
      `INSERT INTO company (id, tenant_id, name, code, level, status)
       VALUES ($1, $2, '退货二司', '0002', 1, '启用')
       ON CONFLICT (id) DO NOTHING`,
      [OTHER_COMPANY_ID, DEMO_IDS.tenantId],
    );
    await test.database.query(
      `INSERT INTO customer
         (id, tenant_id, company_id, customer_no, name)
       VALUES ($1, $2, $3, NULL, '退货测试客户')
       ON CONFLICT (id) DO NOTHING`,
      [CUSTOMER_ID, DEMO_IDS.tenantId, DEMO_IDS.companyId],
    );
    await test.database.query(
      `INSERT INTO product
         (id, tenant_id, company_id, product_no, name, aliases, unit)
       VALUES ($1, $2, $3, NULL, '退货测试商品', '{}', '件')
       ON CONFLICT (id) DO NOTHING`,
      [PRODUCT_ID, DEMO_IDS.tenantId, DEMO_IDS.companyId],
    );
    await test.database.query(
      `INSERT INTO inventory_batch
         (id, tenant_id, company_id, product_id, batch_no, locked_unit_cost,
          inbound_qty, referenced_qty, in_transit_qty, pending_execution_qty, custodian_id)
       VALUES ($1, $2, $3, $4, 'RETURN-TEST', '10', '1000', '0', '0', '0', $5)
       ON CONFLICT (id) DO NOTHING`,
      [
        BATCH_ID,
        DEMO_IDS.tenantId,
        DEMO_IDS.companyId,
        PRODUCT_ID,
        DEMO_IDS.ownerEmployeeId,
      ],
    );
    // 自定义岗位（preset_key IS NULL）+ 岗位授予 customer_return.read/create。
    // 旧实现按 preset_key 白名单放行，这个岗位必被 403；改后只认权限点。
    await test.database.query(
      `INSERT INTO position (id, tenant_id, name, kind, is_system, scope, status, preset_key)
       VALUES ($1, $2, '退货专员', '自定义', false, '公司级', '启用', NULL)
       ON CONFLICT (id) DO NOTHING`,
      [CUSTOM_POSITION_ID, DEMO_IDS.tenantId],
    );
    await test.database.query(
      `INSERT INTO position_permission (tenant_id, position_id, domain, action, granted)
       VALUES ($1, $2, 'customer_return', 'read', true),
              ($1, $2, 'customer_return', 'create', true)
       ON CONFLICT (position_id, domain, action) DO UPDATE SET granted = true`,
      [DEMO_IDS.tenantId, CUSTOM_POSITION_ID],
    );
    await test.database.query(
      `INSERT INTO employee (id, tenant_id, employee_no, phone, name, status, is_owner)
       VALUES ($1, $2, '000098', '10000000098', '退货专员', '在职', false)
       ON CONFLICT (id) DO NOTHING`,
      [CUSTOM_EMPLOYEE_ID, DEMO_IDS.tenantId],
    );
    await test.database.query(
      `INSERT INTO employee_company_position (tenant_id, employee_id, company_id, position_id)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (employee_id, company_id, position_id) DO NOTHING`,
      [
        DEMO_IDS.tenantId,
        CUSTOM_EMPLOYEE_ID,
        DEMO_IDS.companyId,
        CUSTOM_POSITION_ID,
      ],
    );

    // 老板预设岗位 + 个人覆盖撤销 customer_return.create：岗位名不再能绕过权限点。
    const ownerPosition = await test.database.query<{ id: string }>(
      `SELECT id FROM position WHERE tenant_id = $1 AND preset_key = 'owner'`,
      [DEMO_IDS.tenantId],
    );
    const ownerPositionId = ownerPosition.rows[0]?.id;
    if (!ownerPositionId) throw new Error('seed 缺少老板预设岗位');
    await test.database.query(
      `INSERT INTO employee (id, tenant_id, employee_no, phone, name, status, is_owner)
       VALUES ($1, $2, '000099', '10000000099', '老板岗员工', '在职', false)
       ON CONFLICT (id) DO NOTHING`,
      [OWNER_POSITION_EMPLOYEE_ID, DEMO_IDS.tenantId],
    );
    await test.database.query(
      `INSERT INTO employee_company_position (tenant_id, employee_id, company_id, position_id)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (employee_id, company_id, position_id) DO NOTHING`,
      [
        DEMO_IDS.tenantId,
        OWNER_POSITION_EMPLOYEE_ID,
        DEMO_IDS.companyId,
        ownerPositionId,
      ],
    );
    await test.database.query(
      `INSERT INTO employee_permission_override
         (tenant_id, employee_id, domain, action, granted, operator_id)
       VALUES ($1, $2, 'customer_return', 'create', false, $3)
       ON CONFLICT (employee_id, domain, action) DO UPDATE SET granted = false`,
      [
        DEMO_IDS.tenantId,
        OWNER_POSITION_EMPLOYEE_ID,
        DEMO_IDS.ownerEmployeeId,
      ],
    );
  });

  afterAll(async () => {
    resetServices();
    await test?.database.close();
  });

  it('经理登记退货退款：R 单号、SQL 行金额、列表筛选、详情与成功审计', async () => {
    const order = await createOrder();
    const { customerReturn, statusCode } = await createReturn(
      order.id,
      {},
      managerPrincipal(),
    );
    expect(statusCode).toBe(201);
    expect(customerReturn.returnNo).toMatch(/^R-0001-\d{8}-\d{4}$/);
    expect(customerReturn).toMatchObject({
      companyId: DEMO_IDS.companyId,
      originalSalesOrderId: order.id,
      returnType: '退货退款',
      onlyRefundKind: null,
      refundMode: '原路退款',
      status: '进行中',
      refundAmount: '25',
      version: 1,
    });
    expect(customerReturn.lines).toEqual([
      {
        productId: PRODUCT_ID,
        batchIds: [BATCH_ID],
        qty: '2',
        unitPrice: '12.5',
        amount: '25',
      },
    ]);

    const page = await listCustomerReturns(
      readCtx(
        { scope: RETURN_READ_SCOPE },
        {
          query: {
            originalSalesOrderId: order.id,
            status: '进行中',
            keyword: customerReturn.returnNo,
          },
        },
      ),
    );
    expect(page.items.map((item) => item.id)).toEqual([customerReturn.id]);
    expect(page.nextCursor).toBeNull();

    const detail = await getCustomerReturn(
      readCtx(
        { scope: RETURN_READ_SCOPE },
        { params: { id: customerReturn.id } },
      ),
    );
    expect(detail).toEqual(customerReturn);

    const audit = await test.database.query<{
      action: string;
      result: string;
      company_id: string;
    }>(
      `SELECT action, result, company_id
         FROM audit_log
        WHERE object_id = $1`,
      [customerReturn.id],
    );
    expect(audit.rows).toEqual([
      {
        action: 'customer_return.create',
        result: 'success',
        company_id: DEMO_IDS.companyId,
      },
    ]);
  });

  it('仅退款可无明细；D40 子类型与退款方式原样落库', async () => {
    const order = await createOrder();
    const { customerReturn } = await createReturn(order.id, {
      returnType: '仅退款',
      onlyRefundKind: '减成交额',
      refundMode: '冲抵应收',
      lines: [],
      refundAmount: '10',
    });
    expect(customerReturn.onlyRefundKind).toBe('减成交额');
    expect(customerReturn.lines).toEqual([]);
  });

  it('自定义岗位授予 customer_return.create → 能建单（不再按 preset_key 放行）', async () => {
    const authz = await computeAuthz(test.database, {
      employeeId: CUSTOM_EMPLOYEE_ID,
      tenantId: DEMO_IDS.tenantId,
    });
    if (!authz) throw new Error('自定义岗位员工权限解析失败');
    const order = await createOrder();
    const { customerReturn, statusCode } = await createReturn(
      order.id,
      {},
      {
        actorId: CUSTOM_EMPLOYEE_ID,
        employeeId: CUSTOM_EMPLOYEE_ID,
        credentialId: 'custom-position-return-session-test',
        companyIds: authz.companyIds,
        scope: authz.scope,
      },
    );
    expect(statusCode).toBe(201);
    expect(customerReturn).toMatchObject({
      companyId: DEMO_IDS.companyId,
      originalSalesOrderId: order.id,
      status: '进行中',
    });
  });

  it('老板预设岗位但撤销 customer_return.create → 403 且理由为缺权限点', async () => {
    const authz = await computeAuthz(test.database, {
      employeeId: OWNER_POSITION_EMPLOYEE_ID,
      tenantId: DEMO_IDS.tenantId,
    });
    if (!authz) throw new Error('老板岗员工权限解析失败');
    const order = await createOrder();
    const payload = {
      companyId: DEMO_IDS.companyId,
      originalSalesOrderId: order.id,
      returnType: '退货退款',
      refundMode: '原路退款',
      lines: [
        {
          productId: PRODUCT_ID,
          batchIds: [BATCH_ID],
          qty: '1',
          unitPrice: '10',
          amount: '10',
        },
      ],
      refundAmount: '10',
    };
    const { ctx } = writeCtx(payload, {
      actorId: OWNER_POSITION_EMPLOYEE_ID,
      employeeId: OWNER_POSITION_EMPLOYEE_ID,
      credentialId: 'owner-position-return-session-test',
      companyIds: authz.companyIds,
      scope: authz.scope,
    });
    const error = await createCustomerReturn(ctx).catch(
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(AppError);
    expect(error).toMatchObject({
      code: 'FORBIDDEN',
      message: '缺少 customer_return.create 权限',
    });
    const persisted = await test.database.query<{ count: string }>(
      `SELECT count(*)::text AS count
         FROM customer_return
        WHERE original_sales_order_id = $1`,
      [order.id],
    );
    expect(persisted.rows[0]?.count).toBe('0');
  });

  it('权限、公司隔离、批次归属、AI 与只读角色均拒绝', async () => {
    const order = await createOrder();
    const payload = {
      companyId: DEMO_IDS.companyId,
      originalSalesOrderId: order.id,
      returnType: '退货退款',
      refundMode: '原路退款',
      lines: [
        {
          productId: PRODUCT_ID,
          batchIds: [BATCH_ID],
          qty: '1',
          unitPrice: '10',
          amount: '10',
        },
      ],
      refundAmount: '10',
    };

    await expectAppError(
      createCustomerReturn(
        writeCtx(payload, { scope: RETURN_READ_SCOPE }).ctx,
      ),
      'FORBIDDEN',
    );
    await expectAppError(
      createCustomerReturn(
        writeCtx(
          payload,
          { actorType: 'ai', credentialId: 'return-ai-token' },
          'AI 尝试登记退货',
        ).ctx,
      ),
      'AI_ACTION_FORBIDDEN',
    );
    await expectAppError(
      getCustomerReturn(
        readCtx(
          { companyIds: [OTHER_COMPANY_ID], scope: RETURN_READ_SCOPE },
          { params: { id: order.id } },
        ),
      ),
      'NOT_FOUND',
    );
    await expectAppError(
      createReturn(
        order.id,
        {
          lines: [
            {
              productId: PRODUCT_ID,
              batchIds: ['01900000-0000-7000-8000-000000006199'],
              qty: '1',
              unitPrice: '10',
              amount: '10',
            },
          ],
        },
        managerPrincipal(),
      ),
      'VALIDATION_FAILED',
    );

    const persisted = await test.database.query<{ count: string }>(
      `SELECT count(*)::text AS count
         FROM customer_return
        WHERE original_sales_order_id = $1`,
      [order.id],
    );
    expect(persisted.rows[0]?.count).toBe('0');
  });
  async function finish(id: string, version = 1) {
    const request = makeRequest({ principal: principal(), params: { id } });
    request.headers['if-match'] = `"${version}"`;
    return completeCustomerReturn({
      database: test.database, request,
      reply: { header() { return this; } } as unknown as FastifyReply,
    });
  }

  async function stock() {
    return (await test.database.query(
      `SELECT id, inbound_qty::text, locked_unit_cost::text FROM inventory_batch ORDER BY id`,
    )).rows;
  }

  it('完成：库存与流水同事务、成本不变、完成审计、拒绝重复完成', async () => {
    const order = (await createReturn((await createOrder()).id)).customerReturn;
    const before = await stock();
    const completed = await finish(order.id);
    expect(completed).toMatchObject({ status: '已完成', version: 2 });
    const after = await stock();
    const oldBatch = before.find(row => row.id === BATCH_ID)!;
    const newBatch = after.find(row => row.id === BATCH_ID)!;
    expect(Number(newBatch.inbound_qty) - Number(oldBatch.inbound_qty)).toBe(2);
    expect(newBatch.locked_unit_cost).toBe(oldBatch.locked_unit_cost);
    const flows = await test.database.query(
      `SELECT delta::text, source_doc_type FROM inventory_flow WHERE source_doc_id = $1`, [order.id],
    );
    expect(flows.rows).toHaveLength(1);
    expect(flows.rows.map(row => Number(row.delta))).toContain(2);
    expect(flows.rows.every(row => row.source_doc_type === 'R')).toBe(true);
    await expectAppError(finish(order.id), 'VERSION_CONFLICT');
    await expectAppError(finish(order.id, 2), 'VALIDATION_FAILED');
    expect(await stock()).toEqual(after);
    const audit = await test.database.query(
      `SELECT action FROM audit_log WHERE object_id = $1 AND action = 'customer_return.complete'`, [order.id],
    );
    expect(audit.rows).toHaveLength(1);
  });

  it('仅退款完成不改变库存且不生成流水', async () => {
    const { customerReturn: order } = await createReturn((await createOrder()).id, {
      returnType: '仅退款', onlyRefundKind: '减成交额', lines: [],
    });
    const before = await stock();
    expect(await finish(order.id)).toMatchObject({ status: '已完成', version: 2 });
    expect(await stock()).toEqual(before);
    expect((await test.database.query(`SELECT id FROM inventory_flow WHERE source_doc_id = $1`, [order.id])).rows).toEqual([]);
  });

  it.each([
    [undefined, 'PRECONDITION_REQUIRED'],
    ['', 'PRECONDITION_REQUIRED'],
    ['1', 'VERSION_CONFLICT'],
    ['"1""', 'VERSION_CONFLICT'],
    ['W/"1"', 'VERSION_CONFLICT'],
  ])('拒绝非法 If-Match %s 且无库存副作用', async (header, code) => {
    const order = (await createReturn((await createOrder()).id)).customerReturn;
    const before = await stock();
    const request = makeRequest({ principal: principal(), params: { id: order.id } });
    request.headers['if-match'] = header;
    await expectAppError(completeCustomerReturn({
      database: test.database, request,
      reply: { header() { return this; } } as unknown as FastifyReply,
    }), code);
    expect(await stock()).toEqual(before);
  });

  it('R2-5：原销售单未完成、退货批次非原单出库批次、或累计退货超售出量均拒绝 422', async () => {
    const inProgress = await createOrder('进行中');
    await expectAppError(createReturn(inProgress.id), 'VALIDATION_FAILED');

    const completed = await createOrder('已完成');
    const OTHER_BATCH_ID = '01900000-0000-7000-8000-000000006129';
    await test.database.query(
      `INSERT INTO inventory_batch
         (id, tenant_id, company_id, product_id, batch_no, locked_unit_cost,
          inbound_qty, referenced_qty, in_transit_qty, pending_execution_qty, custodian_id)
       VALUES ($1, $2, $3, $4, 'RETURN-FOREIGN', '10', '100', '0', '0', '0', $5)
       ON CONFLICT (id) DO NOTHING`,
      [OTHER_BATCH_ID, DEMO_IDS.tenantId, DEMO_IDS.companyId, PRODUCT_ID, DEMO_IDS.ownerEmployeeId],
    );
    await expectAppError(
      createReturn(completed.id, {
        lines: [{ productId: PRODUCT_ID, batchIds: [OTHER_BATCH_ID], qty: '1', unitPrice: '15', amount: '15' }],
      }),
      'VALIDATION_FAILED',
    );

    // 原单售出 2 件：先退 1.5 件成功，再退 1 件超量（2.5 > 2）拒绝 422
    await createReturn(completed.id, {
      lines: [{ productId: PRODUCT_ID, batchIds: [BATCH_ID], qty: '1.5', unitPrice: '15', amount: '22.5' }],
      refundAmount: '22.5',
    });
    await expectAppError(
      createReturn(completed.id, {
        lines: [{ productId: PRODUCT_ID, batchIds: [BATCH_ID], qty: '1', unitPrice: '15', amount: '15' }],
        refundAmount: '15',
      }),
      'VALIDATION_FAILED',
    );
  });

  it('按批次核验实际出库：同商品 A/B 各售 5，不能只退 A 10；完成回库与流水一致', async () => {
    const batchA = '01900000-0000-7000-8000-000000006201';
    const batchB = '01900000-0000-7000-8000-000000006202';
    await insertBatch(batchA, 'RETURN-AB-A');
    await insertBatch(batchB, 'RETURN-AB-B');
    const order = await createOrderWithLines([
      { batchIds: [batchA, batchB], qty: '10' },
    ]);
    const outbound = await test.database.query<{ batch_id: string; delta: string }>(
      `SELECT batch_id::text AS batch_id, trim_scale(delta) AS delta
         FROM inventory_flow
        WHERE source_doc_type = 'E' AND source_doc_id = $1::uuid
        ORDER BY batch_id`,
      [order.id],
    );
    expect(
      Object.fromEntries(outbound.rows.map((row) => [row.batch_id, row.delta])),
    ).toEqual({ [batchA]: '-5', [batchB]: '-5' });

    const beforeStock = await test.database.query<{ id: string; inbound_qty: string }>(
      `SELECT id::text AS id, trim_scale(inbound_qty) AS inbound_qty
         FROM inventory_batch WHERE id IN ($1::uuid, $2::uuid) ORDER BY id`,
      [batchA, batchB],
    );
    const beforeFlows = await test.database.query<{ count: string }>(
      `SELECT count(*)::text AS count FROM inventory_flow
        WHERE source_doc_type = 'R' AND source_doc_id = $1::uuid`,
      [order.id],
    );

    const rejected = await createReturn(order.id, {
      lines: [{ productId: PRODUCT_ID, batchIds: [batchA], qty: '10', unitPrice: '15', amount: '150' }],
      refundAmount: '150',
    }).catch((caught: unknown) => caught);
    expect(rejected).toBeInstanceOf(AppError);
    expect(rejected).toMatchObject({
      code: 'VALIDATION_FAILED',
      details: {
        originalSalesOrderId: order.id,
        batchId: batchA,
        soldQty: '5',
        returnedQty: '0',
        requestedQty: '10',
      },
    });
    const noRows = await test.database.query<{ count: string }>(
      `SELECT count(*)::text AS count FROM customer_return
        WHERE original_sales_order_id = $1::uuid`,
      [order.id],
    );
    expect(noRows.rows[0]?.count).toBe('0');
    expect(await test.database.query(
      `SELECT id::text AS id, trim_scale(inbound_qty) AS inbound_qty
         FROM inventory_batch WHERE id IN ($1::uuid, $2::uuid) ORDER BY id`,
      [batchA, batchB],
    )).toEqual(beforeStock);

    const returnA = (await createReturn(order.id, {
      lines: [{ productId: PRODUCT_ID, batchIds: [batchA], qty: '5', unitPrice: '15', amount: '75' }],
      refundAmount: '75',
    })).customerReturn;
    const returnB = (await createReturn(order.id, {
      lines: [{ productId: PRODUCT_ID, batchIds: [batchB], qty: '5', unitPrice: '15', amount: '75' }],
      refundAmount: '75',
    })).customerReturn;
    await expectAppError(
      createReturn(order.id, {
        lines: [{ productId: PRODUCT_ID, batchIds: [batchA], qty: '0.000001', unitPrice: '15', amount: '0.000015' }],
        refundAmount: '0.000015',
      }),
      'VALIDATION_FAILED',
    );

    await finish(returnA.id);
    await finish(returnB.id);
    const afterStock = await test.database.query<{ id: string; inbound_qty: string }>(
      `SELECT id::text AS id, trim_scale(inbound_qty) AS inbound_qty
         FROM inventory_batch WHERE id IN ($1::uuid, $2::uuid) ORDER BY id`,
      [batchA, batchB],
    );
    expect(afterStock.rows).toEqual(
      beforeStock.rows.map((row) => ({
        id: row.id,
        inbound_qty: String(Number(row.inbound_qty) + 5),
      })),
    );
    const rFlows = await test.database.query<{ batch_id: string; delta: string }>(
      `SELECT batch_id::text AS batch_id, trim_scale(delta) AS delta
         FROM inventory_flow
        WHERE source_doc_type = 'R' AND source_doc_id = ANY($1::uuid[])
        ORDER BY batch_id`,
      [[returnA.id, returnB.id]],
    );
    expect(
      Object.fromEntries(rFlows.rows.map((row) => [row.batch_id, row.delta])),
    ).toEqual({ [batchA]: '5', [batchB]: '5' });
    expect(
      (await test.database.query<{ count: string }>(
        `SELECT count(*)::text AS count FROM inventory_flow
          WHERE source_doc_type = 'R' AND source_doc_id = $1::uuid`,
        [order.id],
      )).rows[0]?.count,
    ).toBe(beforeFlows.rows[0]?.count);
  });

  it('多行多次退货、取消释放与异常整单无副作用', async () => {
    const batchA = '01900000-0000-7000-8000-000000006203';
    const batchB = '01900000-0000-7000-8000-000000006204';
    await insertBatch(batchA, 'RETURN-MULTI-A');
    await insertBatch(batchB, 'RETURN-MULTI-B');
    const order = await createOrderWithLines([
      { batchIds: [batchA], qty: '5' },
      { batchIds: [batchB], qty: '5' },
    ]);

    const first = (await createReturn(order.id, {
      lines: [
        { productId: PRODUCT_ID, batchIds: [batchA], qty: '2', unitPrice: '15', amount: '30' },
        { productId: PRODUCT_ID, batchIds: [batchB], qty: '1', unitPrice: '15', amount: '15' },
      ],
      refundAmount: '45',
    })).customerReturn;
    const second = (await createReturn(order.id, {
      lines: [
        { productId: PRODUCT_ID, batchIds: [batchA, batchB], qty: '6', unitPrice: '15', amount: '90' },
      ],
      refundAmount: '90',
    })).customerReturn;

    const beforeCounts = await test.database.query<{
      returns: string;
      lines: string;
      batches: string;
      flows: string;
    }>(
      `SELECT (SELECT count(*)::text FROM customer_return WHERE original_sales_order_id = $1::uuid) AS returns,
              (SELECT count(*)::text FROM customer_return_line rl
                 JOIN customer_return r ON r.id = rl.return_id
                WHERE r.original_sales_order_id = $1::uuid) AS lines,
              (SELECT count(*)::text FROM customer_return_line_batch b
                 JOIN customer_return r ON r.id = b.return_id
                WHERE r.original_sales_order_id = $1::uuid) AS batches,
              (SELECT count(*)::text FROM inventory_flow WHERE source_doc_id = $1::uuid) AS flows`,
      [order.id],
    );
    const beforeStock = await test.database.query(
      `SELECT id::text AS id, trim_scale(inbound_qty) AS inbound_qty
         FROM inventory_batch WHERE id IN ($1::uuid, $2::uuid) ORDER BY id`,
      [batchA, batchB],
    );
    // 第二张 R 单占用 A3/B3 后累计 A5/B4；这次 B 0.5 合法、A 0.5 超量，整单拒绝且无副作用。
    const error = await createReturn(order.id, {
      lines: [
        { productId: PRODUCT_ID, batchIds: [batchB], qty: '0.5', unitPrice: '15', amount: '7.5' },
        { productId: PRODUCT_ID, batchIds: [batchA], qty: '0.5', unitPrice: '15', amount: '7.5' },
      ],
      refundAmount: '15',
    }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(AppError);
    expect(error).toMatchObject({ code: 'VALIDATION_FAILED', details: { batchId: batchA } });
    expect(await test.database.query(
      `SELECT (SELECT count(*)::text FROM customer_return WHERE original_sales_order_id = $1::uuid) AS returns,
              (SELECT count(*)::text FROM customer_return_line rl
                 JOIN customer_return r ON r.id = rl.return_id
                WHERE r.original_sales_order_id = $1::uuid) AS lines,
              (SELECT count(*)::text FROM customer_return_line_batch b
                 JOIN customer_return r ON r.id = b.return_id
                WHERE r.original_sales_order_id = $1::uuid) AS batches,
              (SELECT count(*)::text FROM inventory_flow WHERE source_doc_id = $1::uuid) AS flows`,
      [order.id],
    )).toEqual(beforeCounts);
    expect(await test.database.query(
      `SELECT id::text AS id, trim_scale(inbound_qty) AS inbound_qty
         FROM inventory_batch WHERE id IN ($1::uuid, $2::uuid) ORDER BY id`,
      [batchA, batchB],
    )).toEqual(beforeStock);

    // 取消第二张 R 单释放 A3/B3，随后 A/B 各 2.5 可以成功。
    await test.database.query(
      `UPDATE customer_return SET status = '已取消', version = version + 1 WHERE id = $1::uuid`,
      [second.id],
    );
    const released = await createReturn(order.id, {
      lines: [
        { productId: PRODUCT_ID, batchIds: [batchA], qty: '2.5', unitPrice: '15', amount: '37.5' },
        { productId: PRODUCT_ID, batchIds: [batchB], qty: '2.5', unitPrice: '15', amount: '37.5' },
      ],
      refundAmount: '75',
    });
    expect(released.customerReturn.lines).toHaveLength(2);
    expect(first.status).toBe('进行中');
  });

  it('小数余数按 D72 末尾批次承接，逐批可退量一致', async () => {
    const batchA = '01900000-0000-7000-8000-000000006205';
    const batchB = '01900000-0000-7000-8000-000000006206';
    const batchC = '01900000-0000-7000-8000-000000006207';
    await insertBatch(batchA, 'RETURN-DEC-A');
    await insertBatch(batchB, 'RETURN-DEC-B');
    await insertBatch(batchC, 'RETURN-DEC-C');
    const order = await createOrderWithLines([
      { batchIds: [batchA, batchB, batchC], qty: '1' },
    ]);
    const outbound = await test.database.query<{ batch_id: string; delta: string }>(
      `SELECT batch_id::text AS batch_id, trim_scale(delta) AS delta
         FROM inventory_flow
        WHERE source_doc_type = 'E' AND source_doc_id = $1::uuid
        ORDER BY batch_id`,
      [order.id],
    );
    expect(
      Object.fromEntries(outbound.rows.map((row) => [row.batch_id, row.delta])),
    ).toEqual({ [batchA]: '-0.333333', [batchB]: '-0.333333', [batchC]: '-0.333334' });

    // 0.666667 按 [A,B] 均分 => A 0.333333、B 0.333334；B 超出实际出库 0.333333。
    await expectAppError(
      createReturn(order.id, {
        lines: [{ productId: PRODUCT_ID, batchIds: [batchA, batchB], qty: '0.666667', unitPrice: '15', amount: '10.000005' }],
        refundAmount: '10.000005',
      }),
      'VALIDATION_FAILED',
    );
    await createReturn(order.id, {
      lines: [{ productId: PRODUCT_ID, batchIds: [batchA, batchB], qty: '0.666666', unitPrice: '15', amount: '9.99999' }],
      refundAmount: '9.99999',
    });
    await createReturn(order.id, {
      lines: [{ productId: PRODUCT_ID, batchIds: [batchC], qty: '0.333334', unitPrice: '15', amount: '5.00001' }],
      refundAmount: '5.00001',
    });
    await expectAppError(
      createReturn(order.id, {
        lines: [{ productId: PRODUCT_ID, batchIds: [batchC], qty: '0.000001', unitPrice: '15', amount: '0.000015' }],
        refundAmount: '0.000015',
      }),
      'VALIDATION_FAILED',
    );
  });

  it('历史已完成单缺少 E 出库流水时拒绝退货，不自动补账或改历史', async () => {
    const { reply } = makeReply();
    const order = await createSalesOrder({
      database: test.database,
      request: makeRequest({
        principal: principal({ scope: SALES_SCOPE }),
        body: {
          companyId: DEMO_IDS.companyId,
          customerId: CUSTOMER_ID,
          handlerId: DEMO_IDS.ownerEmployeeId,
          lines: [
            {
              productId: PRODUCT_ID,
              batchIds: [BATCH_ID],
              qty: '2',
              unitPrice: '15',
              amount: '30',
            },
          ],
          fees: [],
        },
      }),
      reply,
    });
    await test.database.query(
      `UPDATE sales_order SET status = '已完成' WHERE id = $1::uuid`,
      [order.id],
    );
    const stockBefore = await test.database.query<{ id: string; inbound_qty: string }>(
      `SELECT id::text AS id, trim_scale(inbound_qty) AS inbound_qty
         FROM inventory_batch WHERE id = $1::uuid`,
      [BATCH_ID],
    );
    const flowBefore = await test.database.query<{ count: string }>(
      `SELECT count(*)::text AS count FROM inventory_flow WHERE source_doc_id = $1::uuid`,
      [order.id],
    );
    const error = await createReturn(order.id).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(AppError);
    expect(error).toMatchObject({
      code: 'VALIDATION_FAILED',
      details: { originalSalesOrderId: order.id, batchId: BATCH_ID, soldQty: '0' },
    });
    expect(await test.database.query(
      `SELECT count(*)::text AS count FROM customer_return WHERE original_sales_order_id = $1::uuid`,
      [order.id],
    )).toMatchObject({ rows: [{ count: '0' }] });
    expect(await test.database.query(
      `SELECT count(*)::text AS count FROM inventory_flow WHERE source_doc_id = $1::uuid`,
      [order.id],
    )).toEqual(flowBefore);
    expect(await test.database.query(
      `SELECT id::text AS id, trim_scale(inbound_qty) AS inbound_qty
         FROM inventory_batch WHERE id = $1::uuid`,
      [BATCH_ID],
    )).toEqual(stockBefore);
    const orderRow = await test.database.query<{ status: string; version: number }>(
      `SELECT status, version FROM sales_order WHERE id = $1::uuid`,
      [order.id],
    );
    expect(orderRow.rows[0]).toEqual({ status: '已完成', version: order.version });
  });

  it('仅退款带明细完成不回库且不生成 R 流水', async () => {
    const order = await createOrder();
    const { customerReturn } = await createReturn(order.id, {
      returnType: '仅退款',
      onlyRefundKind: '减成交额',
      lines: [
        { productId: PRODUCT_ID, batchIds: [BATCH_ID], qty: '1', unitPrice: '15', amount: '15' },
      ],
      refundAmount: '15',
    });
    const stockBefore = await stock();
    expect(await finish(customerReturn.id)).toMatchObject({ status: '已完成', version: 2 });
    expect(await stock()).toEqual(stockBefore);
    expect((await test.database.query(
      `SELECT id FROM inventory_flow WHERE source_doc_id = $1::uuid`,
      [customerReturn.id],
    )).rows).toEqual([]);
  });

  it('仅退款不占实物退货数量：带或不带明细后仍可真实退货 1 件，第二次真实退货仍拒绝', async () => {
    for (const lines of [
      [],
      [{ productId: PRODUCT_ID, batchIds: [BATCH_ID], qty: '1', unitPrice: '15', amount: '15' }],
    ]) {
      const order = await createOrderWithLines([{ batchIds: [BATCH_ID], qty: '1' }]);
      const refundOnly = await createReturn(order.id, {
        returnType: '仅退款',
        onlyRefundKind: '纠收款',
        lines,
        refundAmount: '1',
      });
      expect(refundOnly.statusCode).toBe(201);
      await expect(finish(refundOnly.customerReturn.id)).resolves.toMatchObject({
        status: '已完成',
      });

      const actual = await createReturn(order.id, {
        returnType: '退货退款',
        refundMode: '原路退款',
        lines: [
          { productId: PRODUCT_ID, batchIds: [BATCH_ID], qty: '1', unitPrice: '15', amount: '15' },
        ],
        refundAmount: '15',
      });
      expect(actual.statusCode).toBe(201);
      await expect(finish(actual.customerReturn.id)).resolves.toMatchObject({
        status: '已完成',
      });

      await expectAppError(
        createReturn(order.id, {
          returnType: '退货退款',
          refundMode: '原路退款',
          lines: [
            { productId: PRODUCT_ID, batchIds: [BATCH_ID], qty: '1', unitPrice: '15', amount: '15' },
          ],
          refundAmount: '15',
        }),
        'VALIDATION_FAILED',
      );
    }
  });

});
